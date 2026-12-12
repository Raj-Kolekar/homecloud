// Sign in: password -> (first time) set up an authenticator app -> 6-digit code.
import { useEffect, useState, type FormEvent } from 'react';
import qrcode from 'qrcode-generator';
import { ShieldCheck } from 'lucide-react';
import { api, ApiError } from '../api.ts';

type Step = 'password' | 'enroll' | 'totp';

export function Login({ onDone, expired }: { onDone: () => void; expired?: boolean }) {
  const [step, setStep] = useState<Step>('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [setup, setSetup] = useState<{ secret: string; otpauth: string } | null>(null);

  useEffect(() => {
    if (step !== 'enroll') return;
    api<{ secret: string; otpauth: string }>('/v1/auth/totp/setup', { quiet401: true }).then(setSetup).catch((e) => setError((e as Error).message));
  }, [step]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (step === 'password') {
        const r = await api<{ next: 'totp' | 'enroll' }>('/v1/auth/login', { method: 'POST', body: { username, password }, quiet401: true });
        setPassword('');
        setStep(r.next);
      } else {
        await api('/v1/auth/totp', { method: 'POST', body: { code }, quiet401: true });
        onDone();
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Cannot reach hc-api.');
    } finally {
      setBusy(false);
    }
  }

  const qrSvg = (() => {
    if (!setup) return '';
    const q = qrcode(0, 'M');
    q.addData(setup.otpauth);
    q.make();
    return q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  })();

  return (
    <div className="hc-glow min-h-full grid place-items-center px-4 py-10">
      <form onSubmit={submit} className="hc-in w-full max-w-[380px] bg-surface border border-line rounded-2xl shadow-[var(--shadow)] p-7 flex flex-col gap-4">
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="size-11 rounded-xl grid place-items-center text-[16px] font-semibold text-white shadow-card" style={{ background: 'linear-gradient(135deg, #5b7cfa, #22c3ee)' }}>hc</div>
          <div>
            <div className="text-[16px] font-semibold">
              {expired && step === 'password' ? 'Your session expired' : step === 'password' ? 'Sign in to HomeCloud' : step === 'enroll' ? 'Set up your authenticator' : 'Enter your 6-digit code'}
            </div>
            <div className="text-muted text-[12.5px] mt-1">
              {expired && step === 'password' && 'Sessions end after 30 minutes without activity. Sign in again and you’ll land right back here.'}
              {!expired && step === 'password' && 'Reachable only from your Tailscale devices.'}
              {step === 'enroll' && 'Scan this with Google Authenticator, Microsoft Authenticator, 1Password or similar. You only do this once.'}
              {step === 'totp' && 'From the authenticator app on your phone.'}
            </div>
          </div>
        </div>

        {step === 'password' && (
          <>
            <Field label="Username"><input autoFocus autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} className={inputCls} /></Field>
            <Field label="Password"><input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} className={inputCls} /></Field>
          </>
        )}
        {step === 'enroll' && (
          <div className="flex flex-col items-center gap-2">
            {setup ? (
              <>
                <div className="w-[176px] h-[176px] bg-white rounded-lg p-1.5" dangerouslySetInnerHTML={{ __html: qrSvg }} />
                <div className="text-[11.5px] text-faint">Can’t scan? Enter this key:</div>
                <div className="font-mono text-[12px] bg-bg border border-line rounded px-2 py-1 break-all text-center select-all">{setup.secret.match(/.{1,4}/g)?.join(' ')}</div>
              </>
            ) : (
              <div className="hc-skel w-[176px] h-[176px]" />
            )}
          </div>
        )}
        {step !== 'password' && (
          <Field label="6-digit code">
            <input autoFocus inputMode="numeric" autoComplete="one-time-code" maxLength={7} value={code} onChange={(e) => setCode(e.target.value.replace(/[^\d ]/g, ''))} className={`${inputCls} font-mono tracking-[.3em] text-center text-[16px]`} />
          </Field>
        )}

        {error && <div role="alert" className="text-[12.5px] text-red bg-red-bg rounded-md px-3 py-2">{error}</div>}

        <button disabled={busy} className="h-9 rounded-lg bg-primary hover:bg-primary-hover text-on-primary font-semibold shadow-card disabled:opacity-50">
          {busy ? 'Checking…' : step === 'password' ? 'Continue' : 'Sign in'}
        </button>
        <div className="flex items-center justify-center gap-1.5 text-[11.5px] text-faint"><ShieldCheck size={13} />Password + authenticator code · audited</div>
      </form>
    </div>
  );
}

const inputCls = 'mt-1 w-full h-9 rounded-lg bg-surface2 border border-line2 px-3 text-fg focus:border-accent focus:ring-2 focus:ring-accent-bg outline-none';

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="block text-[12.5px] text-muted">{label}{children}</label>;
}
