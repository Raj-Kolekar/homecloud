// Contracts: buckets (S3 via Garage), share links, volumes. Shared so the Console explains problems in the
// server's own words before you press the button.

/** S3 bucket names: 3–63 characters, lowercase letters, digits, dashes and dots, starting and ending with a letter or digit. */
export function checkBucketName(name: string, taken: readonly string[] = []): { ok: boolean; error: string | null; fix: string | null } {
  const fix = name.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/-+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').slice(0, 63);
  const bad = (error: string) => ({ ok: false, error, fix: fix.length >= 3 && fix !== name && !taken.includes(fix) ? fix : null });
  if (!name) return { ok: false, error: 'Enter a bucket name.', fix: null };
  if (/[A-Z]/.test(name)) return bad('Use lowercase letters only.');
  if (/\s/.test(name)) return bad('Use dashes instead of spaces.');
  if (/[^a-z0-9.-]/.test(name)) return bad('Only letters, digits, dashes and dots are allowed.');
  if (name.length < 3) return bad('Use at least 3 characters.');
  if (name.length > 63) return bad('Keep it to 63 characters or fewer.');
  if (!/^[a-z0-9]/.test(name) || !/[a-z0-9]$/.test(name)) return bad('Start and end with a letter or digit.');
  if (/\.\.|^\d+\.\d+\.\d+\.\d+$/.test(name)) return bad('No ".." and not shaped like an IP address.');
  if (taken.includes(name)) return { ok: false, error: `"${name}" already exists.`, fix: null };
  return { ok: true, error: null, fix: null };
}

const SYSTEM_DIRS = ['/', '/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/proc', '/root', '/run', '/sbin', '/sys', '/usr', '/var'];

/** Where a volume appears inside an instance, e.g. /data. */
export function checkMountPath(path: string): { ok: boolean; error: string | null } {
  if (!path) return { ok: false, error: 'Enter a folder, e.g. /data.' };
  if (!path.startsWith('/')) return { ok: false, error: 'Start with "/", e.g. /data.' };
  if (/\/\.\.?(\/|$)|\/\/|\s/.test(path)) return { ok: false, error: 'Use a plain folder path like /data (no spaces, "..", or "//").' };
  if (path.length > 120) return { ok: false, error: 'Keep it under 120 characters.' };
  const p = path.replace(/\/+$/, '') || '/';
  if (SYSTEM_DIRS.includes(p)) return { ok: false, error: `${p} is a system folder; pick your own, e.g. /data.` };
  return { ok: true, error: null };
}

export const SHARE_EXPIRY = { '1h': 3600_000, '1d': 86_400_000, '7d': 7 * 86_400_000 } as const;
export type ShareExpiry = keyof typeof SHARE_EXPIRY;

export interface BucketView {
  name: string; id: string; createdAt: number; quotaBytes: number | null;
  /** The user's own files. HomeCloud's hidden ones (thumbnails, saved copies) and empty folders are not counted here. */
  objects: number;
  /** Saved copies of replaced or deleted files (versioning). */
  versions: number;
  /** Everything stored, hidden files included: this is what counts toward the size limit. */
  bytes: number;
  keys: { id: string; name: string }[];
  /** Old copies are kept when a file is replaced or deleted (HomeCloud's own versioning; Garage has none). */
  versioning: boolean;
}

/** HomeCloud's own files inside a bucket: saved versions and thumbnails. Hidden from listings, never uploadable. */
export const HIDDEN_PREFIX = '.hc/';
/** A folder in S3 is only a shared start of file names. An empty one is kept as a 0-byte object ending in "/". */
export const isFolderMarker = (o: { key: string; size: number }) => o.key.endsWith('/') && o.size === 0;
/** A new folder inside `prefix` ('' = the top of the bucket). `taken` = folder names already there. */
export function checkFolderName(name: string, prefix = '', taken: readonly string[] = []): { ok: boolean; error: string | null } {
  const bad = (error: string) => ({ ok: false, error });
  if (!name.trim()) return bad('Enter a folder name.');
  if (name !== name.trim()) return bad('No space at the start or end.');
  if (name.includes('/')) return bad('No "/" in the name. Create one folder, open it, then create the next inside it.');
  if (name === '.' || name === '..') return bad('"." and ".." can\'t be folder names.');
  if (/[\u0000-\u001f\u007f\\]/.test(name)) return bad('Use letters, digits, spaces and normal punctuation (no "\\").');
  if (name.length > 100) return bad('Keep it to 100 characters or fewer.');
  if (new TextEncoder().encode(`${prefix}${name}/`).length > 900) return bad('This folder is too deep: the whole path must stay under 900 characters.');
  if (`${prefix}${name}/` === HIDDEN_PREFIX) return bad(`"${name}" is reserved for HomeCloud's versions and thumbnails.`);
  if (taken.includes(name)) return bad(`There is already a folder called "${name}" here.`);
  return { ok: true, error: null };
}
/** How many old copies of a file are kept, and for how long. */
export const VERSION_KEEP = { max: 10, days: 30 } as const;
export interface ObjectVersionView { id: string; size: number; savedAt: number }
/** A file that was deleted while versioning was on: it can be brought back from its newest saved copy. */
export interface DeletedObjectView { key: string; versions: number; size: number; deletedAt: number }
/** File sizes in the unit people expect: 820 B, 48 KB, 3.4 MB, 1.2 GB. */
export function formatSize(b: number): string {
  if (b < 1024) return `${b} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = b / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")} ${units[i]}`;
}
/** Photos the gallery shows (and the browser can turn into thumbnails). */
export const isImageName = (name: string) => /\.(jpe?g|png|gif|webp|avif|bmp|heic|heif)$/i.test(name);
/** Phone photos (Samsung, iPhone) most browsers can't show: the Console decodes them and stores a JPEG preview. */
export const isHeicName = (name: string) => /\.hei[cf]$/i.test(name);
export interface ObjectView { key: string; name: string; size: number; lastModified: number }
export interface ObjectListView { prefix: string; folders: string[]; objects: ObjectView[]; next: string | null }
export interface ShareLinkView { id: string; bucket: string; key: string; expiresAt: number; createdAt: number; downloads: number; path?: string }
export type VolumeState = 'available' | 'in-use' | 'over-quota';
export interface VolumeView {
  id: string; name: string; quotaBytes: number; usedBytes: number | null; usedAt: number | null;
  instanceId: string | null; instanceName: string | null; mountPath: string | null; state: VolumeState; createdAt: number;
}
export interface StorageStatus { garage: 'ok' | 'down' | 'off'; s3Endpoint: string; region: string; detail: string | null }
