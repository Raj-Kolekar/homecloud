// Garage: admin API v2 (layout, buckets, keys) + the few S3 calls the Console needs (list, put, get, delete).
// Shapes checked against Garage v2.1.0 on 2026-12-10 (docs/v2/02-phase-plans.md).
import type { Readable } from 'node:stream';
import { signRequest, uriEncode, type Creds } from './sigv4.ts';

export class GarageError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface GBucket {
  id: string; created: string; globalAliases: string[]; objects: number; bytes: number;
  quotas: { maxSize: number | null; maxObjects: number | null };
  keys: { accessKeyId: string; name: string; permissions: { read: boolean; write: boolean; owner: boolean } }[];
}
export interface GObject { key: string; size: number; lastModified: string }

export class Garage {
  private admin: string;
  private s3: string;
  private token: string;
  private creds: Creds;

  constructor(o: { adminUrl: string; s3Url: string; adminToken: string; keyId: string; secret: string; region?: string }) {
    this.admin = o.adminUrl.replace(/\/$/, '');
    this.s3 = o.s3Url.replace(/\/$/, '');
    this.token = o.adminToken;
    this.creds = { accessKeyId: o.keyId, secretAccessKey: o.secret, region: o.region ?? 'home-1' };
  }

  get keyId(): string { return this.creds.accessKeyId; }

  // ------------------------------------------------------------ admin API
  private async a<T>(path: string, body?: unknown): Promise<T> {
    const r = await fetch(`${this.admin}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const t = await r.text();
    if (!r.ok) {
      let code = 'Error', msg = t.slice(0, 200);
      try { const j = JSON.parse(t) as { code: string; message: string }; code = j.code; msg = j.message; } catch { /* plain text */ }
      throw new GarageError(r.status, code, msg);
    }
    return (t ? JSON.parse(t) : null) as T;
  }

  async health(): Promise<{ status: string; storageNodes: number }> {
    return this.a('/v2/GetClusterHealth');
  }

  /** First start: give the single node a role (zone "home") and apply the layout. No-op once done. */
  async ensureLayout(capacityBytes = 100e9): Promise<boolean> {
    const st = await this.a<{ layoutVersion: number; nodes: { id: string; role: unknown }[] }>('/v2/GetClusterStatus');
    if (st.layoutVersion > 0 && st.nodes[0]?.role) return false;
    const node = st.nodes[0];
    if (!node) throw new GarageError(503, 'NoNode', 'Garage reports no node yet');
    await this.a('/v2/UpdateClusterLayout', { roles: [{ id: node.id, zone: 'home', capacity: capacityBytes, tags: [] }] });
    const lay = await this.a<{ version: number }>('/v2/GetClusterLayout');
    await this.a('/v2/ApplyClusterLayout', { version: lay.version + 1 });
    return true;
  }

  /** hc-api's own key (from secrets/hc.env). Imported once; Garage keeps it after that. */
  async ensureOwnKey(): Promise<void> {
    try { await this.a(`/v2/GetKeyInfo?id=${encodeURIComponent(this.creds.accessKeyId)}`); }
    catch (e) {
      if (!(e instanceof GarageError) || e.status !== 404) throw e;
      await this.a('/v2/ImportKey', { accessKeyId: this.creds.accessKeyId, secretAccessKey: this.creds.secretAccessKey, name: 'hc-console (HomeCloud)' });
    }
  }

  /**
   * hc-api manages every bucket, so its own key needs read/write/owner on all of them. If secrets/hc.env gets a new
   * HC_S3_KEY_ID (file recreated), buckets made with the old key would otherwise answer 403 to everything.
   * Returns the bucket names that were repaired.
   */
  async ensureOwnAccess(): Promise<string[]> {
    const fixed: string[] = [];
    for (const b of await this.listBuckets()) {
      const info = await this.bucketById(b.id);
      const mine = info.keys.find((k) => k.accessKeyId === this.creds.accessKeyId)?.permissions;
      if (mine?.read && mine.write && mine.owner) continue;
      await this.a('/v2/AllowBucketKey', { bucketId: b.id, accessKeyId: this.creds.accessKeyId, permissions: { read: true, write: true, owner: true } });
      fixed.push(info.globalAliases[0] ?? b.id);
    }
    return fixed;
  }

  listBuckets(): Promise<{ id: string; globalAliases: string[]; created: string }[]> { return this.a('/v2/ListBuckets'); }
  bucket(name: string): Promise<GBucket> { return this.a(`/v2/GetBucketInfo?globalAlias=${encodeURIComponent(name)}`); }
  bucketById(id: string): Promise<GBucket> { return this.a(`/v2/GetBucketInfo?id=${encodeURIComponent(id)}`); }

  async createBucket(name: string, maxSize: number | null): Promise<GBucket> {
    const b = await this.a<GBucket>('/v2/CreateBucket', { globalAlias: name });
    if (maxSize) await this.a(`/v2/UpdateBucket?id=${b.id}`, { quotas: { maxSize, maxObjects: null } });
    await this.a('/v2/AllowBucketKey', { bucketId: b.id, accessKeyId: this.creds.accessKeyId, permissions: { read: true, write: true, owner: true } });
    return this.bucketById(b.id);
  }

  setQuota(id: string, maxSize: number | null): Promise<GBucket> {
    return this.a(`/v2/UpdateBucket?id=${id}`, { quotas: { maxSize, maxObjects: null } });
  }

  deleteBucket(id: string): Promise<void> { return this.a(`/v2/DeleteBucket?id=${id}`, {}); }

  /** A key for the `aws` CLI with read+write on one bucket. The secret is returned once and never stored by HomeCloud. */
  async createKey(bucketId: string, name: string): Promise<{ accessKeyId: string; secretAccessKey: string }> {
    const k = await this.a<{ accessKeyId: string; secretAccessKey: string }>('/v2/CreateKey', { name });
    await this.a('/v2/AllowBucketKey', { bucketId, accessKeyId: k.accessKeyId, permissions: { read: true, write: true, owner: false } });
    return { accessKeyId: k.accessKeyId, secretAccessKey: k.secretAccessKey };
  }

  deleteKey(id: string): Promise<void> { return this.a(`/v2/DeleteKey?id=${encodeURIComponent(id)}`, {}); }

  // ------------------------------------------------------------ S3 API (path style)
  private async s(method: string, bucket: string, key: string, o: { query?: Record<string, string>; headers?: Record<string, string>; body?: Readable | Buffer; timeoutMs?: number } = {}): Promise<Response> {
    const url = new URL(this.s3);
    const path = `/${bucket}${key ? `/${key}` : ''}`;
    const auth = signRequest({ method, path, query: o.query, headers: { host: url.host, ...(o.headers ?? {}) }, creds: this.creds });
    const qs = Object.entries(o.query ?? {}).map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`).join('&');
    const enc = uriEncode(path, true);
    const init: RequestInit & { duplex?: 'half' } = {
      method, headers: { ...(o.headers ?? {}), ...auth }, signal: AbortSignal.timeout(o.timeoutMs ?? 30_000),
      ...(o.body ? { body: o.body as unknown as BodyInit, duplex: 'half' } : {}),
    };
    const r = await fetch(`${this.s3}${enc}${qs ? `?${qs}` : ''}`, init);
    if (!r.ok && r.status !== 404) {
      const t = await r.text();
      const code = /<Code>([^<]+)<\/Code>/.exec(t)?.[1] ?? `HTTP${r.status}`;
      const msg = /<Message>([^<]+)<\/Message>/.exec(t)?.[1] ?? t.slice(0, 200);
      throw new GarageError(r.status, code, msg);
    }
    return r;
  }

  /** One "folder" level: objects and sub-prefixes under `prefix`. */
  async list(bucket: string, prefix = '', token?: string): Promise<{ objects: GObject[]; prefixes: string[]; next: string | null }> {
    const q: Record<string, string> = { 'list-type': '2', delimiter: '/', 'max-keys': '500', prefix };
    if (token) q['continuation-token'] = token;
    const xml = await (await this.s('GET', bucket, '', { query: q })).text();
    const objects = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map((m) => ({
      key: unxml(/<Key>([\s\S]*?)<\/Key>/.exec(m[1]!)?.[1] ?? ''),
      size: Number(/<Size>(\d+)<\/Size>/.exec(m[1]!)?.[1] ?? 0),
      lastModified: /<LastModified>([^<]+)<\/LastModified>/.exec(m[1]!)?.[1] ?? '',
    }));
    const prefixes = [...xml.matchAll(/<CommonPrefixes>\s*<Prefix>([\s\S]*?)<\/Prefix>/g)].map((m) => unxml(m[1]!));
    const next = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] ?? null;
    return { objects, prefixes, next };
  }

  /** Every object in a bucket (or under `prefix`), all levels (backups, versions). */
  async listAll(bucket: string, prefix = ''): Promise<GObject[]> {
    const out: GObject[] = [];
    let token: string | null = null;
    do {
      const q: Record<string, string> = { 'list-type': '2', 'max-keys': '1000' };
      if (prefix) q.prefix = prefix;
      if (token) q['continuation-token'] = token;
      const xml = await (await this.s('GET', bucket, '', { query: q })).text();
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        out.push({ key: unxml(/<Key>([\s\S]*?)<\/Key>/.exec(m[1]!)?.[1] ?? ''), size: Number(/<Size>(\d+)<\/Size>/.exec(m[1]!)?.[1] ?? 0), lastModified: /<LastModified>([^<]+)<\/LastModified>/.exec(m[1]!)?.[1] ?? '' });
      }
      token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] ?? null;
    } while (token);
    return out;
  }

  async put(bucket: string, key: string, body: Readable, size: number, contentType: string): Promise<void> {
    const r = await this.s('PUT', bucket, key, { body, headers: { 'content-length': String(size), 'content-type': contentType || 'application/octet-stream' }, timeoutMs: 30 * 60_000 });
    if (!r.ok) throw new GarageError(r.status, 'PutFailed', 'upload failed');
  }

  /** An empty folder, the way S3 consoles make one: a 0-byte object ending in "/". */
  async putFolder(bucket: string, key: string): Promise<void> {
    const r = await this.s('PUT', bucket, key, { body: Buffer.alloc(0), headers: { 'content-type': 'application/x-directory' } });
    if (!r.ok) throw new GarageError(r.status, 'PutFailed', 'could not create the folder');
  }

  /** Streams the object (null if it doesn't exist). */
  async get(bucket: string, key: string): Promise<Response | null> {
    const r = await this.s('GET', bucket, key, { timeoutMs: 30 * 60_000 });
    return r.status === 404 ? null : r;
  }

  async del(bucket: string, key: string): Promise<void> {
    await this.s('DELETE', bucket, key);
  }

  async exists(bucket: string, key: string): Promise<boolean> {
    return (await this.s('HEAD', bucket, key)).ok;
  }

  /** Server-side copy inside a bucket (S3 CopyObject): no bytes pass through hc-api. */
  async copy(bucket: string, from: string, to: string): Promise<void> {
    const r = await this.s('PUT', bucket, to, { headers: { 'x-amz-copy-source': uriEncode(`/${bucket}/${from}`, true) }, timeoutMs: 10 * 60_000 });
    if (!r.ok) throw new GarageError(r.status, 'NoSuchKey', `${from} does not exist`);
  }
}

const unxml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
