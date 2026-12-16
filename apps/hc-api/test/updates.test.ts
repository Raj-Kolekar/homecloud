// hc-api's update routes and nightly window against a fake hc-updater (HTTP) and a fake KMS.
process.env.LOG_LEVEL = 'silent';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildApp } from '../src/app.ts';
import { MIGRATION_COUNT, openDb } from '../src/db.ts';
import { HostStore } from '../src/hoststore.ts';
import { hashPassword, totp } from '../src/auth/crypto.ts';
import type { Config } from '../src/config.ts';
import { asDocker, fakeDocker } from './fake-docker.ts';
import { fakeKms } from './fake-aws.ts';

const UTOKEN = 'u'.repeat(40);
const GH = 'ghp_' + 'X'.repeat(36); // test-only, not a real token
const NEW = 'c'.repeat(40);

async function fakeUpdater(o: { migrations: number; live: number; older?: boolean; unsure?: boolean }) {
  const seen: { path: string; body: Record<string, unknown> }[] = [];
  const state = { current: { sha: null as string | null, dir: '/home/x/homecloud', at: null }, history: [] as unknown[], running: null };
  const server = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      const body = b ? JSON.parse(b) as Record<string, unknown> : {};
      seen.push({ path: req.url!, body });
      const send = (code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
      if (req.headers['x-updater-token'] !== UTOKEN) return send(401, { error: 'bad updater token' });
      if (req.url === '/status') return send(200, state);
      if (req.url === '/check') return send(200, { channel: body.channel, sha: NEW, date: '2026-12-10T10:00:00Z', migrations: o.migrations, changes: ['ccccccc 2026-12-10 something'], currentSha: null, liveMigrations: o.live, newer: !o.older, older: !!o.older, unsure: !!o.unsure, needsDbOk: o.migrations > o.live });
      if (req.url === '/apply') return send(202, { started: true });
      send(404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, seen };
}

async function stack(o: { migrations: number; live: number; older?: boolean; unsure?: boolean; clock: () => Date }) {
  const kms = await fakeKms();
  const upd = await fakeUpdater(o);
  const config: Config = {
    port: 0, host: '127.0.0.1', dataDir: ':memory:', agentToken: 'g'.repeat(40), dockerUrl: 'http://x', consoleHealthUrl: null,
    sessionIdleMin: 30, cookieSecure: false, defaultWorkloadRamGiB: 2.5, reservedCidrs: [], lbDir: null, lbApiUrl: null, lbContainer: null, garage: null,
    s3PublicEndpoint: 'http://127.0.0.1:3900', vmUrl: null, vlUrl: null, ntfyUrl: null, kmsUrl: kms.url, sqsUrl: null, vpceToken: null,
    updater: { url: upd.url, token: UTOKEN },
    aws: { enabled: false, region: 'ap-south-1', accountId: null, templateDir: 'aws/cfn', stopAt: '23:00', timeZone: 'Asia/Kolkata' },
  };
  const db = openDb(':memory:');
  // Test-only account in an in-memory database.
  db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('tester', hashPassword('test-password-123'), Date.now());
  const app = buildApp({ config, db, store: new HostStore(), docker: asDocker(fakeDocker()), awsClock: o.clock });
  await app.ready();
  const csrf = { 'x-hc-csrf': '1' };
  const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
  await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: totp(secret) } });
  const h = { cookie, ...csrf };
  const close = async () => { await app.close(); kms.server.close(); upd.server.close(); };
  return { app, db, h, upd, close };
}

test('updates: token sealed, check, apply only a known version, database changes need the tick', async () => {
  const s = await stack({ migrations: 10, live: 9, clock: () => new Date() });
  try {
    const { app, h, upd, db } = s;
    let v = (await app.inject({ url: '/v1/updates', headers: h })).json();
    assert.equal(v.available, true);
    assert.equal(v.tokenSet, false);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/updates/check', headers: h })).statusCode, 409, 'no token yet');
    assert.equal((await app.inject({ method: 'PUT', url: '/v1/updates/token', headers: h, payload: { token: 'nope' } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'PUT', url: '/v1/updates/token', headers: h, payload: { token: GH } })).statusCode, 200);
    assert.ok(!JSON.stringify(db.prepare("SELECT value FROM settings WHERE key = 'updatesToken'").get()).includes(GH), 'stored encrypted');
    const c = (await app.inject({ method: 'POST', url: '/v1/updates/check', headers: h })).json();
    assert.equal(c.sha, NEW);
    assert.equal(c.needsDbOk, true);
    assert.equal(upd.seen.find((x) => x.path === '/check')!.body.token, GH, 'token handed to the updater per call');
    assert.equal((await app.inject({ method: 'POST', url: '/v1/updates/apply', headers: h, payload: { sha: 'd'.repeat(40) } })).statusCode, 400, 'unknown version');
    const noOk = await app.inject({ method: 'POST', url: '/v1/updates/apply', headers: h, payload: { sha: NEW } });
    assert.equal(noOk.statusCode, 409);
    assert.match(noOk.json().error, /changes the database/);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/updates/apply', headers: h, payload: { sha: NEW, allowMigrations: true } })).statusCode, 200);
    assert.equal(upd.seen.find((x) => x.path === '/apply')!.body.allowMigrations, true);
    v = (await app.inject({ url: '/v1/updates', headers: h })).json();
    assert.equal(v.lastCheck.sha, NEW);
    const hz = (await app.inject({ url: '/healthz' })).json();
    assert.equal(hz.migrations, MIGRATION_COUNT, 'healthz reports the live migration count');
    const audit = (db.prepare("SELECT action FROM audit_log WHERE action IN ('SetGithubToken', 'StartUpdate') ORDER BY id").all() as { action: string }[]).map((a) => a.action);
    assert.deepEqual(audit, ['SetGithubToken', 'StartUpdate']);
  } finally { await s.close(); }
});

test('nightly window: install mode installs; database changes only notify; once a night; off does nothing', async () => {
  let clock = new Date('2026-12-10T12:00:00Z'); // 17:30 IST
  const s = await stack({ migrations: 9, live: 9, clock: () => clock });
  try {
    const { app, h, upd } = s;
    await app.inject({ method: 'PUT', url: '/v1/updates/token', headers: h, payload: { token: GH } });
    await app.inject({ method: 'PUT', url: '/v1/updates/settings', headers: h, payload: { mode: 'install', channel: 'main', at: '03:30' } });
    await app.updates.tick();
    assert.equal(upd.seen.filter((x) => x.path === '/apply').length, 0, 'not in the window');
    clock = new Date('2026-12-10T22:05:00Z'); // 03:35 IST
    await app.updates.tick();
    assert.equal(upd.seen.find((x) => x.path === '/check')!.body.channel, 'main');
    assert.equal(upd.seen.filter((x) => x.path === '/apply').length, 1, 'installed');
    await app.updates.tick();
    assert.equal(upd.seen.filter((x) => x.path === '/apply').length, 1, 'once a night');
  } finally { await s.close(); }

  let clock2 = new Date('2026-12-10T22:05:00Z');
  const db2 = await stack({ migrations: 10, live: 9, clock: () => clock2 });
  try {
    await db2.app.inject({ method: 'PUT', url: '/v1/updates/token', headers: db2.h, payload: { token: GH } });
    await db2.app.inject({ method: 'PUT', url: '/v1/updates/settings', headers: db2.h, payload: { mode: 'install', channel: 'dev', at: '03:30' } });
    await db2.app.updates.tick();
    assert.equal(db2.upd.seen.filter((x) => x.path === '/check').length, 1);
    assert.equal(db2.upd.seen.filter((x) => x.path === '/apply').length, 0, 'database changes are never automatic');
    await db2.app.inject({ method: 'PUT', url: '/v1/updates/settings', headers: db2.h, payload: { mode: 'off', channel: 'dev', at: '03:30' } });
    clock2 = new Date('2026-12-11T22:05:00Z');
    await db2.app.updates.tick();
    assert.equal(db2.upd.seen.filter((x) => x.path === '/check').length, 1, 'off: no checks');
  } finally { await db2.close(); }
});

test('an older version is refused and never automatic; one that can\'t be compared only notifies (2026-12-17)', async () => {
  for (const o of [{ older: true }, { unsure: true }]) {
    const s = await stack({ migrations: 9, live: 9, ...o, clock: () => new Date('2026-12-10T22:05:00Z') }); // 03:35 IST
    try {
      const { app, h, upd } = s;
      await app.inject({ method: 'PUT', url: '/v1/updates/token', headers: h, payload: { token: GH } });
      await app.inject({ method: 'PUT', url: '/v1/updates/settings', headers: h, payload: { mode: 'install', channel: 'dev', at: '03:30' } });
      await app.updates.tick();
      assert.equal(upd.seen.filter((x) => x.path === '/check').length, 1);
      assert.equal(upd.seen.filter((x) => x.path === '/apply').length, 0, 'not installed at night');
      const r = await app.inject({ method: 'POST', url: '/v1/updates/apply', headers: h, payload: { sha: NEW } });
      assert.equal(r.statusCode, o.older ? 409 : 200, 'the owner may install one that can\'t be compared');
      if (o.older) assert.match(r.json().error, /older than the one running now/);
    } finally { await s.close(); }
  }
});
