// /v1/buckets (Garage), /v1/shares, /share/<token> (public, token = key), /v1/volumes (Docker volumes). Phase 4.
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { checkBucketName, formatMem, SHARE_EXPIRY, type BucketView, type ObjectListView, type StorageStatus } from '@homecloud/shared';
import type { Docker } from '../docker.ts';
import { HttpError } from '../net/store.ts';
import type { ComputeStore } from '../compute/store.ts';
import type { ComputeReconciler } from '../compute/reconciler.ts';
import { cached } from '../cache.ts';
import { Garage, GarageError } from './garage.ts';
import { volumeName, type StorageStore } from './store.ts';

type Audit = (req: FastifyRequest | null, actor: string, action: string, resource: string | null, result: 'OK' | 'FAILED', detail?: string) => void;
type Log = { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };
export interface StorageDeps {
  store: StorageStore; garage: Garage | null; docker: Docker; compute: ComputeStore; computeReconciler: ComputeReconciler;
  audit: Audit; log: Log; s3Endpoint: string;
}

const MAX_UPLOAD = 1024 ** 3; // 1 GB per file
const BucketName = z.string().min(1).max(80);
const VolId = z.string().regex(/^vol-[0-9a-f]{8}$/, 'expected a vol- id');

/** Plain words for Garage's errors. */
function friendly(e: unknown): Error {
  if (!(e instanceof GarageError)) return e as Error;
  const map: Record<string, [number, string]> = {
    BucketAlreadyExists: [409, 'A bucket with that name already exists.'],
    NoSuchBucket: [404, 'That bucket does not exist.'],
    BucketNotEmpty: [409, 'The bucket still has objects. Delete them first.'],
    QuotaExceeded: [409, 'The bucket is full: this would go over its size limit.'],
    NoSuchKey: [404, 'That object does not exist.'],
  };
  const [status, msg] = map[e.code] ?? [e.status >= 500 ? 502 : e.status, `Storage said: ${e.message}`];
  return new HttpError(status, msg);
}

export function registerStorageRoutes(app: FastifyInstance, d: StorageDeps): { start: () => void; stop: () => void; buckets: () => Promise<BucketView[]> } {
  const { store, garage, docker, compute, audit } = d;
  const who = (req: FastifyRequest) => req.user!.username;
  const need = (): Garage => { if (!garage) throw new HttpError(503, 'Bucket storage (Garage) is not configured on this host.'); return garage; };

  // Streams for uploads: the body is passed through untouched (size checked from content-length).
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));

  // ------------------------------------------------------------ status + bootstrap
  let ready = false;
  let lastErr: string | null = null;
  const bootstrap = async () => {
    if (!garage || ready) return;
    try {
      if (await garage.ensureLayout()) d.log.info({}, 'garage: single-node layout applied');
      await garage.ensureOwnKey();
      const fixed = await garage.ensureOwnAccess();
      if (fixed.length) d.log.warn({ buckets: fixed }, 'garage: hc-api key had lost access (new HC_S3_KEY_ID?); access restored');
      ready = true; lastErr = null;
    } catch (e) { lastErr = String((e as Error).message ?? e); }
  };
  const status = cached(async (): Promise<StorageStatus> => {
    if (!garage) return { garage: 'off', s3Endpoint: d.s3Endpoint, region: 'home-1', detail: 'not configured' };
    await bootstrap();
    try { const h = await garage.health(); return { garage: h.status === 'healthy' ? 'ok' : 'down', s3Endpoint: d.s3Endpoint, region: 'home-1', detail: h.status }; }
    catch (e) { return { garage: 'down', s3Endpoint: d.s3Endpoint, region: 'home-1', detail: lastErr ?? String((e as Error).message) }; }
  }, 5000);
  app.get('/v1/storage/status', () => status());

  // ------------------------------------------------------------ buckets
  const bucketList = cached(async (): Promise<BucketView[]> => {
    const g = need();
    await bootstrap();
    const list = await g.listBuckets();
    const infos = await Promise.all(list.map((b) => g.bucketById(b.id)));
    const out: BucketView[] = infos.map((i) => ({
      name: i.globalAliases[0] ?? i.id.slice(0, 12), id: i.id, createdAt: Date.parse(i.created), objects: i.objects, bytes: i.bytes,
      quotaBytes: i.quotas.maxSize, keys: i.keys.filter((k) => k.accessKeyId !== g.keyId).map((k) => ({ id: k.accessKeyId, name: k.name })),
    }));
    return out.sort((a, b) => a.name.localeCompare(b.name));
    // Asked by the metrics scrape (15 s), the Overview (15 s) and the bucket pages (10 s): a 3 s cache always missed.
    // Changes made here refresh it at once (fresh()); uploads from the aws CLI show up within 30 s.
  }, 30_000, { stale: true });
  const fresh = () => bucketList.refresh();
  const bucket = async (name: string) => {
    const b = (await bucketList()).find((x) => x.name === name);
    if (!b) throw new HttpError(404, `There is no bucket called ${name}.`);
    return b;
  };

  app.get('/v1/buckets', async () => { try { return await bucketList(); } catch (e) { throw friendly(e); } });

  app.post('/v1/buckets', async (req) => {
    const b = z.object({ name: BucketName, quotaGiB: z.number().min(0.1).max(500).nullable().optional() }).parse(req.body);
    const c = checkBucketName(b.name, (await bucketList().catch(() => [])).map((x) => x.name));
    if (!c.ok) throw new HttpError(400, `Name: ${c.error}${c.fix ? ` Try "${c.fix}".` : ''}`);
    try {
      await need().createBucket(b.name, b.quotaGiB ? Math.round(b.quotaGiB * 1024 ** 3) : null);
      audit(req, who(req), 'CreateBucket', b.name, 'OK', b.quotaGiB ? `limit ${b.quotaGiB} GB` : 'no limit');
      await fresh();
      return bucket(b.name);
    } catch (e) { throw friendly(e); }
  });

  app.post('/v1/buckets/:name/quota', async (req) => {
    const { name } = z.object({ name: BucketName }).parse(req.params);
    const { quotaGiB } = z.object({ quotaGiB: z.number().min(0.1).max(500).nullable() }).parse(req.body);
    const b = await bucket(name);
    if (quotaGiB && quotaGiB * 1024 ** 3 < b.bytes) throw new HttpError(409, `${name} already holds ${formatMem(b.bytes)}; the limit can't be smaller than that.`);
    try { await need().setQuota(b.id, quotaGiB ? Math.round(quotaGiB * 1024 ** 3) : null); } catch (e) { throw friendly(e); }
    audit(req, who(req), 'SetBucketQuota', name, 'OK', quotaGiB ? `${quotaGiB} GB` : 'no limit');
    await fresh();
    return bucket(name);
  });

  app.delete('/v1/buckets/:name', async (req) => {
    const { name } = z.object({ name: BucketName }).parse(req.params);
    const b = await bucket(name);
    if (b.objects > 0) throw new HttpError(409, `${name} still has ${b.objects} object(s). Delete them first; HomeCloud never deletes your files in bulk by accident.`);
    try {
      for (const k of b.keys) await need().deleteKey(k.id);
      await need().deleteBucket(b.id);
    } catch (e) { throw friendly(e); }
    for (const s of store.shares(name)) store.revokeShare(s.id);
    audit(req, who(req), 'DeleteBucket', name, 'OK');
    await fresh();
    return { ok: true };
  });

  // ------------------------------------------------------------ objects
  app.get('/v1/buckets/:name/objects', async (req): Promise<ObjectListView> => {
    const { name } = z.object({ name: BucketName }).parse(req.params);
    const q = z.object({ prefix: z.string().max(1024).default(''), token: z.string().max(2048).optional() }).parse(req.query);
    await bucket(name);
    try {
      const r = await need().list(name, q.prefix, q.token);
      return {
        prefix: q.prefix, folders: r.prefixes, next: r.next,
        objects: r.objects.filter((o) => o.key !== q.prefix).map((o) => ({ key: o.key, name: o.key.slice(q.prefix.length), size: o.size, lastModified: Date.parse(o.lastModified) })),
      };
    } catch (e) { throw friendly(e); }
  });

  app.put('/v1/buckets/:name/objects', { bodyLimit: MAX_UPLOAD + 1 }, async (req) => {
    const { name } = z.object({ name: BucketName }).parse(req.params);
    const { key } = z.object({ key: z.string().min(1).max(1024) }).parse(req.query);
    if (/^\/|\.\.\/|\/\//.test(key)) throw new HttpError(400, 'File name: no leading "/", "../" or "//".');
    const size = Number(req.headers['content-length'] ?? NaN);
    if (!Number.isFinite(size)) throw new HttpError(411, 'Upload size unknown (missing Content-Length).');
    if (size > MAX_UPLOAD) throw new HttpError(413, `Files up to 1 GB can be uploaded from the Console (this one is ${formatMem(size)}). Use the aws CLI for bigger ones.`);
    const b = await bucket(name);
    if (b.quotaBytes !== null && b.bytes + size > b.quotaBytes) {
      throw new HttpError(409, `Not enough room in ${name}: this file is ${formatMem(size)}, but only ${formatMem(Math.max(0, b.quotaBytes - b.bytes))} of its ${formatMem(b.quotaBytes)} limit is free.`);
    }
    try { await need().put(name, key, req.body as Readable, size, String(req.headers['x-file-type'] ?? 'application/octet-stream')); }
    catch (e) { throw friendly(e); }
    audit(req, who(req), 'PutObject', name, 'OK', `${key} (${formatMem(size)})`);
    await fresh();
    return { ok: true, key, size };
  });

  const SAFE_INLINE = /^(image\/(png|jpe?g|gif|webp|avif|bmp)|video\/[\w.+-]+|audio\/[\w.+-]+|text\/plain)\s*(;|$)/i;
  const streamOut = async (bucketName: string, key: string, reply: import('fastify').FastifyReply, inline = false) => {
    const r = await need().get(bucketName, key).catch((e) => { throw friendly(e); });
    if (!r || !r.body) throw new HttpError(404, 'That file does not exist (any more).');
    const file = key.split('/').pop() ?? 'download';
    const type = r.headers.get('content-type') ?? 'application/octet-stream';
    // Files are served on the Console's own address, and their type comes from whoever uploaded them. Only types
    // that can't run code open in the browser; HTML, SVG, JS and the rest download. The sandbox CSP stops scripts
    // even if a browser decides to render something anyway (security review 2026-12-12, H2).
    const viewable = inline && SAFE_INLINE.test(type);
    reply.header('content-type', type);
    if (r.headers.get('content-length')) reply.header('content-length', r.headers.get('content-length')!);
    reply.header('content-disposition', `${viewable ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file)}`);
    reply.header('content-security-policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'");
    reply.header('x-content-type-options', 'nosniff');
    return reply.send(Readable.fromWeb(r.body as import('node:stream/web').ReadableStream));
  };

  app.get('/v1/buckets/:name/object', async (req, reply) => {
    const { name } = z.object({ name: BucketName }).parse(req.params);
    const { key } = z.object({ key: z.string().min(1).max(1024) }).parse(req.query);
    return streamOut(name, key, reply);
  });

  app.delete('/v1/buckets/:name/object', async (req) => {
    const { name } = z.object({ name: BucketName }).parse(req.params);
    const { key } = z.object({ key: z.string().min(1).max(1024) }).parse(req.query);
    try { await need().del(name, key); } catch (e) { throw friendly(e); }
    audit(req, who(req), 'DeleteObject', name, 'OK', key);
    await fresh();
    return { ok: true };
  });

  // ------------------------------------------------------------ access keys (for the aws CLI)
  app.post('/v1/buckets/:name/keys', async (req) => {
    const { name } = z.object({ name: BucketName }).parse(req.params);
    const b = z.object({ label: z.string().min(1).max(40) }).parse(req.body);
    const bk = await bucket(name);
    try {
      const k = await need().createKey(bk.id, `${name}: ${b.label}`);
      audit(req, who(req), 'CreateAccessKey', name, 'OK', `${k.accessKeyId} (${b.label})`);
      await fresh();
      return { ...k, note: 'Copy the secret now: HomeCloud does not store it and cannot show it again.' };
    } catch (e) { throw friendly(e); }
  });

  app.delete('/v1/buckets/:name/keys/:id', async (req) => {
    const { name, id } = z.object({ name: BucketName, id: z.string().regex(/^GK[0-9a-f]{24}$/) }).parse(req.params);
    const bk = await bucket(name);
    if (!bk.keys.some((k) => k.id === id)) throw new HttpError(404, 'That key does not belong to this bucket.');
    try { await need().deleteKey(id); } catch (e) { throw friendly(e); }
    audit(req, who(req), 'DeleteAccessKey', name, 'OK', id);
    await fresh();
    return { ok: true };
  });

  // ------------------------------------------------------------ share links
  app.post('/v1/buckets/:name/shares', async (req) => {
    const { name } = z.object({ name: BucketName }).parse(req.params);
    const b = z.object({ key: z.string().min(1).max(1024), expiry: z.enum(Object.keys(SHARE_EXPIRY) as [keyof typeof SHARE_EXPIRY]) }).parse(req.body);
    await bucket(name);
    const s = store.createShare(name, b.key, b.expiry, who(req));
    audit(req, who(req), 'CreateShareLink', name, 'OK', `${b.key} · expires in ${b.expiry}`);
    return s;
  });
  app.get('/v1/shares', async (req) => store.shares(z.object({ bucket: z.string().optional() }).parse(req.query).bucket));
  app.delete('/v1/shares/:id', async (req) => {
    const { id } = z.object({ id: z.string().regex(/^shr-[0-9a-f]{8}$/) }).parse(req.params);
    const s = store.revokeShare(id);
    audit(req, who(req), 'RevokeShareLink', s.bucket, 'OK', s.key);
    return { ok: true };
  });

  // Public: the random token is the key (like a presigned URL). Outside /v1, so no session is needed.
  app.get('/share/:token', { logLevel: 'warn' }, async (req, reply) => {
    const { token } = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{20,40}$/) }).parse(req.params);
    const s = store.useShare(token);
    if (!s) return reply.code(410).type('text/plain; charset=utf-8').send('This HomeCloud link has expired or was revoked. Ask for a new one.');
    audit(req, 'share-link', 'DownloadShared', s.bucket, 'OK', s.key);
    return streamOut(s.bucket, s.key, reply, true);
  });

  // ------------------------------------------------------------ volumes
  app.get('/v1/volumes', async () => store.volumeRows().map((v) => store.volumeView(v)));

  app.post('/v1/volumes', async (req) => {
    const b = z.object({ name: z.string().min(1).max(40), quotaGiB: z.number() }).parse(req.body);
    const v = store.createVolume(b.name, b.quotaGiB);
    try { await docker.createVolume(volumeName(v.id), { 'hc.kind': 'volume', 'hc.id': v.id, 'hc.name': v.name }); }
    catch (e) { store.deleteVolumeRow(v.id); throw new HttpError(502, `Docker couldn't create the volume: ${(e as Error).message.slice(0, 160)}`); }
    audit(req, who(req), 'CreateVolume', v.id, 'OK', `${v.name} · limit ${b.quotaGiB} GB`);
    return store.volumeView(v);
  });

  const instOf = (id: string) => { const r = compute.instanceRow(id); return { id: r.id, name: r.name, desired: r.desired, state: r.state }; };

  app.post('/v1/volumes/:id/attach', async (req) => {
    const { id } = z.object({ id: VolId }).parse(req.params);
    const b = z.object({ instanceId: z.string().regex(/^i-[0-9a-f]{8}$/), path: z.string().max(120) }).parse(req.body);
    const v = store.attach(id, instOf(b.instanceId), b.path);
    audit(req, who(req), 'AttachVolume', id, 'OK', `${v.name} → ${instOf(b.instanceId).name}:${v.mount_path}`);
    d.computeReconciler.kick();
    return store.volumeView(v);
  });

  app.post('/v1/volumes/:id/detach', async (req) => {
    const { id } = z.object({ id: VolId }).parse(req.params);
    const cur = store.volumeRow(id);
    const v = store.detach(id, cur.instance_id ? instOf(cur.instance_id) : null);
    audit(req, who(req), 'DetachVolume', id, 'OK', v.name);
    d.computeReconciler.kick();
    return store.volumeView(v);
  });

  app.delete('/v1/volumes/:id', async (req) => {
    const { id } = z.object({ id: VolId }).parse(req.params);
    const v = store.volumeRow(id);
    if (v.instance_id) throw new HttpError(409, `${v.name} is attached to an instance. Detach it first.`);
    try { await docker.removeVolume(volumeName(id)); }
    catch (e) {
      const m = String((e as Error).message);
      if (/in use/i.test(m)) throw new HttpError(409, `${v.name} is still in use by a container that is shutting down. Try again in a few seconds.`);
      if (!/no such volume|404/i.test(m)) throw new HttpError(502, `Docker couldn't delete it: ${m.slice(0, 160)}`);
    }
    store.deleteVolumeRow(id);
    audit(req, who(req), 'DeleteVolume', id, 'OK', v.name);
    return { ok: true };
  });

  // Soft quota: measure every 60 s (Docker can't enforce a size on a plain volume).
  let timer: NodeJS.Timeout | null = null;
  let lastUsageErr = '';
  const measure = async () => {
    store.purgeExpiredShares();
    if (store.volumeRows().length === 0) return;
    try {
      const usage = await docker.volumeUsage();
      for (const v of store.volumeRows()) {
        const bytes = usage.get(volumeName(v.id));
        if (bytes === undefined) continue;
        const wasOver = v.used_bytes !== null && v.used_bytes > v.quota_bytes;
        store.setUsage(v.id, bytes);
        if (!wasOver && bytes > v.quota_bytes) audit(null, 'storage', 'VolumeOverQuota', v.id, 'FAILED', `${v.name}: ${formatMem(bytes)} of ${formatMem(v.quota_bytes)}`);
      }
      lastUsageErr = '';
    } catch (e) {
      const m = String(e);
      if (m !== lastUsageErr) d.log.warn({ err: m }, 'volume usage check failed'); // once per distinct error
      lastUsageErr = m;
    }
  };
  return {
    buckets: () => (garage ? bucketList() : Promise.resolve([])),
    start: () => { void bootstrap(); void measure(); timer = setInterval(() => void measure(), 60_000); },
    stop: () => { if (timer) clearInterval(timer); },
  };
}
