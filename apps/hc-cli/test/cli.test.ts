// The hc command's options, run as a real process with its own home folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAIN = join(import.meta.dirname, '../src/main.ts');
test('hc configure keeps a secret that starts with "-" (found live 2026-12-16), in both spellings', () => {
  const home = mkdtempSync(join(tmpdir(), 'hc-cli-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const saved = () => JSON.parse(readFileSync(join(home, '.homecloud/config.json'), 'utf8')) as Record<string, string>;
  try {
    for (const secret of ['-5Y5madeup', '--madeup', 'plain']) {
      execFileSync(process.execPath, [MAIN, 'configure', '--endpoint', 'http://127.0.0.1:3001', '--key-id', 'HCAK00', '--secret', secret], { env });
      assert.deepEqual(saved(), { endpoint: 'http://127.0.0.1:3001', keyId: 'HCAK00', secret });
      execFileSync(process.execPath, [MAIN, 'configure', `--secret=${secret}x`], { env });
      assert.equal(saved().secret, `${secret}x`);
    }
    const missing = spawnSync(process.execPath, [MAIN, 'configure', '--key-id', '--secret', 'x'], { env, encoding: 'utf8' });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /--key-id needs a value/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
