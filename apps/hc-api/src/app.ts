// hc-api HTTP routes. Three kinds of caller:
//   1. the Console (browser): session cookie + TOTP, CSRF header on every change
//   2. hc-agent (Windows): bearer token, /v1/agent/* only
//   3. health checks: /healthz
import Fastify, { LogController, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import {
  CommandResult, GiB, HostSnapshot, Limits, PLATFORM_SERVICES, PowerProfile, RESTARTABLE, type Restartable, type RestartReply,
  type AuditEntry, type CleanupPreview, type HostView, type PlatformHealthItem, type SessionInfo,
  checkPassword, deviceNameProblem, type AccountView, ENDPOINT_HOSTS, AGENT_CADENCE, type AgentPushReply,
} from '@homecloud/shared';
import { cached } from './cache.ts';
import type { Config } from './config.ts';
import { getSetting, setSetting, type Db } from './db.ts';
import type { Docker } from './docker.ts';
import type { HostStore } from './hoststore.ts';
import { hashPassword, newToken, newTotpSecret, otpauthUri, safeEqual, sha256, totpStep, verifyPassword } from './auth/crypto.ts';
import { kernel, readMeminfo } from './wsl.ts';
import { HttpError, NetStore } from './net/store.ts';
import { NetReconciler } from './net/reconciler.ts';
import { registerNetRoutes } from './net/routes.ts';
import { cpus as osCpus } from 'node:os';
import { ComputeStore } from './compute/store.ts';
import { ComputeReconciler } from './compute/reconciler.ts';
import { LbWriter } from './compute/lb.ts';
import { registerComputeRoutes } from './compute/routes.ts';
import { Garage } from './storage/garage.ts';
import { StorageStore } from './storage/store.ts';
import { registerStorageRoutes } from './storage/routes.ts';
import { StatsCollector, renderMetrics } from './monitoring/metrics.ts';
import { Ntfy, Vl, Vm } from './monitoring/clients.ts';
import { registerMonitoringRoutes } from './monitoring/routes.ts';
import { registerDashboardRoutes } from './monitoring/dashboards.ts';
import { Kms } from './appsvc/kms.ts';
import { Sqs } from './appsvc/sqs.ts';
import { registerAppSvcRoutes, type AppSvc } from './appsvc/routes.ts';
import { StackEngine } from './stacks/engine.ts';
import { registerStackRoutes } from './stacks/routes.ts';
import { parseAuth, verify } from './storage/sigv4.ts';
import { Readable } from 'node:stream';
import { SdkAws, type AwsApi } from './aws/client.ts';
import { registerAwsRoutes } from './aws/routes.ts';
import { registerBackupRoutes } from './backup/routes.ts';
import { createOps } from './ops/service.ts';
import { dnsCheck } from './ops/dnscheck.ts';
import type { OutboundEmail } from './email.ts';
import { registerUpdateRoutes } from './updates/routes.ts';
import { registerAssistantRoutes } from './assistant/routes.ts';
import { volumeName } from './storage/store.ts';
import { accessOf, registerAccessRoutes, viewerRefusal } from './auth/access.ts';
import { DEVICE_COOKIE, DEVICE_COOKIE_MAX_AGE, Devices } from './auth/devices.ts';
import { DnsRecords, type DnsWorld } from './compute/dns.ts';
import { AutoScaler, registerScalingRoutes } from './compute/autoscaling.ts';

export interface Deps { config: Config; db: Db; store: HostStore; docker: Docker; /** Tests pass a fake AWS and a clock. */ aws?: AwsApi; awsClock?: () => Date }

interface UserRow { id: number; username: string; pass_hash: string; totp_secret: string | null; totp_enrolled: number }
interface SessionRow { id_hash: string; user_id: number; totp_ok: number; created_at: number; last_seen: number }

declare module 'fastify' {
  interface FastifyRequest { user?: UserRow; session?: SessionRow; sigv4?: boolean; rawBody?: string; apiKey?: string }
  interface FastifyInstance { netReconciler: NetReconciler; computeReconciler: ComputeReconciler; storage: { start: () => void; stop: () => void }; monitoring: { start: () => void; stop: () => void }; appsvc: AppSvc; stacks: StackEngine; backups: ReturnType<typeof registerBackupRoutes>; updates: ReturnType<typeof registerUpdateRoutes>; assistant: ReturnType<typeof registerAssistantRoutes>; awsSide: { start: () => void; stop: () => void; tick: () => Promise<void> }; ops: ReturnType<typeof createOps> }
}

const COOKIE = 'hc_session';

export function buildApp({ config, db, store, docker, aws, awsClock }: Deps): FastifyInstance {
  // trustProxy (nearest hop only): believe exactly one X-Forwarded-For value, the one the Console's nginx sets (it replaces whatever
  // the client sent). `true` took the leftmost entry, which the client controls (security review 2026-12-12, H1).
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' }, trustProxy: (_addr: string, hop: number) => hop === 0, bodyLimit: 256 * 1024,
    // No "incoming request"/"request completed" pair for every call (~100 lines a minute per open Console tab): the
    // hook below logs what matters, slow requests and failures, with their route.
    logController: new LogController({ disableRequestLogging: true }) });
  // hc-agent posts every 2 s and the stream stays open: keep those out of the request log.
  const quiet = { logLevel: 'warn' as const };
  // Name slow requests in the log (the default "request completed" line has no route). Long-polls/streams and the
  // reachability check are slow by design.
  const SLOW_OK = ['/v1/host/stream', '/v1/agent/commands', '/v1/netd/ruleset', '/v1/reachability', '/v1/assistant/chat', '/v1/platform/services']; // + streamed answers
  app.addHook('onResponse', async (req, reply) => {
    const ms = reply.elapsedTime;
    const route = req.routeOptions.url ?? req.url.split('?')[0];
    if (ms > 300 && !SLOW_OK.some((p) => req.url.startsWith(p))) {
      req.log.warn({ method: req.method, route, ms: Math.round(ms), status: reply.statusCode }, 'slow request');
    } else if (reply.statusCode >= 400 && reply.statusCode !== 401) {
      req.log.info({ method: req.method, route, status: reply.statusCode, ms: Math.round(ms) }, 'request refused');
    }
  });

  // ------------------------------------------------------------ helpers
  const idleMs = config.sessionIdleMin * 60_000;
  const failures = new Map<string, { n: number; until: number; keep: number }>();
  const SESSION_MAX_MS = 12 * 3600_000; // signed in at most 12 h, however active (like the AWS console)
  const lastTotpStep = new Map<string, number>(); // a code works once, not again within its 90 s window
  // Wrong 2FA codes mean someone has the password. Each lockout doubles the next one (15 min, 30, 1 h … 24 h) and
  // pushes an alert, so guessing the 6 digits drops to ~5 tries a day instead of ~480 (2026-12-14). Cleared by a
  // right code, or by restarting hc-api (the owner's way out if they locked themselves out).
  const totpStrikes = new Map<string, number>();
  const TOTP_LOCK_MAX_MS = 24 * 3600_000;
  // Unknown usernames still cost one scrypt, so the answer time doesn't tell which usernames exist (M4).
  const DUMMY_HASH = hashPassword(newToken());

  function source(req: FastifyRequest): string {
    // tailscale serve adds the signed-in tailnet user (nginx passes the header on); otherwise the
    // client address. Capped: it is stored in the audit log.
    const ts = req.headers['tailscale-user-login'];
    return ((typeof ts === 'string' && ts) || req.ip).slice(0, 120);
  }

  function audit(req: FastifyRequest | null, actor: string, action: string, resource: string | null, result: AuditEntry['result'], detail?: string): void {
    db.prepare('INSERT INTO audit_log (ts, actor, action, resource, result, source, detail) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(Date.now(), actor, action, resource, result, req ? source(req) : null, detail ?? null);
  }

  function cookieValue(req: FastifyRequest, name = COOKIE): string | null {
    const raw = req.headers.cookie ?? '';
    for (const part of raw.split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === name) return decodeURIComponent(v.join('='));
    }
    return null;
  }

  // Path=/api: the browser reaches hc-api only through the Console's /api. With Path=/ the cookie also went to every
  // service behind the load balancer (https://<host>:8443/svc/<name>/ is the same host; cookies ignore the port), so a
  // workload could read a signed-in admin's session (security review 2026-12-27, M1).
  const flags = ['HttpOnly', 'SameSite=Strict', config.cookieSecure ? 'Secure' : ''].filter(Boolean).join('; ');
  const cookieAttrs = `Path=/api; ${flags}`;
  /** Removes a cookie set with Path=/ by a version before 2026-12-27. */
  const dropOld = (name: string) => `${name}=; Path=/; ${flags}; Max-Age=0`;
  function setCookie(reply: FastifyReply, token: string | null): void {
    reply.header('set-cookie', [token ? `${COOKIE}=${token}; ${cookieAttrs}` : `${COOKIE}=; ${cookieAttrs}; Max-Age=0`, dropOld(COOKIE)]);
  }

  function loadSession(req: FastifyRequest): { user: UserRow; session: SessionRow } | null {
    const token = cookieValue(req);
    if (!token) return null;
    const session = db.prepare('SELECT * FROM sessions WHERE id_hash = ?').get(sha256(token)) as SessionRow | undefined;
    if (!session) return null;
    const now = Date.now();
    if (now - session.last_seen > idleMs || now - session.created_at > SESSION_MAX_MS) {
      db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(session.id_hash);
      return null;
    }
    if (now - session.last_seen > 60_000) {
      db.prepare('UPDATE sessions SET last_seen = ? WHERE id_hash = ?').run(now, session.id_hash);
      devices.seen(session.id_hash, now);
    }
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(session.user_id) as UserRow | undefined;
    if (user && accessOf(db, user.id).disabled) { // disabled by an admin: every session ends (ADR-0011)
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
      return null;
    }
    return user ? { user, session } : null;
  }

  /** Sessions last seen / started before these times have ended, even if their row is still there. */
  const liveSince = () => ({ seen: Date.now() - idleMs, created: Date.now() - SESSION_MAX_MS });
  const devices = new Devices(db, liveSince);
  /** An ended session's row would only go away when the same browser came back with its cookie, which it usually
   *  forgets on close. Each user's newest row stays: "last active" for someone who signed in before devices existed. */
  function dropEndedSessions(): void {
    const t = liveSince();
    db.prepare(`DELETE FROM sessions WHERE (last_seen < ? OR created_at < ?)
      AND last_seen < (SELECT MAX(x.last_seen) FROM sessions x WHERE x.user_id = sessions.user_id)`).run(t.seen, t.created);
  }

  function limited(key: string): boolean {
    const f = failures.get(key);
    return !!f && f.n >= 5 && f.until > Date.now();
  }
  /**
   * Counts a failure and returns how many in a row; at 5 the key is locked for lockMs. Failures count together while
   * they are less than windowMs apart; after a lock the count starts again.
   */
  function fail(key: string, lockMs = 15 * 60_000, windowMs = lockMs): number {
    const f = failures.get(key);
    const now = Date.now();
    // Keep the table small whatever an attacker sends: drop expired entries, and the oldest if still too many.
    if (failures.size > 5000) {
      for (const [k, v] of failures) if (v.keep <= now) failures.delete(k);
      for (const k of failures.keys()) { if (failures.size <= 4000) break; failures.delete(k); }
    }
    const n = f && f.n < 5 && f.keep > now ? f.n + 1 : 1;
    failures.set(key, { n, until: now + lockMs, keep: now + Math.max(lockMs, windowMs) });
    return n;
  }

  /** A push to the owner's phone (Settings → ntfy topic). Best effort: a failed push is logged, never thrown.
   *  `ntfy` is created further down; this only runs on requests, after buildApp has finished. */
  function alertOwner(title: string, message: string): void {
    const topic = getSetting<string | null>(db, 'ntfyTopic', null);
    if (!ntfy || !topic) return;
    ntfy.push(topic, { title, message, priority: 'high', tags: ['warning'] })
      .catch((err: unknown) => app.log.warn({ err: String(err) }, 'ntfy alert failed'));
  }

  function limits(): Limits {
    return getSetting<Limits>(db, 'limits', { workloadRamBytes: Math.round(config.defaultWorkloadRamGiB * GiB), workloadCpuPct: 100 });
  }

  // ------------------------------------------------------------ guards
  // In-process calls from the stack engine (app.inject) carry a per-process token and the user they act for.
  const internalToken = newToken();
  // API keys (hc CLI) may use: everything under /v1/stacks ("stacks" scope) and these read-only lists and details
  // ("read" or "stacks"). An exact list of routes, not prefixes: file downloads, container logs and AppConfig
  // contents stay Console-only (security review 2026-12-12, M2).
  const KEY_READ = new Set(['/v1/instances', '/v1/instances/:id', '/v1/instances/:id/events', '/v1/services', '/v1/services/:id', '/v1/services/:id/events',
    '/v1/vpcs', '/v1/vpcs/:id', '/v1/vpcs/:id/next-subnet', '/v1/subnets', '/v1/security-groups', '/v1/buckets', '/v1/buckets/:name/objects', '/v1/volumes',
    '/v1/queues', '/v1/topics', '/v1/alarms', '/v1/alarms/presets', '/v1/alarms/:id/history', '/v1/appconfig']);
  app.addHook('onRequest', async (req, reply) => {
    // The route that will actually run, not the raw URL: the router decodes %-escapes and accepts absolute URLs, so
    // a raw-URL check could be dodged with /%761/host (security review 2026-12-12, H3).
    const url = req.routeOptions.url ?? req.url.split('?')[0]!;
    if (url === '/healthz' || !url.startsWith('/v1/')) return;

    const internal = req.headers['x-hc-internal'];
    if (typeof internal === 'string') {
      if (!safeEqual(internal, internalToken)) return reply.code(401).send({ error: 'bad internal token' });
      const u = db.prepare('SELECT * FROM users WHERE username = ?').get(String(req.headers['x-hc-user'] ?? '')) as UserRow | undefined;
      if (!u) return reply.code(401).send({ error: 'unknown user' });
      req.user = u;
      // The Assistant's tools and the stack engine act for a user: a Read-only user stays Read-only here too.
      if (accessOf(db, u.id).role === 'viewer') {
        const why = viewerRefusal(req.method, url, req.query);
        if (why) return reply.code(403).send({ error: why });
      }
      return;
    }
    if (String(req.headers.authorization ?? '').startsWith('AWS4-HMAC-SHA256 ')) {
      const ok = url === '/v1/stacks' || url.startsWith('/v1/stacks/') || (req.method === 'GET' && KEY_READ.has(url));
      if (!ok) return reply.code(403).send({ error: 'API keys can use /v1/stacks and read-only lists; everything else needs the Console.' });
      req.sigv4 = true; // checked in preHandler, once the raw body is in
      return;
    }

    // hc-agent (Windows) and hc-netd (WSL) share the local agent token.
    if (url.startsWith('/v1/agent/') || url.startsWith('/v1/netd/')) {
      const auth = req.headers.authorization ?? '';
      if (!auth.startsWith('Bearer ') || !safeEqual(auth.slice(7), config.agentToken)) return reply.code(401).send({ error: 'bad agent token' });
      return;
    }

    // CSRF: browsers can't add custom headers cross-site without CORS, and we never send CORS headers.
    if (req.method !== 'GET' && req.headers['x-hc-csrf'] !== '1') return reply.code(403).send({ error: 'missing x-hc-csrf header' });

    if (url.startsWith('/v1/auth/login') || url.startsWith('/v1/auth/invite/')) return; // invite pages: the token is the key
    const s = loadSession(req);
    if (!s) return reply.code(401).send({ error: 'not signed in' });
    req.user = s.user;
    req.session = s.session;
    if (url.startsWith('/v1/auth/')) return; // TOTP setup/verify/logout work before the second factor
    if (!s.session.totp_ok) return reply.code(401).send({ error: 'second factor required' });
    // Roles (ADR-0011): Read-only users look but don't change, and don't read data contents.
    if (accessOf(db, s.user.id).role === 'viewer') {
      const why = viewerRefusal(req.method, url, req.query);
      if (why) return reply.code(403).send({ error: why });
    }
  });

  // Signed requests: keep the exact body bytes (the signature covers them), then check the signature.
  app.addHook('preParsing', async (req, _reply, payload) => {
    if (!req.sigv4) return payload;
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of payload) { n += (c as Buffer).length; if (n > 256 * 1024) throw new HttpError(413, 'Body too large.'); chunks.push(c as Buffer); }
    const buf = Buffer.concat(chunks);
    req.rawBody = buf.toString('utf8');
    return Object.assign(Readable.from([buf]), { receivedEncodedLength: buf.length });
  });
  app.addHook('preHandler', async (req, reply) => {
    if (!req.sigv4) return;
    const parts = parseAuth(req.headers.authorization);
    if (!parts) return reply.code(401).send({ error: 'Malformed AWS4-HMAC-SHA256 Authorization header.' });
    // The body must be covered by the signature, or a captured request could be replayed with another body (L2).
    if (req.headers['x-amz-content-sha256'] === 'UNSIGNED-PAYLOAD') return reply.code(401).send({ error: 'Sign the request body (x-amz-content-sha256 must be its SHA-256).' });
    const k = await appsvc!.keys.lookup(parts.keyId).catch(() => null);
    if (!k) return reply.code(401).send({ error: `Unknown access key ${parts.keyId}.` });
    const path = `${String(req.headers['x-forwarded-prefix'] ?? '')}${req.url.split('?')[0]}`;
    const why = verify({ method: req.method, path, query: req.query as Record<string, string>, headers: req.headers, body: req.rawBody ?? '' }, parts, k.secret);
    if (why) return reply.code(401).send({ error: `Signature check failed: ${why}.` });
    const url = req.routeOptions.url ?? req.url.split('?')[0]!;
    const isStacks = url === '/v1/stacks' || url.startsWith('/v1/stacks/');
    if (isStacks ? !k.scopes.includes('stacks') : !(k.scopes.includes('read') || k.scopes.includes('stacks'))) {
      return reply.code(403).send({ error: `This key (${k.scopes.join(', ')}) may not do that. Create a key with the ${isStacks ? 'stacks' : 'read'} scope.` });
    }
    const u = db.prepare('SELECT * FROM users WHERE username = ?').get(k.owner) as UserRow | undefined;
    if (!u) return reply.code(401).send({ error: 'The owner of this key no longer exists.' });
    const access = accessOf(db, u.id); // a key can't do more than its owner can now
    if (access.disabled) return reply.code(401).send({ error: 'The owner of this key is disabled.' });
    if (access.role === 'viewer' && req.method !== 'GET') return reply.code(403).send({ error: 'The owner of this key is Read-only.' });
    req.user = u;
    req.apiKey = parts.keyId;
    appsvc!.keys.touch(parts.keyId);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: 'invalid request', issues: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    // 4xx: the onResponse hook logs route and status. Not the message: it often repeats what the caller typed ("Parameter
    // <name> does not exist"), and the 12-hourly Claude run reads these logs (review 2026-12-27, M3).
    if (status >= 500) req.log.error({ err }, 'request failed');
    return reply.code(status).send({ error: status === 500 ? 'internal error' : (err as Error).message });
  });

  // ------------------------------------------------------------ health
  let netdStatus: () => { at: number; ok: boolean; message: string } | null = () => null;
  // The updater reads how far the database is migrated, and which commit runs.
  app.get('/healthz', quiet, async () => ({ ok: true, migrations: (db.prepare('SELECT v FROM schema_version').get() as { v: number } | undefined)?.v ?? 0, revision: process.env.HC_REVISION ?? 'dev', committed: process.env.HC_COMMITTED || null }));

  // ------------------------------------------------------------ auth
  app.post('/v1/auth/login', async (req, reply) => {
    const body = z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(256) }).parse(req.body);
    const key = `login:${req.ip}`;
    if (limited(key)) return reply.code(429).send({ error: 'Too many attempts. Wait 15 minutes.' });
    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(body.username) as UserRow | undefined;
    const passOk = verifyPassword(body.password, user?.pass_hash ?? DUMMY_HASH);
    if (!user || !passOk) {
      fail(key);
      audit(req, body.username, 'SignIn', null, 'FAILED', 'wrong username or password');
      return reply.code(401).send({ error: 'Wrong username or password.' });
    }
    if (accessOf(db, user.id).disabled) {
      audit(req, body.username, 'SignIn', null, 'FAILED', 'user is disabled');
      return reply.code(403).send({ error: 'This user is disabled. Ask an admin.' });
    }
    const token = newToken();
    const now = Date.now();
    db.prepare('INSERT INTO sessions (id_hash, user_id, totp_ok, created_at, last_seen) VALUES (?, ?, 0, ?, ?)').run(sha256(token), user.id, now, now);
    dropEndedSessions();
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
    if (limited(key)) {
      const mins = Math.max(1, Math.ceil((failures.get(key)!.until - Date.now()) / 60_000));
      return reply.code(429).send({ error: `Too many wrong codes. Try again in ${mins} min.` });
    }
    const step = user.totp_secret ? totpStep(user.totp_secret, code) : null;
    // Keyed by id and name: SQLite reuses a deleted user's id, and a new account must not inherit its last step.
    const stepKey = `${user.id}:${user.username}`;
    if (step === null || step <= (lastTotpStep.get(stepKey) ?? -1)) {
      const strikes = totpStrikes.get(stepKey) ?? 0;
      const lockMs = Math.min(15 * 60_000 * 2 ** strikes, TOTP_LOCK_MAX_MS);
      audit(req, user.username, 'SignIn', null, 'FAILED', 'wrong code');
      // Counted over 24 h, not 15 minutes: 4 wrong codes every 15 minutes never locked or alerted (review 2026-12-27, L2).
      if (fail(key, lockMs, TOTP_LOCK_MAX_MS) === 5) {
        totpStrikes.set(stepKey, strikes + 1);
        const mins = Math.round(lockMs / 60_000);
        audit(req, user.username, 'TotpLockout', null, 'FAILED', `5 wrong codes, locked ${mins} min`);
        alertOwner('HomeCloud: wrong 2FA codes',
          `5 wrong authenticator codes for "${user.username}" after a correct password. 2FA is locked for ${mins} min. ` +
          'If this was not you, someone knows the password: change it.');
      }
      return reply.code(401).send({ error: 'That code is not right. Check the time on your phone.' });
    }
    if (!user.totp_enrolled) {
      db.prepare('UPDATE users SET totp_enrolled = 1 WHERE id = ?').run(user.id);
      audit(req, user.username, 'EnrollTotp', null, 'OK');
    }
    lastTotpStep.set(stepKey, step);
    totpStrikes.delete(stepKey);
    db.prepare('UPDATE sessions SET totp_ok = 1 WHERE id_hash = ?').run(req.session!.id_hash);
    const device = devices.signedIn(user.id, req.session!.id_hash, cookieValue(req, DEVICE_COOKIE), String(req.headers['user-agent'] ?? ''));
    reply.header('set-cookie', [`${DEVICE_COOKIE}=${device}; ${cookieAttrs}; Max-Age=${DEVICE_COOKIE_MAX_AGE}`, dropOld(DEVICE_COOKIE)]);
    failures.delete(key);
    failures.delete(`login:${req.ip}`);
    audit(req, user.username, 'SignIn', null, 'OK');
    return { ok: true };
  });

  app.get('/v1/session', async (req): Promise<SessionInfo> => ({
    username: req.user!.username,
    totpEnrolled: !!req.user!.totp_enrolled,
    expiresAt: req.session!.last_seen + idleMs,
    role: accessOf(db, req.user!.id).role,
  }));

  app.post('/v1/auth/logout', async (req, reply) => {
    db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(req.session!.id_hash);
    audit(req, req.user!.username, 'SignOut', null, 'OK');
    setCookie(reply, null);
    return { ok: true };
  });

  // ------------------------------------------------------------ account (Settings page)
  app.get('/v1/account', async (req): Promise<AccountView> => {
    const u = req.user!;
    const created = (db.prepare('SELECT created_at FROM users WHERE id = ?').get(u.id) as { created_at: number }).created_at;
    return {
      username: u.username, totpEnrolled: !!u.totp_enrolled, createdAt: created, idleMinutes: config.sessionIdleMin,
      devices: devices.list(u.id, req.session!.id_hash),
    };
  });

  app.post('/v1/account/password', async (req, reply) => {
    const b = z.object({ current: z.string().min(1).max(256), next: z.string().max(256) }).parse(req.body);
    const u = req.user!;
    const key = `password:${u.id}`;
    if (limited(key)) return reply.code(429).send({ error: 'Too many attempts. Wait 15 minutes.' });
    if (!verifyPassword(b.current, u.pass_hash)) {
      fail(key);
      audit(req, u.username, 'ChangePassword', null, 'FAILED', 'current password wrong');
      return reply.code(400).send({ error: 'Current password: that is not your current password.' });
    }
    const c = checkPassword(b.next, { username: u.username, current: b.current });
    if (!c.ok) return reply.code(400).send({ error: `New password: ${c.error}` });
    db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(b.next), u.id);
    // A new password signs out every other device (someone else may have known the old one).
    const out = db.prepare('DELETE FROM sessions WHERE user_id = ? AND id_hash != ?').run(u.id, req.session!.id_hash).changes;
    audit(req, u.username, 'ChangePassword', null, 'OK', `other sessions signed out: ${out}`);
    return { ok: true, signedOut: Number(out) };
  });

  app.post('/v1/account/sessions/sign-out-others', async (req) => {
    const u = req.user!;
    const t = liveSince(); // only count the ones that were still signed in
    const out = (db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND id_hash != ? AND totp_ok = 1 AND last_seen >= ? AND created_at >= ?').get(u.id, req.session!.id_hash, t.seen, t.created) as { n: number }).n;
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND id_hash != ?').run(u.id, req.session!.id_hash);
    audit(req, u.username, 'SignOutOthers', null, 'OK', `${out} session(s)`);
    return { ok: true, signedOut: out };
  });

  // Only the caller's own devices: the row is looked up in their list first.
  const ownDevice = (req: FastifyRequest) => {
    const { id } = z.object({ id: z.string().regex(/^[0-9a-f]{12}$/) }).parse(req.params);
    const d = devices.list(req.user!.id, req.session!.id_hash).find((x) => x.id === id);
    if (!d) throw new HttpError(404, 'That device is no longer in the list.');
    return d;
  };
  app.post('/v1/account/devices/:id/sign-out', async (req) => {
    const d = ownDevice(req);
    if (d.current) throw new HttpError(400, 'That is this device: use Sign out instead.');
    devices.signOut(req.user!.id, d);
    audit(req, req.user!.username, 'SignOutDevice', d.id, 'OK', d.name ?? d.label);
    return { ok: true };
  });
  app.put('/v1/account/devices/:id', async (req) => {
    const { name } = z.object({ name: z.string().max(200) }).parse(req.body);
    const why = deviceNameProblem(name.trim());
    if (why) throw new HttpError(400, `Name: ${why}`);
    const d = ownDevice(req);
    if (!d.known) throw new HttpError(409, 'This device can be named after its next sign-in.');
    devices.rename(d.id, name.trim() || null);
    audit(req, req.user!.username, 'RenameDevice', d.id, 'OK', name.trim() || d.label);
    return { ok: true };
  });
  /** Takes a device off the list (and signs it out). It comes back as a new one if it signs in again. */
  app.delete('/v1/account/devices/:id', async (req) => {
    const d = ownDevice(req);
    if (d.current) throw new HttpError(400, 'That is this device.');
    devices.signOut(req.user!.id, d);
    if (d.known) devices.forget(d.id);
    audit(req, req.user!.username, 'ForgetDevice', d.id, 'OK', d.name ?? d.label);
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
    store.viewed();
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
  // Only where something needs the internet (AWS on). Once a minute: the Console asks for health every few seconds.
  const dns = cached(() => dnsCheck(`sts.${config.aws.region}.amazonaws.com`), 60_000, { stale: true });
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
      state: age === null ? 'down' : age <= AGENT_CADENCE.staleSec ? 'ok' : 'degraded',
      latencyMs: null,
      detail: age === null ? 'never reported' : `last report ${age} s ago`,
    });
    const nd = netdStatus();
    const ndAge = nd ? Math.round((Date.now() - nd.at) / 1000) : null;
    items.push({
      name: 'hc-netd',
      state: !nd ? 'down' : !nd.ok ? 'degraded' : ndAge !== null && ndAge > 45 ? 'degraded' : 'ok',
      latencyMs: null,
      detail: !nd ? 'never reported (firewall rules not applied)' : `${nd.message} · ${ndAge} s ago`,
    });
    if (config.lbApiUrl) {
      const t = performance.now();
      try {
        const r = await fetch(`${config.lbApiUrl}/ping`, { signal: AbortSignal.timeout(2000) });
        items.push({ name: 'hc-lb', state: r.ok ? 'ok' : 'degraded', latencyMs: Math.round(performance.now() - t) });
      } catch {
        items.push({ name: 'hc-lb', state: 'down', latencyMs: null, detail: 'load balancer not answering' });
      }
    }
    const c = await consoleCheck;
    if (c) items.push(c);
    if (config.aws.enabled) items.push(await dns());
    return items;
  }, 3000);
  app.get('/v1/platform/health', () => health());

  /** What can be restarted here: the AI and updater containers only exist when they're set up. */
  const restartable = (Object.keys(RESTARTABLE) as Restartable[]).filter((n) => (n !== 'hc-ai' || config.ai) && (n !== 'hc-updater' || config.updater));
  app.get('/v1/platform/services', () => restartable.map((name) => ({ name, what: RESTARTABLE[name], where: name === 'hc-agent' ? 'windows' : 'wsl' })));

  /** This request passes through these, so restarting them cuts it off: answer first, the Console checks when it's back. */
  const CUTS_US_OFF = new Set<Restartable>(['hc-api', 'hc-console', 'hc-docker-proxy']);
  app.post('/v1/platform/services/:name/restart', async (req, reply) => {
    const { name } = z.object({ name: z.enum(Object.keys(RESTARTABLE) as [Restartable, ...Restartable[]]) }).parse(req.params);
    if (!restartable.includes(name)) throw new HttpError(404, `${name} isn't set up on this host.`);
    const who = req.user!.username;
    if (name === 'hc-agent') {
      const r = await restartAgent();
      audit(req, who, 'RestartService', name, r.ok ? 'OK' : 'FAILED', r.message);
      return r.ok ? ({ ok: true, back: true, message: r.message } satisfies RestartReply) : reply.code(502).send({ error: r.message });
    }
    if (CUTS_US_OFF.has(name)) {
      audit(req, who, 'RestartService', name, 'OK', 'requested');
      void reply.send({ ok: true, back: false, message: `${name} is restarting` } satisfies RestartReply);
      setTimeout(() => {
        docker.restart(name).catch((e) => {
          app.log.error({ err: e }, 'restart failed');
          audit(null, who, 'RestartService', name, 'FAILED', String(e));
        });
      }, 200);
      return reply;
    }
    try { await docker.restart(name); } catch (e) {
      const gone = (e as { status?: number }).status === 404;
      const m = gone ? 'its container no longer exists' : (e as Error).message.slice(0, 200);
      audit(req, who, 'RestartService', name, 'FAILED', m);
      if (gone) return reply.code(502).send({ error: `${name} can't be restarted: ${m}. Make it again in WSL: cd ~/homecloud && docker compose -f stacks/console.yml${name === 'hc-ai' ? ' --profile ai' : ''} up -d --no-build ${name}` });
      return reply.code(502).send({ error: `${name} did not restart: ${m}` });
    }
    audit(req, who, 'RestartService', name, 'OK', 'restarted');
    return { ok: true, back: true, message: `${name} restarted` } satisfies RestartReply;
  });

  /** hc-agent is a Windows program: it's asked to restart itself, and it's back when its next report arrives. */
  async function restartAgent(): Promise<{ ok: boolean; message: string }> {
    const byHand = 'On the laptop, in PowerShell: Stop-ScheduledTask HomeCloud-Agent; Start-ScheduledTask HomeCloud-Agent';
    const asked = await store.send({ type: 'restart-agent' });
    if (!asked.ok) return { ok: false, message: `hc-agent did not answer, so it can't restart itself. ${byHand}` };
    const t = Date.now();
    await new Promise((r) => setTimeout(r, 1000)); // a last report from the old one may still be on its way
    const back = await new Promise<boolean>((resolve) => {
      const off = store.subscribe(() => { clearTimeout(timer); off(); resolve(true); });
      const timer = setTimeout(() => { off(); resolve(false); }, 60_000);
    });
    return back ? { ok: true, message: `hc-agent restarted and reported again after ${Math.round((Date.now() - t) / 1000)} s` } : { ok: false, message: `hc-agent stopped but has not reported again for a minute. ${byHand}` };
  }

  // `docker system df` takes seconds; the Hardware page asks on every visit. Kept 5 minutes, dropped after a cleanup.
  const cleanupPreview = cached(async (): Promise<CleanupPreview> => {
    const u = await docker.diskUsage();
    const items = [
      { label: 'Unused images', bytes: u.images },
      { label: 'Build cache', bytes: u.buildCache },
    ];
    return { items, totalBytes: items.reduce((a, i) => a + i.bytes, 0) };
  }, 5 * 60_000);
  app.get('/v1/cleanup', () => cleanupPreview());

  app.post('/v1/cleanup', async (req) => {
    const freed = await docker.prune();
    void cleanupPreview.refresh().catch(() => {});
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
    const q = z.object({
      limit: z.coerce.number().int().min(1).max(200).default(50), before: z.coerce.number().int().optional(),
      q: z.string().max(100).optional(), result: z.enum(['OK', 'FAILED']).optional(),
    }).parse(req.query);
    // Filters (audit page): text matches who / action / resource / detail; optional result.
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q.before) { where.push('id < ?'); args.push(q.before); }
    if (q.result) { where.push('result = ?'); args.push(q.result); }
    if (q.q?.trim()) {
      // '!' as the LIKE escape character, so % and _ typed by the user match literally.
      const like = `%${q.q.trim().replace(/[%_!]/g, (c) => `!${c}`)}%`;
      where.push("(actor LIKE ? ESCAPE '!' OR action LIKE ? ESCAPE '!' OR resource LIKE ? ESCAPE '!' OR detail LIKE ? ESCAPE '!')");
      args.push(like, like, like, like);
    }
    const sql = `SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
    return db.prepare(sql).all(...args, q.limit) as unknown as AuditEntry[];
  });

  // ------------------------------------------------------------ hc-agent
  app.post('/v1/agent/snapshot', quiet, async (req) => {
    store.ingest(HostSnapshot.parse(req.body));
    return { ok: true, nextMs: store.nextPushMs() } satisfies AgentPushReply;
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

  // ------------------------------------------------------------ Networks
  const netStore = new NetStore(db, config.reservedCidrs);
  const netReconciler = new NetReconciler(netStore, docker, (actor, action, resource, result, detail) => audit(null, actor, action, resource, result, detail), app.log);
  app.decorate('netReconciler', netReconciler);
  // ------------------------------------------------------------ Compute
  const storageStore = new StorageStore(db);
  const garage = config.garage ? new Garage(config.garage) : null;
  // The WSL VM's threads (what workloads share). Not availableParallelism(): inside this container it reports
  // hc-api's own 1-CPU limit, which made the workload CPU limit look like 1 CPU.
  const threads = osCpus().length || 1;
  const computeStore = new ComputeStore(db, { subnet: (id) => netStore.subnetOrNull(id) }, {
    threads: () => threads,
    limit: () => { const l = limits(); return { memBytes: l.workloadRamBytes, cpus: +((threads * l.workloadCpuPct) / 100).toFixed(2) }; },
  });
  let appsvc: AppSvc | null = null;
  let backups: ReturnType<typeof registerBackupRoutes> | null = null; // created further down
  // DNS records (ADR-0012): what they can point at, and the records themselves.
  const dnsRecords = new DnsRecords(db);
  computeStore.reservedNames = () => dnsRecords.rows().map((r) => r.name);
  const dnsWorld = (): DnsWorld => {
    const vpcOf = (subnetId: string) => netStore.subnetOrNull(subnetId)?.vpc_id ?? null;
    return {
      resources: [
        ...computeStore.instanceRows().filter((i) => i.desired !== 'terminated').map((i) => ({ id: i.id, name: i.name, kind: 'instance' as const, vpcId: vpcOf(i.subnet_id) })),
        ...computeStore.serviceRows().map((s) => ({ id: s.id, name: s.name, kind: 'service' as const, vpcId: vpcOf(s.subnet_id) })),
      ],
      vpcIds: new Set(netStore.vpcRows().map((v) => v.id)),
    };
  };
  const computeReconciler = new ComputeReconciler({
    store: computeStore, net: netStore, docker, log: app.log,
    dns: { aliases: (id) => dnsRecords.aliasesFor(id, dnsWorld()), hosts: (vpc) => dnsRecords.hostsFor(vpc) },
    audit: (actor, action, resource, result, detail) => audit(null, actor, action, resource, result, detail),
    lb: new LbWriter(config.lbDir), lbApiUrl: config.lbApiUrl, lbContainer: config.lbContainer,
    mounts: (id) => storageStore.mountsOf(id), releaseVolumes: (id) => { storageStore.releaseFrom(id); },
    resolveEnv: (env) => appsvc!.resolveEnv(env),
    endpoints: { networks: () => appsvc?.endpointNetworks() ?? new Set(), hosts: ENDPOINT_HOSTS, token: config.vpceToken },
  });
  app.decorate('computeReconciler', computeReconciler);
  registerComputeRoutes(app, {
    db, store: computeStore, net: netStore, reconciler: computeReconciler, docker, audit, dns: { records: dnsRecords, world: dnsWorld },
    volumes: { check: (v, p) => { storageStore.checkAttachAtLaunch(v, p); }, attach: (v, i, p) => storageStore.attachRaw(v, i, p) },
    envRefs: (env) => appsvc?.checkRefs(env),
  });

  // ------------------------------------------------------------ Storage
  const storage = registerStorageRoutes(app, {
    store: storageStore, garage, docker, compute: computeStore, computeReconciler,
    audit, log: app.log, s3Endpoint: config.s3PublicEndpoint,
  });
  app.decorate('storage', storage);

  // ------------------------------------------------------------ App services
  const ntfy = config.ntfyUrl ? new Ntfy(config.ntfyUrl) : null;
  // Alarm email and the ops health report: SES through the AWS account guard (absent without AWS).
  const sendEmail = config.aws.enabled ? async (m: OutboundEmail) => {
    const api = await awsSide.guardedApi();
    if (typeof api === 'string') throw new Error(api);
    await api.sendEmail(m);
  } : null;
  appsvc = registerAppSvcRoutes(app, {
    db, audit, log: app.log, docker, kms: config.kmsUrl ? new Kms(config.kmsUrl) : null, sqs: config.sqsUrl ? new Sqs(config.sqsUrl) : null,
    ntfy, vpceToken: config.vpceToken, net: netStore, compute: computeStore, computeReconciler,
  });
  app.decorate('appsvc', appsvc);
  const svc6 = appsvc;

  // ------------------------------------------------------------ Monitoring
  const stats = new StatsCollector(docker, app.log, () => !!store.latest?.battery.onBattery);
  const monitoring = registerMonitoringRoutes(app, {
    db, audit, log: app.log,
    vm: config.vmUrl ? new Vm(config.vmUrl) : null, vl: config.vlUrl ? new Vl(config.vlUrl) : null, ntfy,
    publish: (id, subject, message) => svc6.publish(id, subject, message),
    topicExists: (id) => { try { svc6.topics.get(id); return true; } catch { return false; } },
    ...(sendEmail ? { sendEmail } : {}),
    metricsText: async () => {
      const mem = readMeminfo();
      const buckets = await storage.buckets().catch(() => []);
      return renderMetrics({
        snapshot: store.latest, snapshotAgeSec: store.ageSec(), wsl: { totalBytes: mem.totalBytes, availableBytes: mem.availableBytes },
        backupLastSuccessAt: backups?.lastSuccessAt() ?? null,
        containers: stats.samples,
        instances: computeStore.instanceRows().filter((i) => i.desired === 'running').map((i) => ({ id: i.id, name: i.name, running: i.state === 'running' })),
        services: computeStore.serviceRows().filter((s) => !s.deleting).map((s) => ({ id: s.id, name: s.name, desired: s.desired_count, healthy: (computeStore.tasks.get(s.id) ?? []).filter((t) => t.state === 'healthy').length })),
        volumes: storageStore.volumeRows().map((v) => ({ id: v.id, name: v.name, usedBytes: v.used_bytes, quotaBytes: v.quota_bytes })),
        buckets: buckets.map((b) => ({ name: b.name, bytes: b.bytes, objects: b.objects, quotaBytes: b.quotaBytes })),
      });
    },
    resolve: (t) => {
      if (!t) return { name: null, page: null };
      if (t.startsWith('i-')) { try { return { name: computeStore.instanceRow(t).name, page: `instances/${t}` }; } catch { return { name: t, page: null }; } }
      if (t.startsWith('svc-')) { try { return { name: computeStore.serviceRow(t).name, page: `services/${t}` }; } catch { return { name: t, page: null }; } }
      if (t.startsWith('vol-')) { try { return { name: storageStore.volumeRow(t).name, page: 'volumes' }; } catch { return { name: t, page: null }; } }
      return { name: t, page: 'buckets' };
    },
  });
  // Auto Scaling (ADR-0012): target tracking on the CPU samples the collector already has.
  const scaler = new AutoScaler({ db, store: computeStore, samples: () => stats.samples, audit, kick: () => computeReconciler.kick() });
  registerScalingRoutes(app, scaler, { db, audit, store: computeStore });
  app.decorate('monitoring', { start: () => { stats.start(); monitoring.start(); scaler.start(); }, stop: () => { stats.stop(); monitoring.stop(); scaler.stop(); } });

  // ------------------------------------------------------------ Hybrid AWS
  const awsSide = registerAwsRoutes(app, {
    db, audit, log: app.log, api: aws ?? (config.aws.enabled ? new SdkAws(config.aws.region) : null),
    expectedAccount: config.aws.accountId, region: config.aws.region, templateDir: config.aws.templateDir,
    stopAt: config.aws.stopAt, timeZone: config.aws.timeZone, now: awsClock,
  });
  app.get('/v1/aws/summary', () => awsSide.summary());

  // ------------------------------------------------------------ Backups to hc-backup
  backups = registerBackupRoutes(app, {
    db, audit, log: app.log, kms: config.kmsUrl ? new Kms(config.kmsUrl) : null, timeZone: config.aws.timeZone, now: awsClock,
    target: () => awsSide.backupTarget(),
    // Log archive: one day of every log line from VictoriaLogs, streamed (newline JSON).
    ...(config.vlUrl ? { logs: async (start: number, end: number) => {
      const q = new URLSearchParams({ query: '*', start: new Date(start).toISOString(), end: new Date(end).toISOString() });
      const r = await fetch(`${config.vlUrl!.replace(/\/$/, '')}/select/logsql/query?${q}`, { signal: AbortSignal.timeout(10 * 60_000) });
      if (!r.ok || !r.body) throw new Error(`log export failed: HTTP ${r.status}`);
      return Readable.fromWeb(r.body as import('node:stream/web').ReadableStream<Uint8Array>);
    } } : {}),
    notify: async (title, message) => {
      const topic = getSetting<string | null>(db, 'ntfyTopic', null);
      if (ntfy && topic) await ntfy.push(topic, { title, message, priority: 'high', tags: ['floppy_disk'] });
    },
    engine: {
      dataDir: config.dataDir, dbExec: (sql) => db.exec(sql), docker, garage, kmsContainer: config.kmsUrl ? (process.env.KMS_CONTAINER || 'hc-kms') : null,
      volumeName, volumeExists: (id) => storageStore.volumeRows().some((v) => v.id === id),
      volumeLabel: (id) => storageStore.volumeRows().find((v) => v.id === id)?.name ?? id,
    },
  });
  app.decorate('backups', backups);

  // ------------------------------------------------------------ custom dashboards (CloudWatch dashboards)
  registerDashboardRoutes(app, { db, audit });
  registerAccessRoutes(app, { db, audit, limited, fail, liveSince });

  // ------------------------------------------------------------ Updates from the Console
  const updates = registerUpdateRoutes(app, {
    db, audit, log: app.log, kms: config.kmsUrl ? new Kms(config.kmsUrl) : null, timeZone: config.aws.timeZone, now: awsClock,
    updaterUrl: config.updater?.url ?? null, updaterToken: config.updater?.token ?? null,
    notify: async (title, message) => {
      const topic = getSetting<string | null>(db, 'ntfyTopic', null);
      if (ntfy && topic) await ntfy.push(topic, { title, message, priority: 'default', tags: ['arrows_counterclockwise'] });
    },
  });
  app.decorate('updates', updates);

  // ------------------------------------------------------------ ops: 12-hourly health sweep, fix log, report email
  const ops = createOps({
    db, log: app.log, timeZone: config.aws.timeZone, now: awsClock,
    audit: (actor, action, resource, result, detail) => audit(null, actor, action, resource, result, detail),
    ...(sendEmail ? { sendEmail } : {}),
    push: async (title, message) => {
      const topic = getSetting<string | null>(db, 'ntfyTopic', null);
      if (ntfy && topic) await ntfy.push(topic, { title, message, priority: 'high', tags: ['stethoscope'] });
    },
    sweep: {
      containers: () => docker.containers('hc.platform'),
      inspect: (name) => docker.inspect(name),
      restart: (name) => docker.restart(name),
      health: async () => { if (config.aws.enabled) await dns.refresh(); return health.refresh(); },
      workloads: () => ({
        failedInstances: computeStore.instanceRows().filter((i) => i.desired === 'running' && i.state === 'failed').map((i) => i.name),
        failedServices: computeStore.serviceRows().filter((x) => !x.deleting && x.state === 'failed').map((x) => x.name),
      }),
      ...(config.vlUrl ? { errorLines: async (since: number) => {
        // One LogsQL stats query: lines that mention an error per container since `since` (stderr alone is noise:
        // Garage and local-kms log everything there).
        const query = 'i(error) or i(panic) or i(fatal) or i(exception) or i(unhealthy) or level:error | stats by (container_name) count() hits';
        const q = new URLSearchParams({ query, start: new Date(since).toISOString() });
        const r = await fetch(`${config.vlUrl!.replace(/\/$/, '')}/select/logsql/query?${q}`, { signal: AbortSignal.timeout(15_000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const out: Record<string, number> = {};
        for (const line of (await r.text()).split('\n')) {
          if (!line.trim()) continue;
          const j = JSON.parse(line) as { container_name?: string; hits?: string };
          if (j.container_name) out[j.container_name] = Number(j.hits ?? 0);
        }
        return out;
      } } : {}),
      expected: [...PLATFORM_SERVICES, ...(config.updater ? ['hc-updater'] : []), ...(config.ai ? ['hc-ai'] : [])],
      noRestart: {
        'hc-api': 'hc-api does not restart itself; the Claude run reads its logs',
        'hc-ai': 'hc-ai restarts belong to the GPU watchdog (ADR-0010, max 3 a day)',
      },
    },
  });
  app.decorate('ops', ops);
  app.decorate('awsSide', { start: awsSide.start, stop: awsSide.stop, tick: awsSide.tick });

  // ------------------------------------------------------------ Stacks
  const stacks = new StackEngine(db, (user) => async (method, url, body) => {
    const r = await app.inject({ method, url, payload: body === undefined ? undefined : (body as object), headers: { 'x-hc-internal': internalToken, 'x-hc-user': user } });
    let j: { error?: string } | null = null;
    try { j = r.body ? JSON.parse(r.body) : null; } catch { /* not JSON */ }
    if (r.statusCode >= 400) throw new HttpError(r.statusCode, j?.error ?? (r.body.slice(0, 200) || `HTTP ${r.statusCode}`));
    return j as never;
  }, (actor, action, resource, result, detail) => audit(null, actor, action, resource, result, detail), app.log);
  stacks.recover();
  registerStackRoutes(app, stacks);
  app.decorate('stacks', stacks);

  // ------------------------------------------------------------ The Assistant (ADR-0010)
  // Its tools read hc-api's own GET routes in-process, as the user who asked (the stack engine's door).
  const assistant = registerAssistantRoutes(app, {
    db, audit, log: app.log, ai: config.ai ?? null,
    read: async (user, url) => {
      const r = await app.inject({ method: 'GET', url, headers: { 'x-hc-internal': internalToken, 'x-hc-user': user } });
      if (r.statusCode >= 400) throw new Error(`${url}: HTTP ${r.statusCode}`);
      return JSON.parse(r.body) as unknown;
    },
    ...(config.ai ? { aiContainer: {
      status: async () => (await docker.containers().catch(() => [])).find((c) => c.name === 'hc-ai')?.status ?? null,
      restart: () => docker.restart('hc-ai'),
    } } : {}),
  });
  app.decorate('assistant', assistant);

  const net = registerNetRoutes(app, { store: netStore, reconciler: netReconciler, docker, audit, subnetInUse: (id) => computeStore.subnetInUse(id) });
  netdStatus = net.netdStatus;

  return app;
}
