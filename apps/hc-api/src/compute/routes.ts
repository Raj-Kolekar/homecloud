// /v1/images, /v1/quota, /v1/instances, /v1/services, /v1/dns (Phase 3). Every change is audited and kicks the reconciler.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DnsRecords, applyAliases, type DnsWorld } from './dns.ts';
import { z } from 'zod';
import { IMAGE_CATALOG, SizeName, type AuditEntry, type DnsRecord } from '@homecloud/shared';
import type { Db } from '../db.ts';
import type { Docker } from '../docker.ts';
import { HttpError, type NetStore } from '../net/store.ts';
import type { ComputeStore } from './store.ts';
import type { ComputeReconciler } from './reconciler.ts';

type Audit = (req: FastifyRequest | null, actor: string, action: string, resource: string | null, result: 'OK' | 'FAILED', detail?: string) => void;
export interface ComputeDeps {
  db: Db; store: ComputeStore; net: NetStore; reconciler: ComputeReconciler; docker: Docker; audit: Audit;
  /** Phase 10: DNS records you add, and what they can point at. */
  dns?: { records: DnsRecords; world: () => DnsWorld };
  /** Phase 4: attach volumes at launch (check first, then attach once the instance exists). */
  volumes?: { check: (volumeId: string, path: string) => void; attach: (volumeId: string, instanceId: string, path: string) => void };
  /** Phase 6: refuse env references to parameters/secrets that don't exist (before anything starts). */
  envRefs?: (env: Record<string, string>) => void;
}

const Id = (p: string) => z.string().regex(new RegExp(`^${p}-[0-9a-f]{8}$`), `expected a ${p}- id`);
const Name = z.string().min(1).max(40);
const Image = z.string().min(1).max(200);
const Port = z.number().int().nullable().optional();
const Env = z.record(z.string().max(64), z.string().max(4096)).optional();

export function registerComputeRoutes(app: FastifyInstance, d: ComputeDeps): void {
  const { db, store, net, reconciler, docker, audit, volumes } = d;
  const who = (req: FastifyRequest) => req.user!.username;
  const done = <T>(x: T) => { reconciler.kick(); return x; };

  // ------------------------------------------------------------ images + quota + dns
  app.get('/v1/images', async () => {
    const present = await docker.imageTags().catch(() => new Set<string>());
    const custom = new Set<string>();
    for (const i of store.instanceRows()) custom.add(i.image);
    for (const s of store.serviceRows()) custom.add(store.revision(s.id, s.revision).image);
    const catalog = IMAGE_CATALOG.map((i) => ({ ...i, present: present.has(i.ref), custom: false }));
    const extra = [...custom].filter((r) => !IMAGE_CATALOG.some((i) => i.ref === r))
      .map((ref) => ({ ref, title: ref.split(':')[0]!, description: 'Custom image you launched.', kind: 'custom', port: null, cmd: null, minSize: 't.nano', present: present.has(ref), custom: true }));
    return [...catalog, ...extra];
  });

  app.get('/v1/quota', async () => store.quota());

  app.get('/v1/dns', async (): Promise<DnsRecord[]> => {
    const out: DnsRecord[] = [];
    for (const i of store.instanceRows()) {
      if (i.desired === 'terminated') continue;
      const s = net.subnetOrNull(i.subnet_id);
      out.push({ name: `${i.name}.home.internal`, type: 'A', value: i.ip ?? '(no address yet)', target: i.id, subnet: s?.name ?? null, note: 'answers inside its subnet' });
    }
    for (const r of store.serviceRows()) {
      const s = net.subnetOrNull(r.subnet_id);
      out.push({ name: `${r.name}.home.internal`, type: 'A', value: (store.tasks.get(r.id) ?? []).map((t) => t.ip).filter(Boolean).join(', ') || '(no copies yet)', target: r.id, subnet: s?.name ?? null, note: 'round-robin over the copies, inside its subnet' });
      if (store.lbEligible(r)) out.push({ name: `${r.name}.home.internal`, type: 'LB', value: `load balancer · /svc/${r.name}/`, target: r.id, subnet: s?.name ?? null, note: 'through hc-lb (laptop :8088, phone :8443)' });
    }
    if (d.dns) out.push(...d.dns.records.views(d.dns.world(), (id) => net.vpcRows().find((v) => v.id === id)?.name ?? null));
    return out;
  });

  // Phase 10 (ADR-0012): records you add. Alias/CNAME changes reach running containers at once.
  if (d.dns) {
    const { records, world } = d.dns;
    const refresh = async (resourceId: string | null) => {
      if (!resourceId) return;
      const w = world();
      const res = w.resources.find((x) => x.id === resourceId);
      if (!res) return;
      await applyAliases(docker, resourceId, [res.name, `${res.name}.home.internal`, ...records.aliasesFor(resourceId, w)]).catch(() => 0);
    };
    app.post('/v1/dns/records', async (req) => {
      const b = z.object({ name: z.string().max(80), type: z.enum(['ALIAS', 'CNAME', 'A']), target: z.string().max(200), vpcId: z.string().max(40).nullable().optional() }).parse(req.body);
      const w = world();
      const row = records.create(b, who(req), w);
      await refresh(records.resolve(row.name, w)?.id ?? null);
      audit(req, who(req), 'ChangeResourceRecordSets', `${row.name}.home.internal`, 'OK', `CREATE ${row.type} → ${row.target}`);
      return row;
    });
    app.delete('/v1/dns/records/:id', async (req) => {
      const { id } = z.object({ id: z.string().regex(/^rec-[0-9a-f]{8}$/) }).parse(req.params);
      const w = world();
      const before = records.rows().find((r) => r.id === id);
      const target = before ? records.resolve(before.name, w)?.id ?? null : null;
      const row = records.remove(id, w);
      await refresh(target);
      audit(req, who(req), 'ChangeResourceRecordSets', `${row.name}.home.internal`, 'OK', `DELETE ${row.type}`);
      return { deleted: row.id };
    });
  }

  const events = (id: string) => db.prepare('SELECT * FROM audit_log WHERE resource = ? ORDER BY id DESC LIMIT 50').all(id) as unknown as AuditEntry[];

  // ------------------------------------------------------------ instances
  app.get('/v1/instances', async () => store.instanceRows().map((r) => store.instanceView(r)));
  app.get('/v1/instances/:id', async (req) => {
    const { id } = z.object({ id: Id('i') }).parse(req.params);
    return store.instanceView(store.instanceRow(id));
  });
  app.get('/v1/instances/:id/events', async (req) => events(z.object({ id: Id('i') }).parse(req.params).id));
  app.get('/v1/instances/:id/logs', async (req) => {
    const { id } = z.object({ id: Id('i') }).parse(req.params);
    const { tail } = z.object({ tail: z.coerce.number().int().min(10).max(1000).default(200) }).parse(req.query);
    const r = store.instanceRow(id);
    if (!r.container_id) return { lines: '', note: 'No container yet, so no logs.' };
    try { return { lines: await docker.logs(r.container_id, tail), note: null }; }
    catch { return { lines: '', note: 'Its container is gone; logs restart with the next container.' }; }
  });

  app.post('/v1/instances', async (req) => {
    const b = z.object({
      name: Name, image: Image, size: SizeName, subnetId: Id('subnet'), port: Port,
      volumes: z.array(z.object({ volumeId: Id('vol'), path: z.string().max(120) })).max(4).optional(), env: Env,
    }).parse(req.body);
    if (b.env) d.envRefs?.(b.env);
    for (const v of b.volumes ?? []) volumes?.check(v.volumeId, v.path);
    if (new Set((b.volumes ?? []).map((v) => v.path)).size !== (b.volumes ?? []).length) throw new HttpError(400, 'Volumes: each one needs its own folder.');
    try {
      const r = store.launch(b);
      for (const v of b.volumes ?? []) volumes?.attach(v.volumeId, r.id, v.path);
      audit(req, who(req), 'RunInstance', r.id, 'OK', `${r.name} · ${r.image} · ${r.size}`);
      return done(store.instanceView(r));
    } catch (e) {
      if (e instanceof HttpError && e.statusCode === 409) audit(req, who(req), 'RunInstance', null, 'FAILED', `${b.name}: ${e.message}`);
      throw e;
    }
  });

  const action = (verb: 'start' | 'stop' | 'reboot', desired: 'running' | 'stopped', name: string) =>
    app.post(`/v1/instances/:id/${verb}`, async (req) => {
      const { id } = z.object({ id: Id('i') }).parse(req.params);
      if (verb === 'reboot') {
        const r = store.instanceRow(id);
        if (r.state !== 'running' || !r.container_id) throw new HttpError(409, `${r.name} isn't running, so there is nothing to reboot.`);
        await docker.restart(r.container_id);
        audit(req, who(req), name, id, 'OK', r.name);
        return done(store.instanceView(store.instanceRow(id)));
      }
      const r = store.setDesired(id, desired);
      audit(req, who(req), name, id, 'OK', r.name);
      return done(store.instanceView(r));
    });
  action('start', 'running', 'StartInstance');
  action('stop', 'stopped', 'StopInstance');
  action('reboot', 'running', 'RebootInstance');

  app.delete('/v1/instances/:id', async (req) => {
    const { id } = z.object({ id: Id('i') }).parse(req.params);
    const r = store.setDesired(id, 'terminated');
    audit(req, who(req), 'TerminateInstance', id, 'OK', r.name);
    return done({ ok: true });
  });

  // ------------------------------------------------------------ services
  app.get('/v1/services', async () => store.serviceRows().map((r) => store.serviceView(r)));
  app.get('/v1/services/:id', async (req) => store.serviceView(store.serviceRow(z.object({ id: Id('svc') }).parse(req.params).id)));
  app.get('/v1/services/:id/events', async (req) => events(z.object({ id: Id('svc') }).parse(req.params).id));
  app.get('/v1/services/:id/logs', async (req) => {
    const { id } = z.object({ id: Id('svc') }).parse(req.params);
    const copies = store.tasks.get(id) ?? [];
    const out: string[] = [];
    for (const c of copies.slice(0, 5)) {
      const lines = await docker.logs(c.id, 60).catch(() => '');
      out.push(`==> ${c.name} (revision ${c.rev}) <==\n${lines.trimEnd() || '(no output)'}`);
    }
    return { lines: out.join('\n\n'), note: copies.length ? null : 'No copies running yet.' };
  });

  app.post('/v1/services', async (req) => {
    const b = z.object({
      name: Name, image: Image, size: SizeName, subnetId: Id('subnet'), desiredCount: z.number().int(), healthPath: z.string().max(100).optional(), port: Port, env: Env,
    }).parse(req.body);
    if (b.env) d.envRefs?.(b.env);
    try {
      const r = store.createService(b);
      audit(req, who(req), 'CreateService', r.id, 'OK', `${r.name} · ${b.image} · ${b.size} × ${b.desiredCount}`);
      return done(store.serviceView(r));
    } catch (e) {
      if (e instanceof HttpError && e.statusCode === 409) audit(req, who(req), 'CreateService', null, 'FAILED', `${b.name}: ${e.message}`);
      throw e;
    }
  });
  app.post('/v1/services/:id/scale', async (req) => {
    const { id } = z.object({ id: Id('svc') }).parse(req.params);
    const { desiredCount } = z.object({ desiredCount: z.number().int() }).parse(req.body);
    const before = store.serviceRow(id).desired_count;
    const r = store.scale(id, desiredCount);
    audit(req, who(req), 'ScaleService', id, 'OK', `${r.name}: ${before} → ${desiredCount} copies`);
    return done(store.serviceView(r));
  });
  app.post('/v1/services/:id/deploy', async (req) => {
    const { id } = z.object({ id: Id('svc') }).parse(req.params);
    const b = z.object({ image: Image.optional(), size: SizeName.optional(), env: Env }).parse(req.body);
    if (b.env) d.envRefs?.(b.env);
    const r = store.deploy(id, b);
    const rev = store.revision(id, r.revision);
    audit(req, who(req), 'DeployService', id, 'OK', `${r.name}: revision ${r.revision} · ${rev.image} · ${rev.size}`);
    return done(store.serviceView(r));
  });
  app.post('/v1/services/:id/rollback', async (req) => {
    const { id } = z.object({ id: Id('svc') }).parse(req.params);
    const r = store.rollback(id);
    const rev = store.revision(id, r.revision);
    audit(req, who(req), 'RollbackService', id, 'OK', `${r.name}: revision ${r.revision} · back to ${rev.image} · ${rev.size}`);
    return done(store.serviceView(r));
  });
  app.post('/v1/services/:id/retry', async (req) => {
    const { id } = z.object({ id: Id('svc') }).parse(req.params);
    const r = store.retry(id);
    audit(req, who(req), 'RetryService', id, 'OK', r.name);
    return done(store.serviceView(r));
  });
  app.delete('/v1/services/:id', async (req) => {
    const { id } = z.object({ id: Id('svc') }).parse(req.params);
    const r = store.markServiceDeleting(id);
    audit(req, who(req), 'DeleteService', id, 'OK', r.name);
    return done({ ok: true });
  });
}
