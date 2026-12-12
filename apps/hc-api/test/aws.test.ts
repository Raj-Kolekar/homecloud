// Phase 7: the AWS side against an in-memory fake account (no real AWS calls, no credentials).
process.env.LOG_LEVEL = 'silent';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { burstUsdPerHour } from '@homecloud/shared';
import { buildApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { HostStore } from '../src/hoststore.ts';
import { hashPassword, totp } from '../src/auth/crypto.ts';
import { loadTemplates } from '../src/aws/routes.ts';
import type { Config } from '../src/config.ts';
import type { Docker } from '../src/docker.ts';
import { fakeAwsCloud } from './fake-aws.ts';

const TEMPLATES = fileURLToPath(new URL('../../../aws/cfn', import.meta.url));

async function stack(o: { expected?: string | null; account?: string; withAws?: boolean; clock?: () => Date; noPolicy?: boolean } = {}) {
  const cloud = fakeAwsCloud({ account: o.account ?? '123456789012', opMs: 30 });
  if (o.noPolicy) cloud.api.stacks = async () => { throw new Error('User: arn:aws:iam::123456789012:user/homecloud is not authorized to perform: cloudformation:ListStacks because no identity-based policy allows it'); };
  const config: Config = {
    port: 0, host: '127.0.0.1', dataDir: ':memory:', agentToken: 'e'.repeat(40), dockerUrl: 'http://x', consoleHealthUrl: null,
    sessionIdleMin: 30, cookieSecure: false, defaultWorkloadRamGiB: 2.5, reservedCidrs: [], lbDir: null, lbApiUrl: null, lbContainer: null, garage: null,
    s3PublicEndpoint: 'http://127.0.0.1:3900', vmUrl: null, vlUrl: null, ntfyUrl: null, kmsUrl: null, sqsUrl: null, vpceToken: null, updater: null,
    aws: { enabled: o.withAws !== false, region: 'ap-south-1', accountId: o.expected === undefined ? '123456789012' : o.expected, templateDir: TEMPLATES, stopAt: '23:00', timeZone: 'Asia/Kolkata' },
  };
  const db = openDb(':memory:');
  // Test-only account in an in-memory database.
  db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('tester', hashPassword('test-password-123'), Date.now());
  const docker = { gpuRuntime: async () => false, workloads: async () => [], imageTags: async () => new Set() } as unknown as Docker;
  const app = buildApp({ config, db, store: new HostStore(), docker, aws: o.withAws === false ? undefined : cloud.api, awsClock: o.clock });
  await app.ready();
  const csrf = { 'x-hc-csrf': '1' };
  const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
  await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: totp(secret) } });
  const h = { cookie, ...csrf };
  const get = (url: string) => app.inject({ url, headers: h });
  const post = (url: string, payload?: object) => app.inject({ method: 'POST', url, headers: h, payload: payload ?? {} });
  const settled = async (name: string) => {
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 40));
      const s = (await get('/v1/aws/stacks')).json().find((x: { name: string }) => x.name === name);
      if (!s?.status || !/_IN_PROGRESS$/.test(s.status)) return s;
    }
    throw new Error(`${name} never settled`);
  };
  const deploy = async (name: string, parameters: Record<string, string> = {}) => {
    const pv = await post(`/v1/aws/stacks/${name}/preview`, { parameters });
    assert.equal(pv.statusCode, 200, pv.body);
    const d = await post(`/v1/aws/stacks/${name}/deploy`, { changeSetId: pv.json().changeSetId });
    assert.equal(d.statusCode, 200, d.body);
    return settled(name);
  };
  return { app, db, cloud, h, get, post, deploy, settled };
}

test('templates: the catalog reads every aws/cfn template with its parameters', () => {
  const t = loadTemplates(TEMPLATES);
  assert.deepEqual(t.map((x) => x.name), ['hc-backup', 'hc-burst', 'hc-guardrails', 'hc-labs-lambda', 'hc-network']);
  const burst = t.find((x) => x.name === 'hc-burst')!;
  assert.deepEqual(burst.params.find((p) => p.name === 'Market')!.allowed, ['spot', 'on-demand']);
  assert.match(burst.description, /no inbound ports/i);
  assert.equal(burstUsdPerHour('t3.small', 'on-demand'), 0.0274);
  assert.equal(burstUsdPerHour('t3.small', 'spot'), 0.0128);
});

test('account guard: no key, no expected account, or a key from another account → nothing reaches AWS', async () => {
  const off = await stack({ withAws: false });
  assert.equal((await off.get('/v1/aws/status')).json().state, 'off');
  assert.equal((await off.post('/v1/aws/stacks/hc-network/preview')).statusCode, 503);

  const noId = await stack({ expected: null });
  assert.match((await noId.get('/v1/aws/status')).json().message, /HC_AWS_ACCOUNT_ID is not set/);

  const wrong = await stack({ expected: '111122223333', account: '999988887777' });
  const s = (await wrong.get('/v1/aws/status')).json();
  assert.equal(s.state, 'wrong-account');
  assert.match(s.message, /belongs to account 999988887777, not 111122223333/);
  const r = await wrong.post('/v1/aws/stacks/hc-network/preview');
  assert.equal(r.statusCode, 409);
  assert.equal(wrong.cloud.calls.executes.length + wrong.cloud.stacks.size, 0, 'no stack was touched');
  assert.equal((await wrong.post('/v1/aws/burst/start')).statusCode, 409);
});

test('stacks: guardrails are read only; network → burst order; change set, no-change, delete order', async () => {
  const { cloud, get, post, deploy, settled, h, app } = await stack();
  assert.equal((await get('/v1/aws/status')).json().state, 'ok');
  assert.equal((await post('/v1/aws/stacks/hc-guardrails/preview')).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/aws/stacks/hc-guardrails', headers: h })).statusCode, 403);
  const early = await post('/v1/aws/stacks/hc-burst/preview');
  assert.equal(early.statusCode, 409);
  assert.match(early.json().error, /Deploy hc-network first/);
  assert.match((await post('/v1/aws/stacks/hc-backup/preview', { parameters: { BucketSuffix: 'NO!' } })).json().error, /BucketSuffix/);

  const pv = (await post('/v1/aws/stacks/hc-network/preview')).json();
  assert.equal(pv.noChanges, false);
  assert.ok(pv.changes.some((c: { logicalId: string; action: string }) => c.logicalId === 'Vpc' && c.action === 'Add'));
  assert.equal((await post('/v1/aws/stacks/hc-network/deploy', { changeSetId: 'made-up' })).statusCode, 409, 'only a previewed change set can run');
  await post('/v1/aws/stacks/hc-network/deploy', { changeSetId: pv.changeSetId });
  assert.match((await post('/v1/aws/stacks/hc-network/preview')).json().error, /busy/, 'no second change while one runs');
  const s = await settled('hc-network');
  assert.equal(s.status, 'CREATE_COMPLETE');
  assert.equal(s.outputs.VpcCidr, '10.20.0.0/16');
  assert.equal((await post('/v1/aws/stacks/hc-network/preview')).json().noChanges, true);

  const b = await deploy('hc-burst', { InstanceType: 't3.small', Market: 'spot' });
  assert.equal(b.status, 'CREATE_COMPLETE');
  const del = await app.inject({ method: 'DELETE', url: '/v1/aws/stacks/hc-network', headers: h });
  assert.equal(del.statusCode, 409);
  assert.match(del.json().error, /hc-burst uses hc-network/);
  assert.equal(cloud.calls.executes.filter((x) => x === 'hc-network').length, 1);
});

test('burst: needs the Tailscale key, starts/stops, auto-stops once after 23:00 India time', async () => {
  let clock = new Date('2026-12-10T12:00:00Z'); // 17:30 in India
  const { cloud, get, post, deploy, app, db, h } = await stack({ clock: () => clock });
  await deploy('hc-network');
  await deploy('hc-burst');
  let v = (await get('/v1/aws/burst')).json();
  assert.equal(v.exists, true);
  assert.equal(v.tailscaleKeySet, false);
  await post('/v1/aws/burst/stop');
  const noKey = await post('/v1/aws/burst/start');
  assert.equal(noKey.statusCode, 409);
  assert.match(noKey.json().error, /Tailscale auth key first/);
  const bad = await app.inject({ method: 'PUT', url: '/v1/aws/tailscale-key', headers: h, payload: { key: 'abc' } });
  assert.equal(bad.statusCode, 400);
  const ok = await app.inject({ method: 'PUT', url: '/v1/aws/tailscale-key', headers: h, payload: { key: 'tskey-auth-kTestOnly000-NotARealKey0000' } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(cloud.params.get('/homecloud/tailscale-authkey')?.value, 'tskey-auth-kTestOnly000-NotARealKey0000');
  assert.equal((await post('/v1/aws/burst/start')).statusCode, 200);
  v = (await get('/v1/aws/burst')).json();
  assert.equal(v.state, 'running');
  assert.equal(v.usdPerHour, 0.0128);

  await app.awsSide.tick(); // 17:30: nothing
  assert.equal(cloud.instances.get(v.instanceId)!.state, 'running');
  clock = new Date('2026-12-10T17:31:00Z'); // 23:01 in India
  await app.awsSide.tick();
  assert.equal(cloud.instances.get(v.instanceId)!.state, 'stopped');
  await post('/v1/aws/burst/start'); // you started it again late at night: HomeCloud doesn't fight you the same day
  await app.awsSide.tick();
  assert.equal(cloud.instances.get(v.instanceId)!.state, 'running');
  const audit = (db.prepare("SELECT action, detail FROM audit_log WHERE action LIKE '%Burst' OR action = 'SetTailscaleKey' ORDER BY id").all() as { action: string; detail: string }[]);
  assert.deepEqual(audit.map((a) => a.action), ['StopBurst', 'SetTailscaleKey', 'StartBurst', 'AutoStopBurst', 'StartBurst']);
  assert.ok(!audit.some((a) => (a.detail ?? '').includes('tskey')), 'the key never reaches the audit log');
});

test('costs: read once, then refresh at most once an hour; daily tick does not re-read', async () => {
  const { cloud, get, post, app } = await stack();
  assert.equal((await get('/v1/aws/costs')).json().takenAt, null);
  const r = await post('/v1/aws/costs/refresh');
  assert.equal(r.statusCode, 200, r.body);
  const c = r.json();
  assert.ok(c.monthToDate > 0);
  assert.equal(c.budget.limit, 10);
  assert.equal(c.byService[0].service, 'Amazon Elastic Compute Cloud - Compute');
  assert.equal(cloud.calls.costs, 1);
  assert.equal((await post('/v1/aws/costs/refresh')).statusCode, 429);
  await app.awsSide.tick();
  assert.equal(cloud.calls.costs, 1, 'fresh enough: no second read');
  assert.equal((await get('/v1/aws/summary')).json().monthToDate, c.monthToDate);
});

test('aws status: a key without the hc-guardrails policy is not "connected"; it says what is missing', async () => {
  const { app, get } = await stack({ noPolicy: true });
  const st = (await get('/v1/aws/status?refresh=1')).json();
  assert.equal(st.state, 'error');
  assert.match(st.message, /no HomeCloud permissions/);
  assert.match(st.message, /hc-guardrails/);
  await app.close();
});

test('Phase 10 alarm email (SES): validated settings, test email through the guarded AWS key, off without AWS', async () => {
  const { app, cloud, h, get } = await stack();
  const put = (payload: object) => app.inject({ method: 'PUT', url: '/v1/notifications/email', headers: h, payload });
  try {
    assert.equal((await get('/v1/notifications/email')).json().available, true);
    assert.match((await put({ enabled: true, from: 'not-an-email', to: 'me@example.com' })).json().error, /From: an email address/);
    assert.equal((await put({ enabled: true, from: 'alerts@example.com', to: 'me@example.com' })).statusCode, 200);
    const t = await app.inject({ method: 'POST', url: '/v1/notifications/email/test', headers: h });
    assert.equal(t.statusCode, 200, t.body);
    assert.deepEqual(cloud.emails.map((m) => [m.from, m.to, m.subject]), [['alerts@example.com', 'me@example.com', '[HomeCloud] Test email']]);
    await put({ enabled: true, from: 'alerts@example.com', to: 'me@unverified.test' });
    assert.match((await app.inject({ method: 'POST', url: '/v1/notifications/email/test', headers: h })).json().error, /verified/);
  } finally { await app.close(); }
  const off = await stack({ withAws: false });
  try {
    assert.equal((await off.get('/v1/notifications/email')).json().available, false);
    assert.equal((await off.app.inject({ method: 'PUT', url: '/v1/notifications/email', headers: off.h, payload: { enabled: true, from: 'a@example.com', to: 'b@example.com' } })).statusCode, 503);
  } finally { await off.app.close(); }
});
