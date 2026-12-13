// Pure helpers: no I/O, so they're unit-tested in test/parse.test.ts.
import type { CpuInfo } from 'node:os';
import { AGENT_CADENCE, type AgentPushReply, type PowerProfile } from '@homecloud/shared';

/** hc-api says how soon to push again (fast while the Console is open). An older hc-api doesn't: keep the fast pace. */
export function nextInterval(reply: unknown): number {
  const n = (reply as Partial<AgentPushReply> | null)?.nextMs;
  return typeof n === 'number' && Number.isFinite(n) ? Math.min(30_000, Math.max(1000, n)) : AGENT_CADENCE.watchingMs;
}

/** Windows 11 "power mode" overlays (Settings > System > Power). Balanced is the empty GUID. */
export const OVERLAYS: Record<Exclude<PowerProfile, 'unknown'>, string> = {
  efficiency: '961cc777-2547-4f9d-8174-7d86181b8a7a',
  balanced: '00000000-0000-0000-0000-000000000000',
  performance: 'ded574b5-45a0-4f42-8737-46345c09c238',
};

export function overlayToProfile(guid: string | null | undefined): PowerProfile {
  const g = (guid ?? '').trim().toLowerCase();
  for (const [profile, id] of Object.entries(OVERLAYS)) if (id === g) return profile as PowerProfile;
  return 'unknown';
}

/** Per-core busy % between two os.cpus() samples. */
export function cpuPercents(prev: CpuInfo[], cur: CpuInfo[]): { perCore: number[]; total: number } {
  const perCore: number[] = [];
  let busyAll = 0;
  let totalAll = 0;
  for (let i = 0; i < cur.length; i++) {
    const a = prev[i]?.times;
    const b = cur[i]?.times;
    if (!a || !b) { perCore.push(0); continue; }
    const idle = b.idle - a.idle;
    const total = b.user - a.user + (b.nice - a.nice) + (b.sys - a.sys) + (b.irq - a.irq) + idle;
    const busy = total - idle;
    perCore.push(total > 0 ? round1((busy / total) * 100) : 0);
    busyAll += busy;
    totalAll += total;
  }
  return { perCore, total: totalAll > 0 ? round1((busyAll / totalAll) * 100) : 0 };
}

export interface GpuReading { name: string; utilPct: number; memUsedMB: number; memTotalMB: number; tempC: number | null }

/** Parses `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits`. */
export function parseNvidiaSmi(csv: string): GpuReading | null {
  const line = csv.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  if (!line) return null;
  const parts = line.split(',').map((p) => p.trim());
  if (parts.length < 5) return null;
  const num = (s: string | undefined) => {
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  };
  const util = num(parts[1]);
  const used = num(parts[2]);
  const total = num(parts[3]);
  if (util === null || used === null || total === null) return null;
  return { name: parts[0] ?? 'GPU', utilPct: util, memUsedMB: used, memTotalMB: total, tempC: num(parts[4]) };
}

/** Win32_Battery: BatteryStatus 1 = discharging, 2 = on AC; 3,6-9 = charging states. EstimatedRunTime 71582788 = "unknown". */
export function parseBattery(raw: { EstimatedChargeRemaining?: number | null; BatteryStatus?: number | null; EstimatedRunTime?: number | null } | null) {
  if (!raw || raw.EstimatedChargeRemaining == null) {
    return { present: false, percent: null, charging: null, onBattery: false, minutesLeft: null };
  }
  const status = raw.BatteryStatus ?? 0;
  const onBattery = status === 1 || status === 4 || status === 5;
  const charging = [3, 6, 7, 8, 9].includes(status) || (status === 2 && raw.EstimatedChargeRemaining < 100);
  const run = raw.EstimatedRunTime ?? null;
  return {
    present: true,
    percent: raw.EstimatedChargeRemaining,
    charging,
    onBattery,
    minutesLeft: onBattery && run !== null && run < 71582788 ? run : null,
  };
}

/** Bytes/second from two cumulative counters taken `ms` apart (counter resets give 0, not negative). */
export function rate(prevBytes: number, curBytes: number, ms: number): number {
  if (ms <= 0 || curBytes < prevBytes) return 0;
  return Math.round(((curBytes - prevBytes) * 1000) / ms);
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
