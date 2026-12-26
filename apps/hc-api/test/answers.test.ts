// What the Assistant reads and writes is checked: pasted secrets are hidden, invented hc commands are taken out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AnswerCheck, HC_COMMANDS, HIDDEN, checkHc, hideSecrets } from '../src/assistant/answers.ts';

// Made up for this test; no real key.
const HEX = '0123456789abcdef'.repeat(4);

test('the command list is exactly what the hc CLI offers', () => {
  const cli = readFileSync(join(import.meta.dirname, '../../hc-cli/src/main.ts'), 'utf8');
  const help = /const HELP = `([\s\S]*?)`;/.exec(cli)![1]!;
  const found = new Set([...help.matchAll(/\bhc ((?:stack|instance|service|vpc|bucket|queue|ssm|secret) +[a-z]+|configure)/g)].map((m) => m[1]!.replace(/ +/g, ' ')));
  assert.deepEqual([...found].sort(), HC_COMMANDS.filter((c) => c !== 'help').sort());
});

test('secrets in a question are hidden; names, digests and ordinary words are not', () => {
  const q = hideSecrets(`aws configure set aws_access_key_id GK00112233445566778899aabb --profile homecloud\naws configure set aws_secret_access_key ${HEX} --profile homecloud\nerror`);
  assert.ok(!q.includes(HEX));
  assert.match(q, /aws_secret_access_key <secret hidden> --profile homecloud/);
  assert.match(q, /GK00112233445566778899aabb/, 'a key id is not a secret');
  for (const s of [`my key is ${HEX}`, `export AWS_SECRET_ACCESS_KEY=abcDEF123+/abcDEF123+/abcDEF123+/abcDEF1`, 'password: hunter2hunter2hunter2', 'hc configure --key-id HCAK1 --secret abcd1234abcd1234abcd', '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----']) assert.ok(hideSecrets(s).includes(HIDDEN), s);
  for (const s of [`nginx@sha256:${HEX}`, 'how do I change my password in settings?', 'secret:db-password', 'what is a secret key good for', 'commit 2eaaa0500112233445566778899aabbccddeeff0']) assert.equal(hideSecrets(s), s);
});

/** Streams `text` in pieces of `n` characters. */
const stream = (text: string, n: number) => { const c = new AnswerCheck(); let out = ''; for (let i = 0; i < text.length; i += n) out += c.push(text.slice(i, i + n)); return out + c.end(); };

test('invented hc commands from the owner\'s screenshot are taken out; real ones stay', () => {
  assert.equal(checkHc('hc bucket ls --profile homecloud'), 'hc bucket ls');
  assert.equal(checkHc('hc stack deploy my-bucket -f files.yaml --param Copies=3 --yes'), 'hc stack deploy my-bucket -f files.yaml --param Copies=3 --yes');
  assert.equal(checkHc('npx hc platform status'), null);
  assert.equal(checkHc('aws s3 ls --profile homecloud'), 'aws s3 ls --profile homecloud', 'not an hc command');
  const answer = 'List them:\n\n```bash\n# List buckets\nhc bucket ls --profile homecloud\n\n# Look at the host\nhc host summary --profile homecloud\n```\n\nThen check the logs:\n```bash\nhc stack status --profile homecloud\nhc platform status\n```\nDone.';
  for (const n of [1, 3, 7, 1000]) {
    const out = stream(answer, n);
    assert.match(out, /# List buckets\nhc bucket ls\n/);
    assert.doesNotMatch(out, /host summary --|Look at the host|```bash\n```/);
    assert.equal(out.match(/```/g)!.length, 2, 'the block with nothing real in it is gone');
    assert.match(out, /HomeCloud has no `hc host summary`, `hc stack status` or `hc platform status` command/);
  }
});

test('answers without a wrong command pass through unchanged, also an unfinished code block', () => {
  for (const a of ['Hi **there**.\n\n- a `b`\n- c', '```yaml\nResources:\n  Web: 1\n```\nok', '```bash\nhc stack list', 'Use `hc stack list`.\n', '`x` first', '~~~\nhi\n~~~']) for (const n of [1, 2, 5, 500]) assert.equal(stream(a, n), a);
  assert.match(stream('Run `hc doctor` now.', 4), /has no `hc doctor` command/);
  const c = new AnswerCheck();
  assert.equal(c.push('Hello wor'), 'Hello wor', 'plain text is not held back');
});

test('hideSecrets stays fast on a message made of spaces (security review 2026-12-27, L1)', () => {
  const t = performance.now();
  hideSecrets(`token${' '.repeat(16_000)}`);
  hideSecrets(`password =${' '.repeat(8_000)}=${' '.repeat(8_000)}x`);
  assert.ok(performance.now() - t < 150, `took ${Math.round(performance.now() - t)} ms`);
  assert.match(hideSecrets('password:   Abcdefgh12345678XYZ'), new RegExp(HIDDEN), 'normal spacing still works');
});
