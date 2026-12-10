// Alarms (our CloudWatch alarms). hc-api evaluates them itself every 30 s instead of running vmalert + Alertmanager:
// MetricsQL instant query → compare with the threshold → must hold "for N minutes" → OK / PENDING / ALARM / NO DATA.
// Every change of state is stored (history), audited, and ALARM / back-to-OK is pushed to the phone via ntfy.
import { randomBytes } from 'node:crypto';
import {
  ALARM_PRESETS, alarmQuery, compare, type AlarmHistoryItem, type AlarmKind, type AlarmState, type AlarmView, type Comparison,
} from '@homecloud/shared';
import type { Db } from '../db.ts';
import { HttpError } from '../net/store.ts';

export interface AlarmRow {
  id: string; name: string; kind: AlarmKind; target: string | null; query: string; comparison: Comparison; threshold: number;
  for_minutes: number; enabled: number; state: AlarmState; state_since: number; breach_since: number | null;
  last_value: number | null; last_eval_at: number | null; created_at: number; topic_id: string | null;
}

export interface Notifier { (a: AlarmRow, to: AlarmState, value: number | null): Promise<void> }
type Audit = (actor: string, action: string, resource: string | null, result: 'OK' | 'FAILED', detail?: string) => void;
type Log = { warn: (o: object, m?: string) => void; info: (o: object, m?: string) => void };

export class AlarmStore {
  private db: Db;
  constructor(db: Db) { this.db = db; }

  rows(): AlarmRow[] { return this.db.prepare('SELECT * FROM alarms ORDER BY created_at').all() as unknown as AlarmRow[]; }

  row(id: string): AlarmRow {
    const r = this.db.prepare('SELECT * FROM alarms WHERE id = ?').get(id) as unknown as AlarmRow | undefined;
    if (!r) throw new HttpError(404, 'That alarm does not exist.');
    return r;
  }

  view(r: AlarmRow, targetName: string | null): AlarmView {
    return {
      id: r.id, name: r.name, kind: r.kind, target: r.target, targetName, query: r.query, comparison: r.comparison, threshold: r.threshold,
      forMinutes: r.for_minutes, enabled: !!r.enabled, state: r.state, stateSince: r.state_since, lastValue: r.last_value,
      lastEvalAt: r.last_eval_at, createdAt: r.created_at, topicId: r.topic_id,
    };
  }

  create(b: { name: string; kind: AlarmKind; target: string | null; query?: string; comparison: Comparison; threshold: number; forMinutes: number; topicId?: string | null }): AlarmRow {
    const preset = ALARM_PRESETS.find((p) => p.kind === b.kind);
    if (!preset) throw new HttpError(400, 'Unknown alarm type.');
    if (!b.name.trim() || b.name.length > 60) throw new HttpError(400, 'Name: 1–60 characters.');
    if (preset.needs && !b.target) throw new HttpError(400, `Pick the ${preset.needs} this alarm watches.`);
    if (b.kind === 'custom' && !b.query?.trim()) throw new HttpError(400, 'Query: enter a MetricsQL query, e.g. max(hc_host_cpu_percent).');
    if (!(b.forMinutes >= 0 && b.forMinutes <= 120)) throw new HttpError(400, 'For: 0 to 120 minutes.');
    const query = alarmQuery(b.kind, b.target, b.query?.trim());
    const id = `alarm-${randomBytes(4).toString('hex')}`;
    const now = Date.now();
    this.db.prepare(`INSERT INTO alarms (id, name, kind, target, query, comparison, threshold, for_minutes, state, state_since, created_at, topic_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'NO DATA', ?, ?, ?)`).run(id, b.name.trim(), b.kind, b.target, query, b.comparison, b.threshold, Math.round(b.forMinutes), now, now, b.topicId ?? null);
    return this.row(id);
  }

  update(id: string, b: { enabled?: boolean; threshold?: number; forMinutes?: number; comparison?: Comparison; topicId?: string | null }): AlarmRow {
    const r = this.row(id);
    this.db.prepare('UPDATE alarms SET enabled = ?, threshold = ?, for_minutes = ?, comparison = ?, topic_id = ?, breach_since = NULL WHERE id = ?')
      .run(b.enabled === undefined ? r.enabled : b.enabled ? 1 : 0, b.threshold ?? r.threshold, b.forMinutes ?? r.for_minutes, b.comparison ?? r.comparison, b.topicId === undefined ? r.topic_id : b.topicId, id);
    return this.row(id);
  }

  remove(id: string): AlarmRow { const r = this.row(id); this.db.prepare('DELETE FROM alarms WHERE id = ?').run(id); return r; }

  history(id: string): AlarmHistoryItem[] {
    return (this.db.prepare('SELECT * FROM alarm_history WHERE alarm_id = ? ORDER BY ts DESC, rowid DESC LIMIT 50').all(id) as unknown as
      { ts: number; from_state: AlarmState; to_state: AlarmState; value: number | null; note: string }[])
      .map((h) => ({ ts: h.ts, from: h.from_state, to: h.to_state, value: h.value, note: h.note }));
  }

  setEval(id: string, f: { state?: AlarmState; state_since?: number; breach_since?: number | null; last_value: number | null; last_eval_at: number }): void {
    const keys = Object.keys(f) as (keyof typeof f)[];
    this.db.prepare(`UPDATE alarms SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => f[k] ?? null), id);
  }

  addHistory(id: string, from: AlarmState, to: AlarmState, value: number | null, note: string): void {
    this.db.prepare('INSERT INTO alarm_history (alarm_id, ts, from_state, to_state, value, note) VALUES (?, ?, ?, ?, ?, ?)').run(id, Date.now(), from, to, value, note);
  }
}

/** One evaluation step for one alarm: the new state and whether to notify (pure, so it is easy to test). */
export function step(r: Pick<AlarmRow, 'state' | 'breach_since' | 'comparison' | 'threshold' | 'for_minutes'>, value: number | null, now: number):
  { state: AlarmState; breachSince: number | null; notify: boolean } {
  if (value === null) return { state: 'NO DATA', breachSince: null, notify: false };
  if (compare(value, r.comparison, r.threshold)) {
    const since = r.breach_since ?? now;
    if (now - since >= r.for_minutes * 60_000) return { state: 'ALARM', breachSince: since, notify: r.state !== 'ALARM' };
    return { state: r.state === 'ALARM' ? 'ALARM' : 'PENDING', breachSince: since, notify: false };
  }
  return { state: 'OK', breachSince: null, notify: r.state === 'ALARM' };
}

export class AlarmEvaluator {
  private store: AlarmStore;
  private value: (q: string) => Promise<number | null>;
  private notify: Notifier;
  private audit: Audit;
  private log: Log;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private lastErr = '';
  lastRunAt = 0;

  constructor(store: AlarmStore, value: (q: string) => Promise<number | null>, notify: Notifier, audit: Audit, log: Log) {
    this.store = store;
    this.value = value;
    this.notify = notify;
    this.audit = audit;
    this.log = log;
  }

  start(ms = 30_000): void { this.timer = setInterval(() => void this.run(), ms); void this.run(); }
  stop(): void { if (this.timer) clearInterval(this.timer); }

  async run(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const r of this.store.rows()) {
        if (!r.enabled) continue;
        const now = Date.now();
        let v: number | null;
        try { v = await this.value(r.query); } catch (e) {
          const m = String((e as Error).message);
          if (m !== this.lastErr) this.log.warn({ err: m }, 'alarm query failed'); // once per distinct error
          this.lastErr = m;
          continue; // metrics store down: keep the last state rather than flapping to NO DATA
        }
        const s = step(r, v, now);
        if (s.state !== r.state) {
          const note = s.state === 'ALARM' ? `value ${fmt(v)} ${r.comparison} ${r.threshold} for ${r.for_minutes} min`
            : s.state === 'OK' ? `back to normal (value ${fmt(v)})` : s.state === 'NO DATA' ? 'no data (resource stopped or missing?)' : `value ${fmt(v)} ${r.comparison} ${r.threshold}, waiting ${r.for_minutes} min`;
          this.store.addHistory(r.id, r.state, s.state, v, note);
          if (s.state === 'ALARM' || (s.state === 'OK' && r.state === 'ALARM')) this.audit('alarms', s.state === 'ALARM' ? 'AlarmFired' : 'AlarmResolved', r.id, s.state === 'ALARM' ? 'FAILED' : 'OK', `${r.name}: ${note}`);
          this.store.setEval(r.id, { state: s.state, state_since: now, breach_since: s.breachSince, last_value: v, last_eval_at: now });
        } else {
          this.store.setEval(r.id, { breach_since: s.breachSince, last_value: v, last_eval_at: now });
        }
        if (s.notify) await this.notify(r, s.state, v).catch((e) => this.log.warn({ err: String(e) }, 'push failed'));
      }
      this.lastRunAt = Date.now();
    } finally { this.busy = false; }
  }
}

const fmt = (v: number | null) => (v === null ? '—' : Math.abs(v) >= 100 || Number.isInteger(v) ? String(Math.round(v * 100) / 100) : v.toFixed(3));
