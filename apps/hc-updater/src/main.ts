// hc-updater HTTP API (ADR-0009). Only on the internal hc-control network, only for hc-api (shared token).
//   GET  /status                         state: current version, history, the running update's steps
//   POST /check  {channel, token}        what's on the channel (commit, date, migrations, recent commits)
//   POST /apply  {sha, token, allowMigrations, allowOlder}
//   GET  /healthz
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Updater, type Runner } from './updater.ts';

const token = process.env.HC_UPDATER_TOKEN ?? '';
if (token.length < 32) { console.error('HC_UPDATER_TOKEN must be set (32+ chars); see scripts/setup-secrets.sh'); process.exit(1); }
const hostHome = process.env.HC_HOST_HOME ?? '';
if (!hostHome.startsWith('/')) { console.error('HC_HOST_HOME must be the WSL home folder, e.g. /home/you'); process.exit(1); }

const runner: Runner = {
  run: (cmd, args, opts = {}) => new Promise((resolve) => {
    const p = execFile(cmd, args, { env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', ...opts.env }, timeout: opts.timeoutMs ?? 60_000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ code: err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
    if (opts.input !== undefined) { p.stdin?.write(opts.input); p.stdin?.end(); }
  }),
  get: async (url) => { const r = await fetch(url, { signal: AbortSignal.timeout(5000) }); return { status: r.status, body: await r.text() }; },
  tmpDir: () => mkdtempSync(join(tmpdir(), 'hcu-')),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

const updater = new Updater({
  registry: process.env.HC_REGISTRY_PREFIX ?? 'ghcr.io/raj-kolekar/homecloud',
  hostHome, deployRoot: join(hostHome, 'homecloud-deploy'), liveDir: join(hostHome, 'homecloud'), secretsDir: join(hostHome, 'homecloud', 'secrets'),
  stateFile: '/state/state.json', apiHealth: process.env.HC_API_HEALTH ?? 'http://hc-api:3001/healthz', keepFolders: 3,
}, runner);

const json = (res: ServerResponse, code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const read = (req: IncomingMessage): Promise<Record<string, unknown>> => new Promise((resolve, reject) => {
  let b = '';
  req.on('data', (c) => { b += c; if (b.length > 10_000) { reject(new Error('too big')); req.destroy(); } });
  req.on('end', () => { try { resolve(b ? JSON.parse(b) as Record<string, unknown> : {}); } catch (e) { reject(e); } });
});
const authed = (req: IncomingMessage) => {
  const got = Buffer.from(String(req.headers['x-updater-token'] ?? ''));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
};

createServer(async (req, res) => {
  try {
    if (req.url === '/healthz') return json(res, 200, { ok: true });
    if (!authed(req)) return json(res, 401, { error: 'bad updater token' });
    if (req.method === 'GET' && req.url === '/status') return json(res, 200, updater.status());
    if (req.method === 'POST' && req.url === '/check') {
      const b = await read(req);
      return json(res, 200, await updater.check(String(b.channel ?? ''), String(b.token ?? '')));
    }
    if (req.method === 'POST' && req.url === '/apply') {
      const b = await read(req);
      await updater.apply(String(b.sha ?? ''), String(b.token ?? ''), b.allowMigrations === true, b.allowOlder === true);
      return json(res, 202, { started: true });
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) { return json(res, 400, { error: (e as Error).message.slice(0, 400) }); }
}).listen(8080, '0.0.0.0', () => console.log('hc-updater listening on :8080'));
