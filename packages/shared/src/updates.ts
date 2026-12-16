// ADR-0009: updating HomeCloud from the Console. Views shared by hc-api and the Console.

export type UpdateMode = 'off' | 'notify' | 'install';
export interface UpdateSettings { mode: UpdateMode; channel: 'dev' | 'main'; at: string }
export const UPDATE_DEFAULTS: UpdateSettings = { mode: 'notify', channel: 'dev', at: '03:30' };

export interface UpdateCheck {
  channel: string; sha: string; date: string | null; migrations: number; changes: string[];
  currentSha: string | null; liveMigrations: number | null; newer: boolean; needsDbOk: boolean; at: number;
  /** Missing in checks saved before 2026-12-17. older: from before the running version; unsure: that can't be told. */
  older?: boolean; unsure?: boolean;
}
export interface UpdateHistoryEntry { sha: string; from: string | null; at: number; ok: boolean; seconds: number; detail: string; rolledBack: boolean }
export interface UpdaterState {
  current: { sha: string | null; dir: string; at: number | null };
  history: UpdateHistoryEntry[];
  running: { sha: string; step: string; startedAt: number; log: string[] } | null;
}
export interface UpdatesView {
  /** hc-updater configured on this host and answering. */
  available: boolean; problem: string | null;
  settings: UpdateSettings; tokenSet: boolean; tokenSetAt: number | null;
  lastCheck: UpdateCheck | null; updater: UpdaterState | null;
  revision: string; nextAt: number | null;
}

/** GitHub classic token (ghp_…) or fine-grained (github_pat_…). Only read:packages is needed. */
export const checkGithubToken = (t: string) => (/^(ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,100})$/.test(t) ? null : 'A GitHub token starts with ghp_ (classic, scope read:packages only).');
export const shortSha = (s: string | null | undefined) => (s ? s.slice(0, 7) : 'manual build');
