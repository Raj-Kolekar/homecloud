// Auto Scaling groups (ADR-0012). AWS: ECS Service Auto Scaling with target tracking (EC2 Auto Scaling groups
// for VMs). A group keeps a service between min and max copies, adding copies when average CPU is over the target.
import { useState } from 'react';
import { Pause, Play, Plus, Trash2, TrendingUp } from 'lucide-react';
import { SCALING, scalingProblem, type AuditEntry, type ScalingGroupView, type ServiceView } from '@homecloud/shared';
import { api } from '../api.ts';
import { usePoll } from '../poll.ts';
import { useApp } from '../components/overlays.tsx';
import { Field, FormFooter, SlideOver, fieldCls } from '../components/forms.tsx';
import { Bar, Button, Card, IconTile, PageHeader, Skeleton, StatusPill } from '../components/ui.tsx';
import { ago } from '../format.ts';
import { Select } from '../components/select.tsx';

export function ScalingPage({ go }: { go: (k: string) => void }) {
  const { toast, confirm } = useApp();
  const [rows, setRows] = useState<ScalingGroupView[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const reload = usePoll(async (alive) => { const x = await api<ScalingGroupView[]>('/v1/scaling-groups'); if (alive()) setRows(x); }, 10_000, []);
  const act = async (g: ScalingGroupView, body: object, ok: string) => {
    try { await api(`/v1/scaling-groups/${g.id}`, { method: 'PUT', body }); toast(ok); reload(); } catch (e) { toast((e as Error).message, 'error'); }
  };
  return (
    <div className="grid gap-4">
      <PageHeader title="Auto Scaling groups" sub={`Keep a service between a minimum and a maximum number of copies, adding copies when their average CPU is over a target and removing them when it's well under. Decisions every 30 s; scale-out waits ${SCALING.outCooldownSec} s, scale-in ${SCALING.inCooldownSec / 60} min. AWS: ECS Service Auto Scaling (target tracking)`}
        actions={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create group</Button>} />
      {!rows ? <Skeleton className="h-32" /> : rows.length === 0 ? (
        <Card className="grid gap-2 justify-items-start">
          <div className="font-semibold">No Auto Scaling groups yet</div>
          <div className="text-[12.5px] text-muted">Create a service first (Compute → Services), then a group for it. Try target 50 % with min 1, max 3, and load it with a few requests to watch it scale.</div>
        </Card>
      ) : (
        <div className="grid gap-3">{rows.map((g) => (
          <Card key={g.id} className="grid gap-3">
            <div className="flex flex-wrap items-start gap-3">
              <IconTile tone={g.enabled ? 'accent' : 'amber'}><TrendingUp size={16} /></IconTile>
              <div className="flex-1 min-w-[200px]">
                <div className="font-semibold">{g.name} {g.enabled ? <StatusPill tone="green">active</StatusPill> : <StatusPill tone="amber">paused</StatusPill>}</div>
                <div className="text-[12px] text-muted">service <button className="text-accent" onClick={() => go(`services/${g.serviceId}`)}>{g.serviceName ?? '(deleted)'}</button> · {g.min}–{g.max} copies · keep CPU near {g.targetCpu} %</div>
              </div>
              <div className="flex gap-1.5">
                <Button small onClick={() => setOpen(open === g.id ? null : g.id)}>{open === g.id ? 'Hide activity' : 'Activity'}</Button>
                {g.enabled
                  ? <Button small aria-label={`Pause ${g.name}`} onClick={() => act(g, { enabled: false }, `${g.name} paused: the service keeps its copies`)}><Pause size={13} />Pause</Button>
                  : <Button small aria-label={`Resume ${g.name}`} onClick={() => act(g, { enabled: true }, `${g.name} resumed`)}><Play size={13} />Resume</Button>}
                <Button small variant="ghost" aria-label={`Delete ${g.name}`} onClick={() => confirm({ title: `Delete ${g.name}?`, danger: true, confirmLabel: 'Delete group',
                  body: 'Scaling stops; the service keeps the copies it has now.', onConfirm: async () => { await api(`/v1/scaling-groups/${g.id}`, { method: 'DELETE' }); toast(`Deleted ${g.name}`); reload(); } })}><Trash2 size={13} /></Button>
              </div>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-[12px]">
              <Stat k="Copies wanted" v={g.desired ?? '—'} />
              <Stat k="Healthy" v={g.healthy ?? '—'} />
              <div><div className="text-faint">Average CPU</div><div className="font-mono text-[15px]">{g.cpu === null ? '—' : `${Math.round(g.cpu)} %`}</div>
                {g.cpu !== null && <Bar ratio={Math.min(1, g.cpu / 100)} tone={g.cpu > g.targetCpu ? 'amber' : 'green'} />}</div>
              <Stat k="Last change" v={g.lastScaleAt ? ago(g.lastScaleAt) : 'none yet'} />
            </div>
            {g.lastReason && <div className="text-[12px] text-muted">{g.lastReason}</div>}
            {open === g.id && <Activity id={g.id} />}
          </Card>
        ))}</div>
      )}
      {creating && <CreateGroup taken={(rows ?? []).map((g) => g.serviceId)} onClose={() => setCreating(false)} onDone={reload} />}
    </div>
  );
}

const Stat = ({ k, v }: { k: string; v: React.ReactNode }) => <div><div className="text-faint">{k}</div><div className="font-mono text-[15px]">{v}</div></div>;

function Activity({ id }: { id: string }) {
  const [rows, setRows] = useState<AuditEntry[] | null>(null);
  usePoll(async (alive) => { const x = await api<AuditEntry[]>(`/v1/scaling-groups/${id}/activity`); if (alive()) setRows(x); }, 10_000, [id]);
  if (!rows) return <Skeleton className="h-16" />;
  if (!rows.length) return <div className="text-[12px] text-faint">No activity yet.</div>;
  return (
    <div className="grid gap-1 border-t border-line pt-2">{rows.map((a) => (
      <div key={a.id} className="text-[12px] flex gap-2"><span className="text-faint shrink-0 w-[92px]">{ago(a.ts)}</span>
        <span className={a.result === 'FAILED' ? 'text-red' : ''}>{a.action === 'SetDesiredCapacity' ? '' : `${a.action}: `}{a.detail}</span></div>
    ))}</div>
  );
}

function CreateGroup({ taken, onClose, onDone }: { taken: string[]; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [services, setServices] = useState<ServiceView[] | null>(null);
  const [serviceId, setServiceId] = useState('');
  const [name, setName] = useState('');
  const [min, setMin] = useState(1);
  const [max, setMax] = useState(3);
  const [targetCpu, setTarget] = useState(50);
  const [busy, setBusy] = useState(false);
  usePoll(async (alive) => { const x = await api<ServiceView[]>('/v1/services'); if (alive()) setServices(x); }, 30_000, []);
  const free = (services ?? []).filter((s) => !taken.includes(s.id));
  const svc = free.find((s) => s.id === serviceId);
  const nameErr = name && !/^[a-z][a-z0-9-]{1,39}$/.test(name) ? '2–40 lowercase letters, digits or dashes, starting with a letter.' : null;
  const shapeErr = scalingProblem({ min, max, targetCpu });
  const problem = !serviceId ? 'Pick a service.' : !name ? 'Name the group.' : nameErr ?? shapeErr;
  async function submit() {
    setBusy(true);
    try { await api('/v1/scaling-groups', { method: 'POST', body: { name, serviceId, min, max, targetCpu } }); toast(`Created ${name}`); onDone(); onClose(); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  }
  const num = (v: string) => (v === '' ? NaN : Number(v));
  return (
    <SlideOver title="Create Auto Scaling group" sub="Target tracking on CPU" onClose={onClose}
      summary={[{ label: 'Service', value: svc?.name ?? '—' }, { label: 'Copies', value: `${min}–${max}` }, { label: 'CPU target', value: `${targetCpu} %` }, { label: 'Now', value: svc ? `${svc.desiredCount} copies` : '—' }]}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={submit}>{busy ? 'Creating…' : 'Create group'}</Button></FormFooter>}>
      <div className="grid gap-4">
        <Field label="Service" hint="Each service can have one group.">
          {!services ? <Skeleton className="h-9" /> : free.length === 0 ? <div className="text-[12.5px] text-muted">No services without a group. Create one in Compute → Services.</div> : (
            <Select className={fieldCls()} value={serviceId} onChange={(e) => { setServiceId(e.target.value); if (!name) setName(`${free.find((s) => s.id === e.target.value)?.name ?? ''}-asg`); }}>
              <option value="">Choose a service…</option>
              {free.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.desiredCount} cop{s.desiredCount === 1 ? 'y' : 'ies'}, {s.size})</option>)}
            </Select>
          )}
        </Field>
        <Field label="Group name" error={nameErr}><input className={fieldCls(nameErr, 'font-mono')} value={name} onChange={(e) => setName(e.target.value.trim().toLowerCase())} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Minimum copies"><input type="number" min={0} max={SCALING.maxCopies} className={fieldCls(shapeErr?.startsWith('Minimum') ? shapeErr : null)} value={Number.isNaN(min) ? '' : min} onChange={(e) => setMin(num(e.target.value))} /></Field>
          <Field label="Maximum copies"><input type="number" min={1} max={SCALING.maxCopies} className={fieldCls(shapeErr?.startsWith('Maximum') ? shapeErr : null)} value={Number.isNaN(max) ? '' : max} onChange={(e) => setMax(num(e.target.value))} /></Field>
        </div>
        {shapeErr && !shapeErr.startsWith('CPU') && <div className="text-[12px] text-red -mt-2">{shapeErr}</div>}
        <Field label={`Keep average CPU near ${targetCpu} %`} hint="Of each copy's CPU share (its size). Lower = more copies sooner.">
          <input type="range" min={SCALING.targetMin} max={SCALING.targetMax} step={5} value={targetCpu} onChange={(e) => setTarget(Number(e.target.value))} className="w-full accent-[var(--accent)]" />
        </Field>
        <div className="text-[12px] text-muted">Copies still have to fit the workload limit (Settings). If they don't, the group waits 5 minutes before trying again, and says so in its activity.</div>
      </div>
    </SlideOver>
  );
}
