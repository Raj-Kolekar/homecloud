// hc-updater logic against a fake Docker (every command is recorded and answered). Temp folders only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Updater, type Runner, type RunResult } from '../src/updater.ts';

const SHA1 = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const TOKEN = 'ghp_' + 'T'.repeat(36); // test-only, not a real token

function world(o: { bundleSha?: string; migrations?: number; liveMigrations?: number; upFails?: boolean; healthyAfterUp?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'hcu-test-'));
  const live = join(home, 'homecloud');
  mkdirSync(join(live, 'stacks'), { recursive: true });
  mkdirSync(join(live, 'secrets'), { recursive: true });
  writeFileSync(join(live, 'stacks', '.env'), 'HC_UID=1000\nHC_DOCKER_GID=988\nHC_VERSION=dev\n');
  const calls: { args: string[]; env?: Record<string, string>; input?: string }[] = [];
  const tmps: string[] = [];
  let switched = false;
  const r: Runner = {
    async run(cmd, args, opts = {}): Promise<RunResult> {
      calls.push({ args: [cmd, ...args], env: opts.env, input: opts.input });
      const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
      if (args[0] === 'image' && args[1] === 'inspect') return ok(JSON.stringify({ 'org.opencontainers.image.revision': o.bundleSha ?? SHA2, 'hc.migrations': String(o.migrations ?? 9), 'org.opencontainers.image.created': '2026-12-10T10:00:00Z' }));
      if (args[0] === 'cp') {
        const dest = args[2]!;
        if (dest.endsWith('CHANGES.txt')) writeFileSync(dest, 'b1b2b3b 2026-12-10 console: resize boxes\naaa1111 2026-12-09 docs\n');
        else { mkdirSync(join(dest, 'stacks'), { recursive: true }); writeFileSync(join(dest, 'stacks', 'console.yml'), 'services: {}\n'); }
        return ok();
      }
      if (args[0] === 'compose' && args.includes('config')) return ok('hc-api\nhc-console\nhc-updater\nhc-kms\n');
      if (args[0] === 'compose' && args.includes('up') && args[2]!.includes(SHA2)) { switched = true; return o.upFails ? { code: 1, stdout: '', stderr: 'container hc-api is unhealthy' } : ok(); }
      if (args[0] === 'inspect') return ok('homecloud/hc-updater:dev');
      return ok();
    },
    async get() {
      if (switched && o.healthyAfterUp === false) throw new Error('connection refused');
      return { status: 200, body: JSON.stringify({ ok: true, migrations: o.liveMigrations ?? 9 }) };
    },
    tmpDir() { const d = mkdtempSync(join(tmpdir(), 'hcu-cfg-')); tmps.push(d); return d; },
    async sleep() { /* no waiting in tests */ },
  };
  const u = new Updater({
    registry: 'ghcr.io/owner/homecloud', hostHome: home, deployRoot: join(home, 'homecloud-deploy'), liveDir: live, secretsDir: join(live, 'secrets'),
    stateFile: join(home, 'state', 'state.json'), apiHealth: 'http://hc-api:3001/healthz', keepFolders: 3,
  }, r);
  const done = async () => { for (let i = 0; i < 200 && u.state.running; i++) await new Promise((x) => setTimeout(x, 5)); };
  return { home, live, u, calls, tmps, done, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

test('check: reads the channel bundle; token only via stdin; temp login folder removed', async () => {
  const w = world({ migrations: 9, liveMigrations: 9 });
  try {
    const c = await w.u.check('dev', TOKEN);
    assert.equal(c.sha, SHA2);
    assert.equal(c.newer, true);
    assert.equal(c.needsDbOk, false);
    assert.deepEqual(c.changes[0], 'b1b2b3b 2026-12-10 console: resize boxes');
    const login = w.calls.find((x) => x.args[1] === 'login')!;
    assert.equal(login.input, TOKEN);
    assert.ok(!w.calls.some((x) => x.args.join(' ').includes(TOKEN)), 'token never on a command line');
    assert.ok(w.tmps.every((d) => !existsSync(d)), 'docker config folders deleted');
    await assert.rejects(w.u.check('feature-x', TOKEN), /dev or main/);
  } finally { w.cleanup(); }
});

test('apply: snapshot, compose up without itself, health, state + history; secrets linked; host facts carried', async () => {
  const w = world();
  try {
    await w.u.apply(SHA2, TOKEN, false);
    await w.done();
    const h = w.u.state.history[0]!;
    assert.equal(h.ok, true, h.detail);
    assert.equal(w.u.state.current.sha, SHA2);
    const dir = join(w.home, 'homecloud-deploy', SHA2);
    assert.equal(realpathSync(join(dir, 'secrets')), realpathSync(join(w.live, 'secrets')), 'secrets linked, not copied');
    const env = readFileSync(join(dir, 'stacks', '.env'), 'utf8');
    assert.match(env, /HC_UID=1000\nHC_DOCKER_GID=988\nHC_REGISTRY=ghcr\.io\/owner\/homecloud\nHC_VERSION=b{40}/);
    assert.ok(!env.includes('HC_VERSION=dev'));
    const seq = w.calls.map((x) => x.args.slice(1, 4).join(' '));
    const snap = seq.findIndex((s) => s.startsWith('exec hc-api node'));
    const up = w.calls.findIndex((x) => x.args.includes('up') && x.args.includes('--wait'));
    assert.ok(snap > 0 && up > snap, 'database copy before switching');
    const upArgs = w.calls[up]!.args;
    assert.ok(upArgs.includes('--no-build') && !upArgs.includes('hc-updater') && upArgs.includes('hc-api'));
    assert.equal(w.calls[up]!.env!.HOME, w.home, 'compose sees the real home folder');
    assert.ok(w.calls.some((x) => x.args.includes('--no-deps') && x.args.at(-1) === 'hc-updater'), 'replaces itself last');
    assert.ok(JSON.parse(readFileSync(join(w.home, 'state', 'state.json'), 'utf8')).current.sha === SHA2, 'state saved');
    await assert.rejects(w.u.apply('not-a-sha', TOKEN, false), /40-character/);
  } finally { w.cleanup(); }
});

test('apply: unhealthy → rolled back to the previous folder; database changes need the OK', async () => {
  const w = world({ upFails: true });
  try {
    await w.u.apply(SHA2, TOKEN, false);
    await w.done();
    const h = w.u.state.history[0]!;
    assert.equal(h.ok, false);
    assert.equal(h.rolledBack, true);
    assert.match(h.detail, /unhealthy.*Rolled back/);
    assert.equal(w.u.state.current.sha, null, 'still on the previous version');
    assert.ok(w.calls.some((x) => x.args.includes('up') && x.args[3] === join(w.live, 'stacks', 'console.yml')), 'compose up from the old folder');
  } finally { w.cleanup(); }

  const m = world({ migrations: 10, liveMigrations: 9 });
  try {
    await m.u.apply(SHA2, TOKEN, false);
    await m.done();
    assert.match(m.u.state.history[0]!.detail, /changes the database \(9 → 10 migrations\)/);
    assert.ok(!m.calls.some((x) => x.args.includes('up')), 'nothing switched');
    await m.u.apply(SHA2, TOKEN, true);
    await m.done();
    assert.equal(m.u.state.history[0]!.ok, true);
  } finally { m.cleanup(); }

  const wrong = world({ bundleSha: SHA1 });
  try {
    await wrong.u.apply(SHA2, TOKEN, false);
    await wrong.done();
    assert.match(wrong.u.state.history[0]!.detail, /another commit/);
  } finally { wrong.cleanup(); }
});
