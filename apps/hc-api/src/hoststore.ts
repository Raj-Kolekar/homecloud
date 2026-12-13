// In-memory state for the host: the latest hc-agent snapshot, a short history for charts, and the queue of
// commands waiting for hc-agent to pick up. Charts beyond 24 h come with VictoriaMetrics in Phase 5.
import { randomUUID } from 'node:crypto';
import { AGENT_CADENCE, type AgentCommand, type CommandResult, type HistoryPoint, type HostSnapshot } from '@homecloud/shared';

type NewCommand = AgentCommand extends infer C ? (C extends { id: string } ? Omit<C, 'id'> : never) : never;

const BUCKET_MS = 10_000; // one history point per 10 s
const MAX_POINTS = (24 * 3600 * 1000) / BUCKET_MS; // 24 h

export class HostStore {
  latest: HostSnapshot | null = null;
  receivedAt = 0;
  private history: HistoryPoint[] = [];
  private bucket: { t: number; cpu: number[]; ram: number[] } | null = null;
  private listeners = new Set<(s: HostSnapshot) => void>();

  private pending: AgentCommand[] = [];
  private waiters: ((c: AgentCommand | null) => void)[] = [];
  private results = new Map<string, (r: CommandResult) => void>();

  // ------------------------------------------------------------ snapshots
  ingest(s: HostSnapshot, now = Date.now()): void {
    this.latest = s;
    this.receivedAt = now;
    const t = Math.floor(now / BUCKET_MS) * BUCKET_MS;
    if (this.bucket && this.bucket.t !== t) this.flush();
    this.bucket ??= { t, cpu: [], ram: [] };
    this.bucket.cpu.push(s.cpu.total);
    this.bucket.ram.push(s.memory.usedBytes);
    for (const l of this.listeners) l(s);
  }

  private flush(): void {
    const b = this.bucket;
    if (!b || b.cpu.length === 0) return;
    const avg = (xs: number[]) => xs.reduce((a, x) => a + x, 0) / xs.length;
    this.history.push({ t: b.t, cpu: Math.round(avg(b.cpu) * 10) / 10, ramUsed: Math.round(avg(b.ram)) });
    if (this.history.length > MAX_POINTS) this.history.splice(0, this.history.length - MAX_POINTS);
    this.bucket = null;
  }

  ageSec(now = Date.now()): number | null {
    return this.latest ? Math.round((now - this.receivedAt) / 1000) : null;
  }

  agentConnected(now = Date.now()): boolean {
    const age = this.ageSec(now);
    return age !== null && age <= AGENT_CADENCE.staleSec;
  }

  // ------------------------------------------------------------ push cadence
  private viewedAt = 0;
  /** Someone read the host view (Console page, help chat tool...): keep the fast cadence for a minute. */
  viewed(now = Date.now()): void { this.viewedAt = now; }
  /** A Console tab has the live stream open, or someone read the host view in the last minute. */
  watching(now = Date.now()): boolean { return this.listeners.size > 0 || now - this.viewedAt < 60_000; }
  /** The interval hc-agent should use until its next push. */
  nextPushMs(now = Date.now()): number { return this.watching(now) ? AGENT_CADENCE.watchingMs : AGENT_CADENCE.idleMs; }

  /** Points since `ms` ago, averaged into at most `max` points (24 h = 8,640 raw points, ~430 KB, is too much to poll). */
  historySince(ms: number, now = Date.now(), max = 360): HistoryPoint[] {
    const from = now - ms;
    const raw = this.history.filter((p) => p.t >= from);
    if (raw.length <= max) return raw;
    const step = Math.ceil(raw.length / max);
    const out: HistoryPoint[] = [];
    for (let i = 0; i < raw.length; i += step) {
      const g = raw.slice(i, i + step);
      out.push({ t: g[0]!.t, cpu: Math.round((g.reduce((a, p) => a + p.cpu, 0) / g.length) * 10) / 10, ramUsed: Math.round(g.reduce((a, p) => a + p.ramUsed, 0) / g.length) });
    }
    return out;
  }

  subscribe(fn: (s: HostSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // ------------------------------------------------------------ commands
  /** Queues a command and resolves with hc-agent's result (or a timeout message). */
  send(cmd: NewCommand, timeoutMs = 20_000): Promise<CommandResult> {
    const full = { ...cmd, id: randomUUID() } as AgentCommand;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.results.delete(full.id);
        this.pending = this.pending.filter((c) => c.id !== full.id);
        resolve({ ok: false, message: 'hc-agent did not answer in time (is it running on Windows?)' });
      }, timeoutMs);
      this.results.set(full.id, (r) => { clearTimeout(timer); resolve(r); });
      const w = this.waiters.shift();
      if (w) w(full);
      else this.pending.push(full);
    });
  }

  /** Long-poll used by hc-agent: resolves with the next command, or null after waitMs. */
  next(waitMs: number): Promise<AgentCommand | null> {
    const c = this.pending.shift();
    if (c) return Promise.resolve(c);
    return new Promise((resolve) => {
      const done = (x: AgentCommand | null) => { clearTimeout(timer); resolve(x); };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== done);
        resolve(null);
      }, waitMs);
      this.waiters.push(done);
    });
  }

  complete(id: string, r: CommandResult): boolean {
    const fn = this.results.get(id);
    if (!fn) return false;
    this.results.delete(id);
    fn(r);
    return true;
  }
}
