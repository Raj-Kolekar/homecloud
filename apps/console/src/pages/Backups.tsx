// Phase 8.1: Backups to the hc-backup S3 bucket. Passphrase, what's included, run now, runs, restore drill, restore steps.
// Rules from CLAUDE.md: poll only through usePoll, forms explain every problem, phones get cards, boxes are Panels.
import { useState } from 'react';
import { Archive, CheckCircle2, FileArchive, KeyRound, Play, ShieldCheck, Stethoscope, Terminal } from 'lucide-react';
import { LOG_ARCHIVE, type LogArchiveStatus, checkBackupPassphrase, checkBackupTime, formatMem, type BackupConfig, type BackupRunView, type BackupStatus, type BucketView, type DrillView, type VolumeView } from '@homecloud/shared';
import { api } from '../api.ts';
import { Button, Card, PageHeader, RegionBadge, Skeleton, StatusPill } from '../components/ui.tsx';
import { Field, fieldCls, firstProblem, inputCls } from '../components/forms.tsx';
import { useApp } from '../components/overlays.tsx';
import { Panel, ResetLayout } from '../components/panel.tsx';
import { usePoll } from '../poll.ts';
import { ago } from '../format.ts';

type Go = (k: string) => void;
const size = (b: number) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : formatMem(b));
const when = (t: number | null) => (t ? `${new Date(t).toLocaleString()} (${ago(t)})` : '—');

export function BackupsPage({ go }: { go: Go }) {
  const { toast } = useApp();
  const [st, setSt] = useState<BackupStatus | null>(null);
  const [runs, setRuns] = useState<BackupRunView[] | null>(null);
  const [runsErr, setRunsErr] = useState<string | null>(null);
  const [drill, setDrill] = useState<DrillView | null>(null);
  const [drilling, setDrilling] = useState<string | null>(null);
  const busy = !!st?.running;
  const reload = usePoll(async (alive) => {
    const s = await api<BackupStatus>('/v1/backups/status');
    if (!alive()) return;
    setSt(s);
    if (s.ready) {
      try { const r = await api<BackupRunView[]>('/v1/backups/runs'); if (alive()) { setRuns(r); setRunsErr(null); } }
      catch (e) { if (alive()) setRunsErr((e as Error).message); }
    }
  }, busy ? 3_000 : 30_000, [busy]);
  const last = drill ?? st?.lastDrill ?? null;

  return (
    <>
      <PageHeader title="Backups" chip={<RegionBadge region="ap-south-1" />}
        sub="Every night, HomeCloud's database, KMS keys and the volumes and buckets you choose go to your hc-backup bucket in AWS, encrypted on the laptop with your passphrase first. AWS: AWS Backup"
        actions={<>
          <ResetLayout prefix="backups:" />
          <Button variant="primary" disabled={!st?.ready || busy} title={!st?.ready ? st?.reason ?? undefined : busy ? 'A backup is running' : undefined}
            onClick={() => api('/v1/backups/run', { method: 'POST' }).then(() => { toast('Backup started'); reload(); }).catch((e) => toast((e as Error).message, 'error'))}>
            <Play size={14} />{busy ? 'Running…' : 'Back up now'}</Button>
        </>} />
      {!st ? <Skeleton className="h-40" /> : (
        <>
          <Panel id="backups:status" label="Status" title={<span className="flex items-center gap-2"><ShieldCheck size={15} />Status {st.ready ? <StatusPill tone="green">ready</StatusPill> : <StatusPill tone="amber">not ready</StatusPill>}</span>}>
            <div className="grid gap-3 text-[12.5px]">
              {st.reason && (
                <div className="flex items-center gap-2 flex-wrap">{st.reason}
                  {/AWS|hc-backup/.test(st.reason) && <Button small onClick={() => go('aws')}>Open AWS stacks</Button>}
                </div>
              )}
              {st.running && <div className="flex items-center gap-2"><StatusPill tone="blue">running</StatusPill>{st.running.step}</div>}
              <div className="grid gap-x-6 gap-y-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 220px), 1fr))' }}>
                {([
                  ['Bucket', st.bucket ?? '—'],
                  ['Last good backup', when(st.lastSuccessAt)],
                  ['Next nightly run', st.passphraseSet && st.nextAt ? `${new Date(st.nextAt).toLocaleString()} (${st.config.at} India time)` : '—'],
                  ['Last run', st.last ? (st.last.ok ? `OK · ${size(st.last.bytes)}` : `FAILED: ${st.last.error}`) : '—'],
                  ['Last restore drill', last ? `${last.ok ? 'OK' : 'PROBLEMS'} · ${ago(last.at)}` : 'never'],
                  ['Kept', `last ${st.config.keepRuns} runs (deleted ones stay 90 days in S3 versions)`],
                ] as const).map(([k, v]) => <div key={k}><div className="label">{k}</div><div className={k === 'Last run' && st.last && !st.last.ok ? 'text-red' : ''}>{v}</div></div>)}
              </div>
            </div>
          </Panel>

          <Passphrase set={st.passphraseSet} onDone={reload} />
          <Included cfg={st.config} onDone={reload} />

          <Panel id="backups:runs" label="Runs" title={<span className="flex items-center gap-2"><Archive size={15} />Runs</span>} bodyClassName="!px-0 !pb-0">
            {!st.ready ? <div className="px-4 pb-4 text-faint text-[12.5px]">Runs show here once backups are ready.</div>
              : runsErr ? <div className="px-4 pb-4 text-red text-[12.5px]">{runsErr}</div>
              : !runs ? <div className="px-4 pb-4"><Skeleton className="h-16" /></div>
              : runs.length === 0 ? <div className="px-4 pb-4 text-faint text-[12.5px]">No backups yet. Press “Back up now”.</div>
              : (
                <div className="grid">{runs.map((r) => (
                  <div key={r.id} className="flex items-center gap-3 flex-wrap px-4 py-2.5 border-t border-line text-[12.5px]">
                    <CheckCircle2 size={14} className="text-green shrink-0" />
                    <div className="min-w-0">
                      <div className="font-medium">{new Date(r.startedAt).toLocaleString()} <span className="text-faint font-normal">· {r.trigger} · {size(r.bytes)}</span></div>
                      <div className="text-faint text-[11.5px]">{r.items.map((i) => `${i.name}${i.newObjects !== undefined ? ` (${i.objects} objects, ${i.newObjects} new)` : ''}`).join(' · ')}</div>
                    </div>
                    <Button small className="ml-auto" disabled={busy || !!drilling} title={busy ? 'Wait for the running job' : undefined}
                      onClick={async () => {
                        setDrilling(r.id);
                        try { const d = await api<DrillView>(`/v1/backups/runs/${r.id}/drill`, { method: 'POST' }); setDrill(d); toast(d.ok ? 'Restore drill passed' : 'Restore drill found problems', d.ok ? 'ok' : 'error'); reload(); }
                        catch (e) { toast((e as Error).message, 'error'); }
                        setDrilling(null);
                      }}><Stethoscope size={13} />{drilling === r.id ? 'Checking…' : 'Restore drill'}</Button>
                  </div>
                ))}</div>
              )}
          </Panel>

          {last && (
            <Card className={`!py-3 text-[12.5px] ${last.ok ? '' : 'border-red'}`}>
              <div className="font-medium">{last.ok ? 'Restore drill passed' : 'Restore drill found problems'} · run {last.runId} · {ago(last.at)}</div>
              <div className="text-muted mt-1">{last.ok ? `Downloaded and decrypted everything, every hash matched: ${last.detail}. Nothing live was touched.` : last.problems.join(' · ')}</div>
            </Card>
          )}

          <LogArchive />

          <Panel id="backups:restore" label="How to restore" title={<span className="flex items-center gap-2"><Terminal size={15} />How to restore</span>}>
            <div className="grid gap-2 text-[12.5px] text-muted">
              <div>A restore is yours to run, so HomeCloud never overwrites live data by itself. It works on a new laptop too: you only need the homecloud AWS key and your passphrase.</div>
              <pre className="font-mono text-[12px] bg-surface2 border border-line rounded-md p-2 m-0 whitespace-pre-wrap break-all">{`docker exec -it hc-api node src/cli.ts backup-list
docker exec -it hc-api node src/cli.ts backup-restore --run <id>`}</pre>
              <div>It decrypts the run into <span className="font-mono">/data/restore/&lt;id&gt;/</span> and prints the exact commands to swap it in (current data is kept as <span className="font-mono">*.before-restore</span>).</div>
            </div>
          </Panel>
        </>
      )}
    </>
  );
}

function Passphrase({ set, onDone }: { set: boolean; onDone: () => void }) {
  const { toast } = useApp();
  const [cur, setCur] = useState('');
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [busy, setBusy] = useState(false);
  const e1 = p1 ? checkBackupPassphrase(p1) : null;
  const e2 = p2 && p2 !== p1 ? 'The two don’t match.' : null;
  const problem = firstProblem([['Current passphrase', set && !cur ? 'Enter it to change the passphrase.' : null], ['Passphrase', !p1 ? 'Choose one.' : e1], ['Repeat', !p2 ? 'Type it again.' : e2]]);
  return (
    <Panel id="backups:passphrase" label="Backup passphrase" title={<span className="flex items-center gap-2"><KeyRound size={15} />Backup passphrase {set ? <StatusPill tone="green">set</StatusPill> : <StatusPill tone="amber">not set</StatusPill>}</span>}>
      <form className="grid gap-3" onSubmit={async (e) => {
        e.preventDefault(); if (problem) return; setBusy(true);
        try { await api('/v1/backups/passphrase', { method: 'POST', body: { passphrase: p1, current: set ? cur : undefined } }); setCur(''); setP1(''); setP2(''); toast(set ? 'Passphrase changed' : 'Passphrase set'); onDone(); }
        catch (er) { toast((er as Error).message, 'error'); } finally { setBusy(false); }
      }}>
        <div className="text-[12.5px] text-muted">{set
          ? 'Changing it affects new backups only: older runs still need the passphrase they were made with.'
          : 'Backups are encrypted with a key made from this passphrase. HomeCloud never stores it. Write it down somewhere safe (not on this laptop): without it, no one can restore your backups, including you.'}</div>
        {set && <Field label="Current passphrase"><input type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} className={inputCls} /></Field>}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={set ? 'New passphrase' : 'Passphrase'} hint="12+ characters; a few unrelated words work well." error={e1}><input type="password" autoComplete="new-password" value={p1} onChange={(e) => setP1(e.target.value)} className={fieldCls(e1)} /></Field>
          <Field label="Repeat" error={e2}><input type="password" autoComplete="new-password" value={p2} onChange={(e) => setP2(e.target.value)} className={fieldCls(e2)} /></Field>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {problem && (p1 || p2 || cur) && <span className="text-[12px] text-red">{problem}</span>}
          <Button type="submit" variant="primary" className="ml-auto" disabled={busy || !!problem}>{set ? 'Change passphrase' : 'Set passphrase'}</Button>
        </div>
      </form>
    </Panel>
  );
}

function Included({ cfg, onDone }: { cfg: BackupConfig; onDone: () => void }) {
  const { toast } = useApp();
  const [vols, setVols] = useState<VolumeView[] | null>(null);
  const [buckets, setBuckets] = useState<BucketView[] | null>(null);
  const [pick, setPick] = useState<BackupConfig>(cfg);
  const [busy, setBusy] = useState(false);
  usePoll(async (alive) => {
    const [v, b] = await Promise.all([api<VolumeView[]>('/v1/volumes').catch(() => []), api<BucketView[]>('/v1/buckets').catch(() => [])]);
    if (alive()) { setVols(v); setBuckets(b); }
  }, 120_000, []);
  const timeErr = checkBackupTime(pick.at);
  const keepErr = !(pick.keepRuns >= 3 && pick.keepRuns <= 365) ? 'Keep 3 to 365 runs.' : null;
  const changed = JSON.stringify(pick) !== JSON.stringify(cfg);
  const toggle = (list: 'volumes' | 'buckets', v: string) => setPick({ ...pick, [list]: pick[list].includes(v) ? pick[list].filter((x) => x !== v) : [...pick[list], v] });
  return (
    <Panel id="backups:included" label="What's backed up" title={<span className="flex items-center gap-2"><Archive size={15} />What’s backed up</span>}>
      <div className="grid gap-4 text-[12.5px]">
        <div className="flex gap-2 flex-wrap"><StatusPill tone="green">hc-api database</StatusPill><StatusPill tone="green">KMS keys</StatusPill><span className="text-faint self-center">always: without the keys, encrypted values could never be read again</span></div>
        <Field group label="Volumes">
          {!vols ? <Skeleton className="h-8" /> : vols.length === 0 ? <span className="text-faint">No volumes.</span> : (
            <div className="grid gap-1.5">{vols.map((v) => (
              <label key={v.id} className="flex items-center gap-2"><input type="checkbox" checked={pick.volumes.includes(v.id)} onChange={() => toggle('volumes', v.id)} />{v.name} <span className="text-faint">· {size(v.usedBytes ?? 0)} used</span></label>
            ))}</div>
          )}
        </Field>
        <Field group label="Buckets (only new or changed objects are uploaded each night)">
          {!buckets ? <Skeleton className="h-8" /> : buckets.length === 0 ? <span className="text-faint">No buckets (or bucket storage is off).</span> : (
            <div className="grid gap-1.5">{buckets.map((b) => (
              <label key={b.name} className="flex items-center gap-2"><input type="checkbox" checked={pick.buckets.includes(b.name)} onChange={() => toggle('buckets', b.name)} />{b.name} <span className="text-faint">· {b.objects} objects, {size(b.bytes)}</span></label>
            ))}</div>
          )}
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Every night at (India time)" error={timeErr}><input value={pick.at} onChange={(e) => setPick({ ...pick, at: e.target.value.trim() })} className={fieldCls(timeErr, 'font-mono !w-[120px]')} /></Field>
          <Field label="Runs to keep" error={keepErr}><input value={String(pick.keepRuns)} inputMode="numeric" onChange={(e) => setPick({ ...pick, keepRuns: Number(e.target.value.replace(/\D/g, '') || 0) })} className={fieldCls(keepErr, '!w-[120px]')} /></Field>
        </div>
        <div className="flex items-center gap-2">
          {(timeErr || keepErr) && <span className="text-red text-[12px]">{timeErr ?? keepErr}</span>}
          <Button className="ml-auto" disabled={busy || !changed || !!timeErr || !!keepErr} title={!changed ? 'Nothing changed' : undefined} onClick={async () => {
            setBusy(true);
            try { await api('/v1/backups/config', { method: 'PUT', body: pick }); toast('Saved'); onDone(); } catch (e) { toast((e as Error).message, 'error'); }
            setBusy(false);
          }}>Save</Button>
        </div>
      </div>
    </Panel>
  );
}

/** Phase 10 (ADR-0012): logs live 7 days on the laptop; each day is also kept in S3 Glacier Deep Archive. */
function LogArchive() {
  const { toast } = useApp();
  const [st, setSt] = useState<LogArchiveStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = usePoll(async (alive) => { const x = await api<LogArchiveStatus>('/v1/backups/log-archive'); if (alive()) setSt(x); }, st?.running ? 3000 : 30_000, [!!st?.running]);
  return (
    <Panel id="backups:logs" label="Log archive" title={<span className="flex items-center gap-2"><FileArchive size={15} />Log archive</span>}>
      {!st ? <Skeleton className="h-20" /> : (
        <div className="grid gap-3 text-[12.5px]">
          <div className="text-muted">Logs stay {LOG_ARCHIVE.keepLocalDays} days on the laptop. With this on, every day at {LOG_ARCHIVE.at} the previous day is gzip'd, encrypted with your backup key and stored in <b>S3 Glacier Deep Archive</b> (about ${LOG_ARCHIVE.usdPerGbMonth} per GB a month; reading one back takes up to 48 hours). AWS: CloudWatch Logs export to S3</div>
          {!st.ready && <div className="text-amber">{st.reason}</div>}
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={st.enabled ? 'green' : 'muted'}>{st.enabled ? 'on' : 'off'}</StatusPill>
            <span className="text-muted">{st.lastDay ? `archived up to ${st.lastDay}${st.lastAt ? ` (${ago(st.lastAt)})` : ''}` : 'nothing archived yet'}{st.pending.length ? ` · ${st.pending.length} day(s) waiting` : ''}{st.running ? ` · archiving ${st.running}…` : ''}</span>
          </div>
          {st.lastError && <div className="text-red">Last try: {st.lastError}</div>}
          <div className="flex flex-wrap gap-2">
            <Button variant={st.enabled ? 'secondary' : 'primary'} disabled={busy} onClick={async () => {
              setBusy(true);
              try { await api('/v1/backups/log-archive', { method: 'PUT', body: { enabled: !st.enabled } }); toast(st.enabled ? 'Log archive off' : `Log archive on: every day at ${LOG_ARCHIVE.at}`); reload(); }
              catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
            }}>{st.enabled ? 'Turn off' : 'Turn on'}</Button>
            <Button disabled={busy || !st.ready || !st.pending.length || !!st.running} onClick={async () => {
              setBusy(true);
              try { const r = await api<{ archived: string[] }>('/v1/backups/log-archive/run', { method: 'POST' }); toast(r.archived.length ? `Archived ${r.archived.length} day(s)` : 'Nothing to archive'); reload(); }
              catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
            }}>Archive waiting days now</Button>
          </div>
          <div className="text-faint">To read a day: in S3, restore its object (homecloud/logs/…) with Bulk retrieval, download it, then <span className="font-mono">docker exec -it hc-api node src/cli.ts logs-decrypt --in &lt;file&gt;</span>.</div>
        </div>
      )}
    </Panel>
  );
}
