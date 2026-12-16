// Backups. Encryption, a full run + incremental run, prune, drill (incl. a tampered file), restore, and the
// nightly schedule through the routes. Fake S3 / Docker / Garage; temp folders only.
process.env.LOG_LEVEL = 'silent';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { checkBackupPassphrase } from '@homecloud/shared';
import { Decrypt, Encrypt, deriveKey, newKdf, openBuffer, sealBuffer } from '../src/backup/crypto.ts';
import { drill, listRunIds, newKey, prune, readManifest, restoreTo, runBackup, ROOT, type EngineDeps } from '../src/backup/engine.ts';
import { buildApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { HostStore } from '../src/hoststore.ts';
import { hashPassword, totp } from '../src/auth/crypto.ts';
import type { Config } from '../src/config.ts';
import type { Garage } from '../src/storage/garage.ts';
import { asDocker, fakeDocker } from './fake-docker.ts';
import { fakeAwsCloud, fakeKms } from './fake-aws.ts';
import { gunzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { archiveDay, dayBounds, pendingDays } from '../src/backup/logarchive.ts';

const collect = () => { const parts: Buffer[] = []; const w = new Writable({ write(c, _e, cb) { parts.push(c); cb(); } }); return { w, buf: () => Buffer.concat(parts) }; };
const PASS = 'correct horse battery staple'; // test-only passphrase

test('crypto: stream round trip; a changed byte or the wrong key is caught', async () => {
  const kdf = newKdf();
  const key = await deriveKey(PASS, kdf);
  const plain = Buffer.from('x'.repeat(70_000) + 'the end');
  const enc = new Encrypt(key);
  const c = collect();
  await pipeline(Readable.from([plain.subarray(0, 1000), plain.subarray(1000)]), enc, c.w);
  const sealed = c.buf();
  assert.equal(sealed.subarray(0, 4).toString(), 'HCB1');
  assert.ok(!sealed.includes(Buffer.from('the end')), 'no plaintext inside');
  const out = collect();
  const dec = new Decrypt(key);
  await pipeline(Readable.from([sealed.subarray(0, 7), sealed.subarray(7, 40_000), sealed.subarray(40_000)]), dec, out.w);
  assert.ok(out.buf().equals(plain));
  assert.equal(dec.plainSha256, enc.plainSha256);
  const bad = Buffer.from(sealed); bad[500] = bad[500]! ^ 1;
  await assert.rejects(pipeline(Readable.from([bad]), new Decrypt(key), collect().w), /changed/);
  await assert.rejects(pipeline(Readable.from([sealed]), new Decrypt(await deriveKey('another passphrase!', kdf)), collect().w), /changed|wrong/);
  assert.equal(openBuffer(key, sealBuffer(key, Buffer.from('hi'))).toString(), 'hi');
  assert.match(checkBackupPassphrase('short')!, /12 characters/);
});

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'hc-backup-test-'));
  const live = new DatabaseSync(join(dir, 'hc.db'));
  live.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT); INSERT INTO users (username) VALUES ('tester')");
  const objects = new Map<string, { body: Buffer; lm: string }>([
    ['photos/cat.jpg', { body: Buffer.from('meow'.repeat(100)), lm: '2026-12-01T10:00:00Z' }],
    ['docs/notes.txt', { body: Buffer.from('hello'), lm: '2026-12-02T10:00:00Z' }],
    ['trips/2026/', { body: Buffer.alloc(0), lm: '2026-12-02T10:00:00Z' }], // an empty folder
    ['../escape.txt', { body: Buffer.from('nope'), lm: '2026-12-02T10:00:00Z' }],
  ]);
  const garage = {
    listAll: async () => [...objects].map(([key, o]) => ({ key, size: o.body.length, lastModified: o.lm })),
    get: async (_b: string, key: string) => (objects.has(key) ? new Response(new Uint8Array(objects.get(key)!.body)) : null),
  } as unknown as Garage;
  const docker = fakeDocker();
  const deps: EngineDeps = {
    dataDir: dir, dbExec: (sql) => live.exec(sql), docker: asDocker(docker), garage, kmsContainer: 'hc-kms',
    volumeName: (id) => `hc-${id}`, volumeExists: (id) => id === 'vol-0000aaaa', volumeLabel: () => 'data',
  };
  const cloud = fakeAwsCloud();
  const t = { api: cloud.api, bucket: 'hc-backup-test' };
  return { dir, live, objects, deps, docker, cloud, t };
}

test('backup run: db + KMS + volume + bucket; second run reuses unchanged objects; drill; restore', async () => {
  const w = world();
  try {
    const k = await newKey(PASS);
    const cfg = { volumes: ['vol-0000aaaa', 'vol-gone'], buckets: ['photos'], at: '02:00', keepRuns: 2 };
    const r1 = await runBackup(w.deps, w.t, k.key, k.kdf, cfg, 'manual');
    assert.deepEqual(r1.items.map((i) => i.kind), ['db', 'kms', 'volume', 'bucket']);
    assert.equal(r1.items[3]!.newObjects, 4);
    assert.deepEqual(w.docker.archives.map((a) => a.split(':')[1]), ['/data', '/v']);
    assert.equal(w.docker.helpers.size, 0, 'helper container removed');
    const stored = [...w.cloud.s3.keys()];
    assert.ok(stored.every((x) => x.startsWith(`hc-backup-test/${ROOT}/`)), 'only under homecloud/');
    for (const [, v] of w.cloud.s3) assert.ok(!v.includes(Buffer.from('meow')) && !v.includes(Buffer.from('tester')), 'nothing readable in S3');
    assert.ok(!existsSync(join(w.dir, `backup-${r1.runId}.db`)), 'temp copy deleted');

    w.objects.set('docs/new.txt', { body: Buffer.from('fresh'), lm: '2026-12-09T10:00:00Z' });
    await new Promise((r) => setTimeout(r, 5));
    const r2 = await runBackup(w.deps, w.t, k.key, k.kdf, cfg, 'nightly');
    assert.equal(r2.items[3]!.newObjects, 1, 'only the new object is uploaded');
    const m2 = await readManifest(w.t, r2.runId, k.key);
    assert.ok(m2.buckets.photos!.every((o) => o.sha), 'every object keeps a hash to verify');

    const d = await drill(w.t, k.key, r2.runId, join(w.dir, 'drill'));
    assert.equal(d.ok, true, d.problems.join('; '));
    assert.match(d.detail, /integrity ok, 1 user/);

    // a changed object in S3 is caught
    const victim = `hc-backup-test/${ROOT}/objects/${m2.buckets.photos!.find((o) => o.k === 'photos/cat.jpg')!.id}.enc`;
    const orig = w.cloud.s3.get(victim)!;
    const bad = Buffer.from(orig); bad[40] = bad[40]! ^ 1; w.cloud.s3.set(victim, bad);
    const d2 = await drill(w.t, k.key, r2.runId, join(w.dir, 'drill2'));
    assert.equal(d2.ok, false);
    assert.match(d2.problems.join(' '), /photos\/cat\.jpg: backup file was changed/);
    w.cloud.s3.set(victim, orig);

    // prune: a third run with keepRuns 2 removes the first; objects still used stay
    await new Promise((r) => setTimeout(r, 5));
    const r3 = await runBackup(w.deps, w.t, k.key, k.kdf, cfg, 'manual');
    assert.deepEqual(await listRunIds(w.t), [r2.runId, r3.runId]);
    assert.ok(w.cloud.s3.has(victim));
    assert.deepEqual(await prune(w.t, k.key, 2), { runs: 0, objects: 0 });

    // restore: wrong passphrase refused; right one writes files; "../" names don't escape
    const out = join(w.dir, 'restore');
    await assert.rejects(restoreTo(w.t, 'not the passphrase', r3.runId, out, () => {}), /Wrong passphrase/);
    const log: string[] = [];
    await restoreTo(w.t, PASS, r3.runId, out, (l) => log.push(l));
    const restored = new DatabaseSync(join(out, 'hc.db'), { readOnly: true });
    assert.equal((restored.prepare('SELECT username FROM users').get() as { username: string }).username, 'tester');
    restored.close();
    assert.equal(readFileSync(join(out, 'buckets', 'photos', 'docs', 'new.txt'), 'utf8'), 'fresh');
    assert.ok(statSync(join(out, 'buckets', 'photos', 'trips', '2026')).isDirectory(), 'an empty folder comes back as a folder');
    assert.ok(existsSync(join(out, 'kms-data.tar')) && existsSync(join(out, 'volumes', 'vol-0000aaaa.tar')));
    assert.ok(!existsSync(join(w.dir, 'restore', 'buckets', 'escape.txt')));
    assert.ok(log.some((l) => l.includes('skipped odd object name')));
  } finally { w.live.close(); rmSync(w.dir, { recursive: true, force: true }); }
});

test('routes: passphrase, readiness reasons, run now, nightly once at 02:00 India time, metric', async () => {
  const kms = await fakeKms();
  const cloud = fakeAwsCloud();
  let clock = new Date('2026-12-10T15:00:00Z'); // 20:30 IST
  const dir = mkdtempSync(join(tmpdir(), 'hc-backup-routes-'));
  const config: Config = {
    port: 0, host: '127.0.0.1', dataDir: dir, agentToken: 'f'.repeat(40), dockerUrl: 'http://x', consoleHealthUrl: null,
    sessionIdleMin: 30, cookieSecure: false, defaultWorkloadRamGiB: 2.5, reservedCidrs: [], lbDir: null, lbApiUrl: null, lbContainer: null, garage: null,
    s3PublicEndpoint: 'http://127.0.0.1:3900', vmUrl: null, vlUrl: null, ntfyUrl: null, kmsUrl: kms.url, sqsUrl: null, vpceToken: null, updater: null,
    aws: { enabled: true, region: 'ap-south-1', accountId: '123456789012', templateDir: 'aws/cfn', stopAt: '23:00', timeZone: 'Asia/Kolkata' },
  };
  const db = openDb(dir);
  // Test-only account in a temp database.
  db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('tester', hashPassword('test-password-123'), Date.now());
  const app = buildApp({ config, db, store: new HostStore(), docker: asDocker(fakeDocker()), aws: cloud.api, awsClock: () => clock });
  await app.ready();
  try {
    const csrf = { 'x-hc-csrf': '1' };
    const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
    await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: totp(secret) } });
    const h = { cookie, ...csrf };
    const status = async () => (await app.inject({ url: '/v1/backups/status', headers: h })).json();

    assert.match((await status()).reason, /passphrase first/);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/backups/passphrase', headers: h, payload: { passphrase: 'short' } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/backups/passphrase', headers: h, payload: { passphrase: PASS } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/backups/passphrase', headers: h, payload: { passphrase: 'a new long passphrase', current: 'wrong one here' } })).statusCode, 403);
    assert.ok(!JSON.stringify(db.prepare("SELECT value FROM settings WHERE key = 'backupKey'").get()).includes(PASS), 'passphrase never stored');
    assert.match((await status()).reason, /Deploy hc-backup/);

    await new Promise((r) => setTimeout(r, 2100));
    cloud.stacks.set('hc-backup', { name: 'hc-backup', status: 'CREATE_COMPLETE', reason: null, updatedAt: Date.now(), outputs: { BucketName: 'hc-backup-test' }, parameters: {}, body: '', until: 0, next: null } as never);
    let s = await status();
    assert.equal(s.ready, true, s.reason);
    assert.equal(s.bucket, 'hc-backup-test');

    assert.equal((await app.inject({ method: 'POST', url: '/v1/backups/run', headers: h })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/backups/run', headers: h })).statusCode, 409, 'one at a time');
    await app.backups.idle();
    s = await status();
    assert.equal(s.last.ok, true, s.last.error);
    assert.deepEqual(s.last.items.map((i: { kind: string }) => i.kind), ['db', 'kms']);
    const runs = (await app.inject({ url: '/v1/backups/runs', headers: h })).json();
    assert.equal(runs.length, 1);
    const dr = (await app.inject({ method: 'POST', url: `/v1/backups/runs/${runs[0].id}/drill`, headers: h })).json();
    assert.equal(dr.ok, true, JSON.stringify(dr.problems));

    const before = cloud.calls.puts;
    await app.backups.tick(); // 20:30: not yet
    await app.backups.idle();
    assert.equal(cloud.calls.puts, before);
    clock = new Date('2026-12-10T20:35:00Z'); // 02:05 IST on the 11th
    await app.backups.tick(); await app.backups.idle();
    assert.ok(cloud.calls.puts > before, 'nightly ran');
    const after = cloud.calls.puts;
    await app.backups.tick(); await app.backups.idle();
    assert.equal(cloud.calls.puts, after, 'only once a night');
    const metrics = (await app.inject({ url: '/v1/agent/metrics', headers: { authorization: `Bearer ${'f'.repeat(40)}` } })).body;
    assert.match(metrics, /hc_backup_last_success_timestamp \d+/);
    const audit = (db.prepare("SELECT action, result FROM audit_log WHERE action IN ('SetBackupPassphrase', 'Backup', 'RestoreDrill') ORDER BY id").all() as { action: string; result: string }[]).map((a) => `${a.action}:${a.result}`);
    assert.deepEqual(audit, ['SetBackupPassphrase:OK', 'Backup:OK', 'RestoreDrill:OK', 'Backup:OK']);
  } finally { await app.close(); db.close(); kms.server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('log archive: local day bounds (DST too), pending days, gzip + backup key in Deep Archive, decrypts back', async () => {
  const [s, e] = dayBounds('2026-12-11', 'Asia/Kolkata');
  assert.equal(new Date(s).toISOString(), '2026-12-10T18:30:00.000Z');
  assert.equal(e - s, 86_400_000);
  const [ds, de] = dayBounds('2026-03-08', 'America/New_York'); // clocks go forward: a 23-hour day
  assert.equal(de - ds, 23 * 3_600_000);
  assert.deepEqual(pendingDays('2026-12-12', null, 7), ['2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11']);
  assert.deepEqual(pendingDays('2026-12-12', '2026-12-10', 7), ['2026-12-11']);
  assert.deepEqual(pendingDays('2026-12-12', '2026-12-11', 7), []);

  const cloud = fakeAwsCloud();
  const key = randomBytes(32);
  const lines = '{"_time":"2026-12-11T01:00:00Z","container_name":"hc-api","_msg":"secret-ish detail"}\n{"_msg":"b"}\n';
  const r = await archiveDay({ api: cloud.api, bucket: 'hc-backup-test' }, key, '2026-12-11', Readable.from([Buffer.from(lines)]));
  assert.deepEqual([r.lines, r.bytes, r.key], [2, Buffer.byteLength(lines), `${ROOT}/logs/2026/12/2026-12-11.jsonl.gz.enc`]);
  assert.equal(cloud.classes.get(`hc-backup-test/${r.key}`), 'DEEP_ARCHIVE');
  const stored = cloud.s3.get(`hc-backup-test/${r.key}`)!;
  assert.ok(!stored.includes(Buffer.from('secret-ish')), 'encrypted at rest');
  const parts: Buffer[] = [];
  await pipeline(Readable.from([stored]), new Decrypt(key), new Writable({ write(c, _e, cb) { parts.push(c); cb(); } }));
  assert.equal(gunzipSync(Buffer.concat(parts)).toString(), lines);
});
