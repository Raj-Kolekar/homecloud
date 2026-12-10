// Test stack for the Playwright suite: the real hc-api (same buildApp as production) on 127.0.0.1:3102 with
//  - a throwaway database in a temp folder (never the real one),
//  - an in-memory fake Docker (networks, workload containers, probes) so it runs on any machine, including CI,
//  - a fake hc-agent that pushes a hardware snapshot every 2 s,
//  - one signed-in test session whose token is written to E2E_TOKEN_FILE for the browser tests.
// Run by playwright.config.ts (webServer). Nothing here is used by the real stack.
import { randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostSnapshot } from '@homecloud/shared';
import { buildApp } from '../../apps/hc-api/src/app.ts';
import { openDb } from '../../apps/hc-api/src/db.ts';
import { HostStore } from '../../apps/hc-api/src/hoststore.ts';
import { hashPassword } from '../../apps/hc-api/src/auth/crypto.ts';
import type { Config } from '../../apps/hc-api/src/config.ts';
import { asDocker, fakeDocker } from '../../apps/hc-api/test/fake-docker.ts';
import { fakeAwsCloud, fakeKms, fakeSqs } from '../../apps/hc-api/test/fake-aws.ts';
import { fileURLToPath } from 'node:url';

export const API_PORT = Number(process.env.E2E_API_PORT ?? 3102);
export const TOKEN_FILE = process.env.E2E_TOKEN_FILE ?? join(tmpdir(), 'homecloud-e2e-session.txt');

const dir = mkdtempSync(join(tmpdir(), 'homecloud-e2e-'));
// Phase 6: in-memory KMS and SQS (same protocols as local-kms / ElasticMQ).
const kms = await fakeKms();
const sqs = await fakeSqs();
const agentToken = randomBytes(24).toString('hex'); // random per run, only lives in this process
const config: Config = {
  port: API_PORT, host: '127.0.0.1', dataDir: dir, agentToken, dockerUrl: 'http://fake', consoleHealthUrl: null,
  sessionIdleMin: 240, cookieSecure: false, defaultWorkloadRamGiB: 2.5, reservedCidrs: ['192.168.1.0/24'], lbDir: null, lbApiUrl: null, lbContainer: null, garage: null, s3PublicEndpoint: 'http://127.0.0.1:3900', vmUrl: null, vlUrl: null, ntfyUrl: null, kmsUrl: kms.url, sqsUrl: sqs.url, vpceToken: randomBytes(32).toString('hex'),
  // Phase 7: a fake AWS account (in memory; no real AWS calls)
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
db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('e2e', hashPassword(randomBytes(12).toString('hex')), Date.now());
const user = db.prepare("SELECT id FROM users WHERE username = 'e2e'").get() as { id: number };
const token = randomBytes(32).toString('base64url');
db.prepare('INSERT INTO sessions (id_hash, user_id, totp_ok, created_at, last_seen) VALUES (?, ?, 1, ?, ?)')
  .run(createHash('sha256').update(token).digest('hex'), user.id, Date.now(), Date.now());
writeFileSync(TOKEN_FILE, token);

const snapshot = (): HostSnapshot => ({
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

const stop = () => {
  clearInterval(agent);
  app.netReconciler.stop();
  app.computeReconciler.stop();
  kms.server.close(); sqs.server.close();
  void app.close().then(() => { db.close(); rmSync(dir, { recursive: true, force: true }); process.exit(0); });
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
