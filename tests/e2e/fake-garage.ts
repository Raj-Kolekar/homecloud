// In-memory stand-in for Garage (admin API v2 + the few S3 calls hc-api makes), for the throwaway e2e/demo stack.
// Signatures are not checked: this only lives on 127.0.0.1 inside a test process.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

interface Bucket {
  id: string; created: string; alias: string; quota: number | null;
  keys: { accessKeyId: string; name: string; permissions: { read: boolean; write: boolean; owner: boolean } }[];
  objects: Map<string, { body: Buffer; type: string; at: string }>;
}

const body = (req: IncomingMessage) => new Promise<Buffer>((res) => { const c: Buffer[] = []; req.on('data', (x) => c.push(x)); req.on('end', () => res(Buffer.concat(c))); });
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function fakeGarage() {
  const buckets = new Map<string, Bucket>();
  const keys = new Map<string, string>(); // id -> name
  const view = (b: Bucket) => ({
    id: b.id, created: b.created, globalAliases: [b.alias], objects: b.objects.size,
    bytes: [...b.objects.values()].reduce((n, o) => n + o.body.length, 0),
    quotas: { maxSize: b.quota, maxObjects: null }, keys: b.keys,
  });
  const find = (q: URLSearchParams) => [...buckets.values()].find((b) => b.id === q.get('id') || b.alias === q.get('globalAlias'));

  const admin = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://x');
    const raw = await body(req);
    const j = raw.length ? JSON.parse(raw.toString()) as Record<string, unknown> : {};
    const send = (code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(v === undefined ? '' : JSON.stringify(v)); };
    const nf = () => send(404, { code: 'NoSuchBucket', message: 'Bucket not found' });
    switch (u.pathname) {
      case '/v2/GetClusterHealth': return send(200, { status: 'healthy', storageNodes: 1 });
      case '/v2/GetClusterStatus': return send(200, { layoutVersion: 1, nodes: [{ id: 'node-1', role: { zone: 'home' } }] });
      case '/v2/GetKeyInfo': return keys.has(u.searchParams.get('id') ?? '') ? send(200, { accessKeyId: u.searchParams.get('id'), buckets: [] }) : send(404, { code: 'NoSuchKey', message: 'no key' });
      case '/v2/ImportKey': keys.set(String(j.accessKeyId), String(j.name)); return send(200, {});
      case '/v2/CreateKey': { const id = `GK${randomBytes(12).toString('hex')}`; keys.set(id, String(j.name)); return send(200, { accessKeyId: id, secretAccessKey: randomBytes(32).toString('hex') }); }
      case '/v2/DeleteKey': keys.delete(u.searchParams.get('id') ?? ''); return send(200, {});
      case '/v2/ListBuckets': return send(200, [...buckets.values()].map((b) => ({ id: b.id, globalAliases: [b.alias], created: b.created })));
      case '/v2/GetBucketInfo': { const b = find(u.searchParams); return b ? send(200, view(b)) : nf(); }
      case '/v2/CreateBucket': {
        const alias = String(j.globalAlias);
        if ([...buckets.values()].some((b) => b.alias === alias)) return send(409, { code: 'BucketAlreadyExists', message: 'Bucket already exists' });
        const b: Bucket = { id: randomBytes(16).toString('hex'), created: new Date().toISOString(), alias, quota: null, keys: [], objects: new Map() };
        buckets.set(b.id, b);
        return send(200, view(b));
      }
      case '/v2/UpdateBucket': { const b = find(u.searchParams); if (!b) return nf(); b.quota = (j.quotas as { maxSize: number | null } | undefined)?.maxSize ?? b.quota; return send(200, view(b)); }
      case '/v2/AllowBucketKey': {
        const b = buckets.get(String(j.bucketId)); if (!b) return nf();
        b.keys = b.keys.filter((k) => k.accessKeyId !== j.accessKeyId);
        b.keys.push({ accessKeyId: String(j.accessKeyId), name: keys.get(String(j.accessKeyId)) ?? '', permissions: j.permissions as Bucket['keys'][number]['permissions'] });
        return send(200, view(b));
      }
      case '/v2/DeleteBucket': { const b = find(u.searchParams); if (!b) return nf(); if (b.objects.size) return send(409, { code: 'BucketNotEmpty', message: 'Bucket is not empty' }); buckets.delete(b.id); return send(200, {}); }
      default: return send(404, { code: 'NotFound', message: u.pathname });
    }
  });

  const s3 = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://x');
    const [, alias = '', ...rest] = decodeURIComponent(u.pathname).split('/');
    const key = rest.join('/');
    const b = [...buckets.values()].find((x) => x.alias === alias);
    const err = (code: number, c: string) => { res.writeHead(code, { 'content-type': 'application/xml' }); res.end(`<Error><Code>${c}</Code><Message>${c}</Message></Error>`); };
    if (!b) { await body(req); return err(404, 'NoSuchBucket'); }
    if (req.method === 'GET' && !key) {
      const prefix = u.searchParams.get('prefix') ?? '', delim = u.searchParams.get('delimiter');
      const contents: string[] = [], prefixes = new Set<string>();
      for (const [k, o] of [...b.objects].sort((a, c) => a[0].localeCompare(c[0]))) {
        if (!k.startsWith(prefix)) continue;
        const restKey = k.slice(prefix.length);
        if (delim && restKey.includes(delim)) { prefixes.add(prefix + restKey.slice(0, restKey.indexOf(delim) + 1)); continue; }
        contents.push(`<Contents><Key>${xml(k)}</Key><Size>${o.body.length}</Size><LastModified>${o.at}</LastModified></Contents>`);
      }
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(`<ListBucketResult>${contents.join('')}${[...prefixes].map((p) => `<CommonPrefixes><Prefix>${xml(p)}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`);
      return;
    }
    const copyFrom = req.headers['x-amz-copy-source'];
    if (req.method === 'PUT' && typeof copyFrom === 'string') { // CopyObject (HomeCloud's versions)
      await body(req);
      const src = b.objects.get(decodeURIComponent(copyFrom).replace(/^\/[^/]+\//, ''));
      if (!src) return err(404, 'NoSuchKey');
      b.objects.set(key, { ...src, at: new Date().toISOString() });
      res.writeHead(200, { 'content-type': 'application/xml' }); res.end('<CopyObjectResult></CopyObjectResult>'); return;
    }
    if (req.method === 'PUT') { b.objects.set(key, { body: await body(req), type: String(req.headers['content-type'] ?? 'application/octet-stream'), at: new Date().toISOString() }); res.writeHead(200); res.end(); return; }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const o = b.objects.get(key); if (!o) return err(404, 'NoSuchKey');
      res.writeHead(200, { 'content-type': o.type, 'content-length': String(o.body.length) }); res.end(req.method === 'HEAD' ? undefined : o.body); return;
    }
    if (req.method === 'DELETE') { b.objects.delete(key); res.writeHead(204); res.end(); return; }
    err(405, 'MethodNotAllowed');
  });

  await new Promise<void>((r) => admin.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => s3.listen(0, '127.0.0.1', r));
  return {
    adminUrl: `http://127.0.0.1:${(admin.address() as AddressInfo).port}`,
    s3Url: `http://127.0.0.1:${(s3.address() as AddressInfo).port}`,
    close: () => { admin.close(); s3.close(); },
  };
}
