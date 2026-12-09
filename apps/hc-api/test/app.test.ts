process.env.LOG_LEVEL = 'silent';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { HostStore } from '../src/hoststore.ts';
import { hashPassword, totp } from '../src/auth/crypto.ts';
import type { Config } from '../src/config.ts';
import type { Docker } from '../src/docker.ts';
import type { HostSnapshot } from '@homecloud/shared';

const TOKEN = 'a'.repeat(40);
const config: Config = {
  port: 0, host: '127.0.0.1', dataDir: ':memory:', agentToken: TOKEN, dockerUrl: 'http://x', consoleHealthUrl: null,
  sessionIdleMin: 30, cookieSecure: false, defaultWorkloadRamGiB: 2.5, reservedCidrs: ['192.168.1.0/24'],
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
