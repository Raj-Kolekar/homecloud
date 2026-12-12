// Custom dashboards: create, rename, widgets, validation, delete, audit, and no session = no access.
process.env.LOG_LEVEL = 'silent';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { getSetting, openDb } from '../src/db.ts';
import { HostStore } from '../src/hoststore.ts';
import { hashPassword, totp } from '../src/auth/crypto.ts';
import type { Config } from '../src/config.ts';
import { asDocker, fakeDocker } from './fake-docker.ts';
import { checkDashboardName, type DashboardView } from '@homecloud/shared';

async function stack() {
  const config: Config = {
    port: 0, host: '127.0.0.1', dataDir: ':memory:', agentToken: 'g'.repeat(40), dockerUrl: 'http://x', consoleHealthUrl: null,
    sessionIdleMin: 30, cookieSecure: false, defaultWorkloadRamGiB: 2.5, reservedCidrs: [], lbDir: null, lbApiUrl: null, lbContainer: null, garage: null,
    s3PublicEndpoint: 'http://127.0.0.1:3900', vmUrl: null, vlUrl: null, ntfyUrl: null, kmsUrl: null, sqsUrl: null, vpceToken: null, updater: null,
    aws: { enabled: false, region: 'ap-south-1', accountId: null, templateDir: 'aws/cfn', stopAt: '23:00', timeZone: 'Asia/Kolkata' },
  };
  const db = openDb(':memory:');
  // Test-only account in an in-memory database.
  db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('tester', hashPassword('test-password-123'), Date.now());
  const app = buildApp({ config, db, store: new HostStore(), docker: asDocker(fakeDocker()) });
  await app.ready();
  const csrf = { 'x-hc-csrf': '1' };
  const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
  await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: totp(secret) } });
  return { app, db, h: { cookie, ...csrf } };
}

const W = { id: 'wcpu01', title: 'Laptop CPU', query: 'max(hc_host_cpu_percent)', unit: 'percent' as const, threshold: 90 };

test('dashboards: create, add widgets, rename, delete, all audited', async () => {
  const { app, db, h } = await stack();
  const r = await app.inject({ method: 'POST', url: '/v1/dashboards', headers: h, payload: { name: 'Web shop' } });
  assert.equal(r.statusCode, 201, r.body);
  const d = r.json<DashboardView>();
  assert.match(d.id, /^db-[0-9a-f]{8}$/);
  assert.deepEqual(d.widgets, []);
  assert.equal(d.createdBy, 'tester');

  const dup = await app.inject({ method: 'POST', url: '/v1/dashboards', headers: h, payload: { name: 'web SHOP' } });
  assert.equal(dup.statusCode, 400);
  assert.match(dup.json().error, /already have/);

  const u = await app.inject({ method: 'PUT', url: `/v1/dashboards/${d.id}`, headers: h, payload: { name: 'Web shop (prod)', widgets: [W, { ...W, id: 'wram01', title: 'RAM', query: 'max(hc_host_memory_used_ratio)', unit: 'ratio', threshold: null }] } });
  assert.equal(u.statusCode, 200, u.body);
  assert.equal(u.json<DashboardView>().widgets.length, 2);
  assert.equal(u.json<DashboardView>().name, 'Web shop (prod)');

  const twice = await app.inject({ method: 'PUT', url: `/v1/dashboards/${d.id}`, headers: h, payload: { name: 'Web shop (prod)', widgets: [W, W] } });
  assert.equal(twice.statusCode, 400);
  const badUnit = await app.inject({ method: 'PUT', url: `/v1/dashboards/${d.id}`, headers: h, payload: { name: 'x', widgets: [{ ...W, unit: 'furlongs' }] } });
  assert.equal(badUnit.statusCode, 400);

  const list = (await app.inject({ url: '/v1/dashboards', headers: h })).json<DashboardView[]>();
  assert.deepEqual(list.map((x) => x.name), ['Web shop (prod)']);
  assert.equal(getSetting<DashboardView[]>(db, 'dashboards', []).length, 1, 'kept in the settings table');

  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/dashboards/${d.id}`, headers: h })).statusCode, 200);
  assert.equal((await app.inject({ url: `/v1/dashboards/${d.id}`, headers: h })).statusCode, 404);
  const actions = (db.prepare("SELECT action FROM audit_log WHERE action LIKE '%Dashboard%' ORDER BY id").all() as { action: string }[]).map((x) => x.action);
  assert.deepEqual(actions, ['PutDashboard', 'PutDashboard', 'DeleteDashboards']);
  await app.close();
});

test('dashboards: need a Console session', async () => {
  const { app } = await stack();
  assert.equal((await app.inject({ url: '/v1/dashboards' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/dashboards', headers: { 'x-hc-csrf': '1' }, payload: { name: 'x' } })).statusCode, 401);
  await app.close();
});

test('dashboards: name check explains and offers a fix', () => {
  assert.equal(checkDashboardName('Web shop', []).error, null);
  assert.equal(checkDashboardName('  ', []).fix, null);
  assert.equal(checkDashboardName('a/b', []).fix, 'a b');
  assert.equal(checkDashboardName('Ops', ['ops']).fix, 'Ops 2');
});
