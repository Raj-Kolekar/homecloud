// Phase 6 Part A contracts: KMS, Parameter Store, Secrets Manager, SQS, SNS, AppConfig, API keys, env references.
// Shared so the Console explains problems in the server's own words.

// ------------------------------------------------------------------ names
/** Parameter names are paths: /web/db-url. */
export function checkParamName(n: string): { ok: boolean; error: string | null } {
  if (!n) return { ok: false, error: 'Enter a name like /web/db-url.' };
  if (!n.startsWith('/')) return { ok: false, error: 'Start with "/", e.g. /web/db-url (folders make them easy to find).' };
  if (n.length > 200) return { ok: false, error: 'Keep it under 200 characters.' };
  if (/\/\/|\/$/.test(n)) return { ok: false, error: 'No empty folders ("//") and no "/" at the end.' };
  if (!/^\/[A-Za-z0-9_.\-/]+$/.test(n)) return { ok: false, error: 'Use letters, digits, "_", "-", "." and "/" only.' };
  return { ok: true, error: null };
}

export function checkSecretName(n: string): { ok: boolean; error: string | null } {
  if (!n) return { ok: false, error: 'Enter a name like db-password or web/api-key.' };
  if (n.length > 128) return { ok: false, error: 'Keep it under 128 characters.' };
  if (!/^[A-Za-z0-9/_+=.@-]+$/.test(n)) return { ok: false, error: 'Use letters, digits and / _ + = . @ - only.' };
  return { ok: true, error: null };
}

/** SQS queue names: 1–80 letters, digits, - and _; FIFO queues end in .fifo. */
export function checkQueueName(n: string, fifo: boolean): { ok: boolean; error: string | null } {
  const base = fifo ? n.replace(/\.fifo$/, '') : n;
  if (!n) return { ok: false, error: 'Enter a queue name, e.g. jobs.' };
  if (fifo && !n.endsWith('.fifo')) return { ok: false, error: 'FIFO queue names end in .fifo, e.g. jobs.fifo.' };
  if (!fifo && n.endsWith('.fifo')) return { ok: false, error: 'Only FIFO queues end in .fifo; switch the type or rename.' };
  if (!/^[A-Za-z0-9_-]{1,75}$/.test(base)) return { ok: false, error: 'Use 1–75 letters, digits, "-" and "_".' };
  return { ok: true, error: null };
}

export function checkSimpleName(n: string, what: string): { ok: boolean; error: string | null } {
  if (!n) return { ok: false, error: `Enter a ${what} name.` };
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(n)) return { ok: false, error: 'Use 1–63 letters, digits, "-", "_" or ".", starting with a letter or digit.' };
  return { ok: true, error: null };
}

// ------------------------------------------------------------------ env references
/** Environment variables on instances/services may point at a parameter or a secret; resolved when the container starts. */
export type EnvRef = { kind: 'plain'; value: string } | { kind: 'ssm'; name: string } | { kind: 'secret'; name: string; key: string | null };
export function parseEnvValue(v: string): EnvRef {
  if (v.startsWith('ssm:')) return { kind: 'ssm', name: v.slice(4) };
  if (v.startsWith('secret:')) { const [name, key] = v.slice(7).split('#'); return { kind: 'secret', name: name!, key: key ?? null }; }
  return { kind: 'plain', value: v };
}
export function checkEnv(env: Record<string, string>): string | null {
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k)) return `Variable "${k}": use letters, digits and "_" (not starting with a digit).`;
    if (v.length > 4096) return `Variable ${k}: value too long (4 KB max).`;
    const r = parseEnvValue(v);
    if (r.kind === 'ssm' && !checkParamName(r.name).ok) return `Variable ${k}: "${v}" isn't a parameter path (ssm:/web/db-url).`;
    if (r.kind === 'secret' && !checkSecretName(r.name).ok) return `Variable ${k}: "${v}" isn't a secret name (secret:db-password or secret:db#password).`;
  }
  if (Object.keys(env).length > 40) return 'Up to 40 variables.';
  return null;
}

// ------------------------------------------------------------------ views
export type KeyState = 'Enabled' | 'Disabled' | 'PendingDeletion';
export interface KmsKeyView { id: string; alias: string | null; description: string; state: KeyState; createdAt: number; deletionAt: number | null; isDefault: boolean }
export type ParamType = 'String' | 'StringList' | 'SecureString';
export interface ParamView { name: string; type: ParamType; value: string | null; version: number; description: string; kmsKey: string | null; updatedAt: number; updatedBy: string }
export interface ParamVersionView { version: number; value: string | null; createdAt: number; by: string }
export interface SecretView { name: string; description: string; kmsKey: string; versions: { id: string; stages: string[]; createdAt: number }[]; updatedAt: number; lastRotatedAt: number | null; usedBy: string[] }
export interface QueueView {
  name: string; url: string; fifo: boolean; visible: number; inFlight: number; delayed: number; visibilityTimeout: number;
  retentionSec: number; deadLetter: { target: string; maxReceives: number } | null; createdAt: number | null;
}
export interface MessageView { id: string; body: string; receiptHandle: string; receives: number; sentAt: number | null; attributes: Record<string, string> }
export type SubProtocol = 'phone' | 'sqs' | 'http';
export interface TopicView { id: string; name: string; subscriptions: { id: string; protocol: SubProtocol; endpoint: string }[]; deliveries: { ts: number; to: string; ok: boolean; detail: string }[]; createdAt: number }
export interface AppConfigView {
  id: string; name: string; environments: { id: string; name: string; deployment: DeploymentView | null }[];
  profiles: { id: string; name: string; type: 'json' | 'flags'; latest: number; versions: { number: number; createdAt: number }[] }[];
}
export interface DeploymentView { id: string; profileId: string; version: number; previous: number | null; strategy: 'all-at-once' | 'linear-25'; percent: number; state: 'rolling' | 'complete' | 'rolled-back'; startedAt: number }
export interface ApiKeyView { id: string; label: string; scopes: string[]; createdAt: number; lastUsedAt: number | null }

export const API_SCOPES = ['ssm', 'secretsmanager', 'stacks', 'read'] as const;
export type ApiScope = (typeof API_SCOPES)[number];

/** Names workloads use for VPC endpoints (Docker aliases of hc-lb on the VPC's subnets). */
export const ENDPOINT_HOSTS = ['ssm.home.internal', 'secretsmanager.home.internal', 'sqs.home.internal', 'sns.home.internal', 'appconfig.home.internal'] as const;
