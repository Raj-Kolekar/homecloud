// Compute reconciler: keeps containers matching what you asked for ("desired vs actual", docs/v2/02-phase-plans.md).
// Every 3 s (and right after a change), one pass at a time:
//   instances  start / recreate / stop / remove; every automatic fix is an audited event; crash-loop guard
//   services   keep N copies of the current revision; replace exited or unhealthy copies; rolling updates one copy at a
//              time (surge +1 if the quota allows), draining a copy from the load balancer before stopping it
//   load bal.  write Traefik's config, attach hc-lb to the public subnets it serves
import { randomBytes } from 'node:crypto';
import { runImage, SIZES, type TaskState, type TaskView } from '@homecloud/shared';
import type { Docker, Workload } from '../docker.ts';
import type { AuditFn } from '../net/reconciler.ts';
import { networkOf, type NetStore } from '../net/store.ts';
import { containerOf, type ComputeStore, type InstanceRow, type ServiceRow } from './store.ts';
import { lbHealth, renderLb, type LbService, type LbWriter } from './lb.ts';

type Log = { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void; error: (o: object, m?: string) => void };

export const GUARD = {
  instanceRestarts: 5, // within the window → failed
  serviceReplacements: 10,
  windowMs: 5 * 60_000,
  unhealthyMs: 30_000, // DOWN this long → replaced
  startGraceMs: 60_000, // a copy that never becomes healthy within this → replaced
  drainMs: 4_000, // out of the load balancer this long before it is stopped
  pullRetryMs: 60_000,
};

export interface ComputeDeps {
  store: ComputeStore; net: NetStore; docker: Docker; audit: AuditFn; log: Log;
  /** DNS records: extra aliases for an instance/service, and A records as hosts lines for a VPC. */
  dns?: { aliases: (resourceId: string) => string[]; hosts: (vpcId: string) => string[] };
  lb: LbWriter; lbApiUrl: string | null; lbContainer: string | null;
  /** Volumes attached to an instance, and releasing them once it's terminated. */
  mounts?: (instanceId: string) => { id: string; volume: string; target: string }[];
  releaseVolumes?: (instanceId: string) => void;
  /** Turns ssm:/secret: references into values (KEY=value list). Throws a plain-word reason. */
  resolveEnv?: (env: Record<string, string>) => Promise<string[]>;
  /** VPC endpoints: Docker networks of subnets whose VPC has endpoints on, the names hc-lb answers to there,
   *  and the header token for hc-api. */
  endpoints?: { networks: () => Set<string>; hosts: readonly string[]; token: string | null };
}

const recent = (json: string, now: number) => (JSON.parse(json) as number[]).filter((t) => now - t < GUARD.windowMs);
const hex = () => randomBytes(2).toString('hex');

export class ComputeReconciler {
  private d: ComputeDeps;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private again = false;
  private pulling = new Map<string, Promise<void>>();
  private pullErrors = new Map<string, { at: number; msg: string }>();
  private downSince = new Map<string, number>();
  private draining = new Map<string, number>();
  private envErrors = new Map<string, { at: number; msg: string }>();
  lastRunAt = 0;
  lastError: string | null = null;
  private lastLoggedAt = 0;
  lbState: 'off' | 'ok' | 'missing' = 'off';
  /** Image tags on the host, re-read every minute, after a pull, or after anything failed. */
  private images: { at: number; v: Set<string> } | null = null;
  /** Nothing to do last pass (all settled, nothing pulling or draining): the timer then only runs every 12 s. */
  private steady = false;

  constructor(d: ComputeDeps) {
    this.d = d;
  }

  // Every 3 s while something is happening; every 12 s when all is settled (~100 → ~25 Docker calls a minute).
  // Changes made through the API call kick() at once, and a crashed container is still noticed within 12 s.
  start(intervalMs = 3000): void {
    this.timer = setInterval(() => { if (!this.steady || Date.now() - this.lastRunAt >= 12_000) this.kick(); }, intervalMs);
    this.kick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  kick(): void {
    if (this.running) { this.again = true; return; }
    this.running = true;
    void this.reconcile()
      .then(() => { if (this.lastError) this.d.log.info({}, 'compute reconcile recovered'); this.lastError = null; })
      .catch((e) => {
        // Same error again? Log it once a minute, not every pass (no endless log spam).
        const msg = String(e);
        if (msg !== this.lastError || Date.now() - this.lastLoggedAt > 60_000) { this.d.log.error({ err: e }, 'compute reconcile failed'); this.lastLoggedAt = Date.now(); }
        this.lastError = msg;
      })
      .finally(() => {
        this.running = false;
        this.lastRunAt = Date.now();
        if (this.again) { this.again = false; this.kick(); }
      });
  }

  async reconcile(): Promise<void> {
    const { docker, store } = this.d;
    const hasServices = store.serviceRows().length > 0;
    const [workloads, images, health] = await Promise.all([
      docker.workloads(),
      this.images && Date.now() - this.images.at < 60_000 ? this.images.v : docker.imageTags().then((v) => { this.images = { at: Date.now(), v }; return v; }),
      hasServices ? lbHealth(this.d.lbApiUrl) : new Map<string, 'UP' | 'DOWN'>(),
    ]);
    const now = Date.now();

    // ---------------- instances
    const rows = store.instanceRows();
    const known = new Set(rows.map((r) => r.id));
    const byInstance = new Map<string, Workload>();
    for (const w of workloads) if (w.labels['hc.kind'] === 'instance') byInstance.set(w.labels['hc.id']!, w);
    for (const r of rows) {
      try { await this.instance(r, byInstance.get(r.id), images, now); }
      catch (e) { this.images = null; this.instanceTrouble(r, `Couldn't start: ${short(e)}`, now); }
    }
    for (const [id, w] of byInstance) if (!known.has(id)) await docker.removeContainer(w.id); // orphans
    store.purgeTerminated();

    // ---------------- services
    const services = store.serviceRows();
    const ids = new Set(services.map((s) => s.id));
    for (const s of services) {
      const tasks = workloads.filter((w) => w.labels['hc.kind'] === 'task' && w.labels['hc.service'] === s.id);
      try { await this.service(s, tasks, images, health, now); }
      catch (e) { this.images = null; store.setServiceState(s.id, { state_detail: `Trouble: ${short(e)}` }); this.d.log.warn({ err: e, service: s.id }, 'service reconcile'); }
    }
    for (const w of workloads) if (w.labels['hc.kind'] === 'task' && !ids.has(w.labels['hc.service']!)) await docker.removeContainer(w.id);
    for (const id of store.tasks.keys()) if (!ids.has(id)) store.tasks.delete(id);

    // ---------------- load balancer (fresh IPs only matter when there are services behind it)
    await this.syncLb(services.length ? await docker.workloads().catch(() => workloads) : workloads);

    const settled = (r: InstanceRow) => r.state === 'terminated' || r.state === 'failed' || (r.desired === 'running' ? r.state === 'running' : r.state === 'stopped');
    this.steady = store.instanceRows().every(settled) && store.serviceRows().every((s) => !s.deleting && (s.state === 'steady' || s.state === 'failed'))
      && this.pulling.size === 0 && this.draining.size === 0 && this.downSince.size === 0;
  }

  // ================================================================ instances
  private async instance(r: InstanceRow, w: Workload | undefined, images: Set<string>, now: number): Promise<void> {
    const { docker, store, audit } = this.d;
    if (r.desired === 'terminated') {
      if (w) {
        await docker.removeContainer(w.id);
        audit('reconciler', 'RemoveContainer', r.id, 'OK', `${r.name} terminated: container removed`);
      }
      // The container is gone, so its volumes are free again (data stays). Before the state says "terminated": a stack
      // being deleted removes the volume the moment it sees that (it used to fail with "attached to an instance").
      this.d.releaseVolumes?.(r.id);
      if (r.state !== 'terminated') store.setInstanceState(r.id, { state: 'terminated', state_detail: null, container_id: null, ip: null });
      return;
    }
    if (r.desired === 'stopped') {
      if (w && w.state === 'running') await docker.stopContainer(w.id, 10);
      if (r.state !== 'stopped') store.setInstanceState(r.id, { state: 'stopped', state_detail: null, ip: null });
      return;
    }
    // desired: running
    if (r.state === 'failed') return; // crash-loop guard: wait for the user to press Start
    const sub = this.d.net.subnetOrNull(r.subnet_id);
    if (!sub || !(sub.state === 'available' || sub.state === 'drifted')) {
      store.setInstanceState(r.id, { state: 'pending', state_detail: `Waiting for subnet ${sub?.name ?? r.subnet_id} to be ready…` });
      return;
    }
    const mounts = this.d.mounts?.(r.id) ?? [];
    const wantVolumes = mounts.map((m) => `${m.id}:${m.target}`).join(',');
    if (w && (w.labels['hc.volumes'] ?? '') !== wantVolumes) {
      // Volumes changed (attached/detached while stopped): a container's mounts are fixed, so make a new one.
      await docker.removeContainer(w.id);
      audit('reconciler', 'RecreateInstance', r.id, 'OK', `${r.name}: new container for its volumes (${wantVolumes || 'none'})`);
      return;
    }
    if (!w) {
      if (!this.pulled(runImage(r.image), images, (detail, failed) => {
        if (failed) this.instanceTrouble(r, detail, now, true);
        else store.setInstanceState(r.id, { state: 'pending', state_detail: detail });
      })) return;
      const env = await this.env(r.id, r.env, (detail) => store.setInstanceState(r.id, { state: 'pending', state_detail: detail }));
      if (!env) return;
      const id = await docker.runWorkload({
        name: containerOf(r.id), hostname: r.name, image: runImage(r.image), cmd: r.cmd ? (JSON.parse(r.cmd) as string[]) : null,
        env, gpu: !!SIZES[r.size].gpu,
        network: networkOf(r.subnet_id), aliases: [r.name, `${r.name}.home.internal`, ...(this.d.dns?.aliases(r.id) ?? [])],
        extraHosts: this.d.dns?.hosts(sub.vpc_id),
        labels: { 'hc.kind': 'instance', 'hc.id': r.id, 'hc.name': r.name, 'hc.subnet': r.subnet_id, 'hc.vpc': sub.vpc_id, 'hc.volumes': wantVolumes },
        cpus: SIZES[r.size].cpus, memBytes: SIZES[r.size].memBytes, mounts: mounts.map((m) => ({ volume: m.volume, target: m.target })),
      });
      if (r.container_id) {
        const restarts = [...recent(r.restarts, now), now];
        store.setInstanceState(r.id, { restarts: JSON.stringify(restarts), restart_count: r.restart_count + 1 });
        audit('reconciler', 'RecoverInstance', r.id, 'OK', `${r.name}: recreated, its container was removed outside HomeCloud`);
      }
      store.setInstanceState(r.id, { container_id: id, state: 'pending', state_detail: 'Starting…' });
      return;
    }
    if (w.state === 'running') {
      if (r.state !== 'running' || r.ip !== w.ip || r.container_id !== w.id) {
        store.setInstanceState(r.id, { state: 'running', state_detail: null, ip: w.ip, container_id: w.id, started_at: r.state === 'running' ? r.started_at : now });
      }
      return;
    }
    if (w.state === 'created') { await docker.startContainer(w.id); return; }
    if (w.state === 'paused' || w.state === 'restarting') return;
    // exited / dead: it should run, so start it again, unless it keeps doing this
    const restarts = recent(r.restarts, now);
    if (restarts.length >= GUARD.instanceRestarts) {
      store.setInstanceState(r.id, {
        state: 'failed', ip: null, restarts: JSON.stringify(restarts),
        state_detail: `Keeps stopping (exit code ${w.exitCode ?? '?'}, ${restarts.length} restarts in 5 minutes). Check its logs, then press Start to try again.`,
      });
      audit('reconciler', 'InstanceFailed', r.id, 'FAILED', `${r.name}: stopped retrying after ${restarts.length} restarts in 5 minutes`);
      return;
    }
    await docker.startContainer(w.id);
    store.setInstanceState(r.id, { restarts: JSON.stringify([...restarts, now]), restart_count: r.restart_count + 1, state: 'pending', state_detail: 'Restarting…' });
    audit('reconciler', 'RecoverInstance', r.id, 'OK', `${r.name}: restarted, its container had exited (code ${w.exitCode ?? '?'})`);
  }

  /** A failed attempt also counts towards the crash-loop guard, so a broken image can't loop forever. */
  private instanceTrouble(r: InstanceRow, detail: string, now: number, final = false): void {
    const restarts = [...recent(r.restarts, now), now];
    const failed = final || restarts.length >= GUARD.instanceRestarts;
    this.d.store.setInstanceState(r.id, { restarts: JSON.stringify(restarts), state: failed ? 'failed' : 'pending', state_detail: detail });
    if (failed) this.d.audit('reconciler', 'InstanceFailed', r.id, 'FAILED', `${r.name}: ${detail}`);
  }

  /** True if the image is on the host. Otherwise starts one background pull (never blocks the loop) and reports progress. */
  /** Resolves a workload's env. On failure it waits 30 s before asking KMS/the DB again (no hot retry loop). */
  private async env(key: string, json: string, report: (detail: string) => void): Promise<string[] | null> {
    const raw = JSON.parse(json || '{}') as Record<string, string>;
    if (Object.keys(raw).length === 0) return [];
    const err = this.envErrors.get(key);
    if (err && Date.now() - err.at < 30_000) { report(`Waiting for its environment: ${err.msg}`); return null; }
    try {
      const out = this.d.resolveEnv ? await this.d.resolveEnv(raw) : Object.entries(raw).map(([k, v]) => `${k}=${v}`);
      this.envErrors.delete(key);
      return out;
    } catch (e) {
      this.envErrors.set(key, { at: Date.now(), msg: short(e) });
      report(`Waiting for its environment: ${short(e)}`);
      return null;
    }
  }

  private pulled(ref: string, images: Set<string>, report: (detail: string, failed: boolean) => void): boolean {
    if (images.has(ref)) return true;
    const err = this.pullErrors.get(ref);
    if (err && Date.now() - err.at < GUARD.pullRetryMs) { report(`Couldn't download image ${ref}: ${err.msg}`, true); return false; }
    if (!this.pulling.has(ref)) {
      this.pullErrors.delete(ref);
      this.pulling.set(ref, this.d.docker.pullImage(ref)
        .then(() => { this.d.log.info({ image: ref }, 'image pulled'); })
        .catch((e) => { this.pullErrors.set(ref, { at: Date.now(), msg: short(e) }); })
        .finally(() => { this.pulling.delete(ref); this.images = null; this.kick(); }));
    }
    report(`Downloading image ${ref}…`, false);
    return false;
  }

  // ================================================================ services
  private async service(s: ServiceRow, tasks: Workload[], images: Set<string>, health: Map<string, 'UP' | 'DOWN'>, now: number): Promise<void> {
    const { docker, store, audit } = this.d;
    if (s.deleting) {
      for (const t of tasks) await docker.removeContainer(t.id);
      if (tasks.length === 0) {
        store.deleteService(s.id);
        store.tasks.delete(s.id);
        audit('reconciler', 'DeleteServiceDone', s.id, 'OK', `${s.name}: all copies removed`);
      }
      return;
    }
    const sub = this.d.net.subnetOrNull(s.subnet_id);
    if (!sub || !(sub.state === 'available' || sub.state === 'drifted')) {
      store.setServiceState(s.id, { state: 'scaling', state_detail: `Waiting for subnet ${sub?.name ?? s.subnet_id} to be ready…` });
      return;
    }
    const rev = store.revision(s.id, s.revision);
    const lb = store.lbEligible(s);
    const lbKnown = health.size > 0;
    let replacements = recent(s.replacements, now);
    const views: TaskView[] = [];
    const live: { w: Workload; rev: number; state: TaskState }[] = [];

    for (const t of tasks) {
      const tRev = Number(t.labels['hc.rev'] ?? 0);
      const age = now - t.createdAt;
      if (this.draining.has(t.id)) {
        if (now - this.draining.get(t.id)! >= GUARD.drainMs) { await docker.removeContainer(t.id); this.draining.delete(t.id); continue; }
        views.push(view(t, tRev, 'stopping'));
        continue;
      }
      if (t.state !== 'running' && !(t.state === 'created' && age < 30_000)) {
        await docker.removeContainer(t.id);
        replacements.push(now);
        audit('reconciler', 'ReplaceCopy', s.id, 'OK', `${s.name}: copy ${t.name} had stopped (exit code ${t.exitCode ?? '?'}); starting a new one`);
        continue;
      }
      let state: TaskState = 'running';
      if (lb && t.ip && s.port) {
        const st = health.get(`http://${t.ip}:${s.port}`);
        if (st === 'UP') { state = 'healthy'; this.downSince.delete(t.id); }
        else if (st === 'DOWN') {
          const since = this.downSince.get(t.id) ?? now;
          this.downSince.set(t.id, since);
          state = 'unhealthy';
          if (now - since >= GUARD.unhealthyMs && age >= GUARD.unhealthyMs) {
            await docker.removeContainer(t.id);
            this.downSince.delete(t.id);
            replacements.push(now);
            audit('reconciler', 'ReplaceCopy', s.id, 'OK', `${s.name}: copy ${t.name} failed its health check (${s.health_path}) for 30 s; replaced`);
            continue;
          }
        } else {
          // Not in Traefik's list yet (config just written) or Traefik unreachable: healthy after a grace period.
          state = age >= (lbKnown ? GUARD.startGraceMs : 15_000) ? 'healthy' : 'starting';
        }
      } else {
        state = age >= 3_000 ? 'healthy' : 'starting';
      }
      live.push({ w: t, rev: tRev, state });
      views.push(view(t, tRev, state));
    }

    store.tasks.set(s.id, views.sort((a, b) => a.name.localeCompare(b.name)));
    if (replacements.length >= GUARD.serviceReplacements && s.state !== 'failed') {
      store.setServiceState(s.id, {
        state: 'failed', replacements: JSON.stringify(replacements),
        state_detail: `Copies keep failing (${replacements.length} replacements in 5 minutes). Check a copy's logs, then press Retry.`,
      });
      audit('reconciler', 'ServiceFailed', s.id, 'FAILED', `${s.name}: stopped replacing copies after ${replacements.length} tries in 5 minutes`);
      return;
    }
    store.setServiceState(s.id, { replacements: JSON.stringify(replacements) });
    if (s.state === 'failed') return;

    const cur = live.filter((x) => x.rev === s.revision);
    const old = live.filter((x) => x.rev !== s.revision);
    const healthy = cur.filter((x) => x.state === 'healthy');
    const waiting = cur.filter((x) => x.state !== 'healthy');
    const want = s.desired_count;

    const startCopy = async (): Promise<boolean> => {
      const ok = this.pulled(runImage(rev.image), images, (detail, failed) => store.setServiceState(s.id, failed ? { state: 'failed', state_detail: detail } : { state_detail: detail }));
      if (!ok) return false;
      const env = await this.env(`${s.id}:${s.revision}`, rev.env, (detail) => store.setServiceState(s.id, { state_detail: detail }));
      if (!env) return false;
      const tag = hex();
      await docker.runWorkload({
        name: `hc-${s.id}-r${s.revision}-${tag}`, hostname: `${s.name}-${tag}`, image: runImage(rev.image), env, gpu: !!SIZES[rev.size].gpu,
        cmd: rev.cmd ? (JSON.parse(rev.cmd) as string[]) : null, network: networkOf(s.subnet_id), aliases: [s.name, `${s.name}.home.internal`, ...(this.d.dns?.aliases(s.id) ?? [])],
        extraHosts: this.d.dns?.hosts(sub.vpc_id),
        labels: { 'hc.kind': 'task', 'hc.service': s.id, 'hc.rev': String(s.revision), 'hc.name': s.name, 'hc.subnet': s.subnet_id, 'hc.vpc': sub.vpc_id },
        cpus: SIZES[rev.size].cpus, memBytes: SIZES[rev.size].memBytes,
      });
      return true;
    };
    const drain = (w: Workload) => { this.draining.set(w.id, now); };

    if (waiting.length > 0) {
      // a copy is starting: one step at a time
    } else if (old.length > 0) {
      if (healthy.length + old.length > want) drain(old.sort((a, b) => a.w.createdAt - b.w.createdAt)[0]!.w);
      else if (healthy.length < want) {
        if (store.fitsExtra(rev.size) || old.length === 0) await startCopy();
        else drain(old.sort((a, b) => a.w.createdAt - b.w.createdAt)[0]!.w); // no room to surge: make room first
      }
    } else if (cur.length < want) {
      for (let i = 0; i < Math.min(3, want - cur.length); i++) if (!(await startCopy())) break;
    } else if (cur.length > want) {
      for (const x of [...cur].sort((a, b) => b.w.createdAt - a.w.createdAt).slice(0, cur.length - want)) drain(x.w);
    }

    // status line
    const draining = views.filter((v) => v.state === 'stopping').length;
    const steady = old.length === 0 && draining === 0 && healthy.length === want && cur.length === want;
    const next: ServiceRow['state'] = steady ? 'steady' : s.state === 'deploying' && (old.length > 0 || waiting.length > 0 || draining > 0) ? 'deploying' : 'scaling';
    const detail = steady
      ? `${want} of ${want} cop${want === 1 ? 'y' : 'ies'} healthy · revision ${s.revision}`
      : next === 'deploying'
        ? `Rolling out revision ${s.revision}: ${healthy.length} of ${want} updated…`
        : `${healthy.length} of ${want} cop${want === 1 ? 'y' : 'ies'} healthy…`;
    if (steady && s.state !== 'steady') audit('reconciler', s.state === 'deploying' ? 'DeployComplete' : 'ScaleComplete', s.id, 'OK', `${s.name}: ${detail}`);
    if (next !== s.state || detail !== s.state_detail) store.setServiceState(s.id, { state: next, state_detail: detail });
  }

  // ================================================================ load balancer
  private async syncLb(workloads: Workload[]): Promise<void> {
    const { store, docker, lb } = this.d;
    if (!lb.enabled) { this.lbState = 'off'; return; }
    const svc: LbService[] = [];
    const nets = new Set<string>();
    for (const s of store.serviceRows()) {
      if (s.deleting || !store.lbEligible(s) || s.port === null) continue;
      const servers = workloads
        .filter((w) => w.labels['hc.kind'] === 'task' && w.labels['hc.service'] === s.id && w.state === 'running' && w.ip && !this.draining.has(w.id))
        .map((w) => w.ip!);
      svc.push({ name: s.name, port: s.port, healthPath: s.health_path, servers });
      if (servers.length) nets.add(networkOf(s.subnet_id));
    }
    // Attach hc-lb to the subnets it must reach before Traefik starts health-checking them. Subnets of VPCs with
    // endpoints get it with the endpoint names as DNS aliases (ssm.home.internal, ...).
    const ep = this.d.endpoints?.token ? this.d.endpoints : null;
    const epNets = ep ? ep.networks() : new Set<string>();
    for (const n of epNets) nets.add(n);
    if (this.d.lbContainer) {
      const attached = await docker.networkAliases(this.d.lbContainer);
      if (attached === null) this.lbState = 'missing';
      else {
        this.lbState = 'ok';
        for (const n of nets) {
          const want = epNets.has(n) ? [...ep!.hosts] : [];
          const have = attached[n];
          const aliasOk = have !== undefined && want.every((h) => have.includes(h)) && (want.length > 0 || !ep || !ep.hosts.some((h) => have.includes(h)));
          if (have !== undefined && aliasOk) continue;
          try {
            if (have !== undefined) await docker.disconnectNetwork(n, this.d.lbContainer); // aliases are fixed per connection
            await docker.connectNetwork(n, this.d.lbContainer, want);
          } catch (e) { this.d.log.warn({ err: short(e), n }, 'lb connect'); }
        }
        for (const n of Object.keys(attached)) if (n.startsWith('hc-subnet-') && !nets.has(n)) await docker.disconnectNetwork(n, this.d.lbContainer).catch(() => {});
      }
    }
    if (lb.write(renderLb(svc, ep ? { token: ep.token!, hosts: ep.hosts } : null))) this.d.log.info({ services: svc.length, endpointSubnets: epNets.size }, 'load balancer config written');
  }
}

function view(w: Workload, rev: number, state: TaskState): TaskView {
  return { id: w.id.slice(0, 12), name: w.name, rev, state, ip: w.ip, startedAt: w.createdAt };
}

function short(e: unknown): string {
  return String((e as Error)?.message ?? e).replace(/^docker \w+ \S+: /, '').slice(0, 200);
}
