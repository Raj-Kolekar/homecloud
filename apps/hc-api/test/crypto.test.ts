import { test } from 'node:test';
import assert from 'node:assert/strict';
import { base32Decode, base32Encode, hashPassword, totp, totpStep, verifyPassword } from '../src/auth/crypto.ts';

// RFC 6238 appendix B, SHA-1 seed "12345678901234567890" (8-digit codes; we use the last 6).
const SEED = base32Encode(Buffer.from('12345678901234567890'));

test('totp matches RFC 6238 test vectors', () => {
  assert.equal(totp(SEED, 59_000, 8), '94287082');
  assert.equal(totp(SEED, 1111111109_000, 8), '07081804');
  assert.equal(totp(SEED, 20000000000_000, 8), '65353130');
  assert.equal(totp(SEED, 59_000), '287082');
});

test('totpStep accepts one step of clock drift, rejects junk', () => {
  const now = 1_700_000_000_000;
  assert.equal(totpStep(SEED, totp(SEED, now - 30_000), now), Math.floor((now - 30_000) / 30_000));
  assert.equal(totpStep(SEED, totp(SEED, now - 90_000), now), null);
  assert.equal(totpStep(SEED, 'abcdef', now), null);
});

test('base32 round trip', () => {
  const b = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255]);
  assert.deepEqual(base32Decode(base32Encode(b)), b);
});

test('password hash verifies and rejects', () => {
  const h = hashPassword('correct horse battery');
  assert.ok(h.startsWith('scrypt$'));
  assert.ok(verifyPassword('correct horse battery', h));
  assert.ok(!verifyPassword('wrong horse battery!', h));
  assert.ok(!verifyPassword('x', 'garbage'));
});
