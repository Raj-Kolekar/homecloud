// Shared contracts between hc-agent (Windows), hc-api (WSL/Docker) and the Console.
// Validation lives here (zod) so every side agrees on the shape of the data.
import { z } from 'zod';

export const AGENT_VERSION = '0.3.0';

/**
 * How often hc-agent pushes, decided by hc-api in each push's reply: fast while someone has the Console open,
 * slow otherwise (2026-12-13: 2 s around the clock was wasted work on a laptop short of RAM). Its PowerShell and
 * nvidia-smi checks slow down with it. A snapshot counts as late after `staleSec` (one idle push + margin).
 */
export const AGENT_CADENCE = {
  watchingMs: 2000,
  idleMs: 10_000,
  slowChecksMs: { watching: 10_000, idle: 30_000 },
  gpuChecksMs: { watching: 15_000, idle: 60_000 },
  staleSec: 20,
} as const;
/** hc-api's reply to a snapshot push. */
export interface AgentPushReply { ok: true; nextMs: number }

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
  z.object({ id: z.string(), type: z.literal('restart-agent') }),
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

export interface SessionInfo { username: string; totpEnrolled: boolean; expiresAt: number; role: import('./access.ts').Role }

export interface CleanupPreview { items: { label: string; bytes: number }[]; totalBytes: number }

// Platform services the Console may restart (container names in stacks/console.yml).
export const PLATFORM_SERVICES = ['hc-api', 'hc-console', 'hc-docker-proxy', 'hc-netd', 'hc-lb', 'hc-garage', 'hc-metrics', 'hc-logs', 'hc-vector', 'hc-ntfy', 'hc-kms', 'hc-sqs'] as const;
/** Everything the Hardware page can restart, with what it does. hc-agent runs on Windows; the rest are containers. */
export const RESTARTABLE = {
  'hc-agent': 'hardware numbers', 'hc-api': 'runs HomeCloud', 'hc-console': 'this website', 'hc-docker-proxy': 'access to Docker', 'hc-netd': 'firewall rules',
  'hc-lb': 'load balancer', 'hc-garage': 'buckets', 'hc-metrics': 'metrics', 'hc-logs': 'logs', 'hc-vector': 'collects logs', 'hc-ntfy': 'phone notifications', 'hc-kms': 'encryption keys',
  'hc-sqs': 'queues', 'hc-ai': 'the Assistant', 'hc-updater': 'updates',
} as const;
export type Restartable = keyof typeof RESTARTABLE;
/** The answer to a restart: `back` = it's confirmed running again; false = it cuts this very connection, so the Console checks. */
export interface RestartReply { ok: true; back: boolean; message: string }

export const GiB = 1024 ** 3;

// ---------------------------------------------------------------- IPAM (CIDR maths and VPC/subnet rules)
export * from './ipam.ts';
export * from './names.ts';
export * from './compute.ts';
export * from './storage.ts';
export * from './monitoring.ts';
export * from './dashboards.ts';
export * from './appsvc.ts';
export * from './stacks.ts';
export * from './aws.ts';
export * from './backups.ts';
export * from './updates.ts';
export * from './assistant.ts';
export * from './access.ts';

// ---------------------------------------------------------------- Network resources (API views)
export const SubnetType = z.enum(['public', 'private', 'data']);
export type SubnetType = z.infer<typeof SubnetType>;
export type SubnetState = 'pending' | 'available' | 'drifted' | 'deleting' | 'failed';

export interface VpcView {
  id: string; name: string; cidr: string; tags: Record<string, string>; createdAt: number;
  subnets: number; securityGroups: number;
  /** VPC endpoints on (ssm./secretsmanager./sqs./sns./appconfig.home.internal answer inside it). */
  endpoints: boolean;
}
export interface SubnetView {
  id: string; vpcId: string; name: string; cidr: string; type: SubnetType; state: SubnetState; stateDetail: string | null;
  gateway: string | null; usable: number; bridge: string; dockerNetwork: string; securityGroupIds: string[]; createdAt: number;
}
export const SgProtocol = z.enum(['tcp', 'udp', 'icmp', 'all']);
export type SgProtocol = z.infer<typeof SgProtocol>;
export interface SgRuleView { id: string; protocol: SgProtocol; portFrom: number | null; portTo: number | null; source: string; description: string }
export interface SecurityGroupView {
  id: string; vpcId: string; name: string; description: string; rules: SgRuleView[]; subnetIds: string[]; createdAt: number;
}

/** What hc-netd applies: iptables-restore text plus a hash, so it only re-applies on change. */
export interface NetdRuleset { hash: string; filter: string; nat: string; chains: string[] }
export interface NetdStatus { hash: string | null; ok: boolean; message: string; at: number }

export interface ReachabilityResult {
  ok: boolean; from: string; to: string; port: number | null; reachable: boolean; reason: string; durationMs: number; steps: string[];
}
