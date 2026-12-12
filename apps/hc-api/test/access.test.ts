// Phase 10 users, roles and invite links (ADR-0011). In-memory database; the accounts here exist only in it.
process.env.LOG_LEVEL = 'silent';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { HostStore } from '../src/hoststore.ts';
import { hashPassword, totp } from '../src/auth/crypto.ts';
import type { Config } from '../src/config.ts';
import type { Docker } from '../src/docker.ts';

const TOKEN = 'a'.repeat(40);
const config: Config = {
  port: 0, host: '127.0.0.1', dataDir: ':memory:', agentToken: TOKEN, dockerUrl: 'http://x', consoleHealthUrl: null,
  sessionIdleMin: 30, cookieSecure: false, defaultWorkloadRamGiB: 2.5, reservedCidrs: ['192.168.1.0/24'], lbDir: null, lbApiUrl: null, lbContainer: null, garage: null, s3PublicEndpoint: 'http://127.0.0.1:3900', vmUrl: null, vlUrl: null, ntfyUrl: null, kmsUrl: null, sqsUrl: null, vpceToken: null, updater: null, aws: { enabled: false, region: 'ap-south-1', accountId: null, templateDir: 'aws/cfn', stopAt: '23:00', timeZone: 'Asia/Kolkata' },
};
const fakeDocker = {
  ping: async () => 1, version: async () => '29.0.0', containers: async () => [], restart: async () => {},
  diskUsage: async () => ({ images: 10, containers: 0, buildCache: 5, volumes: 0 }), prune: async () => 15,
} as unknown as Docker;

const csrf = { 'x-hc-csrf': '1' };
const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0]!;

test('invite → join → Read-only is enforced → disable kicks them out → admin safety rails', async () => {
  const db = openDb(':memory:');
  db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('owner', hashPassword('owner-password-123'), Date.now());
  const app = buildApp({ config, db, store: new HostStore(), docker: fakeDocker });
  await app.ready();
  const signIn = async (username: string, password: string) => {
    const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username, password } });
    if (login.statusCode !== 200) return { status: login.statusCode, error: login.json().error as string, cookie: '' };
    const cookie = cookieOf(login);
    const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
    const ok = await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: totp(secret) } });
    assert.equal(ok.statusCode, 200, ok.body);
    return { status: 200, error: '', cookie };
  };
  try {
    const owner = await signIn('owner', 'owner-password-123');
    const as = (cookie: string) => ({ cookie, ...csrf });
    assert.equal((await app.inject({ url: '/v1/session', headers: as(owner.cookie) })).json().role, 'admin', 'users from before Phase 10 are admins');

    // Invite: one-time link with a role; the token is shown once and only its hash is stored.
    const bad = await app.inject({ method: 'POST', url: '/v1/invites', headers: as(owner.cookie), payload: { username: 'Demo!', role: 'viewer', days: 3 } });
    assert.equal(bad.statusCode, 400);
    const inv = await app.inject({ method: 'POST', url: '/v1/invites', headers: as(owner.cookie), payload: { username: 'demo', role: 'viewer', days: 3 } });
    assert.equal(inv.statusCode, 200, inv.body);
    const { token } = inv.json();
    assert.ok(!db.prepare('SELECT 1 FROM invites WHERE id_hash = ?').get(token), 'the raw token is not stored');
    assert.equal((await app.inject({ method: 'POST', url: '/v1/invites', headers: as(owner.cookie), payload: { username: 'demo', role: 'viewer', days: 3 } })).statusCode, 409, 'one open invite per name');

    // The join page needs no session; a wrong token and a weak password are refused.
    assert.equal((await app.inject({ method: 'POST', url: '/v1/auth/invite/preview', headers: csrf, payload: { token: 'x'.repeat(43) } })).statusCode, 404);
    assert.deepEqual((await app.inject({ method: 'POST', url: '/v1/auth/invite/preview', headers: csrf, payload: { token } })).json().role, 'viewer');
    assert.equal((await app.inject({ method: 'POST', url: '/v1/auth/invite/accept', headers: csrf, payload: { token, password: 'short' } })).statusCode, 400);
    const join = await app.inject({ method: 'POST', url: '/v1/auth/invite/accept', headers: csrf, payload: { token, password: 'viewer-passphrase-42' } });
    assert.equal(join.statusCode, 200, join.body);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/auth/invite/accept', headers: csrf, payload: { token, password: 'viewer-passphrase-42' } })).statusCode, 404, 'a link works once');

    // Read-only: sees things, changes nothing, no data contents, still manages their own account and asks the Assistant.
    const demo = await signIn('demo', 'viewer-passphrase-42');
    assert.equal((await app.inject({ url: '/v1/session', headers: as(demo.cookie) })).json().role, 'viewer');
    assert.equal((await app.inject({ url: '/v1/host', headers: as(demo.cookie) })).statusCode, 200);
    assert.equal((await app.inject({ url: '/v1/vpcs', headers: as(demo.cookie) })).statusCode, 200);
    const change = await app.inject({ method: 'POST', url: '/v1/vpcs', headers: as(demo.cookie), payload: { name: 'nope', cidr: '10.9.0.0/16' } });
    assert.equal(change.statusCode, 403);
    assert.match(change.json().error, /Read-only/);
    for (const url of ['/v1/users', '/v1/invites', '/v1/buckets/x/object?key=a.jpg', '/v1/parameters/item?name=/a&decrypt=1', '/v1/api-keys']) {
      assert.equal((await app.inject({ url, headers: as(demo.cookie) })).statusCode, 403, url);
    }
    assert.equal((await app.inject({ method: 'POST', url: '/v1/secrets/reveal', headers: as(demo.cookie), payload: { name: 'x' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/invites', headers: as(demo.cookie), payload: { username: 'evil', role: 'admin', days: 7 } })).statusCode, 403, 'no self-promotion');
    assert.notEqual((await app.inject({ method: 'POST', url: '/v1/account/password', headers: as(demo.cookie), payload: { current: 'wrong', next: 'x' } })).statusCode, 403, 'own account is allowed');
    assert.notEqual((await app.inject({ method: 'POST', url: '/v1/assistant/warm', headers: as(demo.cookie) })).statusCode, 403, 'asking the Assistant is allowed');

    // The admin sees both users; disabling ends demo's sessions at once and blocks sign-in.
    const users = (await app.inject({ url: '/v1/users', headers: as(owner.cookie) })).json();
    assert.deepEqual(users.map((u: { username: string; role: string; you: boolean }) => [u.username, u.role, u.you]), [['owner', 'admin', true], ['demo', 'viewer', false]]);
    assert.equal((await app.inject({ method: 'PUT', url: '/v1/users/demo', headers: as(owner.cookie), payload: { disabled: true } })).statusCode, 200);
    assert.equal((await app.inject({ url: '/v1/host', headers: as(demo.cookie) })).statusCode, 401, 'kicked out immediately');
    assert.equal((await signIn('demo', 'viewer-passphrase-42')).status, 403);
    await app.inject({ method: 'PUT', url: '/v1/users/demo', headers: as(owner.cookie), payload: { disabled: false } });
    const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'demo', password: 'viewer-passphrase-42' } });
    assert.equal(login.statusCode, 200, 'enabled again');

    // Safety rails: no locking yourself out, never zero admins.
    assert.equal((await app.inject({ method: 'PUT', url: '/v1/users/owner', headers: as(owner.cookie), payload: { role: 'viewer' } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'PUT', url: '/v1/users/owner', headers: as(owner.cookie), payload: { disabled: true } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'DELETE', url: '/v1/users/owner', headers: as(owner.cookie) })).statusCode, 400);

    // An expired link is refused; revoking works; deleting a user removes them.
    const inv2 = (await app.inject({ method: 'POST', url: '/v1/invites', headers: as(owner.cookie), payload: { username: 'late', role: 'admin', days: 1 } })).json();
    db.prepare('UPDATE invites SET expires_at = ? WHERE username = ?').run(Date.now() - 1, 'late');
    assert.equal((await app.inject({ method: 'POST', url: '/v1/auth/invite/accept', headers: csrf, payload: { token: inv2.token, password: 'another-passphrase-77' } })).statusCode, 404);
    const inv3 = (await app.inject({ method: 'POST', url: '/v1/invites', headers: as(owner.cookie), payload: { username: 'third', role: 'viewer', days: 7 } })).json();
    assert.equal((await app.inject({ method: 'DELETE', url: `/v1/invites/${inv3.id}`, headers: as(owner.cookie) })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/auth/invite/preview', headers: csrf, payload: { token: inv3.token } })).statusCode, 404, 'revoked');
    // Deleting a user takes their API keys with them (keys name their owner by username: no inheritance by a later "demo").
    db.prepare("INSERT INTO api_keys (id, label, secret_enc, scopes, owner, created_at) VALUES ('AKIAHCDEMO', 'demo key', 'x', '[]', 'demo', 0)").run();
    assert.equal((await app.inject({ method: 'DELETE', url: '/v1/users/demo', headers: as(owner.cookie) })).statusCode, 200);
    assert.equal((await app.inject({ url: '/v1/users', headers: as(owner.cookie) })).json().length, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE owner = 'demo'").get()!.n, 0);

    // An admin's open invites die with their admin rights (a disabled or demoted admin can't still mint admins).
    const inv4 = (await app.inject({ method: 'POST', url: '/v1/invites', headers: as(owner.cookie), payload: { username: 'second', role: 'admin', days: 7 } })).json();
    await app.inject({ method: 'POST', url: '/v1/auth/invite/accept', headers: csrf, payload: { token: inv4.token, password: 'another-admin-passphrase-9' } });
    const second = await signIn('second', 'another-admin-passphrase-9');
    const minted = (await app.inject({ method: 'POST', url: '/v1/invites', headers: as(second.cookie), payload: { username: 'mallory', role: 'admin', days: 7 } })).json();
    assert.equal((await app.inject({ method: 'PUT', url: '/v1/users/second', headers: as(owner.cookie), payload: { disabled: true } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/auth/invite/preview', headers: csrf, payload: { token: minted.token } })).statusCode, 404);

    const actions = (db.prepare("SELECT action FROM audit_log WHERE action IN ('InviteUser','AcceptInvite','DisableUser','EnableUser','RevokeInvite','DeleteUser')").all() as { action: string }[]).map((a) => a.action);
    for (const a of ['InviteUser', 'AcceptInvite', 'DisableUser', 'EnableUser', 'RevokeInvite', 'DeleteUser']) assert.ok(actions.includes(a), `audited: ${a}`);
  } finally { await app.close(); }
});
