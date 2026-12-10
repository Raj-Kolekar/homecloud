// KMS (Phase 6): local-kms speaks the real AWS KMS JSON API (TrentService.*). HomeCloud uses it for envelope
// encryption: a fresh data key per value from KMS, AES-256-GCM locally, and only the KMS-encrypted data key is stored.
// So reading a secret always needs KMS and an enabled key, exactly like on AWS. (ADR-0007)
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { KeyState, KmsKeyView } from '@homecloud/shared';
import { HttpError } from '../net/store.ts';

export const DEFAULT_ALIAS = 'alias/homecloud-default';

export class KmsError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

export class Kms {
  private base: string;
  constructor(base: string) { this.base = base.replace(/\/$/, ''); }

  private async call<T>(action: string, body: object): Promise<T> {
    const r = await fetch(this.base, {
      method: 'POST',
      headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `TrentService.${action}` },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    const t = await r.text();
    if (!r.ok) {
      let code = 'KMSError', msg = t.slice(0, 200);
      try { const j = JSON.parse(t) as { __type?: string; message?: string; Message?: string }; code = (j.__type ?? code).split('#').pop()!; msg = j.message ?? j.Message ?? msg; } catch { /* plain */ }
      throw new KmsError(code, msg);
    }
    return (t ? JSON.parse(t) : {}) as T;
  }

  async ok(): Promise<boolean> { try { await this.call('ListKeys', { Limit: 1 }); return true; } catch { return false; } }

  async list(): Promise<KmsKeyView[]> {
    const [keys, aliases] = await Promise.all([
      this.call<{ Keys: { KeyId: string }[] }>('ListKeys', { Limit: 100 }),
      this.call<{ Aliases: { AliasName: string; TargetKeyId?: string }[] }>('ListAliases', { Limit: 100 }),
    ]);
    const out: KmsKeyView[] = [];
    for (const k of keys.Keys) {
      const d = (await this.call<{ KeyMetadata: { KeyId: string; Description?: string; KeyState: KeyState; CreationDate: number; DeletionDate?: number } }>('DescribeKey', { KeyId: k.KeyId })).KeyMetadata;
      const alias = aliases.Aliases.find((a) => a.TargetKeyId === k.KeyId)?.AliasName ?? null;
      out.push({ id: d.KeyId, alias, description: d.Description ?? '', state: d.KeyState, createdAt: d.CreationDate * 1000, deletionAt: d.DeletionDate ? d.DeletionDate * 1000 : null, isDefault: alias === DEFAULT_ALIAS });
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  async create(alias: string, description: string): Promise<string> {
    const k = await this.call<{ KeyMetadata: { KeyId: string } }>('CreateKey', { Description: description, KeyUsage: 'ENCRYPT_DECRYPT', KeySpec: 'SYMMETRIC_DEFAULT' });
    await this.call('CreateAlias', { AliasName: alias, TargetKeyId: k.KeyMetadata.KeyId });
    return k.KeyMetadata.KeyId;
  }

  /** The key HomeCloud uses when you don't pick one. Created on first use. */
  async ensureDefault(): Promise<void> {
    const a = await this.call<{ Aliases: { AliasName: string }[] }>('ListAliases', { Limit: 100 });
    if (!a.Aliases.some((x) => x.AliasName === DEFAULT_ALIAS)) await this.create(DEFAULT_ALIAS, 'HomeCloud default key (SecureString parameters, secrets, API keys)');
  }

  setEnabled(keyId: string, on: boolean): Promise<unknown> { return this.call(on ? 'EnableKey' : 'DisableKey', { KeyId: keyId }); }
  scheduleDeletion(keyId: string): Promise<{ DeletionDate: number }> { return this.call('ScheduleKeyDeletion', { KeyId: keyId, PendingWindowInDays: 7 }); }
  cancelDeletion(keyId: string): Promise<unknown> { return this.call('CancelKeyDeletion', { KeyId: keyId }); }

  // ------------------------------------------------------------ envelope encryption
  async seal(keyRef: string, plaintext: string): Promise<string> {
    const dk = await this.call<{ Plaintext: string; CiphertextBlob: string }>('GenerateDataKey', { KeyId: keyRef, KeySpec: 'AES_256' })
      .catch((e) => { throw friendly(e); });
    const key = Buffer.from(dk.Plaintext, 'base64');
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
    key.fill(0);
    return JSON.stringify({ v: 1, k: dk.CiphertextBlob, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), d: data.toString('base64') });
  }

  async open(sealed: string): Promise<string> {
    const e = JSON.parse(sealed) as { v: number; k: string; iv: string; tag: string; d: string };
    // local-kms answers a disabled key on Decrypt with "does not exist ... or you are not allowed", not DisabledException.
    const dk = await this.call<{ Plaintext: string }>('Decrypt', { CiphertextBlob: e.k }).catch((x) => {
      if (x instanceof KmsError && /not allowed|does not exist|Disabled|InvalidState/i.test(`${x.code} ${x.message}`)) {
        throw new HttpError(409, 'Its KMS key is disabled, scheduled for deletion, or gone, so it can’t be read. Check the KMS keys page.');
      }
      throw friendly(x);
    });
    const key = Buffer.from(dk.Plaintext, 'base64');
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(e.iv, 'base64'));
    d.setAuthTag(Buffer.from(e.tag, 'base64'));
    const out = Buffer.concat([d.update(Buffer.from(e.d, 'base64')), d.final()]).toString('utf8');
    key.fill(0);
    return out;
  }
}

function friendly(e: unknown): Error {
  if (!(e instanceof KmsError)) return new HttpError(503, `KMS isn't answering: ${String((e as Error).message ?? e).slice(0, 120)}`);
  if (e.code === 'DisabledException') return new HttpError(409, 'Its KMS key is disabled, so it can\'t be read or written. Enable the key on the KMS keys page.');
  if (e.code === 'KMSInvalidStateException') return new HttpError(409, 'Its KMS key is scheduled for deletion. Cancel the deletion on the KMS keys page to use it again.');
  if (e.code === 'NotFoundException') return new HttpError(404, 'That KMS key does not exist.');
  return new HttpError(502, `KMS said: ${e.message}`);
}
