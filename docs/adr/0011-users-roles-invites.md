# ADR-0011: Users, roles and invite links (IAM-lite)

- **Status:** Accepted · 2026-12-12
- **Phase:** 10 (owner request: "a demo user who can look but not act, and an admin who can kick them")

## Context
Every user was a full admin, created only with `cli.ts create-admin`. The owner wants to show HomeCloud to an
interviewer on their own phone without handing over control, and to remove that access at once afterwards. Sign-in is
a local username + scrypt password + TOTP, behind Tailscale (only the owner's devices can reach the Console).

## Options considered
1. **Public sign-up page**: anyone who can reach the Console can make an account. Rejected: an admin must decide who gets in.
2. **OIDC / OAuth 2.0 with a third-party IdP** (Google, GitHub, Entra ID): delegated identity, MFA at the IdP. Needs an
   OAuth client registered with the IdP, a redirect URI, token validation (issuer, audience, signature from JWKS), and
   still needs our own roles. More moving parts than one laptop needs today; kept as the next step (below).
3. **Tailscale identity headers** (`tailscale serve` passes the signed-in user): passwordless SSO, but only for people
   on the tailnet and tied to how Tailscale is set up.
4. **Admin-issued invite links + roles** (chosen): IAM-like users inside HomeCloud.

## Decision
- Roles: **Admin** (everything; AWS AdministratorAccess) and **Read-only** (AWS ReadOnlyAccess without data reads):
  every page, status, metric, log and the audit trail, and the Assistant; **no changes**, and no secret values,
  decrypted SecureStrings, bucket file contents, share-link tokens, API keys or the user list.
- Enforced in the one place every request passes (the `onRequest` guard, on the route pattern, not the raw URL): a
  Read-only user gets `403` with a plain sentence on any change except their own account, sign-out, the Assistant and
  checks that change nothing (reachability, template validate/preview). API keys can't do more than their owner can
  now: a disabled owner's keys stop; a Read-only owner's keys are read-only.
- **Invites**: an admin makes a one-time link (`#/join/<token>`) for a username and role, valid 1, 3 or 7 days.
  The token (32 random bytes) is stored only as its SHA-256; it travels in a POST body, never in a request URL (logs).
  Accepting sets a password (same rules as everywhere) inside one transaction that marks the invite used, so a link
  works exactly once. The first sign-in then forces TOTP enrolment, like every account. Public join routes are rate-limited.
- **Kick**: Disable signs the user out of every session at once and blocks sign-in; Sign out ends sessions only;
  Delete removes the user (their resources and audit entries stay). Safety rails: you can't demote, disable or delete
  yourself, and the last enabled admin can't be removed.
- Schema: two **new** tables (`user_access`, `invites`), no `ALTER TABLE`. A user without a `user_access` row is an
  admin, so every existing account keeps working unchanged.
- Every action is audited: InviteUser, RevokeInvite, AcceptInvite, UpdateUserRole, DisableUser, EnableUser,
  SignOutUser, DeleteUser.

## Update 2026-12-16: as built
- Deleting a user also deletes their API keys and their open invites. Disabling or demoting an admin drops their open invites.
- A Read-only owner's API keys work for the read-only `/v1` lists only; the `/aws` door refuses them (it serves secret values).

## Update 2026-12-16 (later): Settings lists devices, not sessions
- Settings listed every session, including ended ones, so one laptop showed as six "devices". Sessions stay as they are
  (a new random token per sign-in, 30 min idle, 12 h at most), and a **device** was added on top: one row per browser and
  user, recognised by a long-lived random cookie `hc_device` (stored hashed). The cookie only says "same browser as last
  time"; it can't sign anyone in, and an unknown value is replaced, so nobody can choose one for someone else.
- Signing in again on a browser ends its previous session. Devices can be renamed, signed out or removed, and drop off
  after 30 unused days. Two new tables (`devices`, `session_devices`, migration 11), no ALTER, so the previous version
  still runs on the database after a rollback. Code: `apps/hc-api/src/auth/devices.ts`.

## Consequences
- The demo flow: Users & access → Invite user (Read-only, 1 day) → send the link → the interviewer joins, sets up an
  authenticator, looks around (a "Read-only access" banner explains greyed-out actions) → Disable when done.
- They still need network access: share the laptop in Tailscale (Machine → Share), or demo on your own phone.
- Next step if needed: OIDC sign-in (Authorization Code + PKCE) mapped onto these same roles, so the IdP proves *who*
  and HomeCloud still decides *what*. The invite would then bind an IdP subject instead of a password.
