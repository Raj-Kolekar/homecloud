// Pages (ADR-0006): AWS stacks (connection, on/off CloudFormation stacks, burst compute) and Costs & budgets.
// Rules from CLAUDE.md: poll only through usePoll, forms explain every problem, phones get cards, boxes are Panels.
import { useState } from 'react';
import { Cloud, DollarSign, KeyRound, Play, RefreshCw, Rocket, ShieldCheck, Square, Trash2 } from 'lucide-react';
import type { AwsEventView, AwsPreview, AwsStackView, AwsStatus, BurstView, CostsView } from '@homecloud/shared';
import { api } from '../api.ts';
import { Button, Card, IconTile, PageHeader, RegionBadge, Skeleton, StatusPill } from '../components/ui.tsx';
import { Field, FormFooter, SlideOver, fieldCls, firstProblem, inputCls } from '../components/forms.tsx';
import { useApp } from '../components/overlays.tsx';
import { Panel, PanelGrid, ResetLayout } from '../components/panel.tsx';
import { BusyIcon, useBusy } from '../components/copy.tsx';
import { usePoll } from '../poll.ts';
import { ago } from '../format.ts';
import { Select } from '../components/select.tsx';

type Go = (k: string) => void;
const usd = (n: number | null | undefined, digits = 2) => (n === null || n === undefined ? '—' : `$${n.toFixed(digits)}`);
const statusTone = (s: string | null) => (!s ? 'muted' : /_IN_PROGRESS$/.test(s) ? 'blue' : /FAILED|ROLLBACK_COMPLETE$/.test(s) && s !== 'UPDATE_ROLLBACK_COMPLETE' ? 'red' : 'green') as 'muted' | 'blue' | 'red' | 'green';
const KIND: Record<string, string> = { guardrails: 'yours, always on', 'always-on': 'always on', 'on-demand': 'on / off', lab: 'lab: try, then delete' };

function useAwsStatus(ms = 60_000) {
  const [s, setS] = useState<AwsStatus | null>(null);
  const reload = usePoll(async (alive) => { const x = await api<AwsStatus>('/v1/aws/status'); if (alive()) setS(x); }, ms, []);
  return { s, setS, reload };
}

function Connect({ s, onCheck }: { s: AwsStatus; onCheck: () => Promise<AwsStatus> }) {
  const { toast } = useApp();
  const { busy, run } = useBusy();
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const check = () => run(async () => {
    try {
      const x = await onCheck();
      setCheckedAt(Date.now());
      if (x.state === 'ok') toast(`Connected · ${x.message}`);
      else toast(`Still not connected: ${x.message}`, 'error');
    } catch (e) { toast(`Check failed: ${(e as Error).message}`, 'error'); }
  });
  const tone = s.state === 'ok' ? 'green' : s.state === 'off' ? 'muted' : 'red';
  return (
    <Panel id="aws:connection" label="Connection" title={<span className="flex items-center gap-2"><ShieldCheck size={15} />Connection <StatusPill tone={tone}>{s.state === 'ok' ? 'connected' : s.state === 'off' ? 'not connected' : s.state === 'wrong-account' ? 'wrong account' : 'error'}</StatusPill></span>}
      actions={<span className="flex items-center gap-2">
        {checkedAt && !busy && <span className="text-[11.5px] text-faint" aria-live="polite">checked {new Date(checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>}
        <Button small disabled={busy} onClick={check}><BusyIcon busy={busy} size={13} />{busy ? 'Checking…' : 'Check again'}</Button>
      </span>}>
      <div className="grid gap-3 text-[12.5px]">
        <div>{s.message}</div>
        {s.state === 'ok' && <div className="text-faint">Region {s.region} · only hc-* stacks · only instances tagged project=homecloud.</div>}
        {s.state !== 'ok' && (
          <ol className="m-0 pl-5 grid gap-1.5 text-muted">
            <li>In your <b>personal</b> AWS account: turn on <b>MFA for the root user</b>.</li>
            <li>CloudFormation (region <b>Asia Pacific (Mumbai) ap-south-1</b>) → Create stack → upload <span className="font-mono">aws/cfn/hc-guardrails.yaml</span>, give your e-mail for budget alerts, tick "I acknowledge… IAM resources", create.</li>
            <li>IAM → Users → <b>homecloud</b> → Security credentials → Create access key (use case: "Application running outside AWS").</li>
            <li>In WSL: <span className="font-mono">cd ~/homecloud && ./scripts/aws-credentials.sh</span> (asks for your account id, the key id and the secret, hidden), then <span className="font-mono">docker compose -f stacks/console.yml up -d hc-api</span>.</li>
            <li>Press <b>Check again</b>. HomeCloud uses the key only if its account matches the id you typed.</li>
          </ol>
        )}
      </div>
    </Panel>
  );
}

export function AwsPage({ go }: { go: Go }) {
  const { toast, confirm } = useApp();
  const { s, setS } = useAwsStatus();
  const [stacks, setStacks] = useState<AwsStackView[] | null>(null);
  const [burst, setBurst] = useState<BurstView | null>(null);
  const [deploying, setDeploying] = useState<AwsStackView | null>(null);
  const [events, setEvents] = useState<{ name: string; list: AwsEventView[] } | null>(null);
  const busy = !!stacks?.some((x) => x.status && /_IN_PROGRESS$/.test(x.status)) || !!burst?.state && ['pending', 'stopping'].includes(burst.state);
  const reload = usePoll(async (alive) => {
    const [st, b] = await Promise.all([api<AwsStackView[]>('/v1/aws/stacks'), api<BurstView>('/v1/aws/burst')]);
    if (alive()) { setStacks(st); setBurst(b); }
  }, busy ? 3_000 : 15_000, [busy]);
  const connected = s?.state === 'ok';
  const showEvents = (name: string) => api<AwsEventView[]>(`/v1/aws/stacks/${name}/events`).then((list) => setEvents({ name, list })).catch((e) => toast((e as Error).message, 'error'));

  return (
    <>
      <PageHeader title="AWS stacks" chip={<RegionBadge region="ap-south-1" />}
        sub="Real AWS in your personal account, built from aws/cfn templates. Always-on stacks cost about nothing; burst runs only when you start it, and stops at 23:00. AWS: CloudFormation"
        actions={<><ResetLayout prefix="aws:" /><Button onClick={() => go('costs')}><DollarSign size={14} />Costs</Button></>} />
      {!s ? <Skeleton className="h-28" /> : <Connect s={s} onCheck={async () => { const x = await api<AwsStatus>('/v1/aws/status?refresh=1'); setS(x); reload(); return x; }} />}

      {connected && burst?.exists && (
        <Panel id="aws:burst" label="Burst compute" title={<span className="flex items-center gap-2"><Rocket size={15} />Burst compute · {burst.tailnetName}</span>}
          actions={burst.state === 'running' || burst.state === 'pending'
            ? <Button small onClick={() => api('/v1/aws/burst/stop', { method: 'POST' }).then(() => { toast('Stopping burst…'); reload(); }).catch((e) => toast((e as Error).message, 'error'))}><Square size={13} />Stop</Button>
            : <Button small variant="primary" disabled={!burst.tailscaleKeySet} title={!burst.tailscaleKeySet ? 'Set the Tailscale key first' : undefined}
                onClick={() => api('/v1/aws/burst/start', { method: 'POST' }).then(() => { toast('Starting burst…'); reload(); }).catch((e) => toast((e as Error).message, 'error'))}><Play size={13} />Start</Button>}>
          <div className="grid gap-x-6 gap-y-2 text-[12.5px]" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 200px), 1fr))' }}>
            {([
              ['State', <StatusPill key="s" tone={burst.state === 'running' ? 'green' : burst.state === 'stopped' ? 'muted' : 'blue'}>{burst.state}</StatusPill>],
              ['Type', `${burst.type ?? '—'} · ${burst.market ?? ''}`],
              ['Costs while running', `${usd(burst.usdPerHour, 4)} / hour (about)`],
              ['Disk while stopped', `${usd(burst.diskUsdPerMonth)} / month`],
              ['Tailnet name', burst.tailnetName ?? '—'],
              ['Private IP (10.20.1.x)', burst.privateIp ?? '—'],
              ['Public IP (outbound only)', burst.publicIp ?? 'none while stopped'],
              ['Stops by itself', `${burst.autoStopAt} India time (and inside AWS)`],
            ] as const).map(([k, v]) => <div key={k}><div className="label">{k}</div><div className="font-mono">{v}</div></div>)}
          </div>
          <TailscaleKey set={burst.tailscaleKeySet} onDone={reload} />
        </Panel>
      )}
      {connected && burst && !burst.exists && (
        <Card className="!py-3 text-[12.5px]"><TailscaleKey set={burst.tailscaleKeySet} onDone={reload} /></Card>
      )}

      {!stacks ? <Skeleton className="h-40" /> : (
        <PanelGrid id="aws:stacks" min={420}>
          {stacks.map((st) => (
            <Panel key={st.name} id={`aws:stack:${st.name}`} label={st.title} title={<span className="flex items-center gap-2 flex-wrap"><Cloud size={15} />{st.title} <span className="font-mono text-[11.5px] text-faint">{st.name}</span></span>}
              actions={<StatusPill tone={statusTone(st.status)}>{st.status ?? 'not deployed'}</StatusPill>}>
              <div className="grid gap-2 text-[12.5px]">
                <div className="text-muted">{st.description}</div>
                <div className="flex gap-2 flex-wrap text-[11.5px]"><span className="text-faint">{KIND[st.kind]}</span><span className="text-faint">· {st.cost}</span>{st.needs.length > 0 && <span className="text-faint">· needs {st.needs.join(', ')}</span>}</div>
                {st.statusReason && <div className="text-[11.5px] text-faint">{st.statusReason}</div>}
                {Object.keys(st.outputs).length > 0 && (
                  <div className="grid gap-0.5 font-mono text-[11.5px]">{Object.entries(st.outputs).map(([k, v]) => <div key={k} className="break-all"><span className="text-faint">{k}</span> {v}</div>)}</div>
                )}
                <div className="flex gap-1.5 flex-wrap mt-1">
                  {!st.managed ? <span className="text-faint text-[12px]">Yours: change it in the AWS console.</span> : <>
                    {(() => {
                      const missing = st.needs.filter((n) => n !== 'hc-guardrails' && !stacks.find((x) => x.name === n && x.status && /COMPLETE$/.test(x.status) && !/ROLLBACK_COMPLETE$/.test(x.status)));
                      const why = !connected ? 'Connect your account first' : missing.length ? `Deploy ${missing.join(', ')} first` : st.status && /_IN_PROGRESS$/.test(st.status) ? 'Busy' : null;
                      return <>
                        <Button small variant={st.status ? 'secondary' : 'primary'} disabled={!!why} title={why ?? undefined} onClick={() => setDeploying(st)}><Rocket size={13} />{st.status ? 'Update' : 'Deploy'}</Button>
                        {why && why !== 'Busy' && <span className="text-faint text-[11.5px] self-center">{why}</span>}
                      </>;
                    })()}
                    {st.status && <Button small onClick={() => void showEvents(st.name)}>Events</Button>}
                    {st.status && !/_IN_PROGRESS$/.test(st.status) && (
                      <Button small variant="ghost" aria-label={`Delete ${st.name}`} onClick={() => confirm({
                        title: `Delete ${st.name} in AWS?`, danger: true, typeToConfirm: st.name, confirmLabel: 'Delete stack',
                        body: st.name === 'hc-backup' ? 'The stack goes, but the bucket and your backups are KEPT (DeletionPolicy: Retain). Delete the bucket by hand if you really want it gone.' : 'Everything this stack made in AWS is deleted, and its cost stops.',
                        onConfirm: async () => { await api(`/v1/aws/stacks/${st.name}`, { method: 'DELETE' }); toast(`Deleting ${st.name}…`); reload(); },
                      })}><Trash2 size={13} /></Button>
                    )}
                  </>}
                </div>
              </div>
            </Panel>
          ))}
        </PanelGrid>
      )}
      {deploying && <DeployAws st={deploying} onClose={() => setDeploying(null)} onDone={() => { setDeploying(null); reload(); }} />}
      {events && (
        <SlideOver title={`${events.name}: events`} sub="Newest first, straight from CloudFormation." onClose={() => setEvents(null)} footer={<Button onClick={() => setEvents(null)}>Close</Button>}>
          <div className="grid gap-1 text-[12px]">{events.list.map((e, i) => (
            <div key={i} className="flex gap-2 flex-wrap border-b border-line pb-1"><span className="text-faint w-20">{new Date(e.ts).toLocaleTimeString()}</span><span className="font-mono w-40 truncate">{e.logicalId}</span><StatusPill tone={statusTone(e.status)}>{e.status}</StatusPill><span className="text-muted">{e.reason}</span></div>
          ))}</div>
        </SlideOver>
      )}
    </>
  );
}

function TailscaleKey({ set, onDone }: { set: boolean; onDone: () => void }) {
  const { toast } = useApp();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const err = key && !/^tskey-auth-[A-Za-z0-9-]{10,}$/.test(key) ? 'Starts with tskey-auth- (Tailscale admin → Settings → Keys → Generate auth key).' : null;
  return (
    <form className="flex flex-wrap items-end gap-2 mt-3" onSubmit={async (e) => {
      e.preventDefault(); if (!key || err) return; setBusy(true);
      try { await api('/v1/aws/tailscale-key', { method: 'PUT', body: { key } }); setKey(''); toast('Saved as an SSM SecureString'); onDone(); }
      catch (er) { toast((er as Error).message, 'error'); } finally { setBusy(false); }
    }}>
      <div className="flex-1 min-w-[240px]">
        <div className="flex items-center gap-1.5 text-[12px] mb-1"><KeyRound size={13} />{set ? <StatusPill tone="green">key set</StatusPill> : <StatusPill tone="amber">key not set</StatusPill>}</div>
        <Field label="Tailscale auth key"
          hint="Stored in AWS SSM Parameter Store (SecureString) at /homecloud/tailscale-authkey; burst reads it when it first boots. Never shown again here. A reusable, pre-approved key is easiest." error={err}>
          <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value.trim())} placeholder={set ? 'Paste a new key to replace it' : 'tskey-auth-…'} className={fieldCls(err, 'font-mono')} />
        </Field>
      </div>
      <Button type="submit" disabled={busy || !key || !!err}>{set ? 'Replace key' : 'Save key'}</Button>
    </form>
  );
}

function DeployAws({ st, onClose, onDone }: { st: AwsStackView; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(st.params.filter((p) => !p.type.startsWith('AWS::SSM')).map((p) => [p.name, st.parameters[p.name] ?? p.default ?? ''])));
  const [preview, setPreview] = useState<AwsPreview | null>(null);
  const [checked, setChecked] = useState('');
  const [busy, setBusy] = useState(false);
  const key = JSON.stringify(values);
  const problems = st.params.filter((p) => !p.type.startsWith('AWS::SSM')).map((p): [string, string | null] => {
    const v = values[p.name] ?? '';
    return [p.name, !v ? 'Enter a value.' : p.allowed && !p.allowed.includes(v) ? `One of ${p.allowed.join(', ')}.` : p.pattern && !new RegExp(p.pattern).test(v) ? 'Not the right form (see the hint).' : null];
  });
  const stale = checked !== key;
  const problem = firstProblem([...problems, ['Change set', stale ? 'Press “Preview changes” first.' : preview?.noChanges ? 'Nothing to change.' : null]]);
  return (
    <SlideOver title={`${st.status ? 'Update' : 'Deploy'} ${st.name}`} sub="CloudFormation works out the change set first; nothing happens in AWS until you press Deploy." onClose={onClose}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button>
        <Button disabled={busy || problems.some(([, p]) => p)} onClick={async () => {
          setBusy(true);
          try { setPreview(await api<AwsPreview>(`/v1/aws/stacks/${st.name}/preview`, { method: 'POST', body: { parameters: values } })); setChecked(key); }
          catch (e) { toast((e as Error).message, 'error'); }
          setBusy(false);
        }}>{busy && stale ? 'Asking CloudFormation…' : 'Preview changes'}</Button>
        <Button variant="primary" disabled={busy || !!problem} onClick={async () => {
          setBusy(true);
          try { await api(`/v1/aws/stacks/${st.name}/deploy`, { method: 'POST', body: { changeSetId: preview!.changeSetId } }); toast(`Deploying ${st.name} in AWS…`); onDone(); }
          catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
        }}><Rocket size={13} />Deploy</Button></FormFooter>}>
      <div className="text-[12.5px] text-muted">{st.description}</div>
      {st.params.filter((p) => !p.type.startsWith('AWS::SSM')).map((p, i) => {
        const err = problems[i]![1];
        return (
          <Field key={p.name} label={p.name} hint={p.description || undefined} error={values[p.name] ? err : null}>
            {p.allowed
              ? <Select value={values[p.name] ?? ''} onChange={(e) => setValues({ ...values, [p.name]: e.target.value })} className={inputCls}>{p.allowed.map((a) => <option key={a}>{a}</option>)}</Select>
              : <input value={values[p.name] ?? ''} onChange={(e) => setValues({ ...values, [p.name]: e.target.value.trim() })} spellCheck={false} className={fieldCls(values[p.name] ? err : null, 'font-mono')} />}
          </Field>
        );
      })}
      {preview && !stale && (
        <Field group label={preview.noChanges ? 'Change set: no changes' : `Change set: ${preview.changes.length} change${preview.changes.length === 1 ? '' : 's'}`}>
          <div className="grid gap-1 text-[12.5px]">{preview.changes.map((c) => (
            <div key={c.logicalId} className="flex gap-2 flex-wrap items-center">
              <StatusPill tone={c.action === 'Add' ? 'green' : c.action === 'Remove' || c.replacement === 'True' ? 'red' : 'amber'} className="w-[76px] justify-center">{c.action}</StatusPill>
              <span className="font-mono">{c.logicalId}</span><span className="text-faint">{c.type}</span>
              {c.replacement === 'True' && <span className="text-red text-[12px]">replaced</span>}
              {c.details.length > 0 && <span className="text-[12px]">({c.details.join(', ')})</span>}
            </div>
          ))}</div>
        </Field>
      )}
    </SlideOver>
  );
}

// ================================================================== Costs
export function CostsPage({ go }: { go: Go }) {
  const { toast } = useApp();
  const { s } = useAwsStatus();
  const [c, setC] = useState<CostsView | null>(null);
  const [burst, setBurst] = useState<BurstView | null>(null);
  const [busy, setBusy] = useState(false);
  usePoll(async (alive) => {
    const [x, b] = await Promise.all([api<CostsView>('/v1/aws/costs'), api<BurstView>('/v1/aws/burst').catch(() => null)]);
    if (alive()) { setC(x); setBurst(b); }
  }, 300_000, []);
  const wait = c?.nextRefreshAllowedAt && c.nextRefreshAllowedAt > Date.now() ? Math.ceil((c.nextRefreshAllowedAt - Date.now()) / 60_000) : 0;
  const maxDay = Math.max(0.01, ...(c?.daily ?? []).map((d) => d.amount));
  const maxSvc = Math.max(0.01, ...(c?.byService ?? []).map((x) => x.amount));
  const budgetPct = c?.budget ? Math.min(100, (c.budget.actual / c.budget.limit) * 100) : 0;
  return (
    <>
      <PageHeader title="Costs & budgets" chip={<RegionBadge region="ap-south-1" />}
        sub={c?.takenAt ? `From Cost Explorer, read ${ago(c.takenAt)}. Read once a day, because each read costs $0.01.` : 'From Cost Explorer, read once a day (each read costs $0.01). AWS: Cost Explorer · Budgets'}
        actions={<>
          <ResetLayout prefix="costs:" />
          <Button disabled={busy || s?.state !== 'ok' || wait > 0} title={s?.state !== 'ok' ? 'Connect your account on the AWS page first' : wait > 0 ? `Again in ${wait} min (at most once an hour)` : undefined}
            onClick={async () => { setBusy(true); try { setC(await api<CostsView>('/v1/aws/costs/refresh', { method: 'POST' })); toast('Costs read from Cost Explorer'); } catch (e) { toast((e as Error).message, 'error'); } setBusy(false); }}>
            <RefreshCw size={14} />{wait > 0 ? `Refresh in ${wait} min` : 'Refresh now ($0.01)'}</Button>
        </>} />
      {s && s.state !== 'ok' && <Card className="!py-3 text-[12.5px]">{s.message} <Button small onClick={() => go('aws')}>Open AWS page</Button></Card>}
      {!c ? <Skeleton className="h-40" /> : (
        <>
          <PanelGrid id="costs:tiles" min={250}>
            <Panel id="costs:mtd" title="This month so far"><div className="font-mono text-[26px] font-semibold">{usd(c.monthToDate)}</div><div className="text-faint text-[12px]">{c.currency}</div></Panel>
            <Panel id="costs:forecast" title="Month-end forecast"><div className="font-mono text-[26px] font-semibold">{usd(c.forecastMonthEnd)}</div><div className="text-faint text-[12px]">{c.forecastMonthEnd === null ? 'needs a few days of history' : 'Cost Explorer forecast'}</div></Panel>
            <Panel id="costs:budget" title="Budget">
              {c.budget ? <>
                <div className="font-mono text-[18px] font-semibold">{usd(c.budget.actual)} <span className="text-faint text-[12px] font-normal">of {usd(c.budget.limit)}</span></div>
                <div className="h-2 rounded-full bg-surface3 overflow-hidden mt-2"><div className="h-full" style={{ width: `${budgetPct}%`, background: budgetPct > 90 ? 'var(--red)' : budgetPct > 75 ? 'var(--amber)' : 'var(--accent)' }} /></div>
                <div className="text-faint text-[11.5px] mt-1"><span className="font-mono">homecloud-monthly</span> · e-mails at 50 / 80 / 100 % and at a forecast over 100 %.</div>
              </> : <div className="text-faint text-[12.5px]">No budget found: hc-guardrails creates it.</div>}
            </Panel>
            <Panel id="costs:now" title="Running right now">
              <div className="font-mono text-[18px] font-semibold">{burst?.state === 'running' ? `${usd(burst.usdPerHour, 4)}/h` : '$0/h'}</div>
              <div className="text-faint text-[11.5px]">{burst?.state === 'running' ? `${burst.tailnetName} is running (stops at ${burst.autoStopAt})` : 'Nothing billed by the hour is running.'}</div>
            </Panel>
          </PanelGrid>
          <Panel id="costs:daily" title="Per day (last 30 days)" height={140}>{({ height }) => (
            c.daily.length === 0 ? <div className="text-faint text-[12.5px]">Nothing read yet.</div> : (
              <div className="flex items-end gap-[3px]" style={{ height }}>
                {c.daily.map((d) => <div key={d.day} title={`${d.day}: ${usd(d.amount, 4)}`} className="flex-1 rounded-t-sm bg-accent min-w-[3px]" style={{ height: `${Math.max(2, (d.amount / maxDay) * 100)}%`, opacity: 0.85 }} />)}
              </div>
            ))}</Panel>
          <Panel id="costs:services" title="By service (last 30 days)">
            {c.byService.length === 0 ? <div className="text-faint text-[12.5px]">No costs yet.</div> : (
              <div className="grid gap-1.5 text-[12.5px]">{c.byService.map((x) => (
                <div key={x.service} className="grid grid-cols-[minmax(0,1fr)_90px] gap-3 items-center">
                  <div className="min-w-0"><div className="truncate">{x.service}</div><div className="h-1.5 rounded-full bg-surface3 overflow-hidden mt-1"><div className="h-full bg-accent" style={{ width: `${(x.amount / maxSvc) * 100}%` }} /></div></div>
                  <div className="font-mono text-right">{usd(x.amount)}</div>
                </div>
              ))}</div>
            )}
          </Panel>
          <Card className="!py-2.5 text-[12.5px] text-muted flex items-center gap-2"><IconTile size={26} tone="green"><ShieldCheck size={13} /></IconTile>No NAT Gateway, no idle public IPv4, no always-on load balancer: the always-on stacks cost about nothing. Burst stops at 23:00, from HomeCloud and from inside AWS.</Card>
        </>
      )}
    </>
  );
}
