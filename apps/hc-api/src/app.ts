// hc-api HTTP routes. Three kinds of caller:
//   1. the Console (browser): session cookie + TOTP, CSRF header on every change
//   2. hc-agent (Windows): bearer token, /v1/agent/* only
//   3. health checks: /healthz
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import {
  CommandResult, GiB, HostSnapshot, Limits, PLATFORM_SERVICES, PowerProfile,
  type AuditEntry, type CleanupPreview, type HostView, type PlatformHealthItem, type SessionInfo,
} from '@homecloud/shared';
import { cached } from './cache.ts';
import type { Config } from './config.ts';
import { getSetting, setSetting, type Db } from './db.ts';
import type { Docker } from './docker.ts';
import type { HostStore } from './hoststore.ts';
import { newToken, newTotpSecret, otpauthUri, safeEqual, sha256, verifyPassword, verifyTotp } from './auth/crypto.ts';
import { kernel, readMeminfo } from './wsl.ts';
import { NetStore } from './net/store.ts';
import { NetReconciler } from './net/reconciler.ts';
import { registerNetRoutes } from './net/routes.ts';

export interface Deps { config: Config; db: Db; store: HostStore; docker: Docker }

interface UserRow { id: number; username: string; pass_hash: string; totp_secret: string | null; totp_enrolled: number }
interface SessionRow { id_hash: string; user_id: number; totp_ok: number; created_at: number; last_seen: number }

declare module 'fastify' {
  interface FastifyRequest { user?: UserRow; session?: SessionRow }
  interface FastifyInstance { netReconciler: NetReconciler }
}

const COOKIE = 'hc_session';

export function buildApp({ config, db, store, docker }: Deps): FastifyInstance {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' }, trustProxy: true, bodyLimit: 256 * 1024 });
  // hc-agent posts every 2 s and the stream stays open: keep those out of the request log.
  const quiet = { logLevel: 'warn' as const };
  // Name slow requests in the log (the default "request completed" line has no route). Long-polls/streams and the
  // reachability check are slow by design.
  const SLOW_OK = ['/v1/host/stream', '/v1/agent/commands', '/v1/reachability'];
  app.addHook('onResponse', async (req, reply) => {
    const ms = reply.elapsedTime;
    if (ms > 300 && !SLOW_OK.some((p) => req.url.startsWith(p))) {
      req.log.warn({ method: req.method, route: req.routeOptions.url ?? req.url, ms: Math.round(ms), status: reply.statusCode }, 'slow request');
    }
  });

  // ------------------------------------------------------------ helpers
  const idleMs = config.sessionIdleMin * 60_000;
  const failures = new Map<string, { n: number; until: number }>();

  function source(req: FastifyRequest): string {
    // tailscale serve adds the signed-in tailnet user; otherwise fall back to the client address.
    const ts = req.headers['tailscale-user-login'];
    return (typeof ts === 'string' && ts) || req.ip;
  }

  function audit(req: FastifyRequest | null, actor: string, action: string, resource: string | null, result: AuditEntry['result'], detail?: string): void {
    db.prepare('INSERT INTO audit_log (ts, actor, action, resource, result, source, detail) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(Date.now(), actor, action, resource, result, req ? source(req) : null, detail ?? null);
  }

  function cookieValue(req: FastifyRequest): string | null {
    const raw = req.headers.cookie ?? '';
    for (const part of raw.split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === COOKIE) return decodeURIComponent(v.join('='));
    }
    return null;
  }

  function setCookie(reply: FastifyReply, token: string | null): void {
    const attrs = ['Path=/', 'HttpOnly', 'SameSite=Strict', config.cookieSecure ? 'Secure' : ''].filter(Boolean).join('; ');
    reply.header('set-cookie', token ? `${COOKIE}=${token}; ${attrs}` : `${COOKIE}=; ${attrs}; Max-Age=0`);
  }

  function loadSession(req: FastifyRequest): { user: UserRow; session: SessionRow } | null {
    const token = cookieValue(req);
    if (!token) return null;
    const session = db.prepare('SELECT * FROM sessions WHERE id_hash = ?').get(sha256(token)) as SessionRow | undefined;
    if (!session) return null;
    const now = Date.now();
    if (now - session.last_seen > idleMs) {
      db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(session.id_hash);
      return null;
    }
    if (now - session.last_seen > 60_000) db.prepare('UPDATE sessions SET last_seen = ? WHERE id_hash = ?').run(now, session.id_hash);
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(session.user_id) as UserRow | undefined;
    return user ? { user, session } : null;
  }

  function limited(key: string): boolean {
    const f = failures.get(key);
    return !!f && f.n >= 5 && f.until > Date.now();
  }
  function fail(key: string): void {
    const f = failures.get(key);
    const now = Date.now();
    failures.set(key, f && f.until > now ? { n: f.n + 1, until: now + 15 * 60_000 } : { n: 1, until: now + 15 * 60_000 });
  }

  function limits(): Limits {
    return getSetting<Limits>(db, 'limits', { workloadRamBytes: Math.round(config.defaultWorkloadRamGiB * GiB), workloadCpuPct: 100 });
  }

  // ------------------------------------------------------------ guards
  app.addHook('onRequest', async (req, reply) => {
    const url = req.url.split('?')[0]!;
    if (url === '/healthz' || !url.startsWith('/v1/')) return;

    // hc-agent (Windows) and hc-netd (WSL) share the local agent token.
    if (url.startsWith('/v1/agent/') || url.startsWith('/v1/netd/')) {
      const auth = req.headers.authorization ?? '';
      if (!auth.startsWith('Bearer ') || !safeEqual(auth.slice(7), config.agentToken)) return reply.code(401).send({ error: 'bad agent token' });
      return;
    }

    // CSRF: browsers can't add custom headers cross-site without CORS, and we never send CORS headers.
    if (req.method !== 'GET' && req.headers['x-hc-csrf'] !== '1') return reply.code(403).send({ error: 'missing x-hc-csrf header' });

    if (url.startsWith('/v1/auth/login')) return;
    const s = loadSession(req);
    if (!s) return reply.code(401).send({ error: 'not signed in' });
    req.user = s.user;
    req.session = s.session;
    if (url.startsWith('/v1/auth/')) return; // TOTP setup/verify/logout work before the second factor
    if (!s.session.totp_ok) return reply.code(401).send({ error: 'second factor required' });
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: 'invalid request', issues: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) req.log.error({ err }, 'request failed');
    else req.log.info({ status, msg: (err as Error).message }, 'request refused');
    return reply.code(status).send({ error: status === 500 ? 'internal error' : (err as Error).message });
  });

  // ------------------------------------------------------------ health
  let netdStatus: () => { at: number; ok: boolean; message: string } | null = () => null;
  app.get('/healthz', quiet, async () => ({ ok: true }));

  // ------------------------------------------------------------ auth
  app.post('/v1/auth/login', async (req, reply) => {
    const body = z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(256) }).parse(req.body);
    const key = `login:${req.ip}`;
    if (limited(key)) return reply.code(429).send({ error: 'Too many attempts. Wait 15 minutes.' });
    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(body.username) as UserRow | undefined;
    if (!user || !verifyPassword(body.password, user.pass_hash)) {
      fail(key);
      audit(req, body.username, 'SignIn', null, 'FAILED', 'wrong username or password');
      return reply.code(401).send({ error: 'Wrong username or password.' });
    }
    const token = newToken();
    const now = Date.now();
    db.prepare('INSERT INTO sessions (id_hash, user_id, totp_ok, created_at, last_seen) VALUES (?, ?, 0, ?, ?)').run(sha256(token), user.id, now, now);
    setCookie(reply, token);
    return { next: user.totp_enrolled ? 'totp' : 'enroll' };
  });

  app.get('/v1/auth/totp/setup', async (req, reply) => {
    const user = req.user!;
    if (user.totp_enrolled) return reply.code(409).send({ error: 'already enrolled' });
    let secret = user.totp_secret;
    if (!secret) {
      secret = newTotpSecret();
      db.prepare('UPDATE users SET totp_secret = ? WHERE id = ?').run(secret, user.id);
    }
    return { secret, otpauth: otpauthUri(secret, user.username) };
  });

  app.post('/v1/auth/totp', async (req, reply) => {
    const { code } = z.object({ code: z.string().min(6).max(8) }).parse(req.body);
    const user = req.user!;
    const key = `totp:${user.id}`;
    if (limited(key)) return reply.code(429).send({ error: 'Too many attempts. Wait 15 minutes.' });
    if (!user.totp_secret || !verifyTotp(user.totp_secret, code)) {
      fail(key);
      audit(req, user.username, 'SignIn', null, 'FAILED', 'wrong code');
      return reply.code(401).send({ error: 'That code is not right. Check the time on your phone.' });
    }
    if (!user.totp_enrolled) {
      db.prepare('UPDATE users SET totp_enrolled = 1 WHERE id = ?').run(user.id);
      audit(req, user.username, 'EnrollTotp', null, 'OK');
    }
    db.prepare('UPDATE sessions SET totp_ok = 1 WHERE id_hash = ?').run(req.session!.id_hash);
    failures.delete(key);
    failures.delete(`login:${req.ip}`);
    audit(req, user.username, 'SignIn', null, 'OK');
    return { ok: true };
  });

  app.get('/v1/session', async (req): Promise<SessionInfo> => ({
    username: req.user!.username,
    totpEnrolled: !!req.user!.totp_enrolled,
    expiresAt: req.session!.last_seen + idleMs,
  }));

  app.post('/v1/auth/logout', async (req, reply) => {
    db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(req.session!.id_hash);
    audit(req, req.user!.username, 'SignOut', null, 'OK');
    setCookie(reply, null);
    return { ok: true };
  });

  // ------------------------------------------------------------ host
  // Docker facts change rarely; keep them 10 s and refresh in the background so /v1/host never waits on Docker.
  const dockerFacts = cached(async () => {
    try {
      const [version, list] = await Promise.all([docker.version(), docker.containers()]);
      return { dockerVersion: version as string | null, containers: list.filter((c) => c.state === 'running').length };
    } catch { return { dockerVersion: null, containers: 0 }; } // docker proxy down: shown as down in health
  }, 10_000, { stale: true });

  async function hostView(): Promise<HostView> {
    const mem = readMeminfo();
    const { dockerVersion, containers } = await dockerFacts();
    return {
      snapshot: store.latest,
      ageSec: store.ageSec(),
      wsl: { memTotalBytes: mem.totalBytes, memAvailableBytes: mem.availableBytes, kernel: kernel(), dockerVersion, containers },
      limits: limits(),
    };
  }

  app.get('/v1/host', hostView);

  app.get('/v1/host/history', async (req) => {
    const { range } = z.object({ range: z.enum(['15m', '1h', '24h']).default('1h') }).parse(req.query);
    const ms = { '15m': 15 * 60_000, '1h': 3600_000, '24h': 24 * 3600_000 }[range];
    return { range, points: store.historySince(ms) };
  });

  app.get('/v1/host/stream', quiet, (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const send = (s: HostSnapshot) => res.write(`event: snapshot\ndata: ${JSON.stringify(s)}\n\n`);
    if (store.latest) send(store.latest);
    const unsubscribe = store.subscribe(send);
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.raw.on('close', () => { clearInterval(ping); unsubscribe(); });
  });

  app.post('/v1/host/power-profile', async (req, reply) => {
    const { profile } = z.object({ profile: PowerProfile.exclude(['unknown']) }).parse(req.body);
    const r = await store.send({ type: 'set-power-profile', profile });
    audit(req, req.user!.username, 'SetPowerProfile', profile, r.ok ? 'OK' : 'FAILED', r.message);
    return r.ok ? r : reply.code(502).send({ error: r.message });
  });

  app.post('/v1/host/power', async (req, reply) => {
    const body = z.object({ action: z.enum(['reboot', 'shutdown', 'cancel']), confirm: z.string().optional() }).parse(req.body);
    const host = store.latest?.host.name;
    if (body.action !== 'cancel' && (!host || body.confirm !== host)) {
      return reply.code(400).send({ error: `Type the hostname (${host ?? 'unknown'}) to confirm.` });
    }
    const r = body.action === 'cancel'
      ? await store.send({ type: 'cancel-shutdown' })
      : await store.send({ type: body.action, delaySec: 60 });
    const action = { reboot: 'RebootHost', shutdown: 'ShutdownHost', cancel: 'CancelShutdown' }[body.action];
    audit(req, req.user!.username, action, host ?? null, r.ok ? 'OK' : 'FAILED', r.message);
    return r.ok ? r : reply.code(502).send({ error: r.message });
  });

  // ------------------------------------------------------------ platform
  // Shared by every open tab for 3 s; the Docker ping and the Console check run at the same time.
  const health = cached(async (): Promise<PlatformHealthItem[]> => {
    const consoleCheck = (async (): Promise<PlatformHealthItem | null> => {
      if (!config.consoleHealthUrl) return null;
      const t = performance.now();
      try {
        const r = await fetch(config.consoleHealthUrl, { signal: AbortSignal.timeout(2000) });
        return { name: 'console', state: r.ok ? 'ok' : 'degraded', latencyMs: Math.round(performance.now() - t) };
      } catch {
        return { name: 'console', state: 'down', latencyMs: null };
      }
    })();
    const items: PlatformHealthItem[] = [{ name: 'hc-api', state: 'ok', latencyMs: 0 }];
    try {
      items.push({ name: 'docker', state: 'ok', latencyMs: await docker.ping() });
    } catch (e) {
      items.push({ name: 'docker', state: 'down', latencyMs: null, detail: String(e) });
    }
    const age = store.ageSec();
    items.push({
      name: 'hc-agent',
      state: age === null ? 'down' : age <= 10 ? 'ok' : 'degraded',
      latencyMs: null,
      detail: age === null ? 'never reported' : `last report ${age} s ago`,
    });
    const nd = netdStatus();
    const ndAge = nd ? Math.round((Date.now() - nd.at) / 1000) : null;
    items.push({
      name: 'hc-netd',
      state: !nd ? 'down' : !nd.ok ? 'degraded' : ndAge !== null && ndAge > 20 ? 'degraded' : 'ok',
      latencyMs: null,
      detail: !nd ? 'never reported (firewall rules not applied)' : `${nd.message} · ${ndAge} s ago`,
    });
    const c = await consoleCheck;
    if (c) items.push(c);
    return items;
  }, 3000);
  app.get('/v1/platform/health', () => health());

  app.get('/v1/platform/services', async () => (await docker.containers('hc.platform')).filter((c) => (PLATFORM_SERVICES as readonly string[]).includes(c.name)));

  app.post('/v1/platform/services/:name/restart', async (req, reply) => {
    const { name } = z.object({ name: z.enum(PLATFORM_SERVICES) }).parse(req.params);
    audit(req, req.user!.username, 'RestartService', name, 'OK', 'requested');
    // Reply first: restarting hc-api itself would otherwise cut this request off.
    void reply.send({ ok: true, message: `${name} is restarting` });
    setTimeout(() => {
      docker.restart(name).catch((e) => {
        app.log.error({ err: e }, 'restart failed');
        audit(null, req.user!.username, 'RestartService', name, 'FAILED', String(e));
      });
    }, 200);
    return reply;
  });

  app.get('/v1/cleanup', async (): Promise<CleanupPreview> => {
    const u = await docker.diskUsage();
    const items = [
      { label: 'Unused images', bytes: u.images },
      { label: 'Stopped platform containers', bytes: u.containers },
      { label: 'Build cache', bytes: u.buildCache },
    ];
    return { items, totalBytes: items.reduce((a, i) => a + i.bytes, 0) };
  });

  app.post('/v1/cleanup', async (req) => {
    const freed = await docker.prune();
    audit(req, req.user!.username, 'CleanUp', 'docker', 'OK', `freed ${freed} bytes`);
    return { ok: true, freedBytes: freed };
  });

  app.get('/v1/limits', async () => limits());

  app.put('/v1/limits', async (req, reply) => {
    const next = Limits.parse(req.body);
    const wslTotal = readMeminfo().totalBytes;
    if (next.workloadRamBytes > wslTotal - 0.6 * GiB) {
      return reply.code(400).send({ error: `That leaves under 0.6 GB for HomeCloud itself (WSL has ${(wslTotal / GiB).toFixed(1)} GB).` });
    }
    setSetting(db, 'limits', next);
    audit(req, req.user!.username, 'UpdateLimits', 'workloads', 'OK', JSON.stringify(next));
    return next;
  });

  app.get('/v1/audit', async (req) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.coerce.number().int().optional() }).parse(req.query);
    const rows = q.before
      ? db.prepare('SELECT * FROM audit_log WHERE id < ? ORDER BY id DESC LIMIT ?').all(q.before, q.limit)
      : db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(q.limit);
    return rows as unknown as AuditEntry[];
  });

  // ------------------------------------------------------------ hc-agent
  app.post('/v1/agent/snapshot', quiet, async (req) => {
    store.ingest(HostSnapshot.parse(req.body));
    return { ok: true };
  });

  app.get('/v1/agent/commands', quiet, async (req, reply) => {
    const { wait } = z.object({ wait: z.coerce.number().int().min(0).max(30).default(25) }).parse(req.query);
    const cmd = await store.next(wait * 1000);
    return cmd ?? reply.code(204).send();
  });

  app.post('/v1/agent/commands/:id/result', async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return store.complete(id, CommandResult.parse(req.body)) ? { ok: true } : reply.code(404).send({ error: 'unknown or expired command' });
  });

  // ------------------------------------------------------------ Phase 2: networks
  const netStore = new NetStore(db, config.reservedCidrs);
  const netReconciler = new NetReconciler(netStore, docker, (actor, action, resource, result, detail) => audit(null, actor, action, resource, result, detail), app.log);
  app.decorate('netReconciler', netReconciler);
  const net = registerNetRoutes(app, { store: netStore, reconciler: netReconciler, docker, audit });
  netdStatus = net.netdStatus;

  return app;
}
