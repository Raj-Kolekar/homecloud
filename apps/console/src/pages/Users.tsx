// Users & access (Phase 10, ADR-0011). AWS: IAM users with AdministratorAccess / ReadOnlyAccess. The admin invites
// people with a one-time link and a role, and can change the role, disable (signs them out at once), sign them out
// everywhere, or delete them. Nobody can sign themselves up.
import { useState } from 'react';
import { Copy, LogOut, MailPlus, ShieldCheck, Trash2, UserCheck, UserX } from 'lucide-react';
import { INVITE_DAYS, ROLES, usernameProblem, type InviteCreated, type InviteView, type Role, type UserView } from '@homecloud/shared';
import { api } from '../api.ts';
import { usePoll } from '../poll.ts';
import { useApp } from '../components/overlays.tsx';
import { Field, FormFooter, SlideOver, fieldCls } from '../components/forms.tsx';
import { Button, Card, PageHeader, Segmented, Skeleton, StatusPill } from '../components/ui.tsx';

const ago = (t: number | null) => {
  if (!t) return 'never';
  const m = Math.round((Date.now() - t) / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
const until = (t: number) => { const h = Math.max(1, Math.round((t - Date.now()) / 3_600_000)); return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`; };

export function UsersPage() {
  const { toast, confirm } = useApp();
  const [users, setUsers] = useState<UserView[] | null>(null);
  const [invites, setInvites] = useState<InviteView[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  const reload = usePoll(async (alive) => {
    try {
      const [u, i] = await Promise.all([api<UserView[]>('/v1/users'), api<InviteView[]>('/v1/invites')]);
      if (alive()) { setUsers(u); setInvites(i); setErr(null); }
    } catch (e) { if (alive()) setErr((e as Error).message); }
  }, 15_000, []);

  const update = async (u: UserView, body: { role?: Role; disabled?: boolean }, ok: string) => {
    try { await api(`/v1/users/${u.username}`, { method: 'PUT', body }); toast(ok); reload(); } catch (e) { toast((e as Error).message, 'error'); }
  };

  return (
    <div className="grid gap-4">
      <PageHeader title="Users & access" sub="Who can sign in to this HomeCloud, and what they may do. People join only through an invite link you make; every change here is in the audit log. AWS: IAM users"
        actions={!err && <Button variant="primary" onClick={() => setInviting(true)}><MailPlus size={14} />Invite user</Button>} />
      {err ? <Card className="text-muted">{err}</Card> : !users ? <Skeleton className="h-40" /> : (
        <>
          <Card className="!p-0 overflow-x-auto">
            <table className="w-full text-[13px] min-w-[720px]">
              <thead className="text-[11.5px] text-faint text-left"><tr className="border-b border-line">
                <th className="px-4 py-2.5 font-medium">User</th><th className="px-3 font-medium">Role</th><th className="px-3 font-medium">Sign-in</th>
                <th className="px-3 font-medium">Last active</th><th className="px-3 font-medium">Status</th><th className="px-4 font-medium text-right">Actions</th>
              </tr></thead>
              <tbody>{users.map((u) => (
                <tr key={u.username} className="border-b border-line last:border-0">
                  <td className="px-4 py-3"><div className="font-medium">{u.username}{u.you && <span className="text-faint font-normal"> (you)</span>}</div>
                    <div className="text-[11.5px] text-faint">{u.invitedBy ? `invited by ${u.invitedBy}` : 'created on the laptop'} · {new Date(u.createdAt).toLocaleDateString()}</div></td>
                  <td className="px-3">{u.you ? <StatusPill tone={u.role === 'admin' ? 'blue' : 'muted'}>{ROLES[u.role].label}</StatusPill> : (
                    <Segmented value={u.role} onChange={(r: Role) => update(u, { role: r }, `${u.username} is now ${ROLES[r].label}`)}
                      options={(['admin', 'viewer'] as Role[]).map((r) => ({ value: r, label: ROLES[r].label }))} />
                  )}</td>
                  <td className="px-3 text-[12px]">{u.totpEnrolled ? <span className="inline-flex items-center gap-1 text-green"><ShieldCheck size={13} />password + app</span> : <span className="text-amber">authenticator not set up yet</span>}</td>
                  <td className="px-3 text-[12px] text-muted">{ago(u.lastSeen)}{u.sessions > 0 && ` · ${u.sessions} device${u.sessions === 1 ? '' : 's'}`}</td>
                  <td className="px-3">{u.disabled ? <StatusPill tone="red">disabled</StatusPill> : <StatusPill tone="green">active</StatusPill>}</td>
                  <td className="px-4"><div className="flex justify-end gap-1.5">{!u.you && <>
                    <Button small disabled={u.sessions === 0} title="End every session now" aria-label={`Sign out ${u.username}`} onClick={async () => {
                      try { const r = await api<{ signedOut: number }>(`/v1/users/${u.username}/sign-out`, { method: 'POST' }); toast(`Signed ${u.username} out of ${r.signedOut} device(s)`); reload(); } catch (e) { toast((e as Error).message, 'error'); }
                    }}><LogOut size={13} />Sign out</Button>
                    {u.disabled
                      ? <Button small aria-label={`Enable ${u.username}`} onClick={() => update(u, { disabled: false }, `${u.username} can sign in again`)}><UserCheck size={13} />Enable</Button>
                      : <Button small variant="danger" aria-label={`Disable ${u.username}`} onClick={() => confirm({ title: `Disable ${u.username}?`, danger: true, confirmLabel: 'Disable',
                        body: 'They are signed out everywhere right now and can\'t sign in until you enable them again. Their API keys stop working too.',
                        onConfirm: () => update(u, { disabled: true }, `${u.username} is disabled and signed out`) })}><UserX size={13} />Disable</Button>}
                    <Button small variant="ghost" aria-label={`Delete ${u.username}`} onClick={() => confirm({ title: `Delete ${u.username}?`, danger: true, confirmLabel: 'Delete user', typeToConfirm: u.username,
                      body: 'The user and their sessions are removed for good. What they made (instances, buckets…) stays; the audit log keeps their actions.',
                      onConfirm: async () => { await api(`/v1/users/${u.username}`, { method: 'DELETE' }); toast(`Deleted ${u.username}`); reload(); } })}><Trash2 size={13} /></Button>
                  </>}</div></td>
                </tr>
              ))}</tbody>
            </table>
          </Card>
          <Card>
            <div className="font-semibold mb-1">Open invites</div>
            {invites.length === 0 ? <div className="text-[12.5px] text-faint">None. An invite link works once and stops working when it expires.</div> : (
              <div className="grid gap-1.5">{invites.map((i) => (
                <div key={i.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2">
                  <div className="flex-1 min-w-[180px]"><div className="text-[13px] font-medium">{i.username} <StatusPill tone="muted">{ROLES[i.role].label}</StatusPill></div>
                    <div className="text-[11.5px] text-faint">by {i.createdBy} · expires in {until(i.expiresAt)}</div></div>
                  <Button small variant="ghost" aria-label={`Revoke the invite for ${i.username}`} onClick={async () => {
                    try { await api(`/v1/invites/${i.id}`, { method: 'DELETE' }); toast(`Revoked the invite for ${i.username}`); reload(); } catch (e) { toast((e as Error).message, 'error'); }
                  }}>Revoke</Button>
                </div>
              ))}</div>
            )}
          </Card>
          <Card className="text-[12.5px] text-muted grid gap-1">
            {(['admin', 'viewer'] as Role[]).map((r) => <div key={r}><b className="text-fg">{ROLES[r].label}</b> ({ROLES[r].aws}): {ROLES[r].summary}</div>)}
          </Card>
        </>
      )}
      {inviting && <InviteForm onClose={() => setInviting(false)} onDone={reload} />}
    </div>
  );
}

function InviteForm({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [username, setUsername] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [days, setDays] = useState<number>(3);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<InviteCreated | null>(null);
  const nameErr = username ? usernameProblem(username) : null;
  const problem = !username ? 'Pick a username.' : nameErr;
  const link = made ? `${window.location.origin}/#/join/${made.token}` : '';

  async function submit() {
    setBusy(true);
    try { setMade(await api<InviteCreated>('/v1/invites', { method: 'POST', body: { username, role, days } })); onDone(); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  }
  return (
    <SlideOver title="Invite user" sub="They open the link, pick a password, then set up an authenticator app at first sign-in." onClose={onClose}
      summary={made ? undefined : [{ label: 'Username', value: username || '—' }, { label: 'Role', value: ROLES[role].label }, { label: 'Link works for', value: `${days} day${days === 1 ? '' : 's'}, once` }]}
      footer={made ? <Button variant="primary" onClick={onClose}>Done</Button> : <FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={submit}>{busy ? 'Creating…' : 'Create invite link'}</Button></FormFooter>}>
      {made ? (
        <div className="grid gap-3">
          <div className="text-[13px]">Send this link to <b>{made.username}</b> over a private channel. It's shown <b>only now</b>, works once, and expires in {until(made.expiresAt)}.</div>
          <div className="font-mono text-[12px] break-all bg-surface2 border border-line rounded-lg p-3" data-invite-link>{link}</div>
          <div><Button onClick={async () => { await navigator.clipboard.writeText(link).catch(() => {}); toast('Copied'); }}><Copy size={14} />Copy link</Button></div>
          <div className="text-[12px] text-faint">They also need to reach this Console: share the laptop with them in Tailscale (Machine → Share), or show it on your own phone.</div>
        </div>
      ) : (
        <div className="grid gap-4">
          <Field label="Username" error={nameErr} hint="Lowercase, 3–32 characters. They can't change it later.">
            <input className={fieldCls(nameErr)} value={username} autoFocus onChange={(e) => setUsername(e.target.value.trim().toLowerCase())} />
          </Field>
          <Field label="Role" group>
            <div className="grid gap-2">{(['viewer', 'admin'] as Role[]).map((r) => (
              <label key={r} className={`flex gap-2.5 items-start rounded-lg border px-3 py-2.5 cursor-pointer ${role === r ? 'border-accent bg-accent-bg' : 'border-line'}`}>
                <input type="radio" name="role" checked={role === r} onChange={() => setRole(r)} className="mt-1" />
                <span><span className="font-medium">{ROLES[r].label}</span> <span className="text-faint text-[11.5px]">AWS: {ROLES[r].aws}</span><span className="block text-[12px] text-muted">{ROLES[r].summary}</span></span>
              </label>
            ))}</div>
          </Field>
          <Field label="Link works for" group>
            <Segmented value={String(days)} onChange={(v) => setDays(Number(v))} options={INVITE_DAYS.map((d) => ({ value: String(d), label: d === 1 ? '1 day' : `${d} days` }))} />
          </Field>
        </div>
      )}
    </SlideOver>
  );
}
