// Small HTTP clients for VictoriaMetrics (MetricsQL), VictoriaLogs (LogsQL) and ntfy (phone push). Phase 5.
import type { LogLine, Series } from '@homecloud/shared';

const timeout = (ms: number) => AbortSignal.timeout(ms);

export class Vm {
  private base: string;
  constructor(base: string) { this.base = base.replace(/\/$/, ''); }

  /** Instant value of a query that returns one number (alarms). null = no data. */
  async value(query: string): Promise<number | null> {
    const r = await fetch(`${this.base}/api/v1/query?query=${encodeURIComponent(query)}`, { signal: timeout(5000) });
    if (!r.ok) throw new Error(`metrics query failed: HTTP ${r.status} ${(await r.text()).slice(0, 160)}`);
    const j = (await r.json()) as { data: { result: { value: [number, string] }[] } };
    const v = j.data.result[0]?.value[1];
    if (v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  async range(query: string, start: number, end: number, stepSec: number): Promise<Series[]> {
    const q = new URLSearchParams({ query, start: String(start / 1000), end: String(end / 1000), step: `${stepSec}s` });
    const r = await fetch(`${this.base}/api/v1/query_range?${q}`, { signal: timeout(10_000) });
    if (!r.ok) throw new Error(`Query problem: ${(await r.text()).replace(/^.*?error[":\s]*/i, '').slice(0, 200)}`);
    const j = (await r.json()) as { data: { result: { metric: Record<string, string>; values: [number, string][] }[] } };
    return j.data.result.map((s) => ({
      label: s.metric.name ?? s.metric.service ?? s.metric.instance ?? s.metric.volume ?? s.metric.bucket ?? (Object.entries(s.metric).filter(([k]) => k !== '__name__').map(([k, v]) => `${k}=${v}`).join(' ') || s.metric.__name__ || 'value'),
      points: s.values.map(([t, v]) => [t * 1000, Number(v)] as [number, number]),
    }));
  }

  async ok(): Promise<boolean> {
    try { return (await fetch(`${this.base}/health`, { signal: timeout(2000) })).ok; } catch { return false; }
  }
}

export class Vl {
  private base: string;
  constructor(base: string) { this.base = base.replace(/\/$/, ''); }

  async query(logsql: string, start: number, end: number, limit: number): Promise<LogLine[]> {
    const q = new URLSearchParams({ query: logsql, start: new Date(start).toISOString(), end: new Date(end).toISOString(), limit: String(limit) });
    const r = await fetch(`${this.base}/select/logsql/query?${q}`, { signal: timeout(15_000) });
    if (!r.ok) throw new Error(`Search problem: ${(await r.text()).slice(0, 240)}`);
    const out: LogLine[] = [];
    for (const line of (await r.text()).split('\n')) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line) as Record<string, string>;
        out.push({
          ts: Date.parse(j._time ?? ''), container: j.container_name ?? '?', resource: j.hc_id || j.hc_service || null,
          stream: j.stream === 'stderr' ? 'stderr' : 'stdout', message: j._msg ?? '',
        });
      } catch { /* skip a partial line */ }
    }
    return out.sort((a, b) => b.ts - a.ts);
  }

  async hits(logsql: string, start: number, end: number, stepSec: number): Promise<{ ts: number; count: number }[]> {
    const q = new URLSearchParams({ query: logsql, start: new Date(start).toISOString(), end: new Date(end).toISOString(), step: `${stepSec}s` });
    const r = await fetch(`${this.base}/select/logsql/hits?${q}`, { signal: timeout(15_000) });
    if (!r.ok) return [];
    const j = (await r.json()) as { hits?: { timestamps: string[]; values: number[] }[] };
    const acc = new Map<number, number>();
    for (const h of j.hits ?? []) h.timestamps.forEach((t, i) => { const k = Date.parse(t); acc.set(k, (acc.get(k) ?? 0) + (h.values[i] ?? 0)); });
    return [...acc].sort((a, b) => a[0] - b[0]).map(([ts, count]) => ({ ts, count }));
  }

  async ok(): Promise<boolean> {
    try { return (await fetch(`${this.base}/health`, { signal: timeout(2000) })).ok; } catch { return false; }
  }
}

export class Ntfy {
  private base: string;
  constructor(base: string) { this.base = base.replace(/\/$/, ''); }

  async push(topic: string, p: { title: string; message: string; priority: 'high' | 'default' | 'low'; tags: string[]; click?: string }): Promise<void> {
    const headers: Record<string, string> = { Title: ascii(p.title), Priority: p.priority, Tags: p.tags.join(',') };
    if (p.click) { headers.Click = p.click; headers.Actions = `view, Open in Console, ${p.click}`; }
    const r = await fetch(`${this.base}/${encodeURIComponent(topic)}`, { method: 'POST', headers, body: p.message, signal: timeout(5000) });
    if (!r.ok) throw new Error(`ntfy: HTTP ${r.status}`);
  }

  async ok(): Promise<boolean> {
    try { return (await fetch(`${this.base}/v1/health`, { signal: timeout(2000) })).ok; } catch { return false; }
  }
}

/** HTTP header values must be ASCII; keep the title readable without emoji. */
const ascii = (s: string) => s.replace(/[^\x20-\x7e]/g, '-');
