// The stack engine. One idea does all three jobs: apply(template) makes the stack's resources match a template.
//   create   = apply(new);           on failure apply(nothing)  → ROLLBACK_COMPLETE
//   update   = apply(new);           on failure apply(old)      → UPDATE_ROLLBACK_COMPLETE
//   delete   = apply(nothing)        (reverse order)            → gone, or DELETE_FAILED with the reason
// Operations run one at a time in the background; every step is saved, so a restart can't leave a stack "in progress".
import { randomBytes } from 'node:crypto';
import { resourceType, stackBusy, type Change, type StackEventView, type StackStatus, type StackView } from '@homecloud/shared';
import type { Db } from '../db.ts';
import { HttpError } from '../net/store.ts';
import { hasUnknown, order, paramValues, parseTemplate, resolve, type Ctx, type Template } from './template.ts';
import { providers, type Api, type Provider } from './providers.ts';

interface StackRow { id: string; name: string; template: string; parameters: string; status: StackStatus; status_reason: string | null; outputs: string; created_at: number; updated_at: number }
interface ResRow { stack_id: string; logical_id: string; type: string; physical_id: string | null; props: string; attrs: string; status: string; reason: string; seq: number }
type Audit = (actor: string, action: string, resource: string | null, result: 'OK' | 'FAILED', detail?: string) => void;
type Log = { warn: (o: object, m?: string) => void; info: (o: object, m?: string) => void };

class StepFailed extends Error {}

const PAGES: Record<string, (id: string) => string> = {
  'HC::EC2::VPC': (id) => `vpcs/${id}`, 'HC::EC2::Subnet': () => 'subnets', 'HC::EC2::SecurityGroup': () => 'sgs',
  'HC::EC2::Instance': (id) => `instances/${id}`, 'HC::ECS::Service': (id) => `services/${id}`, 'HC::S3::Bucket': () => 'buckets',
  'HC::EBS::Volume': () => 'volumes', 'HC::SSM::Parameter': () => 'parameters', 'HC::SecretsManager::Secret': () => 'secrets',
  'HC::SQS::Queue': () => 'queues', 'HC::SNS::Topic': () => 'topics', 'HC::CloudWatch::Alarm': () => 'alarms', 'HC::AppConfig::Application': () => 'appconfig',
};

/** Top-level property names whose values differ. */
function changedKeys(oldP: Record<string, unknown>, newP: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(oldP), ...Object.keys(newP)]);
  return [...keys].filter((k) => JSON.stringify(oldP[k] ?? null) !== JSON.stringify(newP[k] ?? null) || hasUnknown(newP[k])).sort();
}

export interface EngineOpts { pollMs?: number }

export class StackEngine {
  private db: Db;
  private apiFor: (user: string) => Api;
  private audit: Audit;
  private log: Log;
  private queue: Promise<void> = Promise.resolve();
  private pollMs: number;

  constructor(db: Db, apiFor: (user: string) => Api, audit: Audit, log: Log, opts: EngineOpts = {}) {
    this.db = db; this.apiFor = apiFor; this.audit = audit; this.log = log; this.pollMs = opts.pollMs ?? 1500;
  }

  /** After a restart nothing is really running: say so instead of showing "in progress" forever. */
  recover(): void {
    const next: Partial<Record<StackStatus, StackStatus>> = {
      CREATE_IN_PROGRESS: 'ROLLBACK_FAILED', ROLLBACK_IN_PROGRESS: 'ROLLBACK_FAILED', UPDATE_IN_PROGRESS: 'UPDATE_ROLLBACK_FAILED',
      UPDATE_ROLLBACK_IN_PROGRESS: 'UPDATE_ROLLBACK_FAILED', DELETE_IN_PROGRESS: 'DELETE_FAILED',
    };
    for (const s of this.rows()) {
      const to = next[s.status];
      if (!to) continue;
      this.setStatus(s.id, to, 'hc-api restarted during this operation. Deploy the stack again, or delete it.');
      this.db.prepare("UPDATE stack_resources SET status = REPLACE(status, 'IN_PROGRESS', 'FAILED'), reason = 'interrupted by a restart' WHERE stack_id = ? AND status LIKE '%IN_PROGRESS'").run(s.id);
    }
  }

  // ------------------------------------------------------------ reading
  private rows(): StackRow[] { return this.db.prepare('SELECT * FROM stacks ORDER BY name').all() as unknown as StackRow[]; }
  row(idOrName: string): StackRow {
    const r = this.db.prepare('SELECT * FROM stacks WHERE id = ? OR name = ?').get(idOrName, idOrName) as unknown as StackRow | undefined;
    if (!r) throw new HttpError(404, `Stack ${idOrName} does not exist.`);
    return r;
  }
  private res(stackId: string): ResRow[] { return this.db.prepare('SELECT * FROM stack_resources WHERE stack_id = ? ORDER BY seq').all(stackId) as unknown as ResRow[]; }

  view(r: StackRow): StackView {
    return {
      id: r.id, name: r.name, status: r.status, statusReason: r.status_reason, parameters: JSON.parse(r.parameters), outputs: JSON.parse(r.outputs),
      createdAt: r.created_at, updatedAt: r.updated_at,
      resources: this.res(r.id).map((x) => ({ logicalId: x.logical_id, type: x.type, physicalId: x.physical_id, status: x.status, reason: x.reason, page: x.physical_id ? PAGES[x.type]?.(x.physical_id) ?? null : null })),
    };
  }
  list(): StackView[] { return this.rows().map((r) => this.view(r)); }
  events(stackId: string, limit = 200): StackEventView[] {
    return (this.db.prepare('SELECT * FROM stack_events WHERE stack_id = ? ORDER BY ts DESC, rowid DESC LIMIT ?').all(stackId, limit) as { ts: number; logical_id: string; type: string; status: string; reason: string }[])
      .map((e) => ({ ts: e.ts, logicalId: e.logical_id, type: e.type, status: e.status, reason: e.reason }));
  }
  /** Which stack made a resource (shown on the resource's own page). */
  ownerOf(physicalId: string): string | null {
    return (this.db.prepare('SELECT s.name FROM stack_resources r JOIN stacks s ON s.id = r.stack_id WHERE r.physical_id = ?').get(physicalId) as { name: string } | undefined)?.name ?? null;
  }

  // ------------------------------------------------------------ change sets
  private ctxFor(stackName: string, params: Record<string, string>, rows: ResRow[]): Ctx {
    return { stackName, params, resources: new Map(rows.filter((r) => r.physical_id).map((r) => [r.logical_id, { ref: r.physical_id!, attrs: JSON.parse(r.attrs) as Record<string, string> }])) };
  }

  /** What deploying this template would do, without doing it. */
  changeSet(stackName: string, tpl: Template, given: Record<string, string>): Change[] {
    const existing = this.db.prepare('SELECT id FROM stacks WHERE name = ?').get(stackName) as { id: string } | undefined;
    const rows = existing ? this.res(existing.id) : [];
    const byId = new Map(rows.map((r) => [r.logical_id, r]));
    const ctx = this.ctxFor(stackName, paramValues(tpl, given), rows);
    const out: Change[] = [];
    for (const id of order(tpl)) {
      const r = tpl.Resources[id]!;
      const old = byId.get(id);
      if (!old || !old.physical_id) { out.push({ logicalId: id, type: r.Type, action: 'Add', changed: [], note: '' }); ctx.resources.delete(id); continue; }
      const p = resolve(r.Properties ?? {}, ctx) as Record<string, unknown>;
      if (old.type !== r.Type) { out.push({ logicalId: id, type: r.Type, action: 'Replace', changed: ['Type'], note: `was ${old.type}` }); ctx.resources.delete(id); continue; }
      const changed = changedKeys(JSON.parse(old.props), p);
      if (changed.length === 0) { out.push({ logicalId: id, type: r.Type, action: 'None', changed: [], note: '' }); continue; }
      const inPlace = changed.every((k) => resourceType(r.Type)!.inPlace.includes(k));
      const unknown = changed.some((k) => hasUnknown(p[k]));
      out.push({ logicalId: id, type: r.Type, action: inPlace ? 'Modify' : 'Replace', changed, note: unknown ? 'depends on a resource that is being replaced' : inPlace ? '' : 'deleted and created again (brief downtime)' });
      if (!inPlace) ctx.resources.delete(id);
    }
    for (const r of [...rows].reverse()) if (!(r.logical_id in tpl.Resources)) out.push({ logicalId: r.logical_id, type: r.type, action: 'Remove', changed: [], note: '' });
    return out;
  }

  // ------------------------------------------------------------ operations
  deploy(user: string, name: string, text: string, given: Record<string, string>): { stack: StackView; changes: Change[] } {
    const tpl = parseTemplate(text);
    const changes = this.changeSet(name, tpl, given);
    const existing = this.db.prepare('SELECT * FROM stacks WHERE name = ?').get(name) as unknown as StackRow | undefined;
    const params = paramValues(tpl, given);
    const now = Date.now();
    if (existing) {
      if (stackBusy(existing.status)) throw new HttpError(409, `${name} is busy (${existing.status}). Wait for it to finish.`);
      const sameParams = JSON.stringify(JSON.parse(existing.parameters)) === JSON.stringify(params);
      if (changes.every((c) => c.action === 'None') && sameParams && existing.template === text && !/FAILED|ROLLBACK/.test(existing.status)) throw new HttpError(400, 'Nothing to change: the stack already matches this template.');
      const oldText = existing.template;
      const oldParams = JSON.parse(existing.parameters) as Record<string, string>;
      this.db.prepare("UPDATE stacks SET template = ?, parameters = ?, status = 'UPDATE_IN_PROGRESS', status_reason = NULL, updated_at = ? WHERE id = ?").run(text, JSON.stringify(params), now, existing.id);
      this.event(existing.id, name, 'HC::Stack', 'UPDATE_IN_PROGRESS', `by ${user}`);
      this.enqueue(async () => {
        try {
          await this.apply(existing.id, name, tpl, params, user);
          this.finish(existing.id, name, 'UPDATE_COMPLETE', null, tpl, params, user, 'UpdateStack');
        } catch (e) {
          const why = (e as Error).message;
          this.setStatus(existing.id, 'UPDATE_ROLLBACK_IN_PROGRESS', why);
          this.event(existing.id, name, 'HC::Stack', 'UPDATE_ROLLBACK_IN_PROGRESS', why);
          try {
            const oldTpl = parseTemplate(oldText);
            await this.apply(existing.id, name, oldTpl, oldParams, user);
            this.db.prepare('UPDATE stacks SET template = ?, parameters = ? WHERE id = ?').run(oldText, JSON.stringify(oldParams), existing.id);
            this.finish(existing.id, name, 'UPDATE_ROLLBACK_COMPLETE', `Update failed and was undone: ${why}`, oldTpl, oldParams, user, 'UpdateStack', 'FAILED');
          } catch (e2) {
            this.fail(existing.id, name, 'UPDATE_ROLLBACK_FAILED', `Update failed (${why}) and undoing it failed too: ${(e2 as Error).message}`, user, 'UpdateStack');
          }
        }
      });
      return { stack: this.view(this.row(existing.id)), changes };
    }
    const id = `stack-${randomBytes(4).toString('hex')}`;
    this.db.prepare("INSERT INTO stacks (id, name, template, parameters, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'CREATE_IN_PROGRESS', ?, ?)").run(id, name, text, JSON.stringify(params), now, now);
    this.event(id, name, 'HC::Stack', 'CREATE_IN_PROGRESS', `by ${user}`);
    this.enqueue(async () => {
      try {
        await this.apply(id, name, tpl, params, user);
        this.finish(id, name, 'CREATE_COMPLETE', null, tpl, params, user, 'CreateStack');
      } catch (e) {
        const why = (e as Error).message;
        this.setStatus(id, 'ROLLBACK_IN_PROGRESS', why);
        this.event(id, name, 'HC::Stack', 'ROLLBACK_IN_PROGRESS', why);
        try {
          await this.apply(id, name, null, params, user);
          this.finish(id, name, 'ROLLBACK_COMPLETE', `Create failed and everything it made was removed: ${why}`, null, params, user, 'CreateStack', 'FAILED');
        } catch (e2) {
          this.fail(id, name, 'ROLLBACK_FAILED', `Create failed (${why}) and cleaning up failed too: ${(e2 as Error).message}`, user, 'CreateStack');
        }
      }
    });
    return { stack: this.view(this.row(id)), changes };
  }

  remove(user: string, idOrName: string): StackView {
    const s = this.row(idOrName);
    if (stackBusy(s.status)) throw new HttpError(409, `${s.name} is busy (${s.status}). Wait for it to finish.`);
    this.setStatus(s.id, 'DELETE_IN_PROGRESS', null);
    this.event(s.id, s.name, 'HC::Stack', 'DELETE_IN_PROGRESS', `by ${user}`);
    this.enqueue(async () => {
      try {
        await this.apply(s.id, s.name, null, JSON.parse(s.parameters), user);
        this.db.prepare('DELETE FROM stacks WHERE id = ?').run(s.id);
        this.audit(user, 'DeleteStack', s.id, 'OK', s.name);
      } catch (e) {
        this.fail(s.id, s.name, 'DELETE_FAILED', (e as Error).message, user, 'DeleteStack');
      }
    });
    return this.view(this.row(s.id));
  }

  /** Resolves when the background queue is empty (tests and graceful shutdown). */
  idle(): Promise<void> { return this.queue; }

  private enqueue(job: () => Promise<void>): void {
    this.queue = this.queue.then(job).catch((e) => this.log.warn({ err: String(e) }, 'stack job crashed'));
  }

  // ------------------------------------------------------------ the core
  private async apply(stackId: string, stackName: string, tpl: Template | null, params: Record<string, string>, user: string): Promise<void> {
    const prov = providers(this.apiFor(user));
    const rows = new Map(this.res(stackId).map((r) => [r.logical_id, r]));
    const ctx = this.ctxFor(stackName, params, [...rows.values()]);
    let seq = Math.max(0, ...[...rows.values()].map((r) => r.seq));
    const wanted = tpl ? order(tpl) : [];

    for (const id of wanted) {
      const r = tpl!.Resources[id]!;
      const p = resolve(r.Properties ?? {}, ctx) as Record<string, unknown>;
      if (hasUnknown(p)) throw new StepFailed(`${id}: a value it refers to is not available (check its !Ref / !GetAtt).`);
      const pv = prov[r.Type]!;
      const old = rows.get(id);
      if (old?.physical_id && old.type === r.Type) {
        const changed = changedKeys(JSON.parse(old.props), p);
        if (changed.length === 0 && old.status.endsWith('COMPLETE')) continue;
        if (changed.length > 0 && pv.update && changed.every((k) => resourceType(r.Type)!.inPlace.includes(k))) {
          await this.step(stackId, id, r.Type, 'UPDATE', changed.join(', '), async () => {
            await pv.update!(old.physical_id!, JSON.parse(old.props), p, changed);
            await this.waitReady(stackId, id, pv, old.physical_id!);
            const m = await pv.attrs(old.physical_id!, p);
            this.saveRes(stackId, id, r.Type, m.ref, p, m.attrs, 'UPDATE_COMPLETE', '', old.seq);
            ctx.resources.set(id, m);
          });
          continue;
        }
        if (changed.length > 0 || !old.status.endsWith('COMPLETE')) {
          // Replace: names are unique, so the old one goes first.
          await this.removeOne(stackId, old, prov[old.type]!, 'replaced');
          ctx.resources.delete(id);
        }
      } else if (old) {
        if (old.physical_id) { await this.removeOne(stackId, old, prov[old.type]!, 'type changed'); }
        else this.db.prepare('DELETE FROM stack_resources WHERE stack_id = ? AND logical_id = ?').run(stackId, id);
      }
      seq += 1;
      const mySeq = seq;
      await this.step(stackId, id, r.Type, 'CREATE', '', async () => {
        this.saveRes(stackId, id, r.Type, null, p, {}, 'CREATE_IN_PROGRESS', '', mySeq);
        const physical = await pv.create(p, stackName);
        this.saveRes(stackId, id, r.Type, physical, p, {}, 'CREATE_IN_PROGRESS', '', mySeq);
        await this.waitReady(stackId, id, pv, physical);
        const m = await pv.attrs(physical, p);
        this.saveRes(stackId, id, r.Type, m.ref, p, m.attrs, 'CREATE_COMPLETE', '', mySeq);
        ctx.resources.set(id, m);
      });
    }
    // Anything no longer in the template goes, newest first (dependents were made after what they use).
    for (const old of this.res(stackId).reverse()) {
      if (wanted.includes(old.logical_id)) continue;
      if (!old.physical_id) { this.db.prepare('DELETE FROM stack_resources WHERE stack_id = ? AND logical_id = ?').run(stackId, old.logical_id); continue; }
      await this.removeOne(stackId, old, prov[old.type]!, '');
    }
  }

  private async removeOne(stackId: string, r: ResRow, pv: Provider, why: string): Promise<void> {
    await this.step(stackId, r.logical_id, r.type, 'DELETE', why, async () => {
      this.db.prepare("UPDATE stack_resources SET status = 'DELETE_IN_PROGRESS' WHERE stack_id = ? AND logical_id = ?").run(stackId, r.logical_id);
      await pv.remove(r.physical_id!);
      if (pv.gone) await this.poll(pv.timeoutSec ?? 120, async () => ((await pv.gone!(r.physical_id!)) ? 'ready' : 'wait: removing…'), (d) => this.note(stackId, r.logical_id, d));
      this.db.prepare('DELETE FROM stack_resources WHERE stack_id = ? AND logical_id = ?').run(stackId, r.logical_id);
    });
  }

  /** One resource step with its IN_PROGRESS / COMPLETE / FAILED events. */
  private async step(stackId: string, id: string, type: string, verb: 'CREATE' | 'UPDATE' | 'DELETE', detail: string, fn: () => Promise<void>): Promise<void> {
    this.event(stackId, id, type, `${verb}_IN_PROGRESS`, detail);
    try {
      await fn();
      this.event(stackId, id, type, `${verb}_COMPLETE`, '');
    } catch (e) {
      const why = e instanceof StepFailed ? e.message.replace(/^[^:]+: /, '') : (e as Error).message;
      this.event(stackId, id, type, `${verb}_FAILED`, why);
      this.db.prepare('UPDATE stack_resources SET status = ?, reason = ? WHERE stack_id = ? AND logical_id = ?').run(`${verb}_FAILED`, why.slice(0, 300), stackId, id);
      throw new StepFailed(`${id}: ${why}`);
    }
  }

  private async waitReady(stackId: string, id: string, pv: Provider, physical: string): Promise<void> {
    if (!pv.ready) return;
    await this.poll(pv.timeoutSec ?? 120, () => pv.ready!(physical), (d) => this.note(stackId, id, d));
  }

  private async poll(timeoutSec: number, check: () => Promise<string>, onWait: (detail: string) => void): Promise<void> {
    const until = Date.now() + timeoutSec * 1000;
    let last = '';
    for (;;) {
      const s = await check();
      if (s === 'ready') return;
      if (s.startsWith('fail: ')) throw new Error(s.slice(6));
      const d = s.replace(/^wait: /, '');
      if (d !== last) { onWait(d); last = d; }
      if (Date.now() > until) throw new Error(`still not ready after ${Math.round(timeoutSec / 60) || 1} min (${d})`);
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
  }

  // ------------------------------------------------------------ bookkeeping
  private saveRes(stackId: string, id: string, type: string, physical: string | null, props: unknown, attrs: Record<string, string>, status: string, reason: string, seq: number): void {
    this.db.prepare(`INSERT INTO stack_resources (stack_id, logical_id, type, physical_id, props, attrs, status, reason, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (stack_id, logical_id) DO UPDATE SET type = excluded.type, physical_id = excluded.physical_id, props = excluded.props, attrs = excluded.attrs,
      status = excluded.status, reason = excluded.reason, seq = excluded.seq`).run(stackId, id, type, physical, JSON.stringify(props), JSON.stringify(attrs), status, reason, seq);
  }
  private note(stackId: string, id: string, detail: string): void {
    this.db.prepare('UPDATE stack_resources SET reason = ? WHERE stack_id = ? AND logical_id = ?').run(detail.slice(0, 300), stackId, id);
  }
  private event(stackId: string, logicalId: string, type: string, status: string, reason: string): void {
    this.db.prepare('INSERT INTO stack_events (stack_id, ts, logical_id, type, status, reason) VALUES (?, ?, ?, ?, ?, ?)').run(stackId, Date.now(), logicalId, type, status, reason.slice(0, 500));
  }
  private setStatus(id: string, status: StackStatus, reason: string | null): void {
    this.db.prepare('UPDATE stacks SET status = ?, status_reason = ?, updated_at = ? WHERE id = ?').run(status, reason?.slice(0, 500) ?? null, Date.now(), id);
  }
  private finish(id: string, name: string, status: StackStatus, reason: string | null, tpl: Template | null, params: Record<string, string>, user: string, action: string, result: 'OK' | 'FAILED' = 'OK'): void {
    const ctx = this.ctxFor(name, params, this.res(id));
    const outputs = Object.fromEntries(Object.entries(tpl?.Outputs ?? {}).map(([k, o]) => [k, String(resolve(o.Value, ctx) ?? '')]));
    this.db.prepare('UPDATE stacks SET outputs = ? WHERE id = ?').run(JSON.stringify(outputs), id);
    this.setStatus(id, status, reason);
    this.event(id, name, 'HC::Stack', status, reason ?? '');
    this.audit(user, action, id, result, `${name}: ${status}${reason ? ` — ${reason}` : ''}`);
  }
  private fail(id: string, name: string, status: StackStatus, reason: string, user: string, action: string): void {
    this.setStatus(id, status, reason);
    this.event(id, name, 'HC::Stack', status, reason);
    this.audit(user, action, id, 'FAILED', `${name}: ${reason}`);
  }
}
