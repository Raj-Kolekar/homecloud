// The page an invite link opens (#/join/<token>), signed out. The token is sent in a POST body, never in a request
// URL, so it doesn't end up in logs. After a password is set, the normal sign-in asks for an authenticator app.
import { useEffect, useState, type FormEvent } from 'react';
import { checkPassword, ROLES, type InvitePreview } from '@homecloud/shared';
import { api, ApiError } from '../api.ts';

export function JoinPage({ token, onDone }: { token: string; onDone: () => void }) {
  const [invite, setInvite] = useState<InvitePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [joined, setJoined] = useState(false);

  useEffect(() => {
    api<InvitePreview>('/v1/auth/invite/preview', { method: 'POST', body: { token }, quiet401: true })
      .then(setInvite).catch((e) => setError(e instanceof ApiError ? e.message : 'Cannot reach HomeCloud.'));
  }, [token]);

  const pw = invite ? checkPassword(password, { username: invite.username }) : { ok: false, error: null };
  const problem = !password ? 'Pick a password.' : !pw.ok ? pw.error : password !== again ? 'The two passwords are different.' : null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (problem) return;
    setBusy(true);
    setError(null);
    try { await api('/v1/auth/invite/accept', { method: 'POST', body: { token, password }, quiet401: true }); setJoined(true); setPassword(''); setAgain(''); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'Cannot reach HomeCloud.'); } finally { setBusy(false); }
  }

  return (
    <div className="hc-glow min-h-full grid place-items-center px-4 py-10">
      <form onSubmit={submit} className="hc-in w-full max-w-[400px] bg-surface border border-line rounded-2xl shadow-[var(--shadow)] p-7 flex flex-col gap-4">
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="size-11 rounded-xl grid place-items-center text-[16px] font-semibold text-white shadow-card" style={{ background: 'linear-gradient(135deg, #5b7cfa, #22c3ee)' }}>hc</div>
          <div className="text-[16px] font-semibold">{joined ? 'You\'re in' : 'Join HomeCloud'}</div>
          {invite && !joined && <div className="text-muted text-[12.5px]"><b className="text-fg">{invite.invitedBy}</b> invited you as <b className="text-fg">{invite.username}</b> ({ROLES[invite.role].label}). {ROLES[invite.role].summary}</div>}
        </div>
        {error && <div role="alert" className="text-[12.5px] text-red text-center">{error}</div>}
        {joined ? (
          <>
            <div className="text-[13px] text-muted text-center">Sign in as <b className="text-fg">{invite?.username}</b>. HomeCloud will then ask you to set up an authenticator app (Google Authenticator, 1Password…).</div>
            <button type="button" onClick={onDone} className="h-9 rounded-lg bg-primary text-on-primary font-semibold">Go to sign in</button>
          </>
        ) : invite && (
          <>
            <label className="grid gap-1"><span className="text-[12.5px] font-medium">Password</span>
              <input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} className="h-9 rounded-lg bg-surface2 border border-line2 px-3 outline-none focus:border-accent" /></label>
            <label className="grid gap-1"><span className="text-[12.5px] font-medium">Password again</span>
              <input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} className="h-9 rounded-lg bg-surface2 border border-line2 px-3 outline-none focus:border-accent" /></label>
            <div className="text-[12px] text-faint min-h-[18px]">{password ? (problem ?? 'Looks good.') : '12 or more characters. A few words work well.'}</div>
            <button type="submit" disabled={busy || !!problem} className="h-9 rounded-lg bg-primary text-on-primary font-semibold disabled:opacity-50">{busy ? 'Joining…' : 'Set password and join'}</button>
          </>
        )}
      </form>
    </div>
  );
}
