// Keeps Docker networks matching the subnets in the database ("wish vs reality", docs/v2/00-v2-plan.md §4).
// Every 5 s (and right after a change): create missing networks, repair drifted ones, remove deleted/orphaned ones.
import { GATEWAY_MODE, type Docker, type DockerNetwork } from '../docker.ts';
import { bridgeOf, networkOf, type NetStore, type SubnetRow } from './store.ts';
import { cidr, gateway } from '@homecloud/shared';

export type AuditFn = (actor: string, action: string, resource: string | null, result: 'OK' | 'FAILED', detail?: string) => void;
type Log = { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void; error: (o: object, m?: string) => void };

const LABEL_KIND = 'hc.kind=subnet';

export class NetReconciler {
  private store: NetStore;
  private docker: Docker;
  private audit: AuditFn;
  private log: Log;
  private timer: NodeJS.Timeout | null = null;
  /** Subnets whose network could not be made: attempts so far and when to try again. */
  private failures = new Map<string, { n: number; next: number }>();
  private running = false;
  private again = false;
  lastRunAt = 0;
  lastError: string | null = null;
  private lastLoggedAt = 0;

  constructor(store: NetStore, docker: Docker, audit: AuditFn, log: Log) {
    this.store = store;
    this.docker = docker;
    this.audit = audit;
    this.log = log;
  }

  start(intervalMs = 5000): void {
    this.timer = setInterval(() => this.kick(), intervalMs);
    this.kick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Run soon; if a run is in progress, run once more right after it. */
  kick(): void {
    if (this.running) { this.again = true; return; }
    this.running = true;
    void this.reconcile()
      .then(() => { if (this.lastError) this.log.info({}, 'network reconcile recovered'); this.lastError = null; })
      .catch((e) => {
        // Same error again? Log it once a minute, not every pass (no endless log spam).
        const msg = String(e);
        if (msg !== this.lastError || Date.now() - this.lastLoggedAt > 60_000) { this.log.error({ err: e }, 'network reconcile failed'); this.lastLoggedAt = Date.now(); }
        this.lastError = msg;
      })
      .finally(() => {
        this.running = false;
        this.lastRunAt = Date.now();
        if (this.again) { this.again = false; this.kick(); }
      });
  }

  async reconcile(): Promise<void> {
    const nets = await this.docker.networks(LABEL_KIND);
    const byId = new Map(nets.filter((n) => n.labels['hc.id']).map((n) => [n.labels['hc.id']!, n]));
    const rows = this.store.subnetRows();

    for (const s of rows) {
      const net = byId.get(s.id);
      if (s.state === 'deleting') {
        await this.remove(s, net);
        continue;
      }
      if (!net) {
        // A failed create (e.g. Docker says the range overlaps) is usually permanent: retry with growing gaps
        // (30 s, 1, 2, 4… up to 15 min) instead of every pass forever.
        const backoff = this.failures.get(s.id);
        if (s.state === 'failed' && backoff && Date.now() < backoff.next) continue;
        if (s.state === 'available') {
          this.store.setSubnetState(s.id, 'drifted', 'Its Docker network was removed outside HomeCloud. Repairing…');
          this.audit('reconciler', 'DetectDrift', s.id, 'OK', 'docker network missing');
        }
        await this.create(s, s.state === 'available' || s.state === 'drifted');
        continue;
      }
      const problem = this.mismatch(s, net);
      if (problem) {
        this.store.setSubnetState(s.id, 'drifted', `${problem} Repairing…`);
        if ((await this.docker.networkContainers(net.id)) > 0) {
          this.store.setSubnetState(s.id, 'drifted', `${problem} Can't repair while containers are attached.`);
          continue;
        }
        this.audit('reconciler', 'DetectDrift', s.id, 'OK', problem);
        await this.docker.removeNetwork(net.id);
        await this.create(s, true);
        continue;
      }
      if (s.state !== 'available' || s.docker_network_id !== net.id) this.store.setSubnetState(s.id, 'available', null, net.id);
    }

    // Networks we made whose subnet no longer exists.
    const known = new Set(rows.map((r) => r.id));
    for (const n of nets) {
      const id = n.labels['hc.id'];
      if (!id || known.has(id)) continue;
      if ((await this.docker.networkContainers(n.id)) === 0) {
        await this.docker.removeNetwork(n.id);
        this.log.info({ network: n.name }, 'removed orphaned subnet network');
      }
    }
    this.lastError = null;
  }

  private mismatch(s: SubnetRow, n: DockerNetwork): string | null {
    if (n.subnet !== s.cidr) return `Its Docker network uses ${n.subnet ?? 'no subnet'} instead of ${s.cidr}.`;
    if (n.gateway !== gateway(cidr(s.cidr))) return `Its Docker network's gateway is ${n.gateway ?? 'missing'}.`;
    if (n.bridge !== bridgeOf(s.id)) return 'Its Docker network has the wrong bridge name.';
    if (n.gatewayMode !== GATEWAY_MODE) return 'Its Docker network uses an old firewall mode.';
    return null;
  }

  private async create(s: SubnetRow, repair: boolean): Promise<void> {
    try {
      const id = await this.docker.createNetwork({
        name: networkOf(s.id),
        subnet: s.cidr,
        gateway: gateway(cidr(s.cidr))!,
        bridge: bridgeOf(s.id),
        labels: { 'hc.kind': 'subnet', 'hc.id': s.id, 'hc.vpc': s.vpc_id, 'hc.type': s.type, 'hc.name': s.name },
      });
      this.failures.delete(s.id);
      this.store.setSubnetState(s.id, 'available', null, id);
      if (repair) this.audit('reconciler', 'RepairDrift', s.id, 'OK', 'docker network recreated');
    } catch (e) {
      const msg = String(e).includes('overlap')
        ? `Docker refused ${s.cidr}: another network already uses these addresses.`
        : `Docker refused the network: ${String(e).slice(0, 180)}`;
      const n = (this.failures.get(s.id)?.n ?? 0) + 1;
      this.failures.set(s.id, { n, next: Date.now() + Math.min(15 * 60_000, 30_000 * 2 ** (n - 1)) });
      this.store.setSubnetState(s.id, 'failed', msg);
      if (n === 1) this.audit('reconciler', repair ? 'RepairDrift' : 'CreateSubnetNetwork', s.id, 'FAILED', msg);
    }
  }

  private async remove(s: SubnetRow, net: DockerNetwork | undefined): Promise<void> {
    if (net) {
      const used = await this.docker.networkContainers(net.id);
      if (used > 0) {
        this.store.setSubnetState(s.id, 'deleting', `Still used by ${used} container(s). Stop them first.`);
        return;
      }
      await this.docker.removeNetwork(net.id);
    }
    this.store.removeSubnetRow(s.id);
    this.audit('reconciler', 'DeleteSubnetNetwork', s.id, 'OK');
  }
}
