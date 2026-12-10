// Phase 3 contracts: instance sizes, the image catalog ("AMIs"), the quota check, and the views the Console shows.
// Shared so the launch wizard can say "won't fit" before you press Launch, in the server's own words.
import { z } from 'zod';

const MB = 1024 * 1024;

export const SIZE_NAMES = ['t.nano', 't.micro', 't.small', 't.medium', 'g.small'] as const;
export const SizeName = z.enum(SIZE_NAMES);
export type SizeName = z.infer<typeof SizeName>;

export interface Size { name: SizeName; cpus: number; memBytes: number; use: string; gpu?: boolean }
export const SIZES: Record<SizeName, Size> = {
  't.nano': { name: 't.nano', cpus: 0.25, memBytes: 128 * MB, use: 'tiny tools, demo pages' },
  't.micro': { name: 't.micro', cpus: 0.5, memBytes: 256 * MB, use: 'small web apps' },
  't.small': { name: 't.small', cpus: 1, memBytes: 512 * MB, use: 'APIs, caches' },
  't.medium': { name: 't.medium', cpus: 2, memBytes: 1024 * MB, use: 'heavier apps' },
  // GPU size (owner request 2026-12-10): the GTX 1650 Ti (4 GB) is shared by GPU workloads. Moves AI/video work off the CPU.
  'g.small': { name: 'g.small', cpus: 2, memBytes: 1536 * MB, use: 'GPU: AI models, video', gpu: true },
};

export interface CatalogImage {
  ref: string; title: string; description: string; kind: 'web' | 'demo' | 'cache' | 'tool' | 'os';
  /** Port the app listens on inside the container (null = no network service). */
  port: number | null;
  /** Command for images that would otherwise exit at once (e.g. a bare OS). */
  cmd: string[] | null;
  minSize: SizeName;
  /** Needs the GPU (only g.* sizes). */
  gpu?: boolean;
  /** Suggested environment (e.g. a database password from a secret). */
  env?: Record<string, string>;
  /** Folder that should be on a volume so data survives (shown as a hint at launch). */
  dataPath?: string;
}

/** Pinned on purpose (never :latest), so a launch next month runs exactly the same thing. */
export const IMAGE_CATALOG: CatalogImage[] = [
  { ref: 'nginx:1.27-alpine', title: 'nginx', description: 'Web server. Shows a welcome page on port 80.', kind: 'web', port: 80, cmd: null, minSize: 't.nano' },
  { ref: 'traefik/whoami:v1.10.3', title: 'whoami', description: 'Tiny demo web app that replies with its own name and IP: perfect to watch a load balancer spread traffic.', kind: 'demo', port: 80, cmd: null, minSize: 't.nano' },
  { ref: 'redis:7.4-alpine', title: 'Redis', description: 'In-memory cache / key-value store on port 6379.', kind: 'cache', port: 6379, cmd: null, minSize: 't.micro' },
  { ref: 'busybox:1.37', title: 'BusyBox', description: 'A tiny Linux toolbox (sh, wget, nc). Stays running so you can test the network from it.', kind: 'tool', port: null, cmd: ['sleep', 'infinity'], minSize: 't.nano' },
  { ref: 'ubuntu:24.04', title: 'Ubuntu 24.04', description: 'Plain Ubuntu, kept running with sleep. A blank machine.', kind: 'os', port: null, cmd: ['sleep', 'infinity'], minSize: 't.nano' },
  { ref: 'postgres:17.6-alpine', title: 'PostgreSQL 17', description: 'A database. Its password comes from a secret; put /var/lib/postgresql/data on a volume so data survives.', kind: 'cache', port: 5432, cmd: null, minSize: 't.small', env: { POSTGRES_PASSWORD: 'secret:db-password' }, dataPath: '/var/lib/postgresql/data' },
  { ref: 'ollama/ollama:0.13.0', title: 'Ollama (AI on the GPU)', description: 'Runs AI language models on the GTX 1650 Ti instead of the CPU. API on port 11434; put /root/.ollama on a volume to keep downloaded models.', kind: 'web', port: 11434, cmd: null, minSize: 'g.small', gpu: true, dataPath: '/root/.ollama' },
  { ref: 'ubuntu:24.04#gpu', title: 'GPU check (Ubuntu)', description: 'Ubuntu with the GPU attached; run nvidia-smi inside it to see the card. Proves GPU access works.', kind: 'os', port: null, cmd: ['sleep', 'infinity'], minSize: 'g.small', gpu: true },
];

export function catalogImage(ref: string): CatalogImage | null {
  return IMAGE_CATALOG.find((i) => i.ref === ref) ?? null;
}

/** "ubuntu:24.04#gpu" is a catalog variant; the image that actually runs is the part before "#". */
export const runImage = (ref: string) => ref.split('#')[0]!;

/** A custom image must name an exact tag, so it can't silently change under you. */
export function checkImageRef(ref: string): { ok: boolean; error: string | null } {
  if (!ref) return { ok: false, error: 'Pick an image or type one, e.g. nginx:1.27-alpine.' };
  if (catalogImage(ref)) return { ok: true, error: null };
  const m = /^([a-z0-9]+(?:[._/-][a-z0-9]+)*)(?::([A-Za-z0-9_][A-Za-z0-9._-]{0,127}))?$/.exec(ref);
  if (!m) return { ok: false, error: 'Use the form name:tag, e.g. nginx:1.27-alpine (lowercase name).' };
  if (!m[2]) return { ok: false, error: `Add an exact tag, e.g. ${ref}:1.0. HomeCloud never uses "latest".` };
  if (m[2] === 'latest') return { ok: false, error: 'Pick an exact version instead of "latest", so it can\'t change under you.' };
  return { ok: true, error: null };
}

// ------------------------------------------------------------------ quota
export interface Usage { memBytes: number; cpus: number }

const fmtMem = (b: number) => (b >= 1024 * MB ? `${(b / (1024 * MB)).toFixed(b % (1024 * MB) ? 1 : 0)} GB` : `${Math.round(b / MB)} MB`);
const fmtCpu = (c: number) => `${Number(c.toFixed(2))} CPU`;

/** Would `need` still fit next to `used` inside `limit`? Returns the reason in plain words if not. */
export function checkQuota(need: Usage, used: Usage, limit: Usage): { ok: boolean; error: string | null; free: Usage } {
  const free = { memBytes: Math.max(0, limit.memBytes - used.memBytes), cpus: Math.max(0, +(limit.cpus - used.cpus).toFixed(3)) };
  const tail = 'Stop or remove something, pick a smaller size, or raise the workload limit on the Hardware page.';
  if (need.memBytes > free.memBytes) {
    return { ok: false, free, error: `Not enough memory: this needs ${fmtMem(need.memBytes)}, but only ${fmtMem(free.memBytes)} of your ${fmtMem(limit.memBytes)} workload limit is free. ${tail}` };
  }
  if (need.cpus > free.cpus + 1e-9) {
    return { ok: false, free, error: `Not enough CPU: this needs ${fmtCpu(need.cpus)}, but only ${fmtCpu(free.cpus)} of your ${fmtCpu(limit.cpus)} workload limit is free. ${tail}` };
  }
  return { ok: true, error: null, free };
}
export const formatMem = fmtMem;

// ------------------------------------------------------------------ views
export type DesiredState = 'running' | 'stopped' | 'terminated';
export type InstanceState = 'pending' | 'running' | 'stopping' | 'stopped' | 'failed' | 'terminated';

export interface InstanceView {
  id: string; name: string; image: string; size: SizeName; subnetId: string; vpcId: string;
  desired: DesiredState; state: InstanceState; stateDetail: string | null;
  ip: string | null; dnsName: string; port: number | null; restarts: number; createdAt: number; startedAt: number | null;
  env: Record<string, string>; gpu: boolean;
}

export type TaskState = 'starting' | 'running' | 'healthy' | 'unhealthy' | 'stopping';
export interface TaskView { id: string; name: string; rev: number; state: TaskState; ip: string | null; startedAt: number | null }

export type ServiceState = 'steady' | 'scaling' | 'deploying' | 'failed' | 'deleting';
export interface RevisionView { rev: number; image: string; size: SizeName; createdAt: number }
export interface ServiceView {
  id: string; name: string; subnetId: string; vpcId: string; image: string; size: SizeName; port: number | null; healthPath: string;
  desiredCount: number; revision: number; state: ServiceState; stateDetail: string | null;
  copies: TaskView[]; revisions: RevisionView[]; url: string | null; dnsName: string; createdAt: number;
  env: Record<string, string>; gpu: boolean;
}

export interface QuotaView { limit: Usage; used: Usage; free: Usage; threads: number }

export interface DnsRecord { name: string; type: 'A' | 'LB'; value: string; target: string; subnet: string | null; note: string }
