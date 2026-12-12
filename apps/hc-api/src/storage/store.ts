// Volumes and share links in the database. Buckets themselves live in Garage (garage.ts).
import { createHash, randomBytes } from 'node:crypto';
import { checkMountPath, checkName, SHARE_EXPIRY, type ShareExpiry, type ShareLinkView, type VolumeView } from '@homecloud/shared';
import { getSetting, setSetting, type Db } from '../db.ts';
import { HttpError } from '../net/store.ts';

export interface VolumeRow {
  id: string; name: string; quota_bytes: number; used_bytes: number | null; used_at: number | null;
  instance_id: string | null; mount_path: string | null; state: string; created_at: number;
}
interface ShareRow { id: string; token_hash: string; bucket: string; object_key: string; expires_at: number; created_at: number; created_by: string; downloads: number }

const GiB = 1024 ** 3;
export const volumeName = (id: string) => `hc-${id}`;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export class StorageStore {
  private db: Db;
  constructor(db: Db) { this.db = db; }

  // ------------------------------------------------------------ volumes
  volumeRows(): VolumeRow[] { return this.db.prepare('SELECT * FROM volumes ORDER BY created_at').all() as unknown as VolumeRow[]; }

  volumeRow(id: string): VolumeRow {
    const r = this.db.prepare('SELECT * FROM volumes WHERE id = ?').get(id) as unknown as VolumeRow | undefined;
    if (!r) throw new HttpError(404, 'That volume does not exist.');
    return r;
  }

  volumeView(r: VolumeRow): VolumeView {
    const inst = r.instance_id ? (this.db.prepare('SELECT name FROM instances WHERE id = ?').get(r.instance_id) as { name: string } | undefined) : undefined;
    const over = r.used_bytes !== null && r.used_bytes > r.quota_bytes;
    return {
      id: r.id, name: r.name, quotaBytes: r.quota_bytes, usedBytes: r.used_bytes, usedAt: r.used_at,
      instanceId: r.instance_id, instanceName: inst?.name ?? null, mountPath: r.mount_path,
      state: over ? 'over-quota' : r.instance_id ? 'in-use' : 'available', createdAt: r.created_at,
    };
  }

  createVolume(name: string, quotaGiB: number): VolumeRow {
    const c = checkName(name, this.volumeRows().map((v) => v.name));
    if (!c.ok) throw new HttpError(400, `Name: ${c.error}${c.fix ? ` Try "${c.fix}".` : ''}`);
    if (!(quotaGiB >= 0.1 && quotaGiB <= 200)) throw new HttpError(400, 'Size limit: choose 0.1 to 200 GB.');
    const id = `vol-${randomBytes(4).toString('hex')}`;
    this.db.prepare('INSERT INTO volumes (id, name, quota_bytes, created_at) VALUES (?, ?, ?, ?)').run(id, name, Math.round(quotaGiB * GiB), Date.now());
    return this.volumeRow(id);
  }

  /** Volumes attached to an instance, in a stable order (used for the container's mounts). */
  mountsOf(instanceId: string): { volume: string; target: string; id: string }[] {
    return (this.db.prepare('SELECT * FROM volumes WHERE instance_id = ? ORDER BY mount_path').all(instanceId) as unknown as VolumeRow[])
      .map((v) => ({ id: v.id, volume: volumeName(v.id), target: v.mount_path! }));
  }

  /** Attach to a stopped (or not-yet-started) instance; the next start mounts it. */
  attach(volId: string, instance: { id: string; name: string; desired: string; state: string }, path: string): VolumeRow {
    const v = this.volumeRow(volId);
    const mp = checkMountPath(path);
    if (!mp.ok) throw new HttpError(400, `Folder: ${mp.error}`);
    if (v.instance_id && v.instance_id !== instance.id) throw new HttpError(409, `${v.name} is already attached to another instance. Detach it first.`);
    if (instance.desired === 'terminated') throw new HttpError(409, `${instance.name} is terminated.`);
    if (instance.desired !== 'stopped') throw new HttpError(409, `Stop ${instance.name} first: a volume can only be attached to a stopped instance (like an EBS root swap).`);
    if (this.mountsOf(instance.id).some((m) => m.target === path && m.id !== volId)) throw new HttpError(409, `${instance.name} already has a volume at ${path}.`);
    this.db.prepare('UPDATE volumes SET instance_id = ?, mount_path = ? WHERE id = ?').run(instance.id, path.replace(/\/+$/, ''), volId);
    return this.volumeRow(volId);
  }

  /** Attach at launch: the instance doesn't exist yet, so only the volume and path are checked. */
  checkAttachAtLaunch(volId: string, path: string): VolumeRow {
    const v = this.volumeRow(volId);
    const mp = checkMountPath(path);
    if (!mp.ok) throw new HttpError(400, `Folder: ${mp.error}`);
    if (v.instance_id) throw new HttpError(409, `${v.name} is already attached to another instance. Detach it first.`);
    return v;
  }

  attachRaw(volId: string, instanceId: string, path: string): void {
    this.db.prepare('UPDATE volumes SET instance_id = ?, mount_path = ? WHERE id = ?').run(instanceId, path.replace(/\/+$/, ''), volId);
  }

  detach(volId: string, instance: { name: string; desired: string } | null): VolumeRow {
    const v = this.volumeRow(volId);
    if (!v.instance_id) throw new HttpError(409, `${v.name} isn't attached to anything.`);
    if (instance && instance.desired === 'running') throw new HttpError(409, `Stop ${instance.name} first: detaching from a running instance would pull its disk away.`);
    this.db.prepare('UPDATE volumes SET instance_id = NULL, mount_path = NULL WHERE id = ?').run(volId);
    return this.volumeRow(volId);
  }

  /** Terminated instances let go of their volumes (the data stays on the volume). */
  releaseFrom(instanceId: string): number {
    return Number(this.db.prepare('UPDATE volumes SET instance_id = NULL, mount_path = NULL WHERE instance_id = ?').run(instanceId).changes);
  }

  setUsage(id: string, bytes: number): void {
    this.db.prepare('UPDATE volumes SET used_bytes = ?, used_at = ? WHERE id = ?').run(bytes, Date.now(), id);
  }

  deleteVolumeRow(id: string): void { this.db.prepare('DELETE FROM volumes WHERE id = ?').run(id); }

  // ------------------------------------------------------------ share links
  /** Returns the path with the raw token once; only its hash is stored. */
  createShare(bucket: string, key: string, expiry: ShareExpiry, by: string): ShareLinkView {
    const token = randomBytes(18).toString('base64url');
    const id = `shr-${randomBytes(4).toString('hex')}`;
    const now = Date.now();
    this.db.prepare('INSERT INTO share_links (id, token_hash, bucket, object_key, expires_at, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, sha(token), bucket, key, now + SHARE_EXPIRY[expiry], now, by);
    return { id, bucket, key, expiresAt: now + SHARE_EXPIRY[expiry], createdAt: now, downloads: 0, path: `/share/${token}` };
  }

  shares(bucket?: string): ShareLinkView[] {
    const rows = (bucket
      ? this.db.prepare('SELECT * FROM share_links WHERE bucket = ? AND expires_at > ? ORDER BY created_at DESC').all(bucket, Date.now())
      : this.db.prepare('SELECT * FROM share_links WHERE expires_at > ? ORDER BY created_at DESC').all(Date.now())) as unknown as ShareRow[];
    return rows.map((r) => ({ id: r.id, bucket: r.bucket, key: r.object_key, expiresAt: r.expires_at, createdAt: r.created_at, downloads: r.downloads }));
  }

  /** Resolves a token for a download (null if unknown or expired) and counts it. */
  useShare(token: string): { bucket: string; key: string } | null {
    const r = this.db.prepare('SELECT * FROM share_links WHERE token_hash = ?').get(sha(token)) as unknown as ShareRow | undefined;
    if (!r || r.expires_at <= Date.now()) return null;
    this.db.prepare('UPDATE share_links SET downloads = downloads + 1 WHERE id = ?').run(r.id);
    return { bucket: r.bucket, key: r.object_key };
  }

  revokeShare(id: string): ShareLinkView {
    const r = this.db.prepare('SELECT * FROM share_links WHERE id = ?').get(id) as unknown as ShareRow | undefined;
    if (!r) throw new HttpError(404, 'That link does not exist.');
    this.db.prepare('DELETE FROM share_links WHERE id = ?').run(id);
    return { id: r.id, bucket: r.bucket, key: r.object_key, expiresAt: r.expires_at, createdAt: r.created_at, downloads: r.downloads };
  }

  /** Per-bucket versioning switch (one JSON map in the settings table: no migration). */
  versioning(bucket: string): boolean {
    return !!getSetting<Record<string, boolean>>(this.db, 'bucketVersioning', {})[bucket];
  }
  setVersioning(bucket: string, on: boolean): void {
    const all = getSetting<Record<string, boolean>>(this.db, 'bucketVersioning', {});
    if (on) all[bucket] = true; else delete all[bucket];
    setSetting(this.db, 'bucketVersioning', all);
  }

  purgeExpiredShares(): void {
    this.db.prepare('DELETE FROM share_links WHERE expires_at <= ?').run(Date.now() - 86_400_000);
  }
}
