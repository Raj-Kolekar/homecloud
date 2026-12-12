// Phase 10 users and roles (ADR-0011). Like IAM in one account: an admin invites people with a one-time link and a
// role; nobody can sign themselves up. Shared so the Console and hc-api say the same words.

export type Role = 'admin' | 'viewer';

export const ROLES: Record<Role, { label: string; aws: string; summary: string }> = {
  admin: { label: 'Admin', aws: 'AdministratorAccess', summary: 'Everything, including users, backups and real AWS.' },
  viewer: {
    label: 'Read-only', aws: 'ReadOnlyAccess (without data)',
    summary: 'Sees every page, status, metric, log and the audit trail; can ask the Assistant. Cannot change anything, and cannot read secret values, decrypted parameters or files in buckets.',
  },
};

/** Invite links stop working after this many days at most. */
export const INVITE_DAYS = [1, 3, 7] as const;

export interface UserView {
  username: string; role: Role; disabled: boolean; totpEnrolled: boolean; createdAt: number;
  invitedBy: string | null; lastSeen: number | null; sessions: number; you: boolean;
}
export interface InviteView { id: string; username: string; role: Role; createdBy: string; createdAt: number; expiresAt: number }
/** Returned once, when the invite is made: the link holds the token, which is never stored or shown again. */
export interface InviteCreated extends InviteView { token: string }
/** What the join page shows before the person picks a password. */
export interface InvitePreview { username: string; role: Role; expiresAt: number; invitedBy: string }

/** Same rule as `cli.ts create-admin`. */
export function usernameProblem(name: string): string | null {
  if (!name) return 'Pick a username.';
  if (!/^[a-z][a-z0-9._-]{2,31}$/.test(name)) return '3–32 characters: lowercase letters, digits, dot, dash or underscore, starting with a letter.';
  return null;
}
