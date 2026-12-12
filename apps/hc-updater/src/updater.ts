// hc-updater (Phase 8.2, ADR-0009): installs a CI-built HomeCloud version and rolls back if it isn't healthy.
//   check  : pull bundle:<channel>, read its labels (commit, migrations, date) and CHANGES.txt
//   apply  : pull everything for <sha> → copy the bundle to <deployRoot>/<sha> (secrets linked) → DB snapshot →
//            compose up --wait --no-build (all but hc-updater) → health check → done, or roll back to the previous folder
//            → finally replace hc-updater itself
// All Docker work goes through `Runner`, so the tests can fake it. The only outside input is a commit sha (hex-checked).
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RunResult { code: number; stdout: string; stderr: string }
export interface Runner {
  run(cmd: string, args: string[], opts?: { env?: Record<string, string>; input?: string; timeoutMs?: number }): Promise<RunResult>;
  get(url: string): Promise<{ status: number; body: string }>;
  tmpDir(): string;
  sleep(ms: number): Promise<void>;
}

export interface Config {
  registry: string;        // ghcr.io/raj-kolekar/homecloud
  hostHome: string;        // /home/rajkolekar (same path inside the container)
  deployRoot: string;      // <hostHome>/homecloud-deploy
  liveDir: string;         // where the stack runs today (first time: <hostHome>/homecloud)
  secretsDir: string;      // <hostHome>/homecloud/secrets (linked into each deploy folder, never copied)
  stateFile: string;       // /state/state.json
  apiHealth: string;       // http://hc-api:3001/healthz
  keepFolders: number;
}

export interface HistoryEntry { sha: string; from: string | null; at: number; ok: boolean; seconds: number; detail: string; rolledBack: boolean }
export interface State {
  current: { sha: string | null; dir: string; at: number | null };
  history: HistoryEntry[];
  running: { sha: string; step: string; startedAt: number; log: string[] } | null;
}
export interface CheckResult {
  channel: string; sha: string; date: string | null; migrations: number; changes: string[];
  currentSha: string | null; liveMigrations: number | null; newer: boolean; needsDbOk: boolean;
}

export const SHA = /^[0-9a-f]{40}$/;
export const CHANNEL = /^(dev|main)$/;

export class Updater {
  private cfg: Config;
  private r: Runner;
  state: State;

  constructor(cfg: Config, r: Runner) {
    this.cfg = cfg; this.r = r;
    this.state = existsSync(cfg.stateFile)
      ? { ...(JSON.parse(readFileSync(cfg.stateFile, 'utf8')) as State), running: null }
      : { current: { sha: null, dir: cfg.liveDir, at: null }, history: [], running: null };
  }

  private save() { mkdirSync(join(this.cfg.stateFile, '..'), { recursive: true }); writeFileSync(this.cfg.stateFile, JSON.stringify({ ...this.state, running: null }, null, 2)); }
  private log(s: string) { if (this.state.running) { this.state.running.step = s; this.state.running.log.push(`${new Date().toISOString().slice(11, 19)} ${s}`); } }

  private async must(cmd: string, args: string[], opts: Parameters<Runner['run']>[2] = {}): Promise<string> {
    const r = await this.r.run(cmd, args, opts);
    if (r.code !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')}: ${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
    return r.stdout;
  }

  /** A throw-away Docker config with the registry login, deleted afterwards (the token never stays on disk). */
  private async withLogin<T>(token: string, fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
    const dir = this.r.tmpDir();
    const env = { DOCKER_CONFIG: dir, HOME: this.cfg.hostHome };
    try {
      await this.must('docker', ['login', 'ghcr.io', '-u', 'homecloud', '--password-stdin'], { env, input: token, timeoutMs: 30_000 });
      return await fn(env);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  private async labels(image: string, env: Record<string, string>): Promise<Record<string, string>> {
    return JSON.parse(await this.must('docker', ['image', 'inspect', '--format', '{{json .Config.Labels}}', image], { env })) as Record<string, string>;
  }

  /** How many migrations the live database has (hc-api reports it on /healthz). */
  private async liveMigrations(): Promise<number | null> {
    try { const r = await this.r.get(this.cfg.apiHealth); return r.status === 200 ? (JSON.parse(r.body) as { migrations?: number }).migrations ?? null : null; } catch { return null; }
  }

  async check(channel: string, token: string): Promise<CheckResult> {
    if (!CHANNEL.test(channel)) throw new Error('channel must be dev or main');
    return this.withLogin(token, async (env) => {
      const img = `${this.cfg.registry}/bundle:${channel}`;
      await this.must('docker', ['pull', '-q', img], { env, timeoutMs: 5 * 60_000 });
      const l = await this.labels(img, env);
      const sha = l['org.opencontainers.image.revision'] ?? '';
      if (!SHA.test(sha)) throw new Error('the bundle has no commit label');
      const name = `hc-bundle-read-${Date.now()}`;
      const tmp = this.r.tmpDir();
      let changes: string[] = [];
      try {
        await this.must('docker', ['create', '--name', name, img], { env });
        await this.must('docker', ['cp', `${name}:/bundle/CHANGES.txt`, join(tmp, 'CHANGES.txt')], { env });
        changes = readFileSync(join(tmp, 'CHANGES.txt'), 'utf8').split('\n').filter(Boolean).slice(0, 20);
      } catch { /* changes are a nice-to-have */ } finally {
        await this.r.run('docker', ['rm', '-f', name], { env });
        rmSync(tmp, { recursive: true, force: true });
      }
      const migrations = Number(l['hc.migrations'] ?? 0);
      const live = await this.liveMigrations();
      return {
        channel, sha, date: l['org.opencontainers.image.created'] || null, migrations, changes,
        currentSha: this.state.current.sha, liveMigrations: live, newer: sha !== this.state.current.sha,
        needsDbOk: live === null ? migrations > 0 : migrations > live,
      };
    });
  }

  /** Starts in the background; status() shows progress. */
  async apply(sha: string, token: string, allowMigrations: boolean): Promise<void> {
    if (!SHA.test(sha)) throw new Error('sha must be a 40-character commit id');
    if (this.state.running) throw new Error(`already updating to ${this.state.running.sha.slice(0, 7)} (${this.state.running.step})`);
    this.state.running = { sha, step: 'Starting', startedAt: Date.now(), log: [] };
    void this.doApply(sha, token, allowMigrations).catch(() => {});
  }

  private async services(dir: string, env: Record<string, string>): Promise<string[]> {
    return (await this.must('docker', ['compose', '-f', join(dir, 'stacks', 'console.yml'), 'config', '--services'], { env })).split('\n').map((s) => s.trim()).filter((s) => s && s !== 'hc-updater');
  }

  private async healthy(timeoutMs: number): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      try { if ((await this.r.get(this.cfg.apiHealth)).status === 200) return true; } catch { /* starting */ }
      await this.r.sleep(3000);
    }
    return false;
  }

  private async doApply(sha: string, token: string, allowMigrations: boolean): Promise<void> {
    const started = Date.now();
    const from = this.state.current;
    const dir = join(this.cfg.deployRoot, sha);
    let rolledBack = false;
    const finish = (ok: boolean, detail: string) => {
      this.state.history.unshift({ sha, from: from.sha, at: Date.now(), ok, seconds: Math.round((Date.now() - started) / 1000), detail, rolledBack });
      this.state.history = this.state.history.slice(0, 20);
      this.state.running = null;
      this.save();
    };
    try {
      await this.withLogin(token, async (env) => {
        const compose = (d: string, ...a: string[]) => ['compose', '-f', join(d, 'stacks', 'console.yml'), ...a];
        this.log('Downloading the bundle');
        const bundle = `${this.cfg.registry}/bundle:${sha}`;
        await this.must('docker', ['pull', '-q', bundle], { env, timeoutMs: 5 * 60_000 });
        const l = await this.labels(bundle, env);
        if (l['org.opencontainers.image.revision'] !== sha) throw new Error('the bundle is for another commit');
        const migrations = Number(l['hc.migrations'] ?? 0);
        const live = await this.liveMigrations();
        if (!allowMigrations && (live === null ? migrations > 0 : migrations > live)) {
          throw new Error(`this version changes the database (${live ?? '?'} → ${migrations} migrations); it needs your OK in the Console`);
        }

        this.log('Unpacking the bundle');
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(dir, { recursive: true });
        const name = `hc-bundle-${sha.slice(0, 12)}`;
        try {
          await this.must('docker', ['create', '--name', name, bundle], { env });
          await this.must('docker', ['cp', `${name}:/bundle/.`, dir], { env });
        } finally { await this.r.run('docker', ['rm', '-f', name], { env }); }
        symlinkSync(this.cfg.secretsDir, join(dir, 'secrets'), process.platform === 'win32' ? 'junction' : 'dir'); // junction: tests on Windows
        // Keep the host facts phase1-secrets.sh wrote (user id, docker group); set the version.
        const prevEnv = existsSync(join(from.dir, 'stacks', '.env')) ? readFileSync(join(from.dir, 'stacks', '.env'), 'utf8') : '';
        const carry = prevEnv.split('\n').filter((x) => /^[A-Z_]+=/.test(x) && !/^HC_(REGISTRY|VERSION)=/.test(x));
        writeFileSync(join(dir, 'stacks', '.env'), ['# written by hc-updater', ...carry, `HC_REGISTRY=${this.cfg.registry}`, `HC_VERSION=${sha}`, ''].join('\n'));

        this.log('Downloading images');
        const svcs = await this.services(dir, env);
        await this.must('docker', compose(dir, 'pull', '-q', ...svcs), { env, timeoutMs: 20 * 60_000 });

        this.log('Saving a copy of the database');
        await this.must('docker', ['exec', 'hc-api', 'node', 'src/cli.ts', 'snapshot-db', '--name', `pre-update-${sha.slice(0, 12)}`], { env, timeoutMs: 120_000 });

        this.log('Switching to the new version');
        const up = await this.r.run('docker', compose(dir, 'up', '-d', '--wait', '--wait-timeout', '300', '--no-build', ...svcs), { env, timeoutMs: 8 * 60_000 });
        this.log('Checking it is healthy');
        if (up.code !== 0 || !(await this.healthy(120_000))) {
          const why = up.code !== 0 ? (up.stderr || up.stdout).trim().split('\n').slice(-2).join(' ').slice(0, 300) : 'hc-api did not answer /healthz within 2 minutes';
          this.log(`Not healthy (${why}); going back to ${from.sha?.slice(0, 7) ?? 'the previous version'}`);
          const back = await this.r.run('docker', compose(from.dir, 'up', '-d', '--wait', '--wait-timeout', '300', '--no-build', ...(await this.services(from.dir, env))), { env, timeoutMs: 8 * 60_000 });
          rolledBack = true;
          throw new Error(`${why}. Rolled back${back.code === 0 ? '' : ' (the rollback reported problems too: check the Console)'}.`);
        }

        this.state.current = { sha, dir, at: Date.now() };
        this.prune();
        finish(true, `${from.sha?.slice(0, 7) ?? 'manual build'} → ${sha.slice(0, 7)}`);

        // Last: replace hc-updater itself if its image changed (this process ends here when that happens).
        const want = `${this.cfg.registry}/hc-updater:${sha}`;
        const have = (await this.r.run('docker', ['inspect', '--format', '{{.Config.Image}}', 'hc-updater'], { env })).stdout.trim();
        if (have && have !== want) await this.r.run('docker', compose(dir, 'up', '-d', '--no-deps', '--no-build', 'hc-updater'), { env, timeoutMs: 120_000 });
      });
    } catch (e) {
      if (this.state.running) finish(false, (e as Error).message);
    }
  }

  /** Keep the current, the previous and a few more deploy folders. */
  private prune() {
    if (!existsSync(this.cfg.deployRoot)) return;
    const keep = new Set([this.state.current.dir, ...this.state.history.slice(0, this.cfg.keepFolders).map((h) => join(this.cfg.deployRoot, h.sha))]);
    for (const d of readdirSync(this.cfg.deployRoot)) {
      const full = join(this.cfg.deployRoot, d);
      if (SHA.test(d) && !keep.has(full)) rmSync(full, { recursive: true, force: true });
    }
  }

  status() { return this.state; }
}
