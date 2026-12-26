// Test stack for the Playwright suite: the real hc-api (same buildApp as production) on 127.0.0.1:3102 with
//  - a throwaway database in a temp folder (never the real one),
//  - an in-memory fake Docker (networks, workload containers, probes) so it runs on any machine, including CI,
//  - a fake hc-agent that pushes a hardware snapshot every 2 s,
//  - one signed-in test session whose token is written to E2E_TOKEN_FILE for the browser tests.
// Run by playwright.config.ts (webServer). Nothing here is used by the real stack.
import { randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { HostSnapshot } from '@homecloud/shared';
import { buildApp } from '../../apps/hc-api/src/app.ts';
import { openDb } from '../../apps/hc-api/src/db.ts';
import { HostStore } from '../../apps/hc-api/src/hoststore.ts';
import { hashPassword } from '../../apps/hc-api/src/auth/crypto.ts';
import type { Config } from '../../apps/hc-api/src/config.ts';
import { asDocker, fakeDocker } from '../../apps/hc-api/test/fake-docker.ts';
import { fakeAwsCloud, fakeKms, fakeSqs } from '../../apps/hc-api/test/fake-aws.ts';
import { fakeGarage } from './fake-garage.ts';
import { fakeOllama } from './fake-ollama.ts';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';

export const API_PORT = Number(process.env.E2E_API_PORT ?? 3102);
export const TOKEN_FILE = process.env.E2E_TOKEN_FILE ?? join(tmpdir(), 'homecloud-e2e-session.txt');

const dir = mkdtempSync(join(tmpdir(), 'homecloud-e2e-'));
// In-memory KMS and SQS (same protocols as local-kms / ElasticMQ).
const kms = await fakeKms();
// A fake hc-updater (status / check / apply with a few steps), so the Updates page has something to show.
const UPD_TOKEN = randomBytes(24).toString('hex');
const updState = { current: { sha: null as string | null, dir: '/home/e2e/homecloud', at: null as number | null }, history: [] as unknown[], running: null as null | { sha: string; step: string; startedAt: number; log: string[] } };
const NEW_SHA = 'e2e0'.repeat(10);
const updater = createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const send = (code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    if (req.headers['x-updater-token'] !== UPD_TOKEN) return send(401, { error: 'bad updater token' });
    if (req.url === '/status') return send(200, updState);
    if (req.url === '/check') return send(200, { channel: JSON.parse(b || '{}').channel, sha: NEW_SHA, date: new Date().toISOString(), migrations: 7, changes: ['e2e0e2e 2026-12-10 console: resize boxes', 'a1b2c3d 2026-12-10 hc-api: backups'], currentSha: updState.current.sha, liveMigrations: 7, newer: updState.current.sha !== NEW_SHA, needsDbOk: false });
    if (req.url === '/apply') {
      const sha = JSON.parse(b || '{}').sha as string;
      updState.running = { sha, step: 'Downloading images', startedAt: Date.now(), log: ['Downloading the bundle', 'Downloading images'] };
      setTimeout(() => { updState.running = { ...updState.running!, step: 'Checking it is healthy', log: [...updState.running!.log, 'Saving a copy of the database', 'Switching to the new version', 'Checking it is healthy'] }; }, 2000);
      setTimeout(() => { updState.history.unshift({ sha, from: updState.current.sha, at: Date.now(), ok: true, seconds: 5, detail: `manual build → ${sha.slice(0, 7)}`, rolledBack: false }); updState.current = { sha, dir: `/home/e2e/homecloud-deploy/${sha}`, at: Date.now() }; updState.running = null; }, 5000);
      return send(202, { started: true });
    }
    send(404, {});
  });
});
await new Promise<void>((r) => updater.listen(0, '127.0.0.1', r));
// Fake VictoriaMetrics + VictoriaLogs (same HTTP shapes), so charts, tooltips and log lines have data to show.
const CONTAINERS = ['hc-api', 'hc-console', 'hc-garage', 'hc-kms', 'hc-lb', 'hc-logs', 'hc-metrics', 'hc-netd', 'hc-ntfy', 'hc-sqs', 'hc-updater', 'hc-vector', 'hc-i-deef539e', 'hc-svc-cc8f747d-r1-9447'];
const wave = (i: number, t: number, scale: number) => Math.max(0, scale * (0.5 + 0.4 * Math.sin(t / 300 + i)));
const vmStore = createServer((req, res) => {
  const u = new URL(req.url!, 'http://x');
  const send = (v: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
  if (u.pathname === '/health') { res.end('OK'); return; }
  if (u.pathname === '/api/v1/query') return send({ status: 'success', data: { resultType: 'vector', result: [] } });
  if (u.pathname === '/api/v1/query_range') {
    const q = u.searchParams.get('query') ?? '', start = Number(u.searchParams.get('start')), end = Number(u.searchParams.get('end'));
    const step = Math.max(15, Math.round((end - start) / 120));
    const ts: number[] = []; for (let t = start; t <= end; t += step) ts.push(Math.round(t));
    const names = /container/.test(q) ? (/topk\(\s*(\d+)/.exec(q) ? CONTAINERS.slice(0, Number(/topk\(\s*(\d+)/.exec(q)![1])) : CONTAINERS) : [null];
    const scale = /bytes/.test(q) ? 2e8 : /ratio/.test(q) ? 0.8 : /cpu_cores/.test(q) ? 0.2 : /bps/.test(q) ? 4e5 : 60;
    return send({ status: 'success', data: { resultType: 'matrix', result: names.map((n, i) => ({ metric: n ? { name: n } : { __name__: 'value' }, values: ts.map((t) => [t, String(wave(i, t, scale))]) })) } });
  }
  res.writeHead(404); res.end();
});
await new Promise<void>((r) => vmStore.listen(0, '127.0.0.1', r));
const logStore = createServer((req, res) => {
  const u = new URL(req.url!, 'http://x');
  if (u.pathname === '/health') { res.end('OK'); return; }
  const now = Date.now();
  if (u.pathname === '/select/logsql/query') {
    const lines = [
      { container_name: 'hc-api', stream: 'stdout', _msg: JSON.stringify({ level: 30, time: now - 2000, reqId: 'req-1', req: { method: 'GET', url: '/v1/buckets' }, msg: 'incoming request' }) },
      { container_name: 'hc-svc-cc8f747d-r1-9447', stream: 'stdout', _msg: 'GET / 200 0.4 ms "Mozilla/5.0 (X11; Linux x86_64)" a fairly long access log line that will not fit on one row of the table so it has to be cut off and opened to read in full' },
      { container_name: 'hc-api', stream: 'stderr', _msg: JSON.stringify({ level: 40, msg: 'slow request', route: '/v1/monitoring/range', ms: 412 }) },
      { container_name: 'hc-lb', stream: 'stdout', _msg: 'level=info msg="Configuration loaded from file: /etc/traefik/dynamic.yml"' },
    ];
    res.writeHead(200, { 'content-type': 'application/stream+json' });
    res.end(lines.map((l, i) => JSON.stringify({ _time: new Date(now - i * 7000).toISOString(), ...l })).join('\n'));
    return;
  }
  if (u.pathname === '/select/logsql/hits') {
    const t: string[] = [], v: number[] = []; for (let i = 30; i >= 0; i--) { t.push(new Date(now - i * 120_000).toISOString()); v.push(3 + (i % 5)); }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ hits: [{ timestamps: t, values: v }] }));
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise<void>((r) => logStore.listen(0, '127.0.0.1', r));
// Fake Garage (bucket storage), so buckets, uploads and share links work on the throwaway stack.
const garageFake = await fakeGarage();
const ollamaFake = await fakeOllama({ loadMs: 4000 }); // The Assistant's model server (no models until Set up; a cold load takes 4 s)
writeFileSync(process.env.E2E_OLLAMA_FILE ?? join(tmpdir(), 'homecloud-e2e-ollama.txt'), ollamaFake.url); // the specs unload the model through it
const sqs = await fakeSqs();
const agentToken = randomBytes(24).toString('hex'); // random per run, only lives in this process
const config: Config = {
  port: API_PORT, host: '127.0.0.1', dataDir: dir, agentToken, dockerUrl: 'http://fake', consoleHealthUrl: null,
  sessionIdleMin: 240, cookieSecure: false, defaultWorkloadRamGiB: 2.5, reservedCidrs: ['192.168.1.0/24'], lbDir: null, lbApiUrl: null, lbContainer: null, garage: { adminUrl: garageFake.adminUrl, s3Url: garageFake.s3Url, adminToken: randomBytes(24).toString('hex'), keyId: `GK${randomBytes(12).toString('hex')}`, secret: randomBytes(32).toString('hex') }, s3PublicEndpoint: 'http://127.0.0.1:3900', vmUrl: `http://127.0.0.1:${(vmStore.address() as AddressInfo).port}`, vlUrl: `http://127.0.0.1:${(logStore.address() as AddressInfo).port}`, ntfyUrl: null, kmsUrl: kms.url, sqsUrl: sqs.url, vpceToken: randomBytes(32).toString('hex'),
  updater: { url: `http://127.0.0.1:${(updater.address() as import('node:net').AddressInfo).port}`, token: UPD_TOKEN },
  ai: { url: ollamaFake.url, chatModel: 'qwen2.5:3b', embedModel: 'nomic-embed-text', knowledgeDir: fileURLToPath(new URL('../../', import.meta.url)), gate: 0.3 }, // fake embeddings: real questions score 0.29-0.43 here, made-up words ~0.23
  // A fake AWS account (in memory; no real AWS calls)
  aws: { enabled: true, region: 'ap-south-1', accountId: '123456789012', templateDir: fileURLToPath(new URL('../../aws/cfn', import.meta.url)), stopAt: '23:00', timeZone: 'Asia/Kolkata' },
};

// ---------------------------------------------------------------- fake Docker (in memory, shared with the unit tests)
const fake = fakeDocker({ age: 60_000 });
const platform = ['hc-api', 'hc-console', 'hc-docker-proxy', 'hc-netd', 'hc-lb'];
const fakeDockerApi = Object.assign(fake, {
  containers: async () => platform.map((name) => ({ id: name, name, image: `${name}:e2e`, state: 'running', status: 'Up', service: name })),
  diskUsage: async () => ({ images: 400e6, containers: 0, buildCache: 0, volumes: 0 }),
});

// ---------------------------------------------------------------- app + seed
const db = openDb(dir);
const store = new HostStore();
const app = buildApp({ config, db, store, docker: asDocker(fakeDockerApi), aws: fakeAwsCloud({ opMs: 1500 }).api });

// Test-only user and session (throwaway DB, deleted on exit).
// HC_DEMO=1 (tests/demo, the recorded walkthrough): friendlier names and a host that moves. Still all fake.
const DEMO = process.env.HC_DEMO === '1';
const USERNAME = DEMO ? 'raj' : 'e2e';
db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run(USERNAME, hashPassword(randomBytes(12).toString('hex')), Date.now());
const user = db.prepare('SELECT id FROM users WHERE username = ?').get(USERNAME) as { id: number };
const token = randomBytes(32).toString('base64url');
db.prepare('INSERT INTO sessions (id_hash, user_id, totp_ok, created_at, last_seen) VALUES (?, ?, 1, ?, ?)')
  .run(createHash('sha256').update(token).digest('hex'), user.id, Date.now(), Date.now());
writeFileSync(TOKEN_FILE, token);

const started = Date.now();
const jitter = (base: number, spread: number) => Math.max(1, Math.min(99, Math.round(base + (Math.random() - 0.5) * spread)));
const snapshot = (): HostSnapshot => DEMO ? ({
  ts: Date.now(), agentVersion: '0.1.0', host: { name: 'hp-pavilion', os: 'Windows 11 Home', uptimeSec: 52 * 3600 + Math.round((Date.now() - started) / 1000) },
  cpu: { model: 'AMD Ryzen 5 4600H with Radeon Graphics', cores: 6, perCore: Array.from({ length: 12 }, (_, i) => jitter(12 + (i % 4) * 9, 18)), total: jitter(24, 10), speedMhz: 3000, tempC: jitter(58, 6) },
  memory: { totalBytes: 7.4e9, usedBytes: 4.9e9 + Math.random() * 3e8, wslVmBytes: null },
  disk: { mount: 'C:', totalBytes: 4.77e11, freeBytes: 2.1e11, wslVhdxBytes: 6.2e10, ssdModel: 'NVMe SSD', ssdHealth: 'Healthy' },
  battery: { present: true, percent: 80, charging: false, onBattery: false, minutesLeft: null },
  network: { rxBps: 8_000 + Math.random() * 60_000, txBps: 3_000 + Math.random() * 20_000, tailscaleIp: '100.64.0.10' },
  gpu: { name: 'NVIDIA GeForce GTX 1650 Ti', utilPct: jitter(8, 10), memUsedMB: 600, memTotalMB: 4096, tempC: 51 }, power: { profile: 'balanced', scheme: 'Balanced' },
}) : ({
  ts: Date.now(), agentVersion: '0.1.0-e2e', host: { name: 'e2e-host', os: 'Windows 11', uptimeSec: 3600 },
  cpu: { model: 'Test CPU', cores: 6, perCore: Array.from({ length: 12 }, (_, i) => 10 + i * 3), total: 25, speedMhz: 3000, tempC: null },
  memory: { totalBytes: 7.4e9, usedBytes: 5.2e9, wslVmBytes: null },
  disk: { mount: 'C:', totalBytes: 4.77e11, freeBytes: 2.1e11, wslVhdxBytes: null, ssdModel: 'Test SSD', ssdHealth: 'Healthy' },
  battery: { present: true, percent: 80, charging: true, onBattery: false, minutesLeft: null },
  network: { rxBps: 12_000, txBps: 4_000, tailscaleIp: '100.64.0.10' }, gpu: null, power: { profile: 'balanced', scheme: 'Balanced' },
});
store.ingest(snapshot());
const agent = setInterval(() => store.ingest(snapshot()), 2000);

await app.listen({ port: API_PORT, host: '127.0.0.1' });
app.netReconciler.start(1000);
app.computeReconciler.start(1000);
console.log(`e2e hc-api on http://127.0.0.1:${API_PORT}`);

// Demo only: play hc-netd, so the health strip isn't red in the recording (the test stack has no firewall to apply).
const playNetd = async () => {
  const auth = { authorization: `Bearer ${agentToken}` };
  const rs = (await app.inject({ url: '/v1/netd/ruleset', headers: auth })).json() as { hash: string };
  await app.inject({ method: 'POST', url: '/v1/netd/status', headers: auth, payload: { hash: rs.hash, ok: true, message: 'applied (demo)' } });
};
const netd = DEMO ? setInterval(() => { void playNetd().catch(() => {}); }, 10_000) : null;
if (DEMO) void playNetd().catch(() => {});

const stop = () => {
  clearInterval(agent);
  if (netd) clearInterval(netd);
  app.netReconciler.stop();
  app.computeReconciler.stop();
  kms.server.close(); sqs.server.close(); updater.close();
  void app.close().then(() => { db.close(); rmSync(dir, { recursive: true, force: true }); process.exit(0); });
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
