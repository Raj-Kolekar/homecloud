// Phase 8.1: backups to the hc-backup S3 bucket. Views shared by hc-api and the Console.

export interface BackupConfig {
  /** Volume ids and bucket names to include (the database and KMS keys are always included). */
  volumes: string[]; buckets: string[];
  /** Local time (HC_TZ) for the nightly run, "HH:MM". */
  at: string;
  keepRuns: number;
}
export const BACKUP_DEFAULTS: BackupConfig = { volumes: [], buckets: [], at: '02:00', keepRuns: 30 };

export type BackupItemKind = 'db' | 'kms' | 'volume' | 'bucket';
export interface BackupRunView {
  id: string; startedAt: number; finishedAt: number | null; ok: boolean; error: string | null;
  bytes: number; items: { kind: BackupItemKind; name: string; bytes: number; objects?: number; newObjects?: number }[];
  trigger: 'nightly' | 'manual';
}
export interface DrillView { runId: string; at: number; ok: boolean; checked: number; problems: string[]; detail: string }
export interface BackupStatus {
  ready: boolean;
  /** Plain-word reason when not ready (passphrase missing, AWS not connected, hc-backup not deployed…). */
  reason: string | null;
  passphraseSet: boolean; bucket: string | null;
  running: { startedAt: number; step: string } | null;
  config: BackupConfig;
  last: BackupRunView | null; lastSuccessAt: number | null; nextAt: number | null;
  lastDrill: DrillView | null;
}

/** Backup passphrases: long enough to resist guessing, because the backups live off-site. */
export function checkBackupPassphrase(p: string): string | null {
  if (p.length < 12) return 'Use at least 12 characters (a few unrelated words work well).';
  if (p.length > 200) return 'Keep it under 200 characters.';
  if (/^(.)\1+$/.test(p)) return 'Not one character repeated.';
  return null;
}
export const checkBackupTime = (t: string) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(t) ? null : 'Use 24-hour HH:MM, e.g. 02:00.');

// ------------------------------------------------------------ Phase 10 log archive (ADR-0012)
/** Logs stay 7 days in VictoriaLogs; each day is also archived (gzip + the backup key) to S3 Glacier Deep Archive. */
export const LOG_ARCHIVE = { at: '03:00', keepLocalDays: 7, storageClass: 'DEEP_ARCHIVE', usdPerGbMonth: 0.00099, retryAfterMin: 60 } as const;
export interface LogArchiveStatus {
  enabled: boolean; ready: boolean; reason: string | null; lastDay: string | null; lastAt: number | null;
  lastBytes: number | null; lastError: string | null; pending: string[]; running: string | null;
}
