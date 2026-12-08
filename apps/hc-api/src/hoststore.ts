// In-memory state for the host: the latest hc-agent snapshot, a short history for charts, and the queue of
// commands waiting for hc-agent to pick up. Charts beyond 24 h come with VictoriaMetrics in Phase 5.
import { randomUUID } from 'node:crypto';
import type { AgentCommand, CommandResult, HistoryPoint, HostSnapshot } from '@homecloud/shared';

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
    return age !== null && age <= 10;
  }

  historySince(ms: number, now = Date.now()): HistoryPoint[] {
    const from = now - ms;
    return this.history.filter((p) => p.t >= from);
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
