process.env.LOG_LEVEL = 'silent';
import { mock, test } from 'node:test';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { openDb, setSetting } from '../src/db.ts';
import { HostStore } from '../src/hoststore.ts';
import { hashPassword, totp } from '../src/auth/crypto.ts';
import { describeBrowser } from '../src/auth/devices.ts';
import type { Config } from '../src/config.ts';
import type { Docker } from '../src/docker.ts';
import type { HostSnapshot } from '@homecloud/shared';

const TOKEN = 'a'.repeat(40);
const config: Config = {
  port: 0, host: '127.0.0.1', dataDir: ':memory:', agentToken: TOKEN, dockerUrl: 'http://x', consoleHealthUrl: null,
  sessionIdleMin: 30, cookieSecure: false, defaultWorkloadRamGiB: 2.5, reservedCidrs: ['192.168.1.0/24'], lbDir: null, lbApiUrl: null, lbContainer: null, garage: null, s3PublicEndpoint: 'http://127.0.0.1:3900', vmUrl: null, vlUrl: null, ntfyUrl: null, kmsUrl: null, sqsUrl: null, vpceToken: null, updater: null, aws: { enabled: false, region: 'ap-south-1', accountId: null, templateDir: 'aws/cfn', stopAt: '23:00', timeZone: 'Asia/Kolkata' },
};
const fakeDocker = {
  ping: async () => 1, version: async () => '29.0.0', containers: async () => [], restart: async () => {},
  diskUsage: async () => ({ images: 10, containers: 0, buildCache: 5, volumes: 0 }), prune: async () => 15,
} as unknown as Docker;

function snapshot(): HostSnapshot {
  return {
    ts: Date.now(), agentVersion: '0.1.0', host: { name: 'test-host', os: 'Windows 11', uptimeSec: 10 },
    cpu: { model: 'cpu', cores: 2, perCore: [10, 20], total: 15, speedMhz: 3000, tempC: null },
    memory: { totalBytes: 8e9, usedBytes: 4e9, wslVmBytes: null },
    disk: { mount: 'C:', totalBytes: 4e11, freeBytes: 2e11, wslVhdxBytes: null, ssdModel: null, ssdHealth: null },
    battery: { present: true, percent: 90, charging: true, onBattery: false, minutesLeft: null },
    network: { rxBps: 0, txBps: 0, tailscaleIp: null }, gpu: null, power: { profile: 'balanced', scheme: 'Balanced' },
  };
}

async function setup() {
  const db = openDb(':memory:');
  // Test-only account; never used outside this in-memory database.
  db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('tester', hashPassword('test-password-123'), Date.now());
  const store = new HostStore();
  const app = buildApp({ config, db, store, docker: fakeDocker });
  await app.ready();
  return { app, db, store };
}

const csrf = { 'x-hc-csrf': '1' };
const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0]!;

test('API needs a session; agent endpoints need the token', async () => {
  const { app } = await setup();
  assert.equal((await app.inject({ url: '/v1/host' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/agent/snapshot', payload: snapshot() })).statusCode, 401);
  const ok = await app.inject({ method: 'POST', url: '/v1/agent/snapshot', headers: { authorization: `Bearer ${TOKEN}` }, payload: snapshot() });
  assert.equal(ok.statusCode, 200);
  assert.equal((await app.inject({ url: '/healthz' })).statusCode, 200);
});

test('push cadence: slow while nobody watches, fast once someone reads the host view', async () => {
  const { app, store } = await setup();
  const push = async () => (await app.inject({ method: 'POST', url: '/v1/agent/snapshot', headers: { authorization: `Bearer ${TOKEN}` }, payload: snapshot() })).json();
  assert.deepEqual(await push(), { ok: true, nextMs: 10_000 }, 'nobody watching: every 10 s');
  store.viewed();
  assert.deepEqual(await push(), { ok: true, nextMs: 2000 }, 'Console open: every 2 s');
  assert.equal(store.nextPushMs(Date.now() + 61_000), 10_000, 'back to slow a minute after the last view');
  const off = store.subscribe(() => {});
  assert.equal(store.nextPushMs(Date.now() + 61_000), 2000, 'an open live stream keeps it fast');
  off();
});

test('mutating requests without the CSRF header are refused', async () => {
  const { app } = await setup();
  const r = await app.inject({ method: 'POST', url: '/v1/auth/login', payload: { username: 'tester', password: 'test-password-123' } });
  assert.equal(r.statusCode, 403);
});

test('login -> enroll TOTP -> full session -> audit', async () => {
  const { app, db } = await setup();
  const bad = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'nope' } });
  assert.equal(bad.statusCode, 401);

  const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } });
  assert.equal(login.statusCode, 200);
  assert.equal(login.json().next, 'enroll');
  const cookie = cookieOf(login);

  // Password alone is not enough.
  assert.equal((await app.inject({ url: '/v1/host', headers: { cookie } })).statusCode, 401);

  const setupRes = await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } });
  const { secret, otpauth } = setupRes.json();
  assert.match(otpauth, /^otpauth:\/\/totp\//);

  const wrong = await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: '000000' } });
  assert.equal(wrong.statusCode, 401);
  const right = await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: totp(secret) } });
  assert.equal(right.statusCode, 200);

  const host = await app.inject({ url: '/v1/host', headers: { cookie } });
  assert.equal(host.statusCode, 200);
  assert.equal(host.json().limits.workloadRamBytes, Math.round(2.5 * 1024 ** 3));

  const actions = (db.prepare('SELECT action, result FROM audit_log ORDER BY id').all() as { action: string; result: string }[]).map((r) => `${r.action}:${r.result}`);
  assert.deepEqual(actions, ['SignIn:FAILED', 'SignIn:FAILED', 'EnrollTotp:OK', 'SignIn:OK']);
});

test('power-profile goes through hc-agent and gets audited; hostname must be typed for reboot', async () => {
  const { app, store } = await setup();
  store.ingest(snapshot());
  const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } });
  const cookie = cookieOf(login);
  const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
  await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: totp(secret) } });

  const agentAuth = { authorization: `Bearer ${TOKEN}` };
  const pending = app.inject({ method: 'POST', url: '/v1/host/power-profile', headers: { cookie, ...csrf }, payload: { profile: 'performance' } });
  const cmd = await app.inject({ url: '/v1/agent/commands?wait=2', headers: agentAuth });
  assert.equal(cmd.json().type, 'set-power-profile');
  await app.inject({ method: 'POST', url: `/v1/agent/commands/${cmd.json().id}/result`, headers: agentAuth, payload: { ok: true, message: 'done' } });
  assert.equal((await pending).statusCode, 200);

  const noConfirm = await app.inject({ method: 'POST', url: '/v1/host/power', headers: { cookie, ...csrf }, payload: { action: 'reboot', confirm: 'wrong' } });
  assert.equal(noConfirm.statusCode, 400);
});

test('restart: hc-agent restarts itself and counts as back at its next report; containers report what really happened', async () => {
  const { app, store, db } = await setup();
  const docker = fakeDocker as unknown as { restart: (n: string) => Promise<void> };
  const restarted: string[] = [];
  docker.restart = async (n) => { restarted.push(n); };
  store.ingest(snapshot());
  const cookie = cookieOf(await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } }));
  const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
  await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: totp(secret) } });
  const list = (await app.inject({ url: '/v1/platform/services', headers: { cookie } })).json() as { name: string; where: string }[];
  assert.equal(list[0]!.name, 'hc-agent');
  assert.equal(list[0]!.where, 'windows');
  assert.ok(!list.some((x) => x.name === 'hc-ai'), 'not set up here, so not offered');
  const restart = (name: string) => app.inject({ method: 'POST', url: `/v1/platform/services/${name}/restart`, headers: { cookie, ...csrf } });

  const agentAuth = { authorization: `Bearer ${TOKEN}` };
  const pending = restart('hc-agent');
  const cmd = (await app.inject({ url: '/v1/agent/commands?wait=2', headers: agentAuth })).json();
  assert.equal(cmd.type, 'restart-agent');
  await app.inject({ method: 'POST', url: `/v1/agent/commands/${cmd.id}/result`, headers: agentAuth, payload: { ok: true, message: 'hc-agent is restarting' } });
  setTimeout(() => store.ingest(snapshot()), 1500); // the new one's first report
  const r = await pending;
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.json().message, /reported again after \d+ s/);

  assert.equal((await restart('hc-ai')).statusCode, 404);
  assert.equal((await restart('postgres')).statusCode, 400);
  assert.deepEqual((await restart('hc-lb')).json(), { ok: true, back: true, message: 'hc-lb restarted' });
  assert.equal((await restart('hc-api')).json().back, false, 'cuts the connection: the Console checks');
  docker.restart = async () => { throw new Error('no such container'); };
  const bad = await restart('hc-lb');
  assert.equal(bad.statusCode, 502);
  assert.match(bad.json().error, /hc-lb did not restart: no such container/);
  const log = (db.prepare("SELECT resource, result FROM audit_log WHERE action = 'RestartService' ORDER BY id").all() as { resource: string; result: string }[]).map((x) => `${x.resource}:${x.result}`);
  assert.deepEqual(log.slice(0, 4), ['hc-agent:OK', 'hc-lb:OK', 'hc-api:OK', 'hc-lb:FAILED']);
});

test('limits are validated', async () => {
  const { app } = await setup();
  const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } });
  const cookie = cookieOf(login);
  const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
  await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: totp(secret) } });
  const bad = await app.inject({ method: 'PUT', url: '/v1/limits', headers: { cookie, ...csrf }, payload: { workloadRamBytes: 1, workloadCpuPct: 50 } });
  assert.equal(bad.statusCode, 400);
});

test('account: change password (checks + other devices signed out), sign out others, list sessions', async () => {
  const { app, db } = await setup();
  // device A: enroll; device B: sign in with a later code
  const a = cookieOf(await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } }));
  const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie: a } })).json();
  assert.equal((await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie: a, ...csrf }, payload: { code: totp(secret) } })).statusCode, 200);
  const signIn = async () => {
    const c = cookieOf(await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } }));
    // a fresh code from the next time step, so replay protection doesn't refuse it
    db.prepare('UPDATE sessions SET totp_ok = 1 WHERE id_hash = (SELECT id_hash FROM sessions ORDER BY created_at DESC LIMIT 1)').run();
    return c;
  };
  const b = await signIn();
  const ha = { cookie: a, ...csrf };

  const acc = (await app.inject({ url: '/v1/account', headers: { cookie: a } })).json();
  assert.equal(acc.username, 'tester');
  assert.equal(acc.totpEnrolled, true);
  assert.equal(acc.devices.length, 2);
  assert.equal(acc.devices.filter((s: { current: boolean }) => s.current).length, 1);

  const wrong = await app.inject({ method: 'POST', url: '/v1/account/password', headers: ha, payload: { current: 'nope', next: 'a long enough sentence' } });
  assert.equal(wrong.statusCode, 400);
  assert.equal(wrong.json().error, 'Current password: that is not your current password.');
  const short = await app.inject({ method: 'POST', url: '/v1/account/password', headers: ha, payload: { current: 'test-password-123', next: 'short' } });
  assert.match(short.json().error, /^New password: Use at least 12 characters \(now 5\)/);
  const named = await app.inject({ method: 'POST', url: '/v1/account/password', headers: ha, payload: { current: 'test-password-123', next: 'my name is tester ok' } });
  assert.match(named.json().error, /username/);

  const ok = await app.inject({ method: 'POST', url: '/v1/account/password', headers: ha, payload: { current: 'test-password-123', next: 'correct horse battery staple' } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().signedOut, 1);
  assert.equal((await app.inject({ url: '/v1/account', headers: { cookie: b } })).statusCode, 401, 'device B signed out');
  assert.equal((await app.inject({ url: '/v1/account', headers: { cookie: a } })).statusCode, 200, 'this device stays in');
  const relog = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'correct horse battery staple' } });
  assert.equal(relog.statusCode, 200);

  const c = await signIn();
  void c;
  const others = await app.inject({ method: 'POST', url: '/v1/account/sessions/sign-out-others', headers: ha });
  assert.ok(others.json().signedOut >= 1);
  const self = (await app.inject({ url: '/v1/account', headers: { cookie: a } })).json().devices[0].id;
  assert.equal((await app.inject({ method: 'POST', url: `/v1/account/devices/${self}/sign-out`, headers: ha })).statusCode, 400);
  const actions = (db.prepare("SELECT action || ':' || result AS x FROM audit_log WHERE action IN ('ChangePassword','SignOutOthers') ORDER BY id").all() as { x: string }[]).map((r) => r.x);
  assert.deepEqual(actions, ['ChangePassword:FAILED', 'ChangePassword:OK', 'SignOutOthers:OK']);
});

test('ended sessions are not listed as signed-in devices, and go away at the next sign-in (2026-12-16)', async () => {
  const { app, db } = await setup();
  const login = () => app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } });
  const cookie = cookieOf(await login());
  db.prepare('UPDATE sessions SET totp_ok = 1').run();
  const now = Date.now(), min = 60_000;
  const uid = (db.prepare('SELECT id FROM users').get() as { id: number }).id;
  const add = (id: string, created: number, seen: number) => db.prepare('INSERT INTO sessions (id_hash, user_id, totp_ok, created_at, last_seen) VALUES (?, ?, 1, ?, ?)').run(id.padEnd(64, '0'), uid, now - created * min, now - seen * min);
  add('aa', 50, 37); // idle for more than 30 minutes
  add('bb', 13 * 60, 1); // active, but signed in more than 12 h ago
  add('cc', 60, 5); // really signed in
  const get = async (url: string) => (await app.inject({ url, headers: { cookie } })).json();
  assert.deepEqual((await get('/v1/account')).devices.map((s: { id: string }) => s.id.slice(0, 2)).slice(1), ['cc']);
  assert.equal((await get('/v1/users'))[0].sessions, 2, 'the Users page counts the same ones');

  await login();
  const left = (db.prepare('SELECT id_hash FROM sessions').all() as { id_hash: string }[]).map((r) => r.id_hash.slice(0, 2));
  assert.ok(!left.includes('aa') && !left.includes('bb') && left.includes('cc'), 'ended rows are deleted');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/account/sessions/sign-out-others', headers: { cookie, ...csrf } })).json().signedOut, 1);
});

test('devices: one row per browser; signing in again replaces its session; rename, sign out, remove', async () => {
  const { app, db } = await setup();
  const PHONE = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
  const LAPTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  type D = { id: string; label: string; name: string | null; current: boolean; signedIn: boolean };
  let secret = '';
  // `step` picks the code of the previous, current or next 30 s: each works once.
  const signIn = async (ua: string, step: number, device = '') => {
    const s = cookieOf(await app.inject({ method: 'POST', url: '/v1/auth/login', headers: { ...csrf, 'user-agent': ua }, payload: { username: 'tester', password: 'test-password-123' } }));
    if (!secret) secret = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie: s } })).json().secret;
    const r = await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie: device ? `${s}; ${device}` : s, ...csrf, 'user-agent': ua }, payload: { code: totp(secret, Date.now() + step * 30_000) } });
    assert.equal(r.statusCode, 200, r.body);
    return { session: s, device: cookieOf(r), raw: String(r.headers['set-cookie']) };
  };
  const list = async (cookie: string): Promise<D[]> => (await app.inject({ url: '/v1/account', headers: { cookie } })).json().devices;

  const phone = await signIn(PHONE, -1);
  assert.match(phone.raw, /^hc_device=[\w-]{43}; Path=\/api; HttpOnly; SameSite=Strict; Max-Age=31536000,hc_device=; Path=\/; HttpOnly; SameSite=Strict; Max-Age=0$/);
  assert.equal((await app.inject({ url: '/v1/account', headers: { cookie: phone.device } })).statusCode, 401, 'the device cookie signs nobody in');

  // Someone sends a made-up device cookie: it gets a fresh value, not the one it asked for.
  const laptop = await signIn(LAPTOP, 0, `hc_device=${'x'.repeat(43)}`);
  assert.ok(!laptop.device.includes('xxx'));
  assert.deepEqual((await list(laptop.session)).map((d) => [d.label, d.current, d.signedIn]), [['Chrome on Windows', true, true], ['Chrome on Android phone', false, true]]);

  // Same phone again: still two devices, and its old session has ended.
  const again = await signIn(PHONE, 1, phone.device);
  assert.equal(again.device, phone.device);
  assert.equal((await list(laptop.session)).length, 2);
  assert.equal((await app.inject({ url: '/v1/account', headers: { cookie: phone.session } })).statusCode, 401);

  const h = { cookie: laptop.session, ...csrf };
  const [me, other] = await list(laptop.session) as [D, D];
  const rename = (name: string) => app.inject({ method: 'PUT', url: `/v1/account/devices/${other.id}`, headers: h, payload: { name } });
  assert.equal((await rename('x'.repeat(41))).statusCode, 400);
  assert.equal((await rename('  S25 Ultra ')).statusCode, 200);
  assert.equal((await list(laptop.session))[1]!.name, 'S25 Ultra');
  const post = (id: string) => app.inject({ method: 'POST', url: `/v1/account/devices/${id}/sign-out`, headers: h });
  assert.equal((await post(me.id)).statusCode, 400, 'not this one');
  assert.equal((await post(other.id)).statusCode, 200);
  assert.equal((await app.inject({ url: '/v1/account', headers: { cookie: again.session } })).statusCode, 401, 'signed out at once');
  assert.deepEqual((await list(laptop.session)).map((d) => [d.name, d.signedIn]), [[null, true], ['S25 Ultra', false]]);

  // Another user's device can't be touched.
  db.prepare("INSERT INTO users (username, pass_hash, created_at) VALUES ('mia', 'x', 1)").run();
  db.prepare("INSERT INTO devices (id, user_id, key_hash, label, created_at, last_seen) SELECT 'aaaaaaaaaaaa', id, 'k', 'Safari on Mac', 1, ? FROM users WHERE username = 'mia'").run(Date.now());
  assert.equal((await post('aaaaaaaaaaaa')).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/account/devices/aaaaaaaaaaaa', headers: h })).statusCode, 404);

  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/account/devices/${other.id}`, headers: h })).statusCode, 200);
  assert.equal((await list(laptop.session)).length, 1);
});

test('describeBrowser: names for common browsers', () => {
  const cases: [string, string][] = [
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0', 'Edge on Windows'],
    ['Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'Chrome on Android tablet'],
    ['Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36', 'Samsung Internet on Android phone'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1', 'Safari on iPhone'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0', 'Firefox on Linux'],
    ['<script>alert(1)</script>', 'Unknown browser'],
    ['', 'Unknown browser'],
  ];
  for (const [ua, want] of cases) assert.equal(describeBrowser(ua), want);
});

test('push links: never 127.0.0.1, which is the phone itself when tapped there (2026-12-17)', async () => {
  const clicks: (string | undefined)[] = [];
  const srv = createServer((req, res) => { clicks.push(req.headers.click as string | undefined); req.resume(); res.end('{}'); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const db = openDb(':memory:');
  db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('tester', hashPassword('test-password-123'), Date.now());
  setSetting(db, 'consoleUrl', 'http://127.0.0.1:3000'); // saved by an older version
  const app = buildApp({ config: { ...config, ntfyUrl: `http://127.0.0.1:${(srv.address() as { port: number }).port}` }, db, store: new HostStore(), docker: fakeDocker });
  try {
    await app.ready();
    const cookie = cookieOf(await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } }));
    db.prepare('UPDATE sessions SET totp_ok = 1').run();
    const post = (url: string, payload: object = {}) => app.inject({ method: 'POST', url, headers: { cookie, ...csrf }, payload });
    assert.equal((await app.inject({ url: '/v1/notifications', headers: { cookie } })).json().consoleUrl, null, 'an old laptop-only address counts as not set');
    assert.equal((await post('/v1/notifications/test')).json().link, false);

    for (const bad of ['http://127.0.0.1:3000', 'http://localhost:3000', 'http://[::1]:3000', 'laptop.ts.net', '']) {
      assert.equal((await post('/v1/notifications', { consoleUrl: bad })).statusCode, 400, bad);
    }
    assert.match((await post('/v1/notifications', { consoleUrl: 'http://127.0.0.1:3000' })).json().error, /only works on the laptop/);
    assert.equal((await post('/v1/notifications', { consoleUrl: 'https://laptop.example.ts.net' })).statusCode, 200);
    assert.equal((await post('/v1/notifications/test')).json().link, true);
    assert.deepEqual(clicks, [undefined, 'https://laptop.example.ts.net/#/alarms']);
  } finally { await app.close(); srv.close(); }
});

test('security review 2026-12-27: cookie scope, 2FA guesses spread over time, 4xx messages stay out of the log', async () => {
  const { app, db } = await setup();
  const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } });
  // M1: the session cookie is for /api only, so the browser never sends it to a service at https://<host>:8443/svc/…;
  // the old Path=/ cookie is removed.
  assert.deepEqual(login.headers['set-cookie'], [`${cookieOf(login)}; Path=/api; HttpOnly; SameSite=Strict`, 'hc_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0']);
  const cookie = cookieOf(login);
  const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
  const wrong = () => ['000000', '111111', '222222'].find((c) => ![-30_000, 0, 30_000].map((d) => totp(secret, Date.now() + d)).includes(c))!;
  const send = (code: string) => app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code } });

  // L2: 4 wrong codes, a 16-minute pause, then one more used to start the count again and never locked.
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    for (let i = 0; i < 4; i++) assert.equal((await send(wrong())).statusCode, 401);
    mock.timers.tick(16 * 60_000);
    assert.equal((await send(wrong())).statusCode, 401);
    assert.equal((await send(totp(secret))).statusCode, 429, 'the 5th wrong code within 24 h locks');
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'TotpLockout'").get() as { n: number }).n, 1);
  } finally { mock.timers.reset(); }
});

test('security review 2026-12-12: encoded paths, TOTP reuse, spoofed client address, old sessions', async () => {
  const { app, db } = await setup();
  // H3: the router decodes %76 to "v"; auth must follow the route that runs, not the raw URL.
  assert.equal((await app.inject({ url: '/%761/host' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/%761/cleanup', headers: csrf })).statusCode, 401);

  // H1: only the last X-Forwarded-For hop (the one nginx sets) counts; extra entries a client adds don't reset the limit.
  for (let i = 0; i < 5; i++) {
    await app.inject({ method: 'POST', url: '/v1/auth/login', headers: { ...csrf, 'x-forwarded-for': `10.9.9.${i}, 203.0.113.7` }, payload: { username: 'tester', password: 'nope' } });
  }
  const blocked = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: { ...csrf, 'x-forwarded-for': '10.9.9.99, 203.0.113.7' }, payload: { username: 'tester', password: 'test-password-123' } });
  assert.equal(blocked.statusCode, 429);

  // L1: a TOTP code works once.
  const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: { ...csrf, 'x-forwarded-for': '198.51.100.1' }, payload: { username: 'tester', password: 'test-password-123' } });
  const cookie = cookieOf(login);
  const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
  const code = totp(secret);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code } })).statusCode, 200);
  const again = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: { ...csrf, 'x-forwarded-for': '198.51.100.1' }, payload: { username: 'tester', password: 'test-password-123' } });
  const reuse = await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie: cookieOf(again), ...csrf }, payload: { code } });
  assert.equal(reuse.statusCode, 401);

  // L6: a session older than 12 h ends, however recently it was used.
  assert.equal((await app.inject({ url: '/v1/host', headers: { cookie } })).statusCode, 200);
  db.prepare('UPDATE sessions SET created_at = ?').run(Date.now() - 13 * 3600_000);
  assert.equal((await app.inject({ url: '/v1/host', headers: { cookie } })).statusCode, 401);
});

test('wrong 2FA codes: each lockout doubles and alerts the owner (2026-12-14)', async () => {
  // A stand-in ntfy that records what it was sent.
  const pushes: { title: string; body: string }[] = [];
  const ntfySrv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { pushes.push({ title: String(req.headers.title), body }); res.end('{}'); });
  });
  await new Promise<void>((r) => ntfySrv.listen(0, '127.0.0.1', r));
  const port = (ntfySrv.address() as { port: number }).port;
  const db = openDb(':memory:');
  // Test-only account; never used outside this in-memory database.
  db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('tester', hashPassword('test-password-123'), Date.now());
  setSetting(db, 'ntfyTopic', 'test-topic');
  const app = buildApp({ config: { ...config, ntfyUrl: `http://127.0.0.1:${port}` }, db, store: new HostStore(), docker: fakeDocker });
  await app.ready();
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } });
    const cookie = cookieOf(login);
    const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
    // A code that is wrong for the whole accepted window (previous, current and next 30 s step).
    const wrong = () => {
      const near = [-30_000, 0, 30_000].map((d) => totp(secret, Date.now() + d));
      return ['000000', '111111', '222222'].find((c) => !near.includes(c))!;
    };
    const send = (code: string) => app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code } });
    const lockouts = () => (db.prepare("SELECT detail FROM audit_log WHERE action = 'TotpLockout' ORDER BY id").all() as { detail: string }[]).map((r) => r.detail);

    for (let i = 0; i < 5; i++) assert.equal((await send(wrong())).statusCode, 401);
    const first = await send(totp(secret)); // even the right code waits out the lock
    assert.equal(first.statusCode, 429);
    assert.match(first.json().error, /15 min/);
    assert.deepEqual(lockouts(), ['5 wrong codes, locked 15 min']);

    mock.timers.tick(15 * 60_000 + 1000);
    for (let i = 0; i < 5; i++) assert.equal((await send(wrong())).statusCode, 401);
    assert.deepEqual(lockouts(), ['5 wrong codes, locked 15 min', '5 wrong codes, locked 30 min']);
    mock.timers.tick(16 * 60_000);
    assert.equal((await send(totp(secret))).statusCode, 429, 'the second lock lasts 30 min, not 15');

    mock.timers.tick(15 * 60_000);
    assert.equal((await send(totp(secret))).statusCode, 200);
    // A right code clears the strikes: the next lockout is 15 min again.
    for (let i = 0; i < 5; i++) await send(wrong());
    assert.equal(lockouts().at(-1), '5 wrong codes, locked 15 min');

    for (let i = 0; i < 50 && pushes.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(pushes.length, 3);
    assert.match(pushes[0]!.body, /5 wrong authenticator codes for "tester"/);
  } finally {
    mock.timers.reset();
    await app.close();
    ntfySrv.close();
  }
});
