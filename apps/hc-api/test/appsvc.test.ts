// KMS envelope encryption, Parameter Store, Secrets Manager, AppConfig, SigV4 API keys, the /aws door.
process.env.LOG_LEVEL = 'silent';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeKms } from './fake-aws.ts';
import { checkEnv, checkParamName, checkQueueName, parseEnvValue } from '@homecloud/shared';
import { openDb } from '../src/db.ts';
import { Kms } from '../src/appsvc/kms.ts';
import { AppConfigStore, ParamStore, SecretStore } from '../src/appsvc/store.ts';
import { parseAuth, signFor, verify } from '../src/storage/sigv4.ts';
import { renderLb } from '../src/compute/lb.ts';
import { buildApp } from '../src/app.ts';
import { HostStore } from '../src/hoststore.ts';
import { hashPassword, totp } from '../src/auth/crypto.ts';
import type { Config } from '../src/config.ts';
import type { Docker } from '../src/docker.ts';

test('shared checks: parameter paths, queue names, env references', () => {
  assert.equal(checkParamName('/web/db-url').ok, true);
  assert.match(checkParamName('web/db').error!, /Start with "\/"/);
  assert.equal(checkQueueName('jobs.fifo', true).ok, true);
  assert.match(checkQueueName('jobs', true).error!, /\.fifo/);
  assert.deepEqual(parseEnvValue('secret:db#password'), { kind: 'secret', name: 'db', key: 'password' });
  assert.deepEqual(parseEnvValue('ssm:/web/url'), { kind: 'ssm', name: '/web/url' });
  assert.equal(checkEnv({ DB_URL: 'ssm:/web/url', PLAIN: 'x' }), null);
  assert.match(checkEnv({ '1BAD': 'x' })!, /letters, digits/);
});

test('envelope encryption: only ciphertext is stored; a disabled key blocks reads with a clear reason', async () => {
  const k = await fakeKms();
  try {
    const kms = new Kms(k.url);
    await kms.ensureDefault();
    await kms.ensureDefault(); // idempotent
    assert.equal(k.keys.size, 1);
    const db = openDb(':memory:');
    const params = new ParamStore(db, () => kms);
    await params.put({ name: '/web/db-url', type: 'SecureString', value: 'postgres://app@db/app', overwrite: false }, 'tester');
    const stored = (db.prepare('SELECT value FROM parameters').get() as { value: string }).value;
    assert.doesNotMatch(stored, /postgres/, 'plaintext must not reach the database');
    assert.equal((await params.get('/web/db-url', false)).value, null, 'not decrypted unless asked');
    assert.equal((await params.get('/web/db-url', true)).value, 'postgres://app@db/app');
    await assert.rejects(params.put({ name: '/web/db-url', type: 'String', value: 'x', overwrite: false }, 't'), /already exists/);
    await params.put({ name: '/web/db-url', type: 'SecureString', value: 'v2', overwrite: true }, 'tester');
    assert.deepEqual(params.history('/web/db-url').map((h) => [h.version, h.value]), [[2, null], [1, null]]);

    const [id] = [...k.keys.keys()];
    await kms.setEnabled(id!, false);
    await assert.rejects(params.get('/web/db-url', true), /KMS key is disabled/);
    await kms.setEnabled(id!, true);
    assert.equal((await params.get('/web/db-url', true)).value, 'v2');
  } finally { k.server.close(); }
});

test('secrets: generated value, versions move AWSCURRENT → AWSPREVIOUS, JSON fields', async () => {
  const k = await fakeKms();
  try {
    const kms = new Kms(k.url);
    await kms.ensureDefault();
    const secrets = new SecretStore(openDb(':memory:'), () => kms);
    await secrets.create({ name: 'db-password' });
    const first = await secrets.value('db-password');
    assert.equal(first.length, 24);
    await secrets.rotate('db-password');
    assert.notEqual(await secrets.value('db-password'), first);
    assert.equal(await secrets.value('db-password', 'AWSPREVIOUS'), first);
    await secrets.create({ name: 'db', value: JSON.stringify({ user: 'app', password: 'pw-test-only' }) });
    assert.equal(await secrets.field('db', 'user'), 'app');
    await assert.rejects(secrets.field('db', 'nope'), /no field "nope"/);
    await assert.rejects(secrets.create({ name: 'db' }), /already exists/);
  } finally { k.server.close(); }
});

test('AppConfig: flags are validated; linear rollout reaches a stable share of clients; rollback serves the old version', () => {
  const ac = new AppConfigStore(openDb(':memory:'));
  const a = ac.createApp('shop', ['production']);
  assert.throws(() => ac.addProfile(a.id, 'flags', 'flags', '{"new-checkout": {"on": true}}'), /needs "enabled"/);
  const v = ac.addProfile(a.id, 'flags', 'flags', '{"new-checkout": {"enabled": false}}');
  const env = v.environments[0]!.id;
  const prof = v.profiles[0]!.id;
  ac.deploy(env, prof, 1, 'all-at-once');
  assert.equal(ac.resolve('shop', 'production', 'flags', 'c1').version, 1);
  const n = ac.newVersion(prof, '{"new-checkout": {"enabled": true}}');
  ac.deploy(env, prof, n, 'linear-25');
  assert.throws(() => ac.deploy(env, prof, n, 'all-at-once'), /still rolling out/);
  const clients = Array.from({ length: 200 }, (_, i) => `client-${i}`);
  const share = () => clients.filter((c) => ac.resolve('shop', 'production', 'flags', c).version === 2).length / clients.length;
  const s1 = share();
  assert.ok(s1 > 0.1 && s1 < 0.4, `about 25 % at first (got ${s1})`);
  assert.equal(share(), s1, 'the same clients stay on the same side');
  ac.advance(0); ac.advance(0); ac.advance(0);
  assert.equal(share(), 1);
  ac.rollback(env);
  assert.equal(share(), 0);
});

test('SigV4: a signed request verifies; a changed body or wrong secret does not', () => {
  const creds = { accessKeyId: 'HCAKTEST', secretAccessKey: 'test-secret-not-real', region: 'home-1' };
  const body = '{"Name":"/web/db-url"}';
  const headers = { host: '127.0.0.1:3001', 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AmazonSSM.GetParameter' };
  const signed = signFor('ssm', { method: 'POST', path: '/aws', headers, body, creds });
  const parts = parseAuth(signed.authorization)!;
  const input = { method: 'POST', path: '/aws', query: {}, headers: { ...headers, ...signed }, body };
  assert.equal(verify(input, parts, creds.secretAccessKey), null);
  assert.match(verify({ ...input, body: '{"Name":"/other"}' }, parts, creds.secretAccessKey)!, /body does not match/);
  assert.match(verify(input, parts, 'wrong')!, /signature does not match/);
  assert.match(verify(input, parts, creds.secretAccessKey, Date.now() + 3_600_000)!, /15 minutes/);
});

test('renderLb: VPC endpoints add a vpce router that marks and prefixes requests', () => {
  const y = JSON.parse(renderLb([], { token: 't'.repeat(40), hosts: ['ssm.home.internal', 'sqs.home.internal'] }));
  assert.equal(y.http.routers.vpce.rule, 'Host(`ssm.home.internal`) || Host(`sqs.home.internal`)');
  assert.deepEqual(y.http.routers.vpce.entryPoints, ['vpce']);
  assert.equal(y.http.middlewares['vpce-mark'].headers.customRequestHeaders['X-HC-VPCE'], 't'.repeat(40));
  assert.equal(y.http.services['vpce-api'].loadBalancer.servers[0].url, 'http://hc-api:3001');
  assert.equal(JSON.parse(renderLb([])).http.routers.vpce, undefined);
});

test('/aws door: an API key with the ssm scope reads a SecureString; without the scope it is refused', async () => {
  const k = await fakeKms();
  const config: Config = {
    port: 0, host: '127.0.0.1', dataDir: ':memory:', agentToken: 'a'.repeat(40), dockerUrl: 'http://x', consoleHealthUrl: null,
    sessionIdleMin: 30, cookieSecure: false, defaultWorkloadRamGiB: 2.5, reservedCidrs: [], lbDir: null, lbApiUrl: null, lbContainer: null, garage: null,
    s3PublicEndpoint: 'http://127.0.0.1:3900', vmUrl: null, vlUrl: null, ntfyUrl: null, kmsUrl: k.url, sqsUrl: null, vpceToken: null, updater: null, aws: { enabled: false, region: 'ap-south-1', accountId: null, templateDir: 'aws/cfn', stopAt: '23:00', timeZone: 'Asia/Kolkata' },
  };
  const docker = { gpuRuntime: async () => false, workloads: async () => [], imageTags: async () => new Set() } as unknown as Docker;
  const db = openDb(':memory:');
  // Test-only account in an in-memory database.
  db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('tester', hashPassword('test-password-123'), Date.now());
  const app = buildApp({ config, db, store: new HostStore(), docker });
  await app.ready();
  try {
    const csrf = { 'x-hc-csrf': '1' };
    const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const { secret: totpSecret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
    await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: totp(totpSecret) } });
    const h = { cookie, ...csrf };

    const put = await app.inject({ method: 'PUT', url: '/v1/parameters/item', headers: h, payload: { name: '/web/token', type: 'SecureString', value: 'not-a-real-token' } });
    assert.equal(put.statusCode, 200, put.body);
    const key = (await app.inject({ method: 'POST', url: '/v1/api-keys', headers: h, payload: { label: 'laptop cli', scopes: ['ssm'] } })).json() as { id: string; secret: string };
    const ro = (await app.inject({ method: 'POST', url: '/v1/api-keys', headers: h, payload: { label: 'stacks only', scopes: ['stacks'] } })).json() as { id: string; secret: string };

    const call = async (creds: { id: string; secret: string }, target: string, body: object) => {
      const raw = JSON.stringify(body);
      const headers = { host: 'localhost:80', 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': target };
      const signed = signFor('ssm', { method: 'POST', path: '/aws', headers, body: raw, creds: { accessKeyId: creds.id, secretAccessKey: creds.secret, region: 'home-1' } });
      return app.inject({ method: 'POST', url: '/aws', headers: { ...headers, ...signed }, payload: raw });
    };
    const ok = await call(key, 'AmazonSSM.GetParameter', { Name: '/web/token', WithDecryption: true });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().Parameter.Value, 'not-a-real-token');
    // Without WithDecryption: the encrypted text, like AWS. Not empty (owner report 2026-12-16), and not the secret.
    const sealed = (await call(key, 'AmazonSSM.GetParameter', { Name: '/web/token' })).json().Parameter;
    assert.equal(sealed.Type, 'SecureString');
    assert.ok(sealed.Value.length > 100 && !sealed.Value.includes(ok.json().Parameter.Value));
    assert.ok(!Buffer.from(sealed.Value, 'base64').toString('utf8').includes(ok.json().Parameter.Value));
    const missing = await call(key, 'AmazonSSM.GetParameter', { Name: '/web/none' });
    assert.equal(missing.json().__type, 'ParameterNotFound');
    const denied = await call(ro, 'AmazonSSM.GetParameter', { Name: '/web/token' });
    assert.equal(denied.json().__type, 'AccessDeniedException');
    const forged = await call({ id: key.id, secret: 'wrong' }, 'AmazonSSM.GetParameter', { Name: '/web/token' });
    assert.equal(forged.statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/vpce/', payload: {} })).statusCode, 403, 'the endpoint door needs hc-lb\'s header');

    // An env reference to a missing secret is refused before anything starts.
    const sec = await app.inject({ method: 'POST', url: '/v1/secrets', headers: h, payload: { name: 'db-password' } });
    assert.equal(sec.statusCode, 200, sec.body);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/secrets/reveal', headers: h, payload: { name: 'db-password' } })).json().value.length, 24);
    const audit = (db.prepare("SELECT action FROM audit_log WHERE action IN ('GetSecretValue','CreateAccessKey','PutParameter')").all() as { action: string }[]).map((r) => r.action);
    assert.deepEqual(audit.sort(), ['CreateAccessKey', 'CreateAccessKey', 'GetSecretValue', 'PutParameter']);

    // Final review 2026-12-12: a key can't outlive or outdo its owner at /aws either (ADR-0011).
    db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('helper', hashPassword('helper-password-123'), Date.now());
    const helperId = (db.prepare("SELECT id FROM users WHERE username = 'helper'").get() as { id: number }).id;
    // A fresh key handed to "helper" before its first use (lookups are cached; real keys never change owner).
    const hk = (await app.inject({ method: 'POST', url: '/v1/api-keys', headers: h, payload: { label: 'helper cli', scopes: ['ssm'] } })).json() as { id: string; secret: string };
    db.prepare("UPDATE api_keys SET owner = 'helper' WHERE id = ?").run(hk.id);
    assert.equal((await call(hk, 'AmazonSSM.GetParameter', { Name: '/web/token' })).statusCode, 200, 'an enabled admin owner: fine');
    db.prepare("INSERT INTO user_access (user_id, role, disabled, updated_at) VALUES (?, 'admin', 1, ?)").run(helperId, Date.now());
    assert.match((await call(hk, 'AmazonSSM.GetParameter', { Name: '/web/token' })).body, /owner of this key is disabled/);
    db.prepare("UPDATE user_access SET disabled = 0, role = 'viewer' WHERE user_id = ?").run(helperId);
    assert.match((await call(hk, 'AmazonSSM.GetParameter', { Name: '/web/token' })).body, /owner of this key is Read-only/);
    db.prepare('DELETE FROM users WHERE id = ?').run(helperId);
    assert.match((await call(hk, 'AmazonSSM.GetParameter', { Name: '/web/token' })).body, /no longer exists/);
  } finally { await app.close(); k.server.close(); }
});

test('KMS key choice: a SecureString and a secret use the chosen key, keep it on new versions; disabled or unknown keys are refused', async () => {
  const k = await fakeKms();
  const config: Config = {
    port: 0, host: '127.0.0.1', dataDir: ':memory:', agentToken: 'a'.repeat(40), dockerUrl: 'http://x', consoleHealthUrl: null,
    sessionIdleMin: 30, cookieSecure: false, defaultWorkloadRamGiB: 2.5, reservedCidrs: [], lbDir: null, lbApiUrl: null, lbContainer: null, garage: null,
    s3PublicEndpoint: 'http://127.0.0.1:3900', vmUrl: null, vlUrl: null, ntfyUrl: null, kmsUrl: k.url, sqsUrl: null, vpceToken: null, updater: null, aws: { enabled: false, region: 'ap-south-1', accountId: null, templateDir: 'aws/cfn', stopAt: '23:00', timeZone: 'Asia/Kolkata' },
  };
  const docker = { gpuRuntime: async () => false, workloads: async () => [], imageTags: async () => new Set() } as unknown as Docker;
  const db = openDb(':memory:');
  // Test-only account in an in-memory database.
  db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('tester', hashPassword('test-password-123'), Date.now());
  const app = buildApp({ config, db, store: new HostStore(), docker });
  await app.ready();
  try {
    const csrf = { 'x-hc-csrf': '1' };
    const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const { secret: totpSecret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
    await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: totp(totpSecret) } });
    const h = { cookie, ...csrf };
    const put = (payload: object) => app.inject({ method: 'PUT', url: '/v1/parameters/item', headers: h, payload });
    const team = await app.inject({ method: 'POST', url: '/v1/kms/keys', headers: h, payload: { alias: 'team-a', description: 'Team A data' } });
    assert.equal(team.statusCode, 200, team.body);
    const keyId = (await app.inject({ url: '/v1/kms/keys', headers: h })).json().find((x: { alias: string | null }) => x.alias === 'alias/team-a').id as string;

    assert.equal((await put({ name: '/a/token', type: 'SecureString', value: 'v1', kmsKey: 'alias/team-a' })).json().kmsKey, 'alias/team-a');
    assert.equal((await put({ name: '/a/token', type: 'SecureString', value: 'v2', overwrite: true })).json().kmsKey, 'alias/team-a', 'a new version keeps its key');
    assert.equal((await put({ name: '/a/other', type: 'SecureString', value: 'x', kmsKey: keyId })).json().kmsKey, 'alias/team-a', 'a key id is stored as its alias');
    assert.match((await put({ name: '/a/nope', type: 'SecureString', value: 'x', kmsKey: 'alias/missing' })).json().error, /doesn't exist/);
    const sec = await app.inject({ method: 'POST', url: '/v1/secrets', headers: h, payload: { name: 'team-a/db', generate: 24, kmsKey: 'alias/team-a' } });
    assert.equal(sec.json().kmsKey, 'alias/team-a');
    assert.equal((await app.inject({ url: '/v1/parameters/item?name=/a/token&decrypt=1', headers: h })).json().value, 'v2');

    assert.equal((await app.inject({ method: 'POST', url: `/v1/kms/keys/${keyId}/disable`, headers: h, payload: {} })).statusCode, 200);
    assert.match((await put({ name: '/a/later', type: 'SecureString', value: 'x', kmsKey: 'alias/team-a' })).json().error, /alias\/team-a is disabled; pick an enabled key/);
    assert.equal((await put({ name: '/a/default', type: 'SecureString', value: 'x' })).json().kmsKey, 'alias/homecloud-default', 'no choice → the default key');
  } finally { await app.close(); k.server.close(); }
});
