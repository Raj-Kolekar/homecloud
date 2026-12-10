// AWS Signature Version 4 with node:crypto only (no SDK): S3 requests to Garage, API-key checks, the hc CLI.
// Node only: not exported from index.ts, so the Console bundle never pulls in node:crypto.
// Reference: AWS "Authenticating Requests (AWS Signature Version 4)". Payloads are sent UNSIGNED-PAYLOAD so uploads
// can stream; the request itself (method, path, query, headers) is still signed.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export interface Creds { accessKeyId: string; secretAccessKey: string; region: string }

const sha256hex = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s).digest();

/** RFC 3986 encoding as S3 wants it (keep `/` in paths when asked). */
export function uriEncode(s: string, keepSlash = false): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).replace(/%2F/g, keepSlash ? '/' : '%2F');
}

export function amzDate(d = new Date()): string {
  return d.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

/**
 * Returns the headers to add (Authorization, x-amz-date, x-amz-content-sha256).
 * `headers` must include `host`; header names are lower-cased here.
 */
export function signRequest(p: {
  method: string; path: string; query?: Record<string, string>; headers: Record<string, string>; payloadHash?: string; creds: Creds; date?: Date;
}): Record<string, string> {
  const date = amzDate(p.date);
  const day = date.slice(0, 8);
  const payloadHash = p.payloadHash ?? 'UNSIGNED-PAYLOAD';
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.headers)) headers[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  headers['x-amz-date'] = date;
  headers['x-amz-content-sha256'] = payloadHash;
  const names = Object.keys(headers).sort();
  const canonicalQuery = Object.entries(p.query ?? {}).map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = [
    p.method.toUpperCase(), uriEncode(p.path, true), canonicalQuery,
    names.map((n) => `${n}:${headers[n]}\n`).join(''), names.join(';'), payloadHash,
  ].join('\n');
  const scope = `${day}/${p.creds.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', date, scope, sha256hex(canonical)].join('\n');
  const kDate = hmac(`AWS4${p.creds.secretAccessKey}`, day);
  const kSigning = hmac(hmac(hmac(kDate, p.creds.region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(toSign).digest('hex');
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${p.creds.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
    'x-amz-date': date,
    'x-amz-content-sha256': payloadHash,
  };
}

export const EMPTY_SHA256 = sha256hex('');

// ------------------------------------------------------------------ verification (Phase 6 API keys)
export interface SigInput {
  method: string; path: string; query: Record<string, string | string[] | undefined>;
  headers: Record<string, string | string[] | undefined>; body: string | Buffer;
}
export interface SigParts { keyId: string; day: string; region: string; service: string; signedHeaders: string[]; signature: string }

export function parseAuth(h: string | undefined): SigParts | null {
  const m = /^AWS4-HMAC-SHA256\s+Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request,\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]{64})$/.exec(h ?? '');
  return m ? { keyId: m[1]!, day: m[2]!, region: m[3]!, service: m[4]!, signedHeaders: m[5]!.split(';'), signature: m[6]! } : null;
}

/** Checks a SigV4-signed request against the key's secret. Returns a plain-word reason when it doesn't match. */
export function verify(input: SigInput, parts: SigParts, secret: string, now = Date.now()): string | null {
  const h = (n: string) => { const v = input.headers[n]; return Array.isArray(v) ? v.join(',') : v; };
  const date = h('x-amz-date');
  if (!date || !/^\d{8}T\d{6}Z$/.test(date)) return 'missing x-amz-date';
  const t = Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`);
  if (Math.abs(now - t) > 15 * 60_000) return 'the request time is more than 15 minutes off (check the clock)';
  if (date.slice(0, 8) !== parts.day) return 'credential date and x-amz-date differ';
  if (!parts.signedHeaders.includes('host')) return 'host must be signed';
  const payloadHash = h('x-amz-content-sha256') && h('x-amz-content-sha256') !== 'UNSIGNED-PAYLOAD'
    ? h('x-amz-content-sha256')! : createHash('sha256').update(input.body).digest('hex');
  if (h('x-amz-content-sha256') && h('x-amz-content-sha256') !== 'UNSIGNED-PAYLOAD' && createHash('sha256').update(input.body).digest('hex') !== payloadHash) return 'body does not match its hash';
  const q = Object.entries(input.query).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x] as const) : v === undefined ? [] : [[k, v] as const]))
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = [
    input.method.toUpperCase(), input.path, q,
    parts.signedHeaders.map((n) => `${n}:${String(h(n) ?? '').trim().replace(/\s+/g, ' ')}\n`).join(''), parts.signedHeaders.join(';'),
    h('x-amz-content-sha256') === 'UNSIGNED-PAYLOAD' ? 'UNSIGNED-PAYLOAD' : payloadHash,
  ].join('\n');
  const scope = `${parts.day}/${parts.region}/${parts.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', date, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
  const k = hmac(hmac(hmac(hmac(`AWS4${secret}`, parts.day), parts.region), parts.service), 'aws4_request');
  const want = createHmac('sha256', k).update(toSign).digest('hex');
  return timingSafeEqual(Buffer.from(want), Buffer.from(parts.signature)) ? null : 'signature does not match (wrong secret, or the request changed on the way)';
}

/** Sign for any service (hc CLI → hc-api uses service "hc"). Same algorithm as signRequest, with the payload hashed. */
export function signFor(service: string, p: { method: string; path: string; query?: Record<string, string>; headers: Record<string, string>; body: string; creds: Creds; date?: Date }): Record<string, string> {
  const date = amzDate(p.date);
  const day = date.slice(0, 8);
  const payloadHash = createHash('sha256').update(p.body).digest('hex');
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.headers)) headers[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  headers['x-amz-date'] = date;
  headers['x-amz-content-sha256'] = payloadHash;
  const names = Object.keys(headers).sort();
  const q = Object.entries(p.query ?? {}).map(([k, v]) => [uriEncode(k), uriEncode(v)] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = [p.method.toUpperCase(), p.path, q, names.map((n) => `${n}:${headers[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${day}/${p.creds.region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', date, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
  const k = hmac(hmac(hmac(hmac(`AWS4${p.creds.secretAccessKey}`, day), p.creds.region), service), 'aws4_request');
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${p.creds.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${createHmac('sha256', k).update(toSign).digest('hex')}`,
    'x-amz-date': date, 'x-amz-content-sha256': payloadHash,
  };
}
