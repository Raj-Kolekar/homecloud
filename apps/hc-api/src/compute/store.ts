// Instances and services in the database, the quota math, and the views the Console reads.
// The reconciler (reconciler.ts) turns these rows into containers; routes.ts is the HTTP side.
import { randomBytes } from 'node:crypto';
import {
  catalogImage, checkEnv, checkImageRef, checkName, checkQuota, SIZES,
  type DesiredState, type InstanceState, type InstanceView, type QuotaView, type RevisionView, type ServiceState,
  type ServiceView, type SizeName, type TaskView, type Usage,
} from '@homecloud/shared';
import type { Db } from '../db.ts';
import { HttpError } from '../net/store.ts';

export interface InstanceRow {
  id: string; name: string; image: string; size: SizeName; subnet_id: string; port: number | null; cmd: string | null;
  desired: DesiredState; state: InstanceState; state_detail: string | null; container_id: string | null; ip: string | null;
  restarts: string; restart_count: number; created_at: number; started_at: number | null; terminated_at: number | null;
  env: string;
}
export interface ServiceRow {
  id: string; name: string; subnet_id: string; port: number | null; health_path: string; desired_count: number;
  revision: number; state: ServiceState; state_detail: string | null; replacements: string; deleting: number; created_at: number;
}
export interface RevisionRow { service_id: string; rev: number; image: string; size: SizeName; cmd: string | null; created_at: number; env: string }

interface SubnetLite { id: string; vpc_id: string; name: string; type: string; state: string }

/** What the store needs to know about subnets (kept small so tests can fake it). */
export interface SubnetLookup { subnet(id: string): SubnetLite | null }

export interface LimitsSource { limit(): Usage; threads(): number }

/** Phase 6: GPU workloads share the one card; keep it to a few so its 4 GB of memory isn't overbooked. */
export const MAX_GPU_WORKLOADS = 3;
const parseEnv = (s: string | null | undefined): Record<string, string> => { try { return JSON.parse(s ?? '{}') as Record<string, string>; } catch { return {}; } };

const newId = (p: string) => `${p}-${randomBytes(4).toString('hex')}`;
export const containerOf = (instanceId: string) => `hc-${instanceId}`;
export const TERMINATED_KEEP_MS = 60 * 60_000; // terminated instances stay visible for an hour, like EC2

export class ComputeStore {
  private db: Db;
  private subnets: SubnetLookup;
  private limits: LimitsSource;
  /** Live copy state, filled by the reconciler every few seconds (service id → copies). */
  tasks = new Map<string, TaskView[]>();

  constructor(db: Db, subnets: SubnetLookup, limits: LimitsSource) {
    this.db = db;
    this.subnets = subnets;
    this.limits = limits;
  }

  // ------------------------------------------------------------ quota
  /** Memory/CPU of everything that should be running. `except` leaves one resource out (to re-check it). */
  usage(except?: string): Usage {
    let memBytes = 0;
    let cpus = 0;
    for (const i of this.instanceRows()) {
      if (i.id === except || i.desired !== 'running' || i.state === 'failed') continue;
      memBytes += SIZES[i.size].memBytes;
      cpus += SIZES[i.size].cpus;
    }
    for (const s of this.serviceRows()) {
      if (s.id === except || s.deleting) continue;
      const size = SIZES[this.revision(s.id, s.revision).size];
      memBytes += size.memBytes * s.desired_count;
      cpus += size.cpus * s.desired_count;
    }
    return { memBytes, cpus: +cpus.toFixed(3) };
  }

  quota(): QuotaView {
    const limit = this.limits.limit();
    const used = this.usage();
    return { limit, used, free: checkQuota({ memBytes: 0, cpus: 0 }, used, limit).free, threads: this.limits.threads() };
  }

  /** Throws a 409 with the plain-word reason if `need` doesn't fit next to everything else. */
  ensureFits(need: Usage, except?: string): void {
    const q = checkQuota(need, this.usage(except), this.limits.limit());
    if (!q.ok) throw new HttpError(409, q.error!);
  }

  /** True if one more copy of this size would still fit (used for the rolling-update surge). */
  fitsExtra(size: SizeName): boolean {
    return checkQuota({ memBytes: SIZES[size].memBytes, cpus: SIZES[size].cpus }, this.usage(), this.limits.limit()).ok;
  }

  // ------------------------------------------------------------ shared checks
  /** Phase 10: names your DNS records use (an instance or service with one would take the record over). */
  reservedNames: () => string[] = () => [];
  private checkNewName(name: string, ignore?: string): void {
    const taken = [
      ...this.instanceRows().filter((i) => i.desired !== 'terminated' && i.id !== ignore).map((i) => i.name),
      ...this.serviceRows().filter((s) => s.id !== ignore).map((s) => s.name),
      ...this.reservedNames(),
    ];
    const c = checkName(name, taken);
    if (!c.ok) throw new HttpError(400, `Name: ${c.error}${c.fix ? ` Try "${c.fix}".` : ''}`);
  }

  private checkSubnet(id: string): SubnetLite {
    const s = this.subnets.subnet(id);
    if (!s) throw new HttpError(404, 'That subnet does not exist.');
    if (s.state === 'deleting') throw new HttpError(409, `Subnet ${s.name} is being deleted.`);
    return s;
  }

  private static image(ref: string, port?: number | null): { port: number | null; cmd: string[] | null } {
    const c = checkImageRef(ref);
    if (!c.ok) throw new HttpError(400, `Image: ${c.error}`);
    const cat = catalogImage(ref);
    if (port !== undefined && port !== null && (port < 1 || port > 65535)) throw new HttpError(400, 'Port: ports go from 1 to 65535.');
    return { port: port ?? cat?.port ?? null, cmd: cat?.cmd ?? null };
  }

  // ------------------------------------------------------------ instances
  instanceRows(): InstanceRow[] {
    return this.db.prepare('SELECT * FROM instances WHERE terminated_at IS NULL OR terminated_at > ? ORDER BY created_at').all(Date.now() - TERMINATED_KEEP_MS) as unknown as InstanceRow[];
  }

  instanceRow(id: string): InstanceRow {
    const r = this.db.prepare('SELECT * FROM instances WHERE id = ?').get(id) as unknown as InstanceRow | undefined;
    if (!r) throw new HttpError(404, 'That instance does not exist.');
    return r;
  }

  instanceView(r: InstanceRow): InstanceView {
    const s = this.subnets.subnet(r.subnet_id);
    return {
      id: r.id, name: r.name, image: r.image, size: r.size, subnetId: r.subnet_id, vpcId: s?.vpc_id ?? '',
      desired: r.desired, state: r.state, stateDetail: r.state_detail, ip: r.ip, dnsName: `${r.name}.home.internal`,
      port: r.port, restarts: r.restart_count, createdAt: r.created_at, startedAt: r.started_at,
      env: parseEnv(r.env), gpu: !!SIZES[r.size].gpu,
    };
  }

  /** GPU sizes need a GPU image-capable host and a free slot on the card; GPU images need a GPU size. */
  private checkGpu(image: string, size: SizeName, except?: string): void {
    const cat = catalogImage(image);
    if (cat?.gpu && !SIZES[size].gpu) throw new HttpError(400, `Size: ${cat.title} needs the GPU; pick g.small.`);
    if (!SIZES[size].gpu) return;
    if (!this.gpuReady()) throw new HttpError(409, 'The GPU isn\'t enabled for containers on this host yet. On the laptop, in WSL: cd ~/homecloud/ansible && ansible-playbook site.yml -K --tags gpu');
    const used = this.instanceRows().filter((i) => i.id !== except && i.desired === 'running' && SIZES[i.size].gpu).length
      + this.serviceRows().filter((s) => s.id !== except && !s.deleting && SIZES[this.revision(s.id, s.revision).size].gpu).reduce((a, s) => a + s.desired_count, 0);
    if (used >= MAX_GPU_WORKLOADS) throw new HttpError(409, `The GPU (4 GB) is already shared by ${used} workloads, the most HomeCloud allows. Stop one first.`);
  }
  /** Set by the app from Docker's runtimes (nvidia present). */
  gpuReady: () => boolean = () => false;

  private static env(env: Record<string, string> | undefined): string {
    const e = env ?? {};
    const err = checkEnv(e);
    if (err) throw new HttpError(400, `Environment: ${err}`);
    return JSON.stringify(e);
  }

  launch(b: { name: string; image: string; size: SizeName; subnetId: string; port?: number | null; env?: Record<string, string> }): InstanceRow {
    this.checkNewName(b.name);
    this.checkSubnet(b.subnetId);
    const img = ComputeStore.image(b.image, b.port);
    this.checkGpu(b.image, b.size);
    this.ensureFits({ memBytes: SIZES[b.size].memBytes, cpus: SIZES[b.size].cpus });
    const env = ComputeStore.env(b.env ?? catalogImage(b.image)?.env);
    const id = newId('i');
    this.db.prepare(`INSERT INTO instances (id, name, image, size, subnet_id, port, cmd, desired, state, state_detail, created_at, env)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'running', 'pending', 'Starting…', ?, ?)`)
      .run(id, b.name, b.image, b.size, b.subnetId, img.port, img.cmd ? JSON.stringify(img.cmd) : null, Date.now(), env);
    return this.instanceRow(id);
  }

  setDesired(id: string, desired: DesiredState): InstanceRow {
    const r = this.instanceRow(id);
    if (r.desired === 'terminated') throw new HttpError(409, `${r.name} is terminated.`);
    if (desired === 'running' && !(r.desired === 'running' && r.state !== 'failed')) {
      this.ensureFits({ memBytes: SIZES[r.size].memBytes, cpus: SIZES[r.size].cpus }, id);
      this.checkGpu(r.image, r.size, id);
    }
    // Starting again clears the crash-loop guard: you asked for another try.
    const reset = desired === 'running' ? ", restarts = '[]'" : '';
    const state = desired === 'running' ? 'pending' : desired === 'stopped' ? 'stopping' : 'stopping';
    const detail = desired === 'running' ? 'Starting…' : desired === 'stopped' ? 'Stopping…' : 'Terminating…';
    this.db.prepare(`UPDATE instances SET desired = ?, state = ?, state_detail = ?${reset}${desired === 'terminated' ? ', terminated_at = ?' : ''} WHERE id = ?`)
      .run(...(desired === 'terminated' ? [desired, state, detail, Date.now(), id] : [desired, state, detail, id]));
    return this.instanceRow(id);
  }

  setInstanceState(id: string, f: Partial<Pick<InstanceRow, 'state' | 'state_detail' | 'container_id' | 'ip' | 'started_at' | 'restarts' | 'restart_count'>>): void {
    const keys = Object.keys(f) as (keyof typeof f)[];
    if (keys.length === 0) return;
    this.db.prepare(`UPDATE instances SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => f[k] ?? null), id);
  }

  /** Rows to clean up for good (terminated more than an hour ago). */
  purgeTerminated(): void {
    this.db.prepare('DELETE FROM instances WHERE terminated_at IS NOT NULL AND terminated_at <= ?').run(Date.now() - TERMINATED_KEEP_MS);
  }

  // ------------------------------------------------------------ services
  serviceRows(): ServiceRow[] {
    return this.db.prepare('SELECT * FROM services ORDER BY created_at').all() as unknown as ServiceRow[];
  }

  serviceRow(id: string): ServiceRow {
    const r = this.db.prepare('SELECT * FROM services WHERE id = ?').get(id) as unknown as ServiceRow | undefined;
    if (!r) throw new HttpError(404, 'That service does not exist.');
    return r;
  }

  revision(serviceId: string, rev: number): RevisionRow {
    return this.db.prepare('SELECT * FROM service_revisions WHERE service_id = ? AND rev = ?').get(serviceId, rev) as unknown as RevisionRow;
  }

  revisions(serviceId: string): RevisionRow[] {
    return this.db.prepare('SELECT * FROM service_revisions WHERE service_id = ? ORDER BY rev DESC').all(serviceId) as unknown as RevisionRow[];
  }

  /** Whether the load balancer serves this service: it needs a port and a public subnet. */
  lbEligible(r: ServiceRow): boolean {
    return r.port !== null && this.subnets.subnet(r.subnet_id)?.type === 'public';
  }

  serviceView(r: ServiceRow): ServiceView {
    const s = this.subnets.subnet(r.subnet_id);
    const rev = this.revision(r.id, r.revision);
    return {
      id: r.id, name: r.name, subnetId: r.subnet_id, vpcId: s?.vpc_id ?? '', image: rev.image, size: rev.size, port: r.port,
      healthPath: r.health_path, desiredCount: r.desired_count, revision: r.revision, state: r.state, stateDetail: r.state_detail,
      copies: this.tasks.get(r.id) ?? [],
      revisions: this.revisions(r.id).map((x): RevisionView => ({ rev: x.rev, image: x.image, size: x.size, createdAt: x.created_at })),
      url: this.lbEligible(r) ? `/svc/${r.name}/` : null, dnsName: `${r.name}.home.internal`, createdAt: r.created_at,
      env: parseEnv(rev.env), gpu: !!SIZES[rev.size].gpu,
    };
  }

  createService(b: { name: string; image: string; size: SizeName; subnetId: string; desiredCount: number; healthPath?: string; port?: number | null; env?: Record<string, string> }): ServiceRow {
    this.checkNewName(b.name);
    this.checkSubnet(b.subnetId);
    const img = ComputeStore.image(b.image, b.port);
    this.checkGpu(b.image, b.size);
    const env = ComputeStore.env(b.env ?? catalogImage(b.image)?.env);
    if (b.desiredCount < 1 || b.desiredCount > 10) throw new HttpError(400, 'Copies: choose 1 to 10.');
    const hp = b.healthPath ?? '/';
    if (!/^\/[\w\-./]*$/.test(hp)) throw new HttpError(400, 'Health check path: start with "/", e.g. /health.');
    this.ensureFits({ memBytes: SIZES[b.size].memBytes * b.desiredCount, cpus: SIZES[b.size].cpus * b.desiredCount });
    const id = newId('svc');
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      this.db.prepare(`INSERT INTO services (id, name, subnet_id, port, health_path, desired_count, revision, state, state_detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, 'scaling', 'Starting copies…', ?)`).run(id, b.name, b.subnetId, img.port, hp, b.desiredCount, now);
      this.db.prepare('INSERT INTO service_revisions (service_id, rev, image, size, cmd, created_at, env) VALUES (?, 1, ?, ?, ?, ?, ?)')
        .run(id, b.image, b.size, img.cmd ? JSON.stringify(img.cmd) : null, now, env);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return this.serviceRow(id);
  }

  scale(id: string, count: number): ServiceRow {
    const r = this.serviceRow(id);
    if (r.deleting) throw new HttpError(409, `${r.name} is being deleted.`);
    if (count < 0 || count > 10) throw new HttpError(400, 'Copies: choose 0 to 10.');
    const size = SIZES[this.revision(id, r.revision).size];
    if (count > r.desired_count) this.ensureFits({ memBytes: size.memBytes * count, cpus: size.cpus * count }, id);
    this.db.prepare("UPDATE services SET desired_count = ?, state = 'scaling', state_detail = ?, replacements = '[]' WHERE id = ?")
      .run(count, `Scaling to ${count}…`, id);
    return this.serviceRow(id);
  }

  /** A new revision (new image and/or size); the reconciler rolls it out one copy at a time. */
  deploy(id: string, b: { image?: string; size?: SizeName; env?: Record<string, string> }, note = 'Deploying'): ServiceRow {
    const r = this.serviceRow(id);
    if (r.deleting) throw new HttpError(409, `${r.name} is being deleted.`);
    const cur = this.revision(id, r.revision);
    const image = b.image ?? cur.image;
    const size = b.size ?? cur.size;
    const env = b.env ? ComputeStore.env(b.env) : cur.env;
    if (image === cur.image && size === cur.size && env === cur.env) throw new HttpError(400, 'Nothing to deploy: that is the version already running.');
    const img = ComputeStore.image(image, r.port);
    if (size !== cur.size || image !== cur.image) this.checkGpu(image, size, id);
    const extra = SIZES[size].memBytes - SIZES[cur.size].memBytes;
    if (extra > 0) this.ensureFits({ memBytes: SIZES[size].memBytes * r.desired_count, cpus: SIZES[size].cpus * r.desired_count }, id);
    const rev = r.revision + 1;
    this.db.exec('BEGIN');
    try {
      this.db.prepare('INSERT INTO service_revisions (service_id, rev, image, size, cmd, created_at, env) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, rev, image, size, img.cmd ? JSON.stringify(img.cmd) : null, Date.now(), env);
      this.db.prepare("UPDATE services SET revision = ?, state = 'deploying', state_detail = ?, replacements = '[]' WHERE id = ?")
        .run(rev, `${note} revision ${rev} (${image}, ${size}) one copy at a time…`, id);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return this.serviceRow(id);
  }

  rollback(id: string): ServiceRow {
    const r = this.serviceRow(id);
    const cur = this.revision(id, r.revision);
    const prev = this.revisions(id).find((x) => x.rev < r.revision && (x.image !== cur.image || x.size !== cur.size || x.env !== cur.env));
    if (!prev) throw new HttpError(409, 'There is no earlier version to roll back to.');
    return this.deploy(id, { image: prev.image, size: prev.size, env: parseEnv(prev.env) }, `Rolling back to revision ${prev.rev}:`);
  }

  retry(id: string): ServiceRow {
    this.serviceRow(id);
    this.db.prepare("UPDATE services SET state = 'scaling', state_detail = 'Trying again…', replacements = '[]' WHERE id = ?").run(id);
    return this.serviceRow(id);
  }

  markServiceDeleting(id: string): ServiceRow {
    const r = this.serviceRow(id);
    this.db.prepare("UPDATE services SET deleting = 1, desired_count = 0, state = 'deleting', state_detail = 'Removing copies…' WHERE id = ?").run(id);
    return { ...r, deleting: 1 };
  }

  setServiceState(id: string, f: Partial<Pick<ServiceRow, 'state' | 'state_detail' | 'replacements'>>): void {
    const keys = Object.keys(f) as (keyof typeof f)[];
    if (keys.length === 0) return;
    this.db.prepare(`UPDATE services SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => f[k] ?? null), id);
  }

  deleteService(id: string): void {
    this.db.prepare('DELETE FROM services WHERE id = ?').run(id);
  }

  // ------------------------------------------------------------ used by the network side
  /** Plain-word reason a subnet can't be deleted yet, or null. */
  subnetInUse(subnetId: string): string | null {
    const inst = this.instanceRows().filter((i) => i.subnet_id === subnetId && i.desired !== 'terminated').map((i) => i.name);
    const svc = this.serviceRows().filter((s) => s.subnet_id === subnetId).map((s) => s.name);
    const all = [...inst.map((n) => `instance ${n}`), ...svc.map((n) => `service ${n}`)];
    return all.length ? `It still has ${all.join(', ')}. Terminate or delete ${all.length > 1 ? 'them' : 'it'} first.` : null;
  }
}
