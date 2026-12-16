// ADR-0009: update HomeCloud from the Console. What runs, what's new, Update now, schedule, token, history.
// Rules from CLAUDE.md: poll only through usePoll, forms explain every problem, phones get cards, boxes are Panels.
import { useState } from 'react';
import { ArrowDownCircle, CalendarClock, CheckCircle2, GitCommit, History, KeyRound, RefreshCw, RotateCcw, XCircle } from 'lucide-react';
import { checkBackupTime, checkGithubToken, shortSha, type UpdateCheck, type UpdateMode, type UpdateSettings, type UpdatesView } from '@homecloud/shared';
import { api } from '../api.ts';
import { Button, Card, PageHeader, Segmented, Skeleton, StatusPill } from '../components/ui.tsx';
import { Field, fieldCls } from '../components/forms.tsx';
import { useApp } from '../components/overlays.tsx';
import { Panel, PanelGrid, ResetLayout } from '../components/panel.tsx';
import { usePoll } from '../poll.ts';
import { ago } from '../format.ts';

export function UpdatesPage() {
  const { toast, confirm } = useApp();
  const [v, setV] = useState<UpdatesView | null>(null);
  const [lost, setLost] = useState(false);
  const [checking, setChecking] = useState(false);
  const [dbOk, setDbOk] = useState(false);
  const running = !!v?.updater?.running || lost;
  const reload = usePoll(async (alive) => {
    try { const x = await api<UpdatesView>('/v1/updates'); if (alive()) { setV(x); setLost(false); } }
    catch { if (alive() && v?.updater?.running) setLost(true); } // hc-api is restarting during an update
  }, running ? 2_000 : 30_000, [running]);
  const c: UpdateCheck | null = v?.lastCheck ?? null;
  // hc-api knows which commit it was built from; the updater only knows what it installed itself.
  const stamped = !!v && /^[0-9a-f]{40}$/.test(v.revision);
  const current = stamped ? v.revision : v?.updater?.current.sha ?? null;
  const byUpdater = !!v?.updater?.current.at && v.updater.current.sha === current;
  const older = !!c?.older && c.sha !== current;
  const newer = !!c && c.sha !== current && !older;

  const install = (sha: string, allowMigrations: boolean, label: string, goBack = false) => confirm({
    title: label, confirmLabel: 'Install',
    body: <>HomeCloud saves a copy of the database, switches to <b>{shortSha(sha)}</b>, checks it’s healthy, and goes back by itself if not. The Console may be unreachable for about a minute.</>,
    onConfirm: async () => { await api('/v1/updates/apply', { method: 'POST', body: { sha, allowMigrations, goBack } }); toast('Update started'); reload(); },
  });

  return (
    <>
      <PageHeader title="Updates" sub="New HomeCloud versions are built and tested by GitHub, then installed here with a health check and automatic rollback. No terminal needed."
        actions={<>
          <ResetLayout prefix="updates:" />
          <Button disabled={!v?.available || !v.tokenSet || checking || running} title={!v?.available ? 'hc-updater isn’t running yet' : !v.tokenSet ? 'Add the GitHub token first' : undefined}
            onClick={async () => { setChecking(true); try { await api<UpdateCheck>('/v1/updates/check', { method: 'POST' }); reload(); } catch (e) { toast((e as Error).message, 'error'); } setChecking(false); }}>
            <RefreshCw size={14} />{checking ? 'Checking…' : 'Check now'}</Button>
        </>} />
      {!v ? <Skeleton className="h-40" /> : (
        <>
          {!v.available && (
            <Card className="!py-3 text-[12.5px] border-amber grid gap-2">
              <div className="font-medium">One last manual deploy brings the updater</div>
              <div className="text-muted">{v.problem}</div>
              <div className="text-muted">On the laptop, once (it adds the updater and its token, then everything after this happens here):</div>
              <pre className="font-mono text-[12px] bg-surface2 border border-line rounded-md p-2 m-0 whitespace-pre-wrap break-all">{`wsl -d Ubuntu-24.04 -- bash -lc "cd ~/homecloud && git pull && ./scripts/setup-secrets.sh && docker compose -f stacks/console.yml up -d --build --wait"`}</pre>
            </Card>
          )}

          {(running || v.updater?.running) && (
            <Card className="!py-3 text-[12.5px] border-accent grid gap-1.5">
              <div className="flex items-center gap-2 font-medium"><StatusPill tone="blue">updating</StatusPill>{lost ? 'HomeCloud is restarting on the new version…' : `${v.updater?.running?.step} (to ${shortSha(v.updater?.running?.sha)})`}</div>
              {!lost && <pre className="font-mono text-[11.5px] text-muted m-0 whitespace-pre-wrap">{v.updater?.running?.log.slice(-8).join('\n')}</pre>}
            </Card>
          )}

          <PanelGrid id="updates:main" min={420}>
            <Panel id="updates:now" label="This HomeCloud" title={<span className="flex items-center gap-2"><GitCommit size={15} />This HomeCloud</span>}>
              <div className="grid gap-2 text-[12.5px]">
                <div><span className="label">Running</span><div className="font-mono text-[15px] font-semibold">{shortSha(current ?? (v.revision !== 'dev' ? v.revision : null))}</div></div>
                <div className="text-faint">{byUpdater ? `installed ${ago(v.updater!.current.at!)} by the updater` : 'deployed from the laptop'}</div>
                <div className="text-faint">Channel <b>{v.settings.channel}</b> · {v.settings.mode === 'off' ? 'automatic updates off' : v.settings.mode === 'notify' ? `checks nightly at ${v.settings.at}, tells you` : `installs nightly at ${v.settings.at}`}</div>
              </div>
            </Panel>

            <Panel id="updates:available" label="Available" title={<span className="flex items-center gap-2"><ArrowDownCircle size={15} />Available</span>}>
              {!c ? <div className="text-faint text-[12.5px]">Not checked yet.</div> : (
                <div className="grid gap-2 text-[12.5px]">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono text-[15px] font-semibold">{shortSha(c.sha)}</span>
                    {older ? <StatusPill tone="amber">older than yours</StatusPill> : newer ? <StatusPill tone="blue">new</StatusPill> : <StatusPill tone="green">you have it</StatusPill>}
                    {c.needsDbOk && newer && <StatusPill tone="amber">changes the database</StatusPill>}
                    <span className="text-faint">built {c.date ? new Date(c.date).toLocaleString() : '—'} · checked {ago(c.at)}</span>
                  </div>
                  {c.changes.length > 0 && <div className="grid gap-0.5 font-mono text-[11.5px]">{c.changes.slice(0, 8).map((l) => <div key={l} className="truncate">{l}</div>)}</div>}
                  {older && <div className="text-muted">This is the newest version GitHub has finished building, and it’s older than the one running here, so it isn’t offered. Push your commits, wait for the build (a few minutes), then press Check now.</div>}
                  {newer && (
                    <div className="grid gap-2 mt-1">
                      {c.unsure && <div className="text-amber">HomeCloud can’t tell whether this is newer than what runs here: the running version has no stamp. Compare the list above with your latest work before you install.</div>}
                      {c.needsDbOk && (
                        <label className="flex items-start gap-2 text-[12px]"><input type="checkbox" className="mt-0.5" checked={dbOk} onChange={(e) => setDbOk(e.target.checked)} />
                          <span>Includes database changes ({c.liveMigrations ?? '?'} → {c.migrations} migrations). A copy of the database is saved first. Never installed automatically.</span></label>
                      )}
                      <div className="flex items-center gap-2">
                        {c.needsDbOk && !dbOk && <span className="text-[12px] text-red">Tick the box to confirm the database changes.</span>}
                        <Button variant="primary" className="ml-auto" disabled={running || (c.needsDbOk && !dbOk)} onClick={() => install(c.sha, c.needsDbOk && dbOk, `Install ${shortSha(c.sha)}?`)}><ArrowDownCircle size={14} />Update now</Button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </Panel>
          </PanelGrid>

          <ScheduleForm s={v.settings} onDone={reload} />
          <TokenForm set={v.tokenSet} setAt={v.tokenSetAt} onDone={reload} />

          <Panel id="updates:history" label="History" title={<span className="flex items-center gap-2"><History size={15} />History</span>} bodyClassName="!px-0 !pb-0">
            {!v.updater || v.updater.history.length === 0 ? <div className="px-4 pb-4 text-faint text-[12.5px]">No updates yet.</div> : (
              <div className="grid">{v.updater.history.map((h, i) => (
                <div key={`${h.sha}-${h.at}`} className="flex items-center gap-3 flex-wrap px-4 py-2.5 border-t border-line text-[12.5px]">
                  {h.ok ? <CheckCircle2 size={14} className="text-green shrink-0" /> : <XCircle size={14} className="text-red shrink-0" />}
                  <div className="min-w-0">
                    <div className="font-medium">{shortSha(h.from)} → {shortSha(h.sha)} <span className="text-faint font-normal">· {new Date(h.at).toLocaleString()} · {h.seconds}s{h.rolledBack ? ' · rolled back' : ''}</span></div>
                    <div className="text-faint text-[11.5px] break-all">{h.detail}</div>
                  </div>
                  {i === 0 && h.ok && h.from && (
                    <Button small className="ml-auto" disabled={running} onClick={() => install(h.from!, true, `Go back to ${shortSha(h.from)}?`, true)}><RotateCcw size={13} />Go back</Button>
                  )}
                </div>
              ))}</div>
            )}
          </Panel>
        </>
      )}
    </>
  );
}

function ScheduleForm({ s, onDone }: { s: UpdateSettings; onDone: () => void }) {
  const { toast } = useApp();
  const [f, setF] = useState<UpdateSettings>(s);
  const [busy, setBusy] = useState(false);
  const timeErr = checkBackupTime(f.at);
  const changed = JSON.stringify(f) !== JSON.stringify(s);
  return (
    <Panel id="updates:schedule" label="Schedule" title={<span className="flex items-center gap-2"><CalendarClock size={15} />Schedule</span>}>
      <div className="grid gap-3 text-[12.5px]">
        <Field group label="Every night">
          <Segmented value={f.mode} onChange={(mode: UpdateMode) => setF({ ...f, mode })} options={[{ value: 'off', label: 'Off' }, { value: 'notify', label: 'Tell me' }, { value: 'install', label: 'Install automatically' }]} />
        </Field>
        <div className="text-faint">{f.mode === 'install' ? 'Installs a new version in the window (after the 02:00 backup). Versions that change the database only notify you.' : f.mode === 'notify' ? 'Checks in the window and pushes to your phone when something new is there.' : 'Nothing happens by itself; use Check now.'}</div>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field group label="Channel"><Segmented value={f.channel} onChange={(channel: 'dev' | 'main') => setF({ ...f, channel })} options={[{ value: 'dev', label: 'dev (every push)' }, { value: 'main', label: 'main (merged)' }]} /></Field>
          <Field label="At (India time)" error={timeErr}><input value={f.at} onChange={(e) => setF({ ...f, at: e.target.value.trim() })} className={fieldCls(timeErr, 'font-mono !w-[120px]')} /></Field>
        </div>
        <div className="flex"><Button className="ml-auto" disabled={busy || !changed || !!timeErr} title={!changed ? 'Nothing changed' : undefined} onClick={async () => {
          setBusy(true); try { await api('/v1/updates/settings', { method: 'PUT', body: f }); toast('Saved'); onDone(); } catch (e) { toast((e as Error).message, 'error'); } setBusy(false);
        }}>Save</Button></div>
      </div>
    </Panel>
  );
}

function TokenForm({ set, setAt, onDone }: { set: boolean; setAt: number | null; onDone: () => void }) {
  const { toast } = useApp();
  const [t, setT] = useState('');
  const [busy, setBusy] = useState(false);
  const err = t ? checkGithubToken(t) : null;
  return (
    <Panel id="updates:token" label="GitHub token" title={<span className="flex items-center gap-2"><KeyRound size={15} />GitHub token {set ? <StatusPill tone="green">set</StatusPill> : <StatusPill tone="amber">not set</StatusPill>}</span>}>
      <div className="grid gap-3 text-[12.5px]">
        <ol className="m-0 pl-5 grid gap-1 text-muted">
          <li>GitHub → your picture → Settings → Developer settings → Personal access tokens → <b>Tokens (classic)</b> → Generate new token (classic).</li>
          <li>Note: “HomeCloud updates”, expiration 1 year, scope: <b>read:packages</b> only. Nothing else.</li>
          <li>Paste it here. It’s stored encrypted with KMS and only used to download HomeCloud’s images.</li>
        </ol>
        {set && <div className="text-faint">Set {setAt ? ago(setAt) : ''}. Paste a new one to replace it.</div>}
        <form className="flex items-end gap-2 flex-wrap" onSubmit={async (e) => {
          e.preventDefault(); if (!t || err) return; setBusy(true);
          try { await api('/v1/updates/token', { method: 'PUT', body: { token: t } }); setT(''); toast('Token saved'); onDone(); } catch (er) { toast((er as Error).message, 'error'); } finally { setBusy(false); }
        }}>
          <div className="flex-1 min-w-[260px]"><Field label="Token" error={err}><input type="password" autoComplete="off" value={t} onChange={(e) => setT(e.target.value.trim())} placeholder="ghp_…" className={fieldCls(err, 'font-mono')} /></Field></div>
          <Button type="submit" variant="primary" disabled={busy || !t || !!err}>{set ? 'Replace' : 'Save token'}</Button>
          {set && <Button type="button" variant="ghost" onClick={() => api('/v1/updates/token', { method: 'DELETE' }).then(() => { toast('Token removed'); onDone(); }).catch((e) => toast((e as Error).message, 'error'))}>Remove</Button>}
        </form>
      </div>
    </Panel>
  );
}
