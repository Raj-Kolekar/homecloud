// /v1/updates (ADR-0009): the Console side of self-update. hc-updater does the work; hc-api keeps the GitHub
// token (KMS-sealed), the settings, the last check, and the nightly window. Database changes always need the owner's click.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { checkBackupTime, checkGithubToken, UPDATE_DEFAULTS, shortSha, type UpdateCheck, type UpdaterState, type UpdateSettings, type UpdatesView } from '@homecloud/shared';
import { getSetting, setSetting, type Db } from '../db.ts';
import { HttpError } from '../net/store.ts';
import { DEFAULT_ALIAS, type Kms } from '../appsvc/kms.ts';

type Audit = (req: FastifyRequest | null, actor: string, action: string, resource: string | null, result: 'OK' | 'FAILED', detail?: string) => void;
type Log = { warn: (o: object, m?: string) => void; info: (o: object, m?: string) => void };

export interface UpdatesDeps {
  db: Db; audit: Audit; log: Log; kms: Kms | null;
  updaterUrl: string | null; updaterToken: string | null;
  notify: (title: string, message: string) => Promise<void>;
  timeZone: string; now?: () => Date;
}

/** The nightly window: at the set time, or up to this many minutes later (hc-api was restarting, etc.). */
const WINDOW_MIN = 180;

function local(d: Date, timeZone: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

export function registerUpdateRoutes(app: FastifyInstance, d: UpdatesDeps) {
  const now = d.now ?? (() => new Date());
  const who = (req: FastifyRequest) => req.user!.username;
  const settings = (): UpdateSettings => ({ ...UPDATE_DEFAULTS, ...getSetting<Partial<UpdateSettings>>(d.db, 'updatesSettings', {}) });
  const tokenRec = () => getSetting<{ sealed: string; setAt: number } | null>(d.db, 'updatesToken', null);

  const call = async <T>(method: 'GET' | 'POST', path: string, body?: object): Promise<T> => {
    if (!d.updaterUrl || !d.updaterToken) throw new HttpError(503, 'hc-updater isn’t set up on this host yet (one last manual deploy brings it; see the Updates page).');
    let r: Response;
    try {
      r = await fetch(`${d.updaterUrl}${path}`, {
        method, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(method === 'POST' && path === '/check' ? 6 * 60_000 : 10_000),
        headers: { 'x-updater-token': d.updaterToken, ...(body ? { 'content-type': 'application/json' } : {}) },
      });
    } catch (e) { throw new HttpError(503, `hc-updater isn't answering: ${(e as Error).message.slice(0, 120)}`); }
    const j = (await r.json().catch(() => ({}))) as T & { error?: string };
    if (!r.ok) throw new HttpError(r.status === 401 ? 502 : 400, j.error ?? `hc-updater: HTTP ${r.status}`);
    return j;
  };
  const githubToken = async (): Promise<string> => {
    const t = tokenRec();
    if (!t) throw new HttpError(409, 'Add the read-only GitHub token first (Updates → GitHub token).');
    if (!d.kms) throw new HttpError(503, 'KMS (hc-kms) is needed to unlock the GitHub token.');
    return d.kms.open(t.sealed);
  };

  const nextAt = (): number | null => {
    const s = settings();
    if (s.mode === 'off') return null;
    const [h, m] = s.at.split(':').map(Number) as [number, number];
    const n = now();
    const l = local(n, d.timeZone);
    const target = h * 60 + m;
    if (getSetting<string | null>(d.db, 'updatesLastDay', null) !== l.day && l.minutes >= target && l.minutes < target + WINDOW_MIN) return n.getTime();
    return Math.floor((n.getTime() + (((target - l.minutes + 1440) % 1440) || 1440) * 60_000) / 60_000) * 60_000;
  };

  app.get('/v1/updates', async (): Promise<UpdatesView> => {
    let updater: UpdaterState | null = null;
    let problem: string | null = null;
    try { updater = await call<UpdaterState>('GET', '/status'); } catch (e) { problem = (e as Error).message; }
    const t = tokenRec();
    return {
      available: !!updater, problem, settings: settings(), tokenSet: !!t, tokenSetAt: t?.setAt ?? null,
      lastCheck: getSetting<UpdateCheck | null>(d.db, 'updatesLastCheck', null), updater, revision: process.env.HC_REVISION ?? 'dev', nextAt: nextAt(),
    };
  });

  app.put('/v1/updates/settings', async (req) => {
    const b = z.object({ mode: z.enum(['off', 'notify', 'install']), channel: z.enum(['dev', 'main']), at: z.string().max(5) }).parse(req.body);
    const e = checkBackupTime(b.at);
    if (e) throw new HttpError(400, `Time: ${e}`);
    setSetting(d.db, 'updatesSettings', b);
    d.audit(req, who(req), 'UpdateUpdateSettings', 'updates', 'OK', `${b.mode}, ${b.channel}, ${b.at}`);
    return settings();
  });

  app.put('/v1/updates/token', async (req) => {
    const { token } = z.object({ token: z.string().max(200) }).parse(req.body);
    const e = checkGithubToken(token);
    if (e) throw new HttpError(400, `Token: ${e}`);
    if (!d.kms) throw new HttpError(503, 'KMS (hc-kms) is needed to keep the token encrypted.');
    await d.kms.ensureDefault();
    setSetting(d.db, 'updatesToken', { sealed: await d.kms.seal(DEFAULT_ALIAS, token), setAt: Date.now() });
    d.audit(req, who(req), 'SetGithubToken', 'updates', 'OK', 'stored KMS-encrypted (value not logged)');
    return { ok: true };
  });
  app.delete('/v1/updates/token', async (req) => {
    setSetting(d.db, 'updatesToken', null);
    d.audit(req, who(req), 'RemoveGithubToken', 'updates', 'OK');
    return { ok: true };
  });

  const check = async (): Promise<UpdateCheck> => {
    const c = await call<Omit<UpdateCheck, 'at'>>('POST', '/check', { channel: settings().channel, token: await githubToken() });
    const v = { ...c, at: Date.now() };
    setSetting(d.db, 'updatesLastCheck', v);
    return v;
  };
  app.post('/v1/updates/check', async () => check());

  /** What runs is what this process was built from; the updater's memory misses deploys made from the laptop. */
  const running = (st: UpdaterState): string | null => { const r = process.env.HC_REVISION ?? ''; return /^[0-9a-f]{40}$/.test(r) ? r : st.current.sha; };

  /** Only the version the last check found, or one the updater already ran before (going back). */
  app.post('/v1/updates/apply', async (req) => {
    const b = z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/), allowMigrations: z.boolean().default(false), goBack: z.boolean().default(false) }).parse(req.body);
    const last = getSetting<UpdateCheck | null>(d.db, 'updatesLastCheck', null);
    const st = await call<UpdaterState>('GET', '/status');
    const known = b.sha === last?.sha || st.history.some((h) => h.sha === b.sha || h.from === b.sha);
    if (!known) throw new HttpError(400, 'Check for updates first: only the version found, or one installed before, can be installed.');
    if (b.sha === last?.sha && last.older && !b.goBack) throw new HttpError(409, 'This version is older than the one running now. Push your newer commits, wait for GitHub to build them, then check again.');
    if (b.sha === last?.sha && last.needsDbOk && !b.allowMigrations) throw new HttpError(409, 'This version changes the database. Tick "includes database changes" to confirm.');
    await call('POST', '/apply', { sha: b.sha, token: await githubToken(), allowMigrations: b.allowMigrations, allowOlder: b.goBack });
    d.audit(req, who(req), 'StartUpdate', b.sha, 'OK', `${shortSha(running(st))} → ${shortSha(b.sha)}${b.allowMigrations ? ' (database changes confirmed)' : ''}`);
    return { started: true };
  });

  // ------------------------------------------------------------ nightly window
  const tick = async () => {
    const s = settings();
    if (s.mode === 'off' || !tokenRec() || !d.updaterUrl) return;
    const [h, m] = s.at.split(':').map(Number) as [number, number];
    const l = local(now(), d.timeZone);
    if (l.minutes < h * 60 + m || l.minutes >= h * 60 + m + WINDOW_MIN || getSetting<string | null>(d.db, 'updatesLastDay', null) === l.day) return;
    setSetting(d.db, 'updatesLastDay', l.day);
    try {
      const c = await check();
      if (!c.newer) return;
      if (s.mode === 'notify' || c.needsDbOk || c.unsure) { // can't tell whether it's really newer: the owner decides
        await d.notify('HomeCloud update available', `${shortSha(c.currentSha)} → ${shortSha(c.sha)}${c.needsDbOk ? ' (changes the database: needs your OK)' : ''}. Open Updates in the Console.`).catch(() => {});
        return;
      }
      await call('POST', '/apply', { sha: c.sha, token: await githubToken(), allowMigrations: false });
      d.audit(null, 'updater', 'AutoUpdate', c.sha, 'OK', `${shortSha(c.currentSha)} → ${shortSha(c.sha)} (nightly window)`);
    } catch (e) {
      d.audit(null, 'updater', 'AutoUpdate', null, 'FAILED', (e as Error).message.slice(0, 300));
      await d.notify('HomeCloud update check failed', (e as Error).message.slice(0, 200)).catch(() => {});
    }
  };
  let timer: NodeJS.Timeout | null = null;
  return {
    start: () => { timer = setInterval(() => { void tick().catch(() => {}); }, 60_000); },
    stop: () => { if (timer) clearInterval(timer); },
    tick,
  };
}
