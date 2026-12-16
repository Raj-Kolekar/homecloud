// Settings: profile, password, sessions, API keys, limits, notifications, theme and versions.
import { useRef, useState } from 'react';
import { BellRing, KeyRound, LogOut, Mail, Monitor, Palette, Pencil, ShieldCheck, SlidersHorizontal, Smartphone, Tablet, Terminal, Trash2 } from 'lucide-react';
import { API_SCOPES, checkPassword, consoleUrlProblem, DEVICE_KEEP_DAYS, deviceNameProblem, formatMem, isLoopbackUrl, type AccountDevice, type AccountView, type ApiKeyView, type HostView, type QuotaView } from '@homecloud/shared';
import { api } from '../api.ts';
import { Button, Card, IconTile, PageHeader, Segmented, Skeleton, StatusPill } from '../components/ui.tsx';
import { CopyButton } from '../components/copy.tsx';
import { Field, fieldCls, firstProblem } from '../components/forms.tsx';
import { useApp } from '../components/overlays.tsx';
import { usePoll } from '../poll.ts';
import { ago } from '../format.ts';

type Theme = 'dark' | 'light';

/** One settings section: title + description on the left, the controls in a card on the right (stacked on phones). */
function Section({ icon, title, sub, children }: { icon: React.ReactNode; title: string; sub?: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-3 md:grid-cols-[260px_minmax(0,1fr)] md:gap-8 py-5 border-b border-line last:border-b-0">
      <div className="flex items-start gap-3 md:block">
        <span className="md:mb-2 md:inline-block"><IconTile size={30}>{icon}</IconTile></span>
        <div>
          <h2 className="m-0 text-[14px] font-semibold">{title}</h2>
          {sub && <p className="m-0 mt-0.5 text-[12.5px] text-muted">{sub}</p>}
        </div>
      </div>
      <Card className="min-w-0">{children}</Card>
    </section>
  );
}

/** One row per browser. Signing in again on the same browser updates its row instead of adding one. */
function DevicesSection({ acc, reload }: { acc: AccountView; reload: () => void }) {
  const { toast, confirm } = useApp();
  const others = acc.devices.filter((d) => d.signedIn && !d.current).length;
  return (
    <Section icon={<Monitor size={15} />} title="Your devices" sub={`Each browser you use is one device. Sign out one you don't recognise. Devices you haven't used for ${DEVICE_KEEP_DAYS} days drop off the list.`}>
      <div className="grid gap-2">{acc.devices.map((d) => <DeviceRow key={d.id} d={d} reload={reload} />)}</div>
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 mt-3">
        {others === 0 && <span className="text-[12px] text-faint">Only this device is signed in.</span>}
        <Button disabled={others === 0} onClick={() => confirm({
          title: 'Sign out everywhere else?', confirmLabel: 'Sign out others',
          body: `The other ${others} signed-in device${others === 1 ? '' : 's'} will need your password and 2FA code again. This device stays signed in.`,
          onConfirm: async () => { const r = await api<{ signedOut: number }>('/v1/account/sessions/sign-out-others', { method: 'POST' }); toast(`Signed out ${r.signedOut} other device(s)`); reload(); },
        })}><LogOut size={14} />Sign out everywhere else</Button>
      </div>
    </Section>
  );
}

function DeviceRow({ d, reload }: { d: AccountDevice; reload: () => void }) {
  const { toast, confirm } = useApp();
  const [name, setName] = useState<string | null>(null); // not null = renaming
  const [busy, setBusy] = useState(false);
  const problem = name === null ? null : deviceNameProblem(name.trim());
  const title = d.name ?? d.label;
  async function run(call: () => Promise<unknown>, done: string) {
    setBusy(true);
    try { await call(); toast(done); setName(null); reload(); } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  }
  const save = () => void run(() => api(`/v1/account/devices/${d.id}`, { method: 'PUT', body: { name: name!.trim() } }), name!.trim() ? `Renamed to ${name!.trim()}` : 'Name removed');
  const Icon = /phone/i.test(d.label) ? Smartphone : /tablet|iPad/i.test(d.label) ? Tablet : Monitor;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface2 px-3 py-2">
      <Icon size={16} className={d.signedIn ? 'text-muted' : 'text-faint'} />
      {name !== null ? (
        <form className="flex-1 min-w-[200px] flex flex-wrap items-start gap-2" onSubmit={(e) => { e.preventDefault(); if (!problem && !busy) save(); }}>
          <div className="flex-1 min-w-[160px]">
            <input autoFocus aria-label="Device name" aria-invalid={!!problem} className={fieldCls(problem)} value={name} placeholder={d.label} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') setName(null); }} />
            {problem && <div className="text-[12px] text-red mt-1">{problem}</div>}
          </div>
          <Button small type="submit" variant="primary" disabled={busy || !!problem}>Save</Button>
          <Button small type="button" onClick={() => setName(null)}>Cancel</Button>
        </form>
      ) : (
        <>
          <div className="flex-1 min-w-[180px]">
            <div className="text-[12.5px] font-medium flex flex-wrap items-center gap-2">
              <span className="break-words min-w-0">{title}</span>
              {d.current ? <StatusPill tone="green">this device</StatusPill> : d.signedIn ? <StatusPill tone="green">signed in</StatusPill> : <StatusPill tone="muted">signed out</StatusPill>}
            </div>
            <div className="text-[11.5px] text-faint">
              {d.name && <>{d.label} · </>}{d.signedIn && d.signedInAt !== null && <>signed in {ago(d.signedInAt)} · </>}last active {ago(d.lastSeen)}
              {!d.known && ' · its name shows after the next sign-in'}
            </div>
          </div>
          {d.known && <Button small aria-label={`Rename ${title}`} onClick={() => setName(d.name ?? '')}><Pencil size={13} />Rename</Button>}
          {!d.current && d.signedIn && <Button small disabled={busy} onClick={() => void run(() => api(`/v1/account/devices/${d.id}/sign-out`, { method: 'POST' }), `Signed out ${title}`)}><LogOut size={13} />Sign out</Button>}
          {!d.current && !d.signedIn && <Button small aria-label={`Remove ${title}`} onClick={() => confirm({
            title: `Remove ${title} from the list?`, confirmLabel: 'Remove',
            body: 'It is already signed out. If it signs in again, it shows up as a new device.',
            onConfirm: () => run(() => api(`/v1/account/devices/${d.id}`, { method: 'DELETE' }), `Removed ${title}`),
          })}><Trash2 size={13} />Remove</Button>}
        </>
      )}
    </div>
  );
}

export function SettingsPage({ theme, setTheme, go }: { theme: Theme; setTheme: (t: Theme) => void; go: (k: string) => void }) {
  const { toast, confirm } = useApp();
  const [acc, setAcc] = useState<AccountView | null>(null);
  const [q, setQ] = useState<QuotaView | null>(null);
  const [host, setHost] = useState<HostView | null>(null);
  const reload = usePoll(async (alive) => {
    const [a, quota, h] = await Promise.all([api<AccountView>('/v1/account'), api<QuotaView>('/v1/quota').catch(() => null), api<HostView>('/v1/host').catch(() => null)]);
    if (alive()) { setAcc(a); setQ(quota); setHost(h); }
  }, 30_000, []);

  return (
    <>
      <PageHeader title="Settings" sub="Your account and how HomeCloud behaves. AWS: IAM user + account settings" />
      {!acc ? <Skeleton className="h-48" /> : (
        <div className="max-w-[980px]">
          <Section icon={<ShieldCheck size={15} />} title="Profile" sub="Who is signed in.">
            <div className="text-[12.5px]">
              <Row k="Username" v={<span className="font-mono">{acc.username}</span>} />
              <Row k="Two-factor sign-in" v={acc.totpEnrolled ? <StatusPill tone="green">on</StatusPill> : <StatusPill tone="amber">not set up</StatusPill>} />
              <Row k="Account created" v={new Date(acc.createdAt).toLocaleDateString()} />
              <Row k="Signed out after" v={`${acc.idleMinutes} minutes without activity`} />
            </div>
            <div className="text-[11.5px] text-faint mt-3">Lost your phone? Reset 2FA on the laptop: <span className="font-mono">docker exec -it hc-api node src/cli.ts reset-totp --username {acc.username}</span></div>
          </Section>

          <ChangePassword username={acc.username} onDone={reload} />

          <DevicesSection acc={acc} reload={reload} />

          <Section icon={<SlidersHorizontal size={15} />} title="Workload limits" sub="The most RAM and CPU your instances and services may use together.">
            {q ? (
              <div className="text-[12.5px]">
                <Row k="Memory" v={<span className="font-mono">{formatMem(q.used.memBytes)} used of {formatMem(q.limit.memBytes)}</span>} />
                <Row k="CPU" v={<span className="font-mono">{Number(q.used.cpus.toFixed(2))} of {q.limit.cpus} CPU ({q.threads} threads)</span>} />
              </div>
            ) : <div className="text-muted text-[12.5px]">Not available right now.</div>}
            <div className="flex justify-end mt-3"><Button onClick={() => go('hardware')}>Change on the Hardware page</Button></div>
          </Section>

          <Alerts />
          <AlertEmail />

          <Section icon={<Palette size={15} />} title="Appearance" sub="Saved in this browser.">
            <Segmented value={theme} onChange={setTheme} options={[{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }]} />
          </Section>

          <Section icon={<Monitor size={15} />} title="About" sub="Versions, useful when something looks wrong.">
            <div className="text-[12.5px]">
              <Row k="HomeCloud" v={<span className="font-mono">v1.0</span>} />
              <Row k="Docker" v={<span className="font-mono">{host?.wsl.dockerVersion ?? '—'}</span>} />
              <Row k="Linux (WSL2) kernel" v={<span className="font-mono">{host?.wsl.kernel ?? '—'}</span>} />
              <Row k="hc-agent" v={<span className="font-mono">{host?.snapshot?.agentVersion ?? 'not reporting'}</span>} />
            </div>
          </Section>

          <ApiKeys />

          <Section icon={<KeyRound size={15} />} title="More settings" sub="These live on their own pages.">
            <div className="text-[12.5px]">
              {([
                ['Users, roles and invite links', 'users', 'Users & access'],
                ['AWS connection, stacks and budget', 'aws', 'AWS stacks · Costs & budgets'],
                ['Backup schedule, passphrase and log archive', 'backups', 'Backups'],
                ['Updates from GitHub', 'updates', 'Updates'],
              ] as const).map(([what, key, page]) => <Row key={what} k={what} v={<button type="button" className="text-accent" onClick={() => go(key)}>{page}</button>} />)}
            </div>
          </Section>
        </div>
      )}
    </>
  );
}

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[minmax(120px,200px)_minmax(0,1fr)] gap-3 py-2 border-b border-line last:border-b-0 first:pt-0 last:pb-0">
      <span className="text-muted">{k}</span><span className="min-w-0 break-words">{v}</span>
    </div>
  );
}

function ChangePassword({ username, onDone }: { username: string; onDone: () => void }) {
  const { toast } = useApp();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [serverErr, setServerErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const nextCheck = checkPassword(next, { username, current });
  const repeatErr = repeat && repeat !== next ? "Doesn't match the new password." : null;
  const currentErr = serverErr?.startsWith('Current password:') ? serverErr.replace('Current password: ', '') : null;
  const problem = firstProblem([
    ['Current password', !current ? 'Enter your current password.' : currentErr],
    ['New password', nextCheck.error],
    ['Repeat', !repeat ? 'Type the new password again.' : repeatErr],
  ]);
  async function submit() {
    setBusy(true);
    setServerErr(null);
    try {
      const r = await api<{ signedOut: number }>('/v1/account/password', { method: 'POST', body: { current, next } });
      toast(r.signedOut ? `Password changed. Signed out ${r.signedOut} other device(s).` : 'Password changed.');
      setCurrent(''); setNext(''); setRepeat('');
      onDone();
    } catch (e) {
      const msg = (e as Error).message;
      setServerErr(msg);
      if (!msg.startsWith('Current password:')) toast(msg, 'error');
    } finally { setBusy(false); }
  }
  return (
    <Section icon={<KeyRound size={15} />} title="Change password" sub="Signs out your other devices, in case someone knew the old one.">
      <form className="grid gap-3 max-w-[460px]" onSubmit={(e) => { e.preventDefault(); if (!problem && !busy) void submit(); }}>
        <Field label="Current password" error={currentErr}>
          <input type="password" autoComplete="current-password" value={current} onChange={(e) => { setCurrent(e.target.value); setServerErr(null); }} aria-invalid={!!currentErr} className={fieldCls(currentErr)} />
        </Field>
        <Field label="New password" hint="12+ characters. A short sentence is easy to remember and hard to guess." error={next ? nextCheck.error : null}>
          <input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} aria-invalid={!!(next && nextCheck.error)} className={fieldCls(next ? nextCheck.error : null)} />
        </Field>
        <Field label="Repeat new password" error={repeatErr}>
          <input type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} aria-invalid={!!repeatErr} className={fieldCls(repeatErr)} />
        </Field>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {problem && <span role="status" className="mr-auto text-[12px] text-red">{problem}</span>}
          <Button type="submit" variant="primary" disabled={busy || !!problem}>{busy ? 'Saving…' : 'Change password'}</Button>
        </div>
      </form>
    </Section>
  );
}

/** Phone push for alarms (ntfy over Tailscale) + the Console address used in push and share links. */
function Alerts() {
  const { toast } = useApp();
  const [n, setN] = useState<{ topic: string; consoleUrl: string | null; enabled: boolean } | null>(null);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const reload = usePoll(async (alive) => {
    const x = await api<{ topic: string; consoleUrl: string | null; enabled: boolean }>('/v1/notifications');
    if (alive()) { setN(x); setUrl((u) => u || x.consoleUrl || (isLoopbackUrl(window.location.origin) ? '' : window.location.origin)); }
  }, 60_000, []);
  const host = window.location.hostname;
  const onTailnet = host !== '127.0.0.1' && host !== 'localhost';
  const subscribe = n ? `https://${onTailnet ? host : '<your laptop>.ts.net'}:10443/${n.topic}` : '';
  const urlErr = consoleUrlProblem(url);
  return (
    <Section icon={<BellRing size={15} />} title="Alerts" sub="Where alarms are pushed (the ntfy app on your phone), and the address links in pushes open.">
      {!n ? <Skeleton className="h-24" /> : (
        <div className="grid gap-4">
          <div className="text-[12.5px]">
            <Row k="Phone push" v={n.enabled ? <StatusPill tone="green">available</StatusPill> : <StatusPill tone="muted">not on this host</StatusPill>} />
            <Row k="Your topic (keep it private)" v={<span className="font-mono break-all">{n.topic}</span>} />
            <Row k="Subscribe in the ntfy app" v={<span className="font-mono break-all">{subscribe}</span>} />
            <Row k="Kept" v="metrics 30 days · logs 7 days" />
          </div>
          <ol className="m-0 pl-5 text-[12.5px] text-muted grid gap-1">
            <li>Install <b>ntfy</b> on your phone (Play Store / F-Droid / App Store).</li>
            <li>Once, on Windows: <span className="font-mono">tailscale serve --bg --https=10443 http://127.0.0.1:2586</span></li>
            <li>In the app: Subscribe → "Use another server" → paste the address above.</li>
          </ol>
          {!n.consoleUrl && <div className="text-[12.5px] text-amber">No Console address saved yet, so tapping a push can't open the Console. Enter your Tailscale address below and press Save.</div>}
          <form className="flex flex-wrap items-end gap-2" onSubmit={async (e) => {
            e.preventDefault(); if (urlErr) return; setBusy(true);
            try { await api('/v1/notifications', { method: 'POST', body: { consoleUrl: url.replace(/\/$/, '') } }); toast('Saved'); reload(); }
            catch (er) { toast((er as Error).message, 'error'); } finally { setBusy(false); }
          }}>
            <div className="flex-1 min-w-[240px]">
              <Field label="Console address in push and share links" hint="Your Tailscale address, https://<laptop>.<tailnet>.ts.net. Open this page on your phone and it fills in by itself." error={url ? urlErr : null}>
                <input value={url} onChange={(e) => setUrl(e.target.value.trim())} aria-invalid={!!urlErr} className={fieldCls(url ? urlErr : null, 'font-mono')} />
              </Field>
            </div>
            <Button type="submit" disabled={busy || !!urlErr}>Save</Button>
            <Button variant="primary" disabled={busy || !n.enabled} onClick={async () => {
              setBusy(true);
              try { const r = await api<{ link: boolean }>('/v1/notifications/test', { method: 'POST' }); toast(r.link ? 'Test push sent: check your phone' : 'Test push sent, but tapping it won\'t open the Console: save the Console address first'); } catch (er) { toast((er as Error).message, 'error'); } finally { setBusy(false); }
            }}>Send test push</Button>
          </form>
        </div>
      )}
    </Section>
  );
}

/** ADR-0012: alarms by email through Amazon SES, with the homecloud AWS key. */
function AlertEmail() {
  const { toast } = useApp();
  const [cfg, setCfg] = useState<{ enabled: boolean; from: string; to: string; available: boolean } | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const filled = useRef(false);
  usePoll(async (alive) => {
    const x = await api<{ enabled: boolean; from: string; to: string; available: boolean }>('/v1/notifications/email');
    if (!alive()) return;
    setCfg(x);
    // Fill the fields once; later refreshes never overwrite what you're typing (Console rule).
    if (!filled.current) { filled.current = true; setFrom(x.from); setTo(x.to); }
  }, 60_000, []);
  const bad = (v: string) => (v && !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(v) ? 'An email address like you@example.com.' : null);
  const save = async (enabled: boolean) => {
    setBusy(true);
    try { setCfg(await api('/v1/notifications/email', { method: 'PUT', body: { enabled, from, to } })); toast(enabled ? 'Alarm email on' : 'Alarm email off'); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  };
  return (
    <Section icon={<Mail size={15} />} title="Alarm email + health reports" sub="Alarms and the 12-hourly health report (00:00 and 12:00) email you through Amazon SES (about $0.10 per 1 000 emails). Alarms: at most 20 an hour.">
      {!cfg ? <Skeleton className="h-24" /> : !cfg.available ? <div className="text-[12.5px] text-muted">Needs the AWS connection (Hybrid AWS → AWS stacks) on this host.</div> : (
        <div className="grid gap-3">
          <ol className="m-0 pl-5 text-[12.5px] text-muted grid gap-1">
            <li>AWS console → Amazon SES (region ap-south-1) → Identities → <b>Create identity</b> → Email address. Do it for the From address and for your own address, and click the link SES emails you.</li>
            <li>Update <b>hc-guardrails</b> once in the AWS console (CloudFormation → Update → upload <code>aws/cfn/hc-guardrails.yaml</code>, SesIdentity = your address), so the homecloud key may send email. HomeCloud can't change that stack itself.</li>
            <li>While SES is in its sandbox it only sends to verified addresses, which is exactly what alarms and health reports need. Step by step: docs/runbooks/health-sweep.md.</li>
          </ol>
          <div className="grid sm:grid-cols-2 gap-3">
            <Field label="From (verified in SES)" error={bad(from)}><input className={fieldCls(bad(from))} value={from} placeholder="alerts@example.com" onChange={(e) => setFrom(e.target.value.trim())} /></Field>
            <Field label="To (you)" error={bad(to)}><input className={fieldCls(bad(to))} value={to} placeholder="you@example.com" onChange={(e) => setTo(e.target.value.trim())} /></Field>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={cfg.enabled ? 'green' : 'muted'}>{cfg.enabled ? 'on' : 'off'}</StatusPill>
            {cfg.enabled
              ? <Button disabled={busy} onClick={() => save(false)}>Turn off</Button>
              : <Button variant="primary" disabled={busy || !from || !to || !!bad(from) || !!bad(to)} onClick={() => save(true)}>Turn on</Button>}
            {cfg.enabled && (from !== cfg.from || to !== cfg.to) && <Button disabled={busy || !!bad(from) || !!bad(to)} onClick={() => save(true)}>Save addresses</Button>}
            <Button disabled={busy || !cfg.enabled} onClick={async () => {
              setBusy(true);
              try { await api('/v1/notifications/email/test', { method: 'POST' }); toast(`Test email sent to ${cfg.to}`); } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
            }}>Send test email</Button>
          </div>
        </div>
      )}
    </Section>
  );
}

const SCOPE_HELP: Record<string, string> = {
  stacks: 'hc stack deploy / delete, and read-only lists',
  ssm: 'Parameter Store (aws ssm / hc ssm), read and write',
  secretsmanager: 'Secrets Manager (aws secretsmanager / hc secret), read and write',
  read: 'read-only: lists, parameters and secret values',
};

/** IAM-lite: access keys for the hc CLI and the aws CLI (signed with AWS Signature V4). */
function ApiKeys() {
  const { toast, confirm } = useApp();
  const [rows, setRows] = useState<ApiKeyView[] | null>(null);
  const [label, setLabel] = useState('laptop cli');
  const [scopes, setScopes] = useState<string[]>(['stacks', 'read']);
  const [made, setMade] = useState<{ id: string; secret: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = usePoll(async (alive) => { const x = await api<ApiKeyView[]>('/v1/api-keys'); if (alive()) setRows(x); }, 60_000, []);
  const labelErr = !label.trim() ? 'Give it a name, e.g. laptop cli.' : label.length > 40 ? 'Up to 40 characters.' : null;
  const problem = firstProblem([['Name', labelErr], ['Scopes', scopes.length === 0 ? 'Pick at least one.' : null]]);
  const endpoint = window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost' ? 'http://127.0.0.1:3001' : `${window.location.origin}/api`;
  // Its own profile: the "homecloud" one holds a bucket key, and no profile at all means real AWS.
  const awsSetup = (k: { id: string; secret: string }) => [
    `aws configure set aws_access_key_id ${k.id} --profile homecloud-api`,
    `aws configure set aws_secret_access_key ${k.secret} --profile homecloud-api`,
    'aws configure set region home-1 --profile homecloud-api',
    `aws configure set endpoint_url ${endpoint.replace(/\/api$/, '')}/aws --profile homecloud-api`,
  ].join('\n');
  return (
    <Section icon={<Terminal size={15} />} title="API keys" sub="For the hc command line and the aws CLI. The secret is shown once; HomeCloud keeps it encrypted with KMS. AWS: IAM access keys">
      <div className="grid gap-4">
        {made && (
          <div className="border border-amber rounded-lg p-3 grid gap-2 text-[12.5px]">
            <div className="font-medium">Copy the secret now: it is not shown again.</div>
            <div className="grid gap-1 font-mono break-all">
              <div>Key id: <span className="select-all">{made.id}</span></div>
              <div>Secret: <span className="select-all">{made.secret}</span></div>
            </div>
            <div className="text-muted">First time with <span className="font-mono">hc</span>? It's part of the HomeCloud folder. Open a terminal in that folder and run <span className="font-mono">npm install -g ./apps/hc-cli</span> once; then <span className="font-mono">hc</span> works in every new terminal.</div>
            <div className="text-muted">Then, in a terminal:</div>
            <pre className="font-mono text-[12px] bg-surface2 border border-line rounded-md p-2 whitespace-pre-wrap break-all m-0">{`hc configure --endpoint ${endpoint} --key-id ${made.id} --secret ${made.secret}`}</pre>
            <details className="text-muted"><summary className="cursor-pointer">For <span className="font-mono">aws ssm</span> and <span className="font-mono">aws secretsmanager</span></summary>
              <pre className="mt-2 font-mono text-[12px] bg-surface2 border border-line rounded-md p-2 whitespace-pre-wrap break-all m-0">{awsSetup(made)}</pre>
              <div className="mt-2"><CopyButton small text={awsSetup(made)} label="Copy aws commands" what="commands" /></div>
            </details>
            <div className="flex gap-2"><CopyButton small text={`hc configure --endpoint ${endpoint} --key-id ${made.id} --secret ${made.secret}`} label="Copy command" what="command" /><Button small variant="ghost" onClick={() => setMade(null)}>I saved it</Button></div>
          </div>
        )}
        {!rows ? <Skeleton className="h-16" /> : rows.length === 0 ? <div className="text-faint text-[12.5px]">No keys yet.</div> : (
          <div className="grid gap-2">{rows.map((k) => (
            <div key={k.id} className="flex items-center gap-3 flex-wrap border border-line rounded-lg px-3 py-2 text-[12.5px]">
              <div className="min-w-0"><div className="font-medium">{k.label}</div><div className="font-mono text-faint text-[11.5px]">{k.id}</div></div>
              <div className="flex gap-1 flex-wrap">{k.scopes.map((x) => <StatusPill key={x} tone="blue">{x}</StatusPill>)}</div>
              <span className="text-faint">{k.lastUsedAt ? `used ${ago(k.lastUsedAt)}` : 'never used'}</span>
              <Button small variant="ghost" className="ml-auto" aria-label={`Delete key ${k.label}`} onClick={() => confirm({ title: `Delete key ${k.label}?`, danger: true, confirmLabel: 'Delete key', body: 'Anything using it (a CLI, a script) is refused from now on.',
                onConfirm: async () => { await api(`/v1/api-keys/${k.id}`, { method: 'DELETE' }); toast('Key deleted'); reload(); } })}><Trash2 size={13} /></Button>
            </div>
          ))}</div>
        )}
        <div className="grid gap-3 border-t border-line pt-3">
          <Field label="New key name" error={labelErr}><input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={40} className={fieldCls(labelErr)} /></Field>
          <div>
            <div className="text-[12.5px] font-medium mb-1">Scopes</div>
            <div className="grid gap-1.5">{API_SCOPES.map((x) => (
              <label key={x} className="flex items-start gap-2 text-[12.5px]">
                <input type="checkbox" className="mt-0.5" checked={scopes.includes(x)} onChange={(e) => setScopes(e.target.checked ? [...scopes, x] : scopes.filter((y) => y !== x))} />
                <span><span className="font-mono">{x}</span> <span className="text-faint">· {SCOPE_HELP[x]}</span></span>
              </label>
            ))}</div>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {problem && <span className="text-[12px] text-red">{problem}</span>}
            <Button variant="primary" className="ml-auto" disabled={busy || !!problem} onClick={async () => {
              setBusy(true);
              try { const k = await api<{ id: string; secret: string }>('/v1/api-keys', { method: 'POST', body: { label: label.trim(), scopes } }); setMade(k); reload(); }
              catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
            }}><KeyRound size={13} />Create key</Button>
          </div>
          <div className="text-[11.5px] text-faint">With the aws CLI, save the key under its own name and use that name every time: <span className="font-mono">aws ssm get-parameter --name /demo/greeting --profile homecloud-api</span>. Without <span className="font-mono">--profile</span>, aws talks to your real AWS account or finds no key. A bucket's access key is a different key, only for <span className="font-mono">aws s3</span>.</div>
        </div>
      </div>
    </Section>
  );
}
