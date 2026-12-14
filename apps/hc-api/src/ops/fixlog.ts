// Ops fix log (owner request 2026-12-14): every failure the 12-hourly health sweep (or the Claude follow-up run) finds,
// what was done about it, and whether it held. One capped JSON list in the settings table (no migration, like custom
// dashboards). The sweep in hc-api and the `ops-*` CLI commands both write it, so every change is one IMMEDIATE transaction.
//
// Recurring-failure rule: a signature seen ESCALATE.count times within ESCALATE.days is escalated to the owner and
// never auto-fixed again (no restart, no code patch) until the owner clears it (`ops-clear`).
import { randomBytes } from 'node:crypto';
import { getSetting, setSetting, type Db } from '../db.ts';

export const ESCALATE = { count: 3, days: 7 } as const;
const KEY = 'opsFixLog';
const CLEARED = 'opsCleared';
const CAP = 300;

export type FixAction = 'none' | 'restart' | 'start-agent' | 'code-fix' | 'config' | 'escalated' | 'report-only';
export type Validation = 'passed' | 'failed' | 'pending' | 'n/a';

export interface FixEntry {
  id: string;
  at: number;
  /** Sweep slot this belongs to ("2026-12-14 00:00"), or "manual". */
  slot: string;
  /** Stable name of the failure, e.g. `unhealthy:hc-logs`, `crashed:hc-kms`, `stale:hc-agent`, `code:hc-api:<what>`. */
  signature: string;
  component: string;
  summary: string;
  by: 'sweep' | 'claude';
  action: FixAction;
  /** What was done (restart, the code change, why nothing was done). */
  fix: string;
  validation: Validation;
  validationDetail: string;
  commit: string | null;
  /** Occurrences of this signature in the window, this one included (set when recorded). */
  count: number;
  escalated: boolean;
}

export const SIGNATURE = /^[a-z][a-z0-9-]{1,30}:[a-zA-Z0-9._:/-]{1,120}$/;

function tx<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export class FixLog {
  private db: Db;
  constructor(db: Db) { this.db = db; }

  all(): FixEntry[] { return getSetting<FixEntry[]>(this.db, KEY, []); }

  /** Newest first. */
  recent(sinceMs: number): FixEntry[] { return this.all().filter((e) => e.at >= sinceMs).sort((a, b) => b.at - a.at); }

  /** When the owner last cleared this signature (an escalation they handled); earlier entries no longer count. */
  private clearedAt(signature: string): number { return getSetting<Record<string, number>>(this.db, CLEARED, {})[signature] ?? 0; }

  /** Occurrences in the window (after the last clear) and whether it is already past the limit. */
  status(signature: string, now = Date.now()): { count: number; escalated: boolean; last: FixEntry | null } {
    const since = Math.max(now - ESCALATE.days * 86_400_000, this.clearedAt(signature));
    const hits = this.all().filter((e) => e.signature === signature && e.at > since).sort((a, b) => b.at - a.at);
    return { count: hits.length, escalated: hits.length >= ESCALATE.count, last: hits[0] ?? null };
  }

  /** A new occurrence. Its count includes itself; reaching ESCALATE.count marks it escalated (the caller then must not fix). */
  record(e: Omit<FixEntry, 'id' | 'count' | 'escalated' | 'at'> & { at?: number }): FixEntry {
    return tx(this.db, () => {
      const at = e.at ?? Date.now();
      const prior = this.status(e.signature, at).count;
      const count = prior + 1;
      const escalated = count >= ESCALATE.count;
      const entry: FixEntry = { ...e, at, id: randomBytes(4).toString('hex'), count, escalated, ...(escalated ? { action: 'escalated' as const } : {}) };
      const list = [...this.all(), entry].sort((a, b) => a.at - b.at).slice(-CAP);
      setSetting(this.db, KEY, list);
      return entry;
    });
  }

  /** Fill in what was done later (the fix, the validation, the commit). An escalated entry stays escalated. */
  update(id: string, patch: Partial<Pick<FixEntry, 'action' | 'fix' | 'validation' | 'validationDetail' | 'commit' | 'summary'>>): FixEntry {
    return tx(this.db, () => {
      const list = this.all();
      const i = list.findIndex((x) => x.id === id);
      if (i < 0) throw new Error(`No fix-log entry ${id}.`);
      const cur = list[i]!;
      const next: FixEntry = { ...cur, ...patch, ...(cur.escalated ? { action: 'escalated' as const } : {}) };
      list[i] = next;
      setSetting(this.db, KEY, list);
      return next;
    });
  }

  /** The owner dealt with an escalated failure: start counting again from now. */
  clear(signature: string, now = Date.now()): void {
    tx(this.db, () => setSetting(this.db, CLEARED, { ...getSetting<Record<string, number>>(this.db, CLEARED, {}), [signature]: now }));
  }
}
