process.env.LOG_LEVEL = 'silent';
import { mock, test } from 'node:test';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { openDb, setSetting } from '../src/db.ts';
import { HostStore } from '../src/hoststore.ts';
import { hashPassword, totp } from '../src/auth/crypto.ts';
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
  // A slow push is still "on time": the agent counts as connected up to 20 s.
  assert.equal(store.agentConnected(Date.now() + 15_000), true);
  assert.equal(store.agentConnected(Date.now() + 25_000), false);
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
  assert.equal(acc.sessions.length, 2);
  assert.equal(acc.sessions.filter((s: { current: boolean }) => s.current).length, 1);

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
  const self = (await app.inject({ url: '/v1/account', headers: { cookie: a } })).json().sessions[0].id;
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/account/sessions/${self}`, headers: ha })).statusCode, 400);
  const actions = (db.prepare("SELECT action || ':' || result AS x FROM audit_log WHERE action IN ('ChangePassword','SignOutOthers') ORDER BY id").all() as { x: string }[]).map((r) => r.x);
  assert.deepEqual(actions, ['ChangePassword:FAILED', 'ChangePassword:OK', 'SignOutOthers:OK']);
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
