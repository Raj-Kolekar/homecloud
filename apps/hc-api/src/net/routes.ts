// /v1/vpcs, /v1/subnets, /v1/security-groups, /v1/reachability, /v1/network/firewall and /v1/netd/*.
// The auth guard in app.ts already ran: Console routes need a full session, /v1/netd/* needs the agent token.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { nextFreeSubnet, SgProtocol, SubnetType, type NetdStatus } from '@homecloud/shared';
import type { Docker } from '../docker.ts';
import { HttpError, type NetStore } from './store.ts';
import type { NetReconciler } from './reconciler.ts';
import { renderRuleset } from './rules.ts';
import { checkReachability } from './reachability.ts';

type Audit = (req: FastifyRequest | null, actor: string, action: string, resource: string | null, result: 'OK' | 'FAILED' | 'DENIED', detail?: string) => void;

export interface NetDeps {
  store: NetStore; reconciler: NetReconciler; docker: Docker; audit: Audit;
  /** Plain-word reason a subnet still holds instances/services, or null. */
  subnetInUse?: (subnetId: string) => string | null;
}

const Name = z.string().min(1).max(40);
const OneLine = z.string().max(200).regex(/^[^\x00-\x1f\x7f]*$/, 'Use one line of text (no line breaks or control characters).');
const Id = (p: string) => z.string().regex(new RegExp(`^${p}-[0-9a-f]{8}$`), `expected a ${p}- id`);

export function netRuleset(store: NetStore) {
  return renderRuleset({ vpcs: store.vpcRows(), subnets: store.subnetRows(), rules: store.ruleRows(), attachments: store.attachments() });
}

export function registerNetRoutes(app: FastifyInstance, { store, reconciler, docker, audit, subnetInUse }: NetDeps): { netdStatus: () => NetdStatus | null } {
  let netd: NetdStatus | null = null;
  const who = (req: FastifyRequest) => req.user!.username;

  // ------------------------------------------------------------ VPCs
  app.get('/v1/vpcs', async () => store.vpcRows().map((r) => store.vpcView(r)));

  app.post('/v1/vpcs', async (req) => {
    const b = z.object({ name: Name, cidr: z.string().max(40), tags: z.record(z.string(), z.string()).optional() }).parse(req.body);
    try {
      const row = store.createVpc(b.name, b.cidr, b.tags);
      audit(req, who(req), 'CreateVpc', row.id, 'OK', `${row.name} ${row.cidr}`);
      return store.vpcView(row);
    } catch (e) {
      audit(req, who(req), 'CreateVpc', null, 'FAILED', `${b.name} ${b.cidr}: ${(e as Error).message}`);
      throw e;
    }
  });

  app.get('/v1/vpcs/:id', async (req) => {
    const { id } = z.object({ id: Id('vpc') }).parse(req.params);
    const vpc = store.vpcRow(id);
    return {
      vpc: store.vpcView(vpc),
      subnets: store.subnetRows(id).map((s) => store.subnetView(s)),
      securityGroups: store.sgRows(id).map((g) => store.sgView(g)),
    };
  });

  app.get('/v1/vpcs/:id/next-subnet', async (req) => {
    const { id } = z.object({ id: Id('vpc') }).parse(req.params);
    const { prefix } = z.object({ prefix: z.coerce.number().int().min(16).max(28).default(24) }).parse(req.query);
    const vpc = store.vpcRow(id);
    return { cidr: nextFreeSubnet(vpc.cidr, store.subnetRows(id).map((s) => s.cidr), prefix) };
  });

  app.delete('/v1/vpcs/:id', async (req) => {
    const { id } = z.object({ id: Id('vpc') }).parse(req.params);
    const row = store.deleteVpc(id);
    audit(req, who(req), 'DeleteVpc', id, 'OK', row.name);
    return { ok: true };
  });

  // ------------------------------------------------------------ subnets
  app.get('/v1/subnets', async () => store.subnetRows().map((s) => store.subnetView(s)));

  app.post('/v1/subnets', async (req) => {
    const b = z.object({ vpcId: Id('vpc'), name: Name, cidr: z.string().max(40), type: SubnetType }).parse(req.body);
    try {
      const row = store.createSubnet(b.vpcId, b.name, b.cidr, b.type);
      audit(req, who(req), 'CreateSubnet', row.id, 'OK', `${row.name} ${row.cidr} (${row.type})`);
      reconciler.kick();
      return store.subnetView(row);
    } catch (e) {
      audit(req, who(req), 'CreateSubnet', null, 'FAILED', `${b.name} ${b.cidr}: ${(e as Error).message}`);
      throw e;
    }
  });

  app.delete('/v1/subnets/:id', async (req) => {
    const { id } = z.object({ id: Id('subnet') }).parse(req.params);
    const row = store.subnetRow(id);
    const busy = subnetInUse?.(id);
    if (busy) throw new HttpError(409, `Can't delete subnet ${row.name} yet. ${busy}`);
    store.setSubnetState(id, 'deleting', 'Removing its Docker network…');
    audit(req, who(req), 'DeleteSubnet', id, 'OK', row.name);
    reconciler.kick();
    return { ok: true };
  });

  app.post('/v1/subnets/:id/repair', async (req) => {
    const { id } = z.object({ id: Id('subnet') }).parse(req.params);
    store.subnetRow(id);
    reconciler.kick();
    return { ok: true };
  });

  // ------------------------------------------------------------ security groups
  app.get('/v1/security-groups', async () => store.sgRows().map((g) => store.sgView(g)));
  app.post('/v1/security-groups', async (req) => {
    const b = z.object({ vpcId: Id('vpc'), name: Name, description: OneLine.default('') }).parse(req.body);
    const row = store.createSg(b.vpcId, b.name, b.description);
    audit(req, who(req), 'CreateSecurityGroup', row.id, 'OK', row.name);
    return store.sgView(row);
  });

  app.delete('/v1/security-groups/:id', async (req) => {
    const { id } = z.object({ id: Id('sg') }).parse(req.params);
    const row = store.deleteSg(id);
    audit(req, who(req), 'DeleteSecurityGroup', id, 'OK', row.name);
    return { ok: true };
  });

  app.post('/v1/security-groups/:id/rules', async (req) => {
    const { id } = z.object({ id: Id('sg') }).parse(req.params);
    const b = z.object({
      protocol: SgProtocol,
      portFrom: z.number().int().nullable().optional(),
      portTo: z.number().int().nullable().optional(),
      source: z.string().min(1).max(40),
      description: OneLine.optional(),
    }).parse(req.body);
    const rule = store.addRule(id, b);
    audit(req, who(req), 'AuthorizeIngress', id, 'OK', `${rule.protocol} ${rule.port_from ?? ''}${rule.port_to && rule.port_to !== rule.port_from ? '-' + rule.port_to : ''} from ${rule.source}`);
    return store.sgView(store.sgRow(id));
  });

  app.delete('/v1/security-groups/:id/rules/:ruleId', async (req) => {
    const { id, ruleId } = z.object({ id: Id('sg'), ruleId: Id('sgr') }).parse(req.params);
    store.removeRule(id, ruleId);
    audit(req, who(req), 'RevokeIngress', id, 'OK', ruleId);
    return store.sgView(store.sgRow(id));
  });

  app.post('/v1/security-groups/:id/attach', async (req) => {
    const { id } = z.object({ id: Id('sg') }).parse(req.params);
    const { subnetId } = z.object({ subnetId: Id('subnet') }).parse(req.body);
    store.attach(id, subnetId);
    audit(req, who(req), 'AttachSecurityGroup', id, 'OK', subnetId);
    return store.sgView(store.sgRow(id));
  });

  app.post('/v1/security-groups/:id/detach', async (req) => {
    const { id } = z.object({ id: Id('sg') }).parse(req.params);
    const { subnetId } = z.object({ subnetId: Id('subnet') }).parse(req.body);
    store.detach(id, subnetId);
    audit(req, who(req), 'DetachSecurityGroup', id, 'OK', subnetId);
    return store.sgView(store.sgRow(id));
  });

  // ------------------------------------------------------------ firewall status + reachability
  app.get('/v1/network/firewall', async () => {
    const rs = netRuleset(store);
    return { desiredHash: rs.hash, applied: netd, inSync: !!netd && netd.ok && netd.hash === rs.hash, filter: rs.filter, nat: rs.nat };
  });

  /** hc-netd applies a change in well under a second; give it up to 8 s to confirm. No hc-netd: don't wait. */
  async function firewallReady(): Promise<'ok' | 'waited' | 'late'> {
    const synced = () => !!netd && netd.ok && netd.hash === netRuleset(store).hash;
    if (!netd || Date.now() - netd.at > 60_000 || synced()) return 'ok';
    for (const end = Date.now() + 8000; Date.now() < end;) {
      await new Promise((r) => setTimeout(r, 250));
      if (synced()) return 'waited';
    }
    return 'late';
  }

  let reachQueue: Promise<unknown> = Promise.resolve();
  let reachWaiting = 0;
  app.post('/v1/reachability', async (req) => {
    const b = z.object({ fromSubnetId: Id('subnet'), to: z.union([z.literal('internet'), Id('subnet')]), port: z.number().int().min(1).max(65535).nullable().optional() }).parse(req.body);
    // One check at a time (each starts real containers); a few may wait in line, more are refused politely.
    if (reachWaiting >= 3) throw new HttpError(429, 'Three reachability checks are already waiting. Try again in a few seconds.');
    reachWaiting++;
    const run = reachQueue.then(() => checkReachability(docker, store, b.fromSubnetId, b.to, b.port ?? null, {
      firewallReady, onError: (err) => req.log.warn({ err, from: b.fromSubnetId, to: b.to }, 'reachability check failed'),
    }));
    reachQueue = run.then(() => undefined, () => undefined);
    let r: Awaited<typeof run>;
    try { r = await run; } finally { reachWaiting--; }
    audit(req, who(req), 'CheckReachability', b.fromSubnetId, r.ok ? 'OK' : 'FAILED', `${r.from} → ${r.to}${r.port ? ':' + r.port : ''}: ${r.reachable ? 'reachable' : r.ok ? 'blocked' : `could not check (${r.reason})`}`);
    return r;
  });

  // ------------------------------------------------------------ hc-netd (bearer token, see app.ts)
  // Event-driven: hc-netd says which rules it runs (`have`) and the answer waits until they differ, or `wait` seconds
  // (then 204). Without `have` it answers at once: first start, after a failed apply, or an older hc-netd.
  const open = new Set<() => void>();
  app.addHook('preClose', async () => { for (const end of [...open]) end(); }); // a restart doesn't wait for them
  const ruleChange = (have: string, ms: number, gone: (fn: () => void) => void) => new Promise<void>((resolve) => {
    let soon: NodeJS.Timeout | null = null;
    const end = () => { open.delete(end); off(); clearTimeout(timer); if (soon) clearTimeout(soon); resolve(); };
    // A stack makes many changes in a row: answer once they pause for a moment (or 50 ms after the first).
    const off = store.onChange(() => { soon ??= setTimeout(() => { soon = null; if (netRuleset(store).hash !== have) end(); }, 50); });
    const timer = setTimeout(end, ms);
    open.add(end);
    gone(end);
  });
  app.get('/v1/netd/ruleset', { logLevel: 'warn' }, async (req, reply) => {
    const { have, wait } = z.object({ have: z.string().regex(/^[0-9a-f]{1,64}$/).optional(), wait: z.coerce.number().int().min(0).max(30).default(0) }).parse(req.query);
    if (have) {
      // Asking is also its sign of life (it only sends `have` when its last apply worked).
      netd = { hash: have, ok: true, message: netd?.ok && netd.hash === have ? netd.message : 'in sync', at: Date.now() };
      const alive = () => { if (netd?.ok && netd.hash === have) netd.at = Date.now(); }; // not if it reported a problem meanwhile
      if (wait > 0 && netRuleset(store).hash === have) { await ruleChange(have, wait * 1000, (fn) => reply.raw.on('close', fn)); if (!reply.raw.destroyed) alive(); }
    }
    const rs = netRuleset(store);
    return rs.hash === have ? reply.code(204).send() : rs;
  });

  app.post('/v1/netd/status', { logLevel: 'warn' }, async (req) => {
    const b = z.object({ hash: z.string().nullable(), ok: z.boolean(), message: z.string().max(500) }).parse(req.body);
    const changed = !netd || netd.hash !== b.hash || netd.ok !== b.ok;
    netd = { ...b, at: Date.now() };
    if (changed) audit(null, 'hc-netd', 'ApplyFirewall', b.hash, b.ok ? 'OK' : 'FAILED', b.message);
    return { ok: true };
  });

  return { netdStatus: () => netd };
}
