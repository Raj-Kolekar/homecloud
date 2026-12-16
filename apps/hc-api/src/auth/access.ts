// ADR-0011: users, roles and invite links. IAM-like, inside one HomeCloud:
//  - roles: admin (everything) and viewer ("Read-only": sees everything, changes nothing, no data contents)
//  - nobody signs up: an admin makes a one-time invite link (token hashed at rest, expires in 1–7 days)
//  - the invited person picks a password, then sets up an authenticator at first sign-in (same as everyone)
//  - an admin can change a role, disable (signs them out at once), sign out everywhere, or delete a user
// A user without a user_access row is an admin: everyone who existed before roles did.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { INVITE_DAYS, checkPassword, usernameProblem, type InviteCreated, type InvitePreview, type InviteView, type Role, type UserView } from '@homecloud/shared';
import type { AuditEntry } from '@homecloud/shared';
import type { Db } from '../db.ts';
import { HttpError } from '../net/store.ts';
import { hashPassword, newToken, sha256 } from './crypto.ts';

export interface Access { role: Role; disabled: boolean }

export function accessOf(db: Db, userId: number): Access {
  const r = db.prepare('SELECT role, disabled FROM user_access WHERE user_id = ?').get(userId) as { role: Role; disabled: number } | undefined;
  return { role: r?.role ?? 'admin', disabled: !!r?.disabled };
}

// ------------------------------------------------------------ what Read-only may do
// Reads are allowed except these, which return data rather than settings or status (file contents, link tokens,
// other users). Secret values are a POST (reveal), so they're refused with every other change.
const VIEWER_NO_READ = new Set(['/v1/buckets/:name/object', '/v1/buckets/:name/thumb', '/v1/shares', '/v1/users', '/v1/invites', '/v1/api-keys']);
// Changes a Read-only user may still make: their own sign-in and account, asking the Assistant, and checks that
// don't change anything (reachability, template validate/preview).
const VIEWER_MAY_POST = new Set([
  '/v1/auth/logout', '/v1/auth/totp', '/v1/account/password', '/v1/account/sessions/sign-out-others', '/v1/account/devices/:id', '/v1/account/devices/:id/sign-out',
  '/v1/assistant/chat', '/v1/assistant/warm', '/v1/reachability', '/v1/stacks/validate', '/v1/stacks/preview',
]);

/** Null when allowed; otherwise the reason (shown to the person as is). */
export function viewerRefusal(method: string, route: string, query: unknown): string | null {
  if (method === 'GET' || method === 'HEAD') {
    if (VIEWER_NO_READ.has(route)) return 'Read-only users can see that files and links exist, but not open them. Ask an admin.';
    if (route === '/v1/parameters/item' && (query as { decrypt?: string } | null)?.decrypt === '1') return 'Read-only users can\'t decrypt SecureString values.';
    return null;
  }
  return VIEWER_MAY_POST.has(route) ? null : 'Your role is Read-only: you can look at everything but not change it. Ask an admin.';
}

// ------------------------------------------------------------ routes
type AuditFn = (req: FastifyRequest | null, actor: string, action: string, resource: string | null, result: AuditEntry['result'], detail?: string) => void;
export interface AccessDeps { db: Db; audit: AuditFn; limited: (key: string) => boolean; fail: (key: string) => void; /** Older sessions than this have ended. */ liveSince: () => { seen: number; created: number } }

const Username = z.string().max(32).superRefine((v, ctx) => { const p = usernameProblem(v); if (p) ctx.addIssue({ code: 'custom', message: p }); });
const RoleZ = z.enum(['admin', 'viewer']);

export function registerAccessRoutes(app: FastifyInstance, d: AccessDeps) {
  const { db, audit } = d;
  const me = (req: FastifyRequest) => req.user!;
  const adminOnly = (req: FastifyRequest) => { if (accessOf(db, me(req).id).role !== 'admin') throw new HttpError(403, 'Only admins can manage users.'); };
  const userByName = (name: string) => {
    const u = db.prepare('SELECT id, username FROM users WHERE username = ?').get(name) as { id: number; username: string } | undefined;
    if (!u) throw new HttpError(404, `No user ${name}.`);
    return u;
  };
  const enabledAdmins = () => (db.prepare(`SELECT COUNT(*) AS n FROM users u LEFT JOIN user_access a ON a.user_id = u.id
    WHERE COALESCE(a.role, 'admin') = 'admin' AND COALESCE(a.disabled, 0) = 0`).get() as { n: number }).n;
  const setAccess = (userId: number, a: Access, invitedBy?: string | null) => db.prepare(`INSERT INTO user_access (user_id, role, disabled, invited_by, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET role = excluded.role, disabled = excluded.disabled, updated_at = excluded.updated_at`).run(userId, a.role, a.disabled ? 1 : 0, invitedBy ?? null, Date.now());
  const signOutAll = (userId: number) => Number(db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId).changes);
  const dropInvitesBy = (username: string) => db.prepare('DELETE FROM invites WHERE created_by = ? AND used_at IS NULL').run(username);
  const pending = () => db.prepare('SELECT * FROM invites WHERE used_at IS NULL AND expires_at > ? ORDER BY created_at DESC').all(Date.now()) as unknown as InviteRow[];
  const inviteView = (r: InviteRow): InviteView => ({ id: r.id_hash.slice(0, 12), username: r.username, role: r.role, createdBy: r.created_by, createdAt: r.created_at, expiresAt: r.expires_at });

  app.get('/v1/users', async (req): Promise<UserView[]> => {
    adminOnly(req);
    const t = d.liveSince();
    const rows = db.prepare(`SELECT u.id, u.username, u.totp_enrolled, u.created_at, COALESCE(a.role, 'admin') AS role, COALESCE(a.disabled, 0) AS disabled,
      a.invited_by, (SELECT MAX(t) FROM (SELECT MAX(last_seen) AS t FROM sessions WHERE user_id = u.id UNION ALL SELECT MAX(last_seen) FROM devices WHERE user_id = u.id)) AS last_seen,
      (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.totp_ok = 1 AND s.last_seen >= ? AND s.created_at >= ?) AS n
      FROM users u LEFT JOIN user_access a ON a.user_id = u.id ORDER BY u.created_at`).all(t.seen, t.created) as unknown as
      { id: number; username: string; totp_enrolled: number; created_at: number; role: Role; disabled: number; invited_by: string | null; last_seen: number | null; n: number }[];
    return rows.map((r) => ({ username: r.username, role: r.role, disabled: !!r.disabled, totpEnrolled: !!r.totp_enrolled, createdAt: r.created_at, invitedBy: r.invited_by, lastSeen: r.last_seen, sessions: r.n, you: r.id === me(req).id }));
  });

  app.put('/v1/users/:username', async (req) => {
    adminOnly(req);
    const { username } = z.object({ username: Username }).parse(req.params);
    const b = z.object({ role: RoleZ.optional(), disabled: z.boolean().optional() }).parse(req.body);
    const u = userByName(username);
    const now = accessOf(db, u.id);
    const next: Access = { role: b.role ?? now.role, disabled: b.disabled ?? now.disabled };
    if (u.id === me(req).id && (next.role !== 'admin' || next.disabled)) throw new HttpError(400, 'You can\'t take away your own admin access. Ask another admin.');
    if (now.role === 'admin' && !now.disabled && (next.role !== 'admin' || next.disabled) && enabledAdmins() <= 1) throw new HttpError(400, 'This is the last admin. Make someone else an admin first.');
    setAccess(u.id, next);
    let out = 0;
    if (next.disabled && !now.disabled) out = signOutAll(u.id); // kick: every session ends now
    if (next.disabled || next.role !== 'admin') dropInvitesBy(username); // their open invites die with their admin rights
    if (next.role !== now.role) audit(req, me(req).username, 'UpdateUserRole', username, 'OK', `${now.role} → ${next.role}`);
    if (next.disabled !== now.disabled) audit(req, me(req).username, next.disabled ? 'DisableUser' : 'EnableUser', username, 'OK', next.disabled ? `signed out of ${out} session(s)` : undefined);
    return { username, ...next };
  });

  app.post('/v1/users/:username/sign-out', async (req) => {
    adminOnly(req);
    const { username } = z.object({ username: Username }).parse(req.params);
    const u = userByName(username);
    if (u.id === me(req).id) throw new HttpError(400, 'Use Settings → Sign out other devices for your own sessions.');
    const n = signOutAll(u.id);
    audit(req, me(req).username, 'SignOutUser', username, 'OK', `${n} session(s)`);
    return { signedOut: n };
  });

  app.delete('/v1/users/:username', async (req) => {
    adminOnly(req);
    const { username } = z.object({ username: Username }).parse(req.params);
    const u = userByName(username);
    if (u.id === me(req).id) throw new HttpError(400, 'You can\'t delete yourself.');
    const a = accessOf(db, u.id);
    if (a.role === 'admin' && !a.disabled && enabledAdmins() <= 1) throw new HttpError(400, 'This is the last admin.');
    db.prepare('DELETE FROM users WHERE id = ?').run(u.id); // sessions and user_access go with it (foreign keys)
    // API keys name their owner by username: remove them too, so a later user with the same name can't inherit them.
    const keysGone = Number(db.prepare('DELETE FROM api_keys WHERE owner = ?').run(username).changes);
    dropInvitesBy(username);
    if (keysGone) audit(req, me(req).username, 'DeleteAccessKey', username, 'OK', `${keysGone} API key(s) of the deleted user`);
    audit(req, me(req).username, 'DeleteUser', username, 'OK');
    return { deleted: username };
  });

  // ---------------------------------------------------------- invites
  app.get('/v1/invites', async (req): Promise<InviteView[]> => { adminOnly(req); return pending().map(inviteView); });

  app.post('/v1/invites', async (req): Promise<InviteCreated> => {
    adminOnly(req);
    const b = z.object({ username: Username, role: RoleZ, days: z.number().int().refine((n) => (INVITE_DAYS as readonly number[]).includes(n)) }).parse(req.body);
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(b.username)) throw new HttpError(409, `${b.username} already exists.`);
    if (pending().some((i) => i.username === b.username)) throw new HttpError(409, `${b.username} already has an open invite. Revoke it to make a new one.`);
    const token = newToken();
    const now = Date.now();
    const row: InviteRow = { id_hash: sha256(token), username: b.username, role: b.role, created_by: me(req).username, created_at: now, expires_at: now + b.days * 86_400_000, used_at: null };
    db.prepare('INSERT INTO invites (id_hash, username, role, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run(row.id_hash, row.username, row.role, row.created_by, row.created_at, row.expires_at);
    db.prepare('DELETE FROM invites WHERE used_at IS NULL AND expires_at <= ?').run(now); // tidy expired ones
    audit(req, me(req).username, 'InviteUser', b.username, 'OK', `${b.role}, link valid ${b.days} day(s)`);
    return { ...inviteView(row), token };
  });

  app.delete('/v1/invites/:id', async (req) => {
    adminOnly(req);
    const { id } = z.object({ id: z.string().regex(/^[0-9a-f]{12}$/) }).parse(req.params);
    const r = pending().find((i) => i.id_hash.startsWith(id));
    if (!r) throw new HttpError(404, 'That invite is already used, expired or revoked.');
    db.prepare('DELETE FROM invites WHERE id_hash = ?').run(r.id_hash);
    audit(req, me(req).username, 'RevokeInvite', r.username, 'OK');
    return { revoked: r.username };
  });

  // ---------------------------------------------------------- the join page (no session; the token is the key)
  const openInvite = (token: string): InviteRow => {
    const r = db.prepare('SELECT * FROM invites WHERE id_hash = ?').get(sha256(token)) as InviteRow | undefined;
    if (!r || r.used_at || r.expires_at <= Date.now()) throw new HttpError(404, 'This invite link is used, expired or revoked. Ask the admin for a new one.');
    return r;
  };
  app.post('/v1/auth/invite/preview', async (req): Promise<InvitePreview> => {
    const key = `invite:${req.ip}`;
    if (d.limited(key)) throw new HttpError(429, 'Too many attempts. Wait 15 minutes.');
    const { token } = z.object({ token: z.string().min(20).max(100) }).parse(req.body);
    try { const r = openInvite(token); return { username: r.username, role: r.role, expiresAt: r.expires_at, invitedBy: r.created_by }; } catch (e) { d.fail(key); throw e; }
  });
  app.post('/v1/auth/invite/accept', async (req) => {
    const key = `invite:${req.ip}`;
    if (d.limited(key)) throw new HttpError(429, 'Too many attempts. Wait 15 minutes.');
    const b = z.object({ token: z.string().min(20).max(100), password: z.string().max(256) }).parse(req.body);
    let r: InviteRow;
    try { r = openInvite(b.token); } catch (e) { d.fail(key); throw e; }
    const pw = checkPassword(b.password, { username: r.username });
    if (!pw.ok) throw new HttpError(400, pw.error ?? 'Pick a stronger password.');
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(r.username)) throw new HttpError(409, `${r.username} already exists.`);
    db.exec('BEGIN');
    try {
      // used_at is set in the same transaction, guarded on still being unused: a link works exactly once.
      if (db.prepare('UPDATE invites SET used_at = ? WHERE id_hash = ? AND used_at IS NULL').run(Date.now(), r.id_hash).changes !== 1) throw new HttpError(404, 'This invite link was just used.');
      const id = Number(db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run(r.username, hashPassword(b.password), Date.now()).lastInsertRowid);
      setAccess(id, { role: r.role, disabled: false }, r.created_by);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    audit(req, r.username, 'AcceptInvite', r.username, 'OK', `${r.role}, invited by ${r.created_by}`);
    return { username: r.username, next: 'Sign in, then set up your authenticator app.' };
  });
}

interface InviteRow { id_hash: string; username: string; role: Role; created_by: string; created_at: number; expires_at: number; used_at: number | null }
