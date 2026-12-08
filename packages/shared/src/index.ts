// Shared contracts between hc-agent (Windows), hc-api (WSL/Docker) and the Console.
// Validation lives here (zod) so every side agrees on the shape of the data.
import { z } from 'zod';

export const AGENT_VERSION = '0.1.0';

// ---------------------------------------------------------------- host snapshot (hc-agent -> hc-api)
export const PowerProfile = z.enum(['efficiency', 'balanced', 'performance', 'unknown']);
export type PowerProfile = z.infer<typeof PowerProfile>;

export const HostSnapshot = z.object({
  ts: z.number(),
  agentVersion: z.string(),
  host: z.object({ name: z.string(), os: z.string(), uptimeSec: z.number() }),
  cpu: z.object({
    model: z.string(),
    cores: z.number().int(),
    perCore: z.array(z.number().min(0).max(100)),
    total: z.number().min(0).max(100),
    speedMhz: z.number(),
    tempC: z.number().nullable(),
  }),
  memory: z.object({ totalBytes: z.number(), usedBytes: z.number(), wslVmBytes: z.number().nullable() }),
  disk: z.object({
    mount: z.string(),
    totalBytes: z.number(),
    freeBytes: z.number(),
    wslVhdxBytes: z.number().nullable(),
    ssdModel: z.string().nullable(),
    ssdHealth: z.string().nullable(),
  }),
  battery: z.object({
    present: z.boolean(),
    percent: z.number().nullable(),
    charging: z.boolean().nullable(),
    onBattery: z.boolean(),
    minutesLeft: z.number().nullable(),
  }),
  network: z.object({ rxBps: z.number(), txBps: z.number(), tailscaleIp: z.string().nullable() }),
  gpu: z
    .object({ name: z.string(), utilPct: z.number(), memUsedMB: z.number(), memTotalMB: z.number(), tempC: z.number().nullable() })
    .nullable(),
  power: z.object({ profile: PowerProfile, scheme: z.string() }),
});
export type HostSnapshot = z.infer<typeof HostSnapshot>;

// ---------------------------------------------------------------- agent commands (hc-api -> hc-agent)
export const AgentCommand = z.discriminatedUnion('type', [
  z.object({ id: z.string(), type: z.literal('set-power-profile'), profile: PowerProfile.exclude(['unknown']) }),
  z.object({ id: z.string(), type: z.literal('reboot'), delaySec: z.number().int().min(30).max(600) }),
  z.object({ id: z.string(), type: z.literal('shutdown'), delaySec: z.number().int().min(30).max(600) }),
  z.object({ id: z.string(), type: z.literal('cancel-shutdown') }),
]);
export type AgentCommand = z.infer<typeof AgentCommand>;

export const CommandResult = z.object({ ok: z.boolean(), message: z.string().max(500) });
export type CommandResult = z.infer<typeof CommandResult>;

// ---------------------------------------------------------------- API views (hc-api -> Console)
export type HealthState = 'ok' | 'degraded' | 'down';
export interface PlatformHealthItem { name: string; state: HealthState; latencyMs: number | null; detail?: string }

export interface WslInfo { memTotalBytes: number; memAvailableBytes: number; kernel: string; dockerVersion: string | null; containers: number }

export interface HostView {
  snapshot: HostSnapshot | null; // null until hc-agent reports
  ageSec: number | null; // seconds since the last snapshot
  wsl: WslInfo;
  limits: Limits;
}

export interface HistoryPoint { t: number; cpu: number; ramUsed: number }

export const Limits = z.object({
  workloadRamBytes: z.number().int().min(512 * 1024 ** 2).max(16 * 1024 ** 3),
  workloadCpuPct: z.number().int().min(20).max(100),
});
export type Limits = z.infer<typeof Limits>;

export interface AuditEntry {
  id: number;
  ts: number;
  actor: string;
  action: string;
  resource: string | null;
  result: 'OK' | 'FAILED' | 'DENIED';
  source: string | null;
  detail: string | null;
}

export interface SessionInfo { username: string; totpEnrolled: boolean; expiresAt: number }

export interface CleanupPreview { items: { label: string; bytes: number }[]; totalBytes: number }

// Platform services the Console may restart (container names in stacks/console.yml).
export const PLATFORM_SERVICES = ['hc-api', 'hc-console', 'hc-docker-proxy'] as const;
export type PlatformService = (typeof PLATFORM_SERVICES)[number];

export const GiB = 1024 ** 3;
