// Backup encryption (Phase 8.1). Everything is encrypted on the laptop before it goes to S3.
//   passphrase --scrypt(salt)--> 32-byte master key   (the passphrase is never stored)
//   file      = "HCB1" | iv (12) | AES-256-GCM ciphertext | tag (16)
//   object id = HMAC-SHA256(master, sha256(plaintext))   (same content stored once; names don't reveal content)
// A check value (HMAC of a fixed label) lets a restore say "wrong passphrase" before downloading anything.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, timingSafeEqual, type CipherGCM, type DecipherGCM } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';

export const MAGIC = Buffer.from('HCB1');
/** 32 MB of memory per derivation: hard for an attacker, fine inside hc-api's 192 MB. */
export const KDF = { N: 2 ** 15, r: 8, p: 1, keyLen: 32 } as const;
export interface KdfParams { salt: string; N: number; r: number; p: number }

export function deriveKey(passphrase: string, params: KdfParams): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(passphrase.normalize('NFKC'), Buffer.from(params.salt, 'base64'), KDF.keyLen, { N: params.N, r: params.r, p: params.p, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? reject(e) : resolve(k))));
}
export const newKdf = (): KdfParams => ({ salt: randomBytes(16).toString('base64'), N: KDF.N, r: KDF.r, p: KDF.p });
export const checkValue = (key: Buffer) => createHmac('sha256', key).update('homecloud-backup-check-v1').digest('base64');
export function keyMatches(key: Buffer, check: string): boolean {
  const a = Buffer.from(checkValue(key)); const b = Buffer.from(check);
  return a.length === b.length && timingSafeEqual(a, b);
}
export const objectId = (key: Buffer, plainSha256: string) => createHmac('sha256', key).update(plainSha256).digest('hex');

/** Encrypts a stream; reports the plaintext's sha256 and size when done. */
export class Encrypt extends Transform {
  private c: CipherGCM;
  private ivBuf: Buffer;
  private h = createHash('sha256');
  private started = false;
  plainSha256 = '';
  plainBytes = 0;
  constructor(key: Buffer) {
    super();
    this.ivBuf = randomBytes(12);
    this.c = createCipheriv('aes-256-gcm', key, this.ivBuf);
  }
  override _transform(chunk: Buffer, _e: BufferEncoding, cb: TransformCallback) {
    if (!this.started) { this.push(Buffer.concat([MAGIC, this.ivBuf])); this.started = true; }
    this.h.update(chunk); this.plainBytes += chunk.length;
    cb(null, this.c.update(chunk));
  }
  override _flush(cb: TransformCallback) {
    if (!this.started) this.push(Buffer.concat([MAGIC, this.ivBuf]));
    this.push(this.c.final());
    this.push(this.c.getAuthTag());
    this.plainSha256 = this.h.digest('hex');
    cb();
  }
}

/** Decrypts a stream made by Encrypt. Fails (stream error) if anything was changed or the key is wrong. */
export class Decrypt extends Transform {
  private key: Buffer;
  private d: DecipherGCM | null = null;
  private head = Buffer.alloc(0);
  private tail = Buffer.alloc(0);
  private h = createHash('sha256');
  plainSha256 = '';
  plainBytes = 0;
  constructor(key: Buffer) { super(); this.key = key; }
  override _transform(chunk: Buffer, _e: BufferEncoding, cb: TransformCallback) {
    let data = chunk;
    if (!this.d) {
      this.head = Buffer.concat([this.head, data]);
      if (this.head.length < 16) return cb();
      if (!this.head.subarray(0, 4).equals(MAGIC)) return cb(new Error('not a HomeCloud backup file'));
      this.d = createDecipheriv('aes-256-gcm', this.key, this.head.subarray(4, 16));
      data = this.head.subarray(16);
    }
    // Hold back the last 16 bytes: they may be the tag.
    const all = Buffer.concat([this.tail, data]);
    const keep = Math.min(16, all.length);
    this.tail = all.subarray(all.length - keep);
    const body = all.subarray(0, all.length - keep);
    if (body.length) { const p = this.d.update(body); this.h.update(p); this.plainBytes += p.length; this.push(p); }
    cb();
  }
  override _flush(cb: TransformCallback) {
    if (!this.d || this.tail.length !== 16) return cb(new Error('backup file is cut short'));
    try {
      this.d.setAuthTag(this.tail);
      const p = this.d.final();
      if (p.length) { this.h.update(p); this.plainBytes += p.length; this.push(p); }
      this.plainSha256 = this.h.digest('hex');
      cb();
    } catch { cb(new Error('backup file was changed, or the passphrase/key is wrong')); }
  }
}

/** Small things (manifest) in one go. */
export function sealBuffer(key: Buffer, plain: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([MAGIC, iv, c.update(plain), c.final(), c.getAuthTag()]);
}
export function openBuffer(key: Buffer, sealed: Buffer): Buffer {
  if (sealed.length < 32 || !sealed.subarray(0, 4).equals(MAGIC)) throw new Error('not a HomeCloud backup file');
  const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(4, 16));
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  try { return Buffer.concat([d.update(sealed.subarray(16, sealed.length - 16)), d.final()]); }
  catch { throw new Error('backup file was changed, or the passphrase/key is wrong'); }
}
