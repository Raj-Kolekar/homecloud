// Phase 3 pages: Instances (EC2), Services (ECS + load balancer), Images (AMIs), DNS (Route 53-lite).
// Rules from CLAUDE.md: poll only through usePoll, forms explain every problem, phones get cards.
import { useMemo, useState } from 'react';
import { Box, ExternalLink, Layers, Play, Plus, RefreshCw, RotateCcw, Server, Square, Trash2, Undo2 } from 'lucide-react';
import {
  catalogImage, checkEnv, checkImageRef, checkMountPath, checkName, checkQuota, formatMem, IMAGE_CATALOG, parseEnvValue, SIZE_NAMES, SIZES,
  type AuditEntry, type CatalogImage, type DnsRecord, type InstanceView, type QuotaView, type ServiceView, type SizeName, type SubnetView,
  type TaskState, type VolumeView, type VpcView, type BurstView,
} from '@homecloud/shared';
import { api } from '../api.ts';
import { Button, Card, IconTile, IdChip, PageHeader, RegionBadge, Segmented, Skeleton, StatusPill } from '../components/ui.tsx';
import { Field, FormFooter, SlideOver, fieldCls, firstProblem, inputCls } from '../components/forms.tsx';
import { useApp } from '../components/overlays.tsx';
import { usePoll } from '../poll.ts';
import { useWidth } from '../shell/Shell.tsx';
import { BusyIcon, useBusy } from '../components/copy.tsx';
import { Table, Td } from './Networks.tsx';
import { ago } from '../format.ts';

type Go = (k: string) => void;
type ImageRow = CatalogImage & { present: boolean; custom: boolean };

const STATE_TONE: Record<string, 'green' | 'amber' | 'red' | 'blue' | 'purple' | 'muted'> = {
  running: 'green', pending: 'amber', stopping: 'amber', stopped: 'muted', failed: 'red', terminated: 'muted',
  steady: 'green', scaling: 'blue', deploying: 'purple', deleting: 'amber',
  healthy: 'green', starting: 'amber', unhealthy: 'red',
};
const mem = (b: number) => formatMem(b);
const cpu = (c: number) => `${Number(c.toFixed(2))} CPU`;

/** Where a service answers: on the laptop through 127.0.0.1:8088, elsewhere (phone) through tailscale serve :8443. */
export function serviceUrl(path: string): string {
  const h = window.location.hostname;
  return h === '127.0.0.1' || h === 'localhost' ? `http://127.0.0.1:8088${path}` : `https://${h}:8443${path}`;
}

// ------------------------------------------------------------------ shared data hooks
function useSubnets() {
  const [d, setD] = useState<{ subnets: SubnetView[]; vpcs: VpcView[] } | null>(null);
  usePoll(async (alive) => {
    const [subnets, vpcs] = await Promise.all([api<SubnetView[]>('/v1/subnets'), api<VpcView[]>('/v1/vpcs')]);
    if (alive()) setD({ subnets, vpcs });
  }, 15_000, []);
  return d;
}

function useQuota() {
  const [q, setQ] = useState<QuotaView | null>(null);
  usePoll(async (alive) => { const x = await api<QuotaView>('/v1/quota'); if (alive()) setQ(x); }, 10_000, []);
  return q;
}

/** Phase 6: is the NVIDIA runtime there (g.small can run)? */
function useGpu() {
  const [g, setG] = useState<boolean | null>(null);
  usePoll(async (alive) => { const x = await api<{ gpu: boolean }>('/v1/appsvc/status').catch(() => ({ gpu: false })); if (alive()) setG(x.gpu); }, 60_000, []);
  return g;
}
const GPU_SETUP = 'The GPU isn\u2019t set up for containers yet. In WSL: cd ~/homecloud/ansible && ansible-playbook site.yml -K --tags gpu';
/** Size problems that are about the GPU (image needs it, or the host can't give it yet). */
function gpuProblem(image: string, size: SizeName, gpuReady: boolean | null): string | null {
  const c = catalogImage(image);
  if (c?.gpu && !SIZES[size].gpu) return `${c.title} needs the GPU; pick g.small.`;
  if (SIZES[size].gpu && gpuReady === false) return GPU_SETUP;
  return null;
}

/** Environment variables. Values may be plain text, ssm:/path (Parameter Store) or secret:name[#field] (Secrets Manager). */
export function EnvEditor({ value, onChange }: { value: [string, string][]; onChange: (v: [string, string][]) => void }) {
  const errFor = (k: string, v: string) => (!k && v ? 'Give this variable a name.' : k || v ? checkEnv({ [k]: v }) : null);
  return (
    <div className="grid gap-1.5">
      {value.map(([k, v], i) => {
        const e = errFor(k, v);
        const ref = parseEnvValue(v);
        return (
          <div key={i}>
            <div className="flex gap-1.5 items-center">
              <input value={k} placeholder="NAME" onChange={(x) => onChange(value.map((r, j) => (j === i ? [x.target.value.replace(/[^A-Za-z0-9_]/g, '').toUpperCase(), r[1]] : r)))} spellCheck={false} aria-label="Variable name" className={fieldCls(e, 'font-mono !w-[38%]')} />
              <input value={v} placeholder="value, ssm:/path or secret:name" onChange={(x) => onChange(value.map((r, j) => (j === i ? [r[0], x.target.value] : r)))} spellCheck={false} aria-label="Variable value" className={fieldCls(e, 'font-mono flex-1')} />
              <Button small variant="ghost" aria-label="Remove variable" onClick={() => onChange(value.filter((_, j) => j !== i))}><Trash2 size={13} /></Button>
            </div>
            {e ? <div role="alert" className="text-[12px] text-red mt-1">{e}</div>
              : ref.kind !== 'plain' && <div className="text-[11.5px] text-faint mt-1">Filled in from {ref.kind === 'ssm' ? 'Parameter Store' : 'Secrets Manager'} when the container starts.</div>}
          </div>
        );
      })}
      <div><Button small onClick={() => onChange([...value, ['', '']])}><Plus size={13} />Add variable</Button></div>
    </div>
  );
}
const envObj = (rows: [string, string][]) => Object.fromEntries(rows.filter(([k]) => k));
const envRows = (e: Record<string, string> | undefined): [string, string][] => Object.entries(e ?? {});
const envErr = (rows: [string, string][]) => (rows.some(([k, v]) => !k && v) ? 'Give every variable a name.' : checkEnv(envObj(rows)));

function QuotaMeter({ q, extra }: { q: QuotaView; extra?: { memBytes: number; cpus: number } }) {
  const usedMem = q.used.memBytes / q.limit.memBytes;
  const addMem = extra ? extra.memBytes / q.limit.memBytes : 0;
  const over = extra ? !checkQuota(extra, q.used, q.limit).ok : false;
  return (
    <div className="rounded-xl border border-line bg-surface2 p-3">
      <div className="flex justify-between text-[12px] mb-1.5">
        <span className="label">Workload limit</span>
        <span className="font-mono text-faint">{mem(q.used.memBytes)}{extra ? ` + ${mem(extra.memBytes)}` : ''} of {mem(q.limit.memBytes)} · {cpu(q.used.cpus)}{extra ? ` + ${cpu(extra.cpus)}` : ''} of {cpu(q.limit.cpus)}</span>
      </div>
      <div className="h-2.5 rounded-full bg-surface3 overflow-hidden flex">
        <div style={{ width: `${Math.min(100, usedMem * 100)}%`, background: 'var(--purple)' }} />
        {extra && <div style={{ width: `${Math.min(100 - Math.min(100, usedMem * 100), addMem * 100)}%`, background: over ? 'var(--red)' : 'var(--accent)' }} />}
      </div>
      <div className="text-[11.5px] text-faint mt-1.5">The most RAM and CPU your instances and services may use together (change it on the Hardware page).</div>
    </div>
  );
}

function SizePicker({ value, onChange, q, count = 1, current, gpu = null }: { value: SizeName; onChange: (s: SizeName) => void; q: QuotaView | null; count?: number; current?: { size: SizeName; count: number }; gpu?: boolean | null }) {
  return (
    <div className="grid grid-cols-2 gap-2">
      {SIZE_NAMES.map((n) => {
        const s = SIZES[n];
        const need = { memBytes: s.memBytes * count - (current ? SIZES[current.size].memBytes * current.count : 0), cpus: s.cpus * count - (current ? SIZES[current.size].cpus * current.count : 0) };
        const fits = !q || need.memBytes <= 0 || checkQuota({ memBytes: Math.max(0, need.memBytes), cpus: Math.max(0, need.cpus) }, q.used, q.limit).ok;
        const on = n === value;
        return (
          <button key={n} type="button" onClick={() => onChange(n)} aria-pressed={on}
            className={`text-left rounded-xl border px-3 py-2 ${on ? 'border-accent ring-2 ring-accent-bg bg-surface' : 'border-line bg-surface2 hover:border-line2'}`}>
            <span className="flex items-center justify-between gap-2"><span className="font-mono font-semibold">{n}</span>{!fits ? <StatusPill tone="red">won't fit</StatusPill> : s.gpu ? <StatusPill tone={gpu ? 'green' : 'amber'}>{gpu ? 'GPU ready' : 'GPU: set up first'}</StatusPill> : null}</span>
            <span className="block text-[12px] text-muted">{cpu(s.cpus)} · {mem(s.memBytes)}</span>
            <span className="block text-[11.5px] text-faint">{s.use}</span>
          </button>
        );
      })}
    </div>
  );
}

function ImagePicker({ images, value, onChange }: { images: ImageRow[] | null; value: string; onChange: (ref: string) => void }) {
  const list = images ?? IMAGE_CATALOG.map((i) => ({ ...i, present: false, custom: false }));
  const isCustom = !!value && !IMAGE_CATALOG.some((i) => i.ref === value);
  const [custom, setCustom] = useState(isCustom);
  const err = custom && value ? checkImageRef(value).error : null;
  return (
    <div className="grid gap-2">
      {list.filter((i) => !i.custom).map((i) => {
        const on = !custom && i.ref === value;
        return (
          <button key={i.ref} type="button" onClick={() => { setCustom(false); onChange(i.ref); }} aria-pressed={on}
            className={`text-left rounded-xl border px-3 py-2 flex gap-3 items-start ${on ? 'border-accent ring-2 ring-accent-bg bg-surface' : 'border-line bg-surface2 hover:border-line2'}`}>
            <IconTile tone={i.kind === 'web' || i.kind === 'demo' ? 'blue' : i.kind === 'cache' ? 'purple' : 'green'} size={30}><Box size={15} /></IconTile>
            <span className="min-w-0">
              <span className="flex flex-wrap items-center gap-2"><span className="font-medium">{i.title}</span><span className="font-mono text-[11.5px] text-faint">{i.ref}</span>
                {i.present && <span className="text-[11px] text-green">downloaded</span>}</span>
              <span className="block text-[12px] text-muted">{i.description}</span>
            </span>
          </button>
        );
      })}
      <label className="flex items-center gap-2 text-[12.5px]"><input type="checkbox" checked={custom} onChange={(e) => { setCustom(e.target.checked); onChange(e.target.checked ? '' : IMAGE_CATALOG[0]!.ref); }} />Use another image (Docker Hub or another registry)</label>
      {custom && (
        <Field label="Image" hint="name:tag with an exact version, e.g. httpd:2.4-alpine or ghcr.io/me/app:1.2.0" error={err}>
          <input value={value} onChange={(e) => onChange(e.target.value.trim())} placeholder="httpd:2.4-alpine" spellCheck={false} aria-invalid={!!err} className={fieldCls(err, 'font-mono')} />
        </Field>
      )}
    </div>
  );
}

function SubnetSelect({ value, onChange, data, hint }: { value: string; onChange: (id: string) => void; data: { subnets: SubnetView[]; vpcs: VpcView[] } | null; hint?: string }) {
  const ready = (data?.subnets ?? []).filter((s) => s.state === 'available' || s.state === 'drifted');
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={inputCls} aria-label="Subnet">
      {ready.length === 0 && <option value="">No subnet yet: create a VPC and a subnet first</option>}
      {data?.vpcs.map((v) => (
        <optgroup key={v.id} label={`${v.name} · ${v.cidr}`}>
          {ready.filter((s) => s.vpcId === v.id).map((s) => <option key={s.id} value={s.id}>{s.name} ({s.type}) · {s.cidr}</option>)}
        </optgroup>
      ))}
      {hint && <option disabled>{hint}</option>}
    </select>
  );
}

function useImages() {
  const [images, setImages] = useState<ImageRow[] | null>(null);
  usePoll(async (alive) => { const x = await api<ImageRow[]>('/v1/images'); if (alive()) setImages(x); }, 30_000, []);
  return images;
}

function Events({ path }: { path: string }) {
  const [rows, setRows] = useState<AuditEntry[] | null>(null);
  usePoll(async (alive) => { const x = await api<AuditEntry[]>(path); if (alive()) setRows(x); }, 5000, [path]);
  if (!rows) return <Skeleton className="h-24" />;
  if (rows.length === 0) return <Card className="text-muted">No events yet.</Card>;
  return (
    <Card className="!p-0 overflow-hidden">
      <Table head={['When', 'Who', 'What', 'Detail']}>
        {rows.map((e) => (
          <tr key={e.id}>
            <Td><span title={new Date(e.ts).toLocaleString()}>{ago(e.ts)}</span></Td>
            <Td>{e.actor}</Td>
            <Td><span className={`font-mono text-[12px] ${e.result === 'FAILED' ? 'text-red' : 'text-accent'}`}>{e.action}</span></Td>
            <Td>{e.detail}</Td>
          </tr>
        ))}
      </Table>
    </Card>
  );
}

function Logs({ path }: { path: string }) {
  const [d, setD] = useState<{ lines: string; note: string | null } | null>(null);
  const [live, setLive] = useState(true);
  usePoll(async (alive) => { if (!live && d) return; const x = await api<{ lines: string; note: string | null }>(path); if (alive()) setD(x); }, 5000, [path, live]);
  const { busy, run } = useBusy();
  const refresh = () => run(async () => { const x = await api<{ lines: string; note: string | null }>(path); setD(x); });
  return (
    <Card>
      <div className="flex items-center justify-between mb-2">
        <span className="label">Last 200 lines{live ? ' · refreshes every 5 s' : ''}</span>
        <span className="flex gap-2"><Button small onClick={() => setLive((x) => !x)}>{live ? 'Pause' : 'Resume'}</Button><Button small disabled={busy} onClick={() => void refresh()}><BusyIcon busy={busy} size={13} />{busy ? 'Refreshing…' : 'Refresh'}</Button></span>
      </div>
      {!d ? <Skeleton className="h-24" /> : d.note && !d.lines ? <div className="text-muted text-[12.5px]">{d.note}</div> : (
        <pre className="text-[11.5px] font-mono bg-surface2 border border-line rounded-lg p-3 overflow-auto max-h-[420px] whitespace-pre-wrap break-all">{d.lines || '(no output yet)'}</pre>
      )}
    </Card>
  );
}

// ================================================================== instances
export function InstanceList({ go }: { go: Go }) {
  const [rows, setRows] = useState<InstanceView[] | null>(null);
  const [launching, setLaunching] = useState(() => !!sessionStorage.getItem('hc-launch-image'));
  const narrow = useWidth() < 640;
  const changing = !!rows?.some((r) => ['pending', 'stopping'].includes(r.state));
  const reload = usePoll(async (alive) => { const x = await api<InstanceView[]>('/v1/instances'); if (alive()) setRows(x); }, changing ? 2500 : 8000, []);
  return (
    <>
      <PageHeader title="Instances" sub="Single machines (containers) you start, stop and size. Each one lives in a subnet. AWS: EC2"
        actions={<Button variant="primary" onClick={() => setLaunching(true)}><Plus size={14} />Launch instance</Button>} />
      {!rows ? <Skeleton className="h-40" /> : rows.length === 0 ? (
        <Card className="!py-8 flex flex-col items-center text-center gap-3">
          <IconTile size={44}><Server size={20} /></IconTile>
          <div className="text-[16px] font-semibold">Launch your first instance</div>
          <div className="text-muted max-w-[520px]">Pick an image (what runs), a size (how much CPU and RAM) and a subnet (which network). Try <b>nginx</b>, <b>t.micro</b>, in a private subnet.</div>
          <Button variant="primary" onClick={() => setLaunching(true)}><Plus size={14} />Launch instance</Button>
        </Card>
      ) : narrow ? (
        <div className="grid gap-2">
          {rows.map((r) => (
            <Card key={r.id} className="!p-3 cursor-pointer" >
              <button className="w-full text-left" onClick={() => go(`instances/${r.id}`)}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0"><div className="font-medium">{r.name}</div><div className="font-mono text-[12px] text-faint">{r.image} · {r.size}</div></div>
                  <StatusPill tone={STATE_TONE[r.state] ?? 'muted'}>{r.state}</StatusPill>
                </div>
                <div className="font-mono text-[12px] mt-1">{r.ip ?? '(no address)'}</div>
                {r.stateDetail && <div className="text-[11.5px] text-faint mt-1">{r.stateDetail}</div>}
              </button>
            </Card>
          ))}
        </div>
      ) : (
        <Card className="!p-0 overflow-hidden">
          <Table head={['Name', 'State', 'Image', 'Size', 'Private IP', 'Restarts', 'Launched']}>
            {rows.map((r) => (
              <tr key={r.id} className="hover:bg-surface2 cursor-pointer" onClick={() => go(`instances/${r.id}`)}>
                <Td><div className="font-medium text-accent">{r.name}</div><div className="mt-0.5" onClick={(e) => e.stopPropagation()}><IdChip id={r.id} /></div></Td>
                <Td><StatusPill tone={STATE_TONE[r.state] ?? 'muted'}>{r.state}</StatusPill>{r.stateDetail && <div className="text-[11.5px] text-faint mt-1 max-w-[260px]">{r.stateDetail}</div>}</Td>
                <Td mono>{r.image}</Td>
                <Td mono>{r.size}</Td>
                <Td mono>{r.ip ?? '—'}</Td>
                <Td>{r.restarts}</Td>
                <Td>{ago(r.createdAt)}</Td>
              </tr>
            ))}
          </Table>
        </Card>
      )}
      <BurstRow go={go} />
      {launching && <LaunchInstance taken={(rows ?? []).filter((r) => r.desired !== 'terminated').map((r) => r.name)} onClose={() => { sessionStorage.removeItem('hc-launch-image'); setLaunching(false); }}
        onDone={(id) => { sessionStorage.removeItem('hc-launch-image'); setLaunching(false); reload(); go(`instances/${id}`); }} />}
    </>
  );
}

/** Phase 7: the burst EC2 in ap-south-1, listed with your home instances (managed on the AWS page). */
function BurstRow({ go }: { go: Go }) {
  const [b, setB] = useState<BurstView | null>(null);
  usePoll(async (alive) => { const x = await api<BurstView>('/v1/aws/burst').catch(() => null); if (alive()) setB(x); }, 30_000, []);
  if (!b?.exists) return null;
  return (
    <Card className="!py-3 flex items-center gap-3 flex-wrap text-[12.5px]">
      <RegionBadge region="ap-south-1" />
      <span className="font-medium">{b.tailnetName}</span>
      <StatusPill tone={b.state === 'running' ? 'green' : b.state === 'stopped' ? 'muted' : 'blue'}>{b.state}</StatusPill>
      <span className="font-mono text-faint">{b.type} · {b.market} · {b.privateIp ?? '—'}</span>
      {b.state === 'running' && b.usdPerHour !== null && <span className="text-faint">≈ ${b.usdPerHour.toFixed(4)}/h · stops at {b.autoStopAt}</span>}
      <Button small className="ml-auto" onClick={() => go('aws')}>Manage on the AWS page</Button>
    </Card>
  );
}

const subnetSummary = (s: SubnetView | undefined) => (s ? <>{s.name} · <span className="font-mono">{s.cidr}</span> · {s.type}</> : '');

function LaunchInstance({ taken, onClose, onDone }: { taken: string[]; onClose: () => void; onDone: (id: string) => void }) {
  const { toast } = useApp();
  const images = useImages();
  const subnets = useSubnets();
  const q = useQuota();
  const [name, setName] = useState(() => { for (let i = 1; ; i++) if (!taken.includes(`web-${i}`)) return `web-${i}`; });
  const [image, setImageRaw] = useState(() => sessionStorage.getItem('hc-launch-image') ?? 'nginx:1.27-alpine');
  const [size, setSize] = useState<SizeName>(() => (catalogImage(sessionStorage.getItem('hc-launch-image') ?? '')?.gpu ? 'g.small' : 't.micro'));
  const [env, setEnv] = useState<[string, string][]>(() => envRows(catalogImage(sessionStorage.getItem('hc-launch-image') ?? '')?.env));
  const gpu = useGpu();
  const setImage = (r: string) => { setImageRaw(r); const c = catalogImage(r); if (c?.gpu) setSize('g.small'); else if (c && c.minSize !== 't.nano' && SIZES[size].memBytes < SIZES[c.minSize].memBytes) setSize(c.minSize); setEnv(envRows(c?.env)); };
  const [subnetPick, setSubnet] = useState('');
  const [busy, setBusy] = useState(false);
  const [vols, setVols] = useState<VolumeView[] | null>(null);
  const [volId, setVolId] = useState('');
  const [volPath, setVolPath] = useState('/data');
  usePoll(async (alive) => { const v = await api<VolumeView[]>('/v1/volumes').catch(() => []); if (alive()) setVols(v.filter((x) => !x.instanceId)); }, 30_000, []);
  const volPathErr = volId ? checkMountPath(volPath).error : null;
  const ready = (subnets?.subnets ?? []).filter((s) => s.state === 'available' || s.state === 'drifted');
  const subnetId = ready.some((s) => s.id === subnetPick) ? subnetPick : (ready.find((s) => s.type === 'private')?.id ?? ready[0]?.id ?? '');
  const nameCheck = checkName(name, taken);
  const imgErr = checkImageRef(image).error;
  const need = { memBytes: SIZES[size].memBytes, cpus: SIZES[size].cpus };
  const quotaErr = q ? checkQuota(need, q.used, q.limit).error : null;
  const eErr = envErr(env);
  const problem = firstProblem([['Name', nameCheck.error], ['Image', imgErr], ['Subnet', !subnets ? 'Loading your subnets…' : !subnetId ? 'Create a VPC and a subnet first (Network → VPCs).' : null], ['Size', gpuProblem(image, size, gpu) ?? quotaErr], ['Environment', eErr], ['Volume folder', volPathErr]]);
  async function submit() {
    setBusy(true);
    try {
      const r = await api<InstanceView>('/v1/instances', { method: 'POST', body: { name, image, size, subnetId, env: envObj(env), volumes: volId ? [{ volumeId: volId, path: volPath }] : undefined } });
      toast(`Launching ${r.name}…`);
      onDone(r.id);
    } catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
  }
  return (
    <SlideOver title="Launch instance" sub="One container with its own CPU and RAM, in one of your subnets." onClose={onClose}
      summary={[
        { label: 'Name', value: name },
        { label: 'Image (AMI)', value: <span className="font-mono">{image}</span> },
        { label: 'Size (instance type)', value: <>{size} · {SIZES[size].cpus} vCPU · {mem(SIZES[size].memBytes)}</> },
        { label: 'Subnet', value: subnetSummary(ready.find((s) => s.id === subnetId)) },
        { label: 'Environment variables', value: env.filter(([k]) => k).length ? `${env.filter(([k]) => k).length} set` : 'none' },
        { label: 'Storage (volume)', value: volId ? <>{(vols ?? []).find((v) => v.id === volId)?.name} at <span className="font-mono">{volPath}</span></> : 'none (data goes when it is terminated)' },
      ]}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={submit}>{busy ? 'Launching…' : 'Launch'}</Button></FormFooter>}>
      <Field label="Name" hint="Also its DNS name inside the subnet: <name>.home.internal" error={name ? nameCheck.error : null} fix={nameCheck.fix} onFix={setName}>
        <input value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!(name && nameCheck.error)} className={fieldCls(name ? nameCheck.error : null)} />
      </Field>
      <div><div className="text-[12.5px] font-medium mb-1">Image <span className="text-faint font-normal">(what runs · AWS: AMI)</span></div><ImagePicker images={images} value={image} onChange={setImage} /></div>
      <div><div className="text-[12.5px] font-medium mb-1">Size <span className="text-faint font-normal">(AWS: instance type)</span></div><SizePicker value={size} onChange={setSize} q={q} gpu={gpu} />
        {gpuProblem(image, size, gpu) && <div role="alert" className="text-[12px] text-red mt-1.5">{gpuProblem(image, size, gpu)}</div>}</div>
      {q && <QuotaMeter q={q} extra={need} />}
      <Field group label="Environment variables (optional)" hint="Plain values, ssm:/path from Parameter Store, or secret:name from Secrets Manager.">
        <EnvEditor value={env} onChange={setEnv} />
      </Field>
      <Field label="Subnet" hint="Private is the usual choice: out to the internet, nothing comes in." error={subnets && !subnetId ? 'Create a VPC and a subnet first (Network → VPCs).' : null}>
        <SubnetSelect value={subnetId} onChange={setSubnet} data={subnets} />
      </Field>
      <Field label="Volume (optional)" hint="A disk whose data outlives this instance (Storage → Volumes). AWS: EBS">
        <select value={volId} onChange={(e) => setVolId(e.target.value)} className={inputCls}>
          <option value="">No volume</option>
          {(vols ?? []).map((v) => <option key={v.id} value={v.id}>{v.name} · {formatMem(v.quotaBytes)}</option>)}
        </select>
      </Field>
      {volId && (
        <Field label="Folder inside the instance" error={volPathErr}>
          <input value={volPath} onChange={(e) => setVolPath(e.target.value.trim())} aria-invalid={!!volPathErr} className={fieldCls(volPathErr, 'font-mono')} />
        </Field>
      )}
    </SlideOver>
  );
}

export function InstanceDetail({ id, go }: { id: string; go: Go }) {
  const { toast, confirm } = useApp();
  const [r, setR] = useState<InstanceView | null>(null);
  const [vols, setVols] = useState<VolumeView[]>([]);
  usePoll(async (alive) => { const v = await api<VolumeView[]>('/v1/volumes').catch(() => []); if (alive()) setVols(v.filter((x) => x.instanceId === id)); }, 15_000, [id]);
  const [err, setErr] = useState<string | null>(null);
  const [tab, setTab] = useState<'events' | 'logs'>('events');
  const [busy, setBusy] = useState(false);
  const changing = !!r && ['pending', 'stopping'].includes(r.state);
  const reload = usePoll(async (alive) => {
    try { const x = await api<InstanceView>(`/v1/instances/${id}`); if (alive()) { setR(x); setErr(null); } }
    catch (e) { if (alive()) setErr((e as Error).message); }
  }, changing ? 2000 : 6000, [id]);
  if (err && !r) return <Card className="text-red">Couldn’t load this instance: {err} <Button small onClick={() => go('instances')}>Back to instances</Button></Card>;
  if (!r) return <Skeleton className="h-64" />;
  const act = async (verb: 'start' | 'stop' | 'reboot') => {
    setBusy(true);
    try { await api(`/v1/instances/${id}/${verb}`, { method: 'POST' }); toast(verb === 'start' ? `Starting ${r.name}` : verb === 'stop' ? `Stopping ${r.name}` : `Rebooting ${r.name}`); reload(); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  };
  const terminated = r.desired === 'terminated';
  return (
    <>
      <PageHeader title={r.name} chip={<IdChip id={r.id} />}
        sub={<><StatusPill tone={STATE_TONE[r.state] ?? 'muted'}>{r.state}</StatusPill> <span className="font-mono">{r.image}</span> · {r.size} · <RegionBadge region="home-1" /></>}
        actions={terminated ? <Button onClick={() => go('instances')}>All instances</Button> : (
          <>
            {r.desired === 'stopped' || r.state === 'failed'
              ? <Button variant="primary" disabled={busy} onClick={() => act('start')}><Play size={14} />Start</Button>
              : <Button disabled={busy} onClick={() => act('stop')}><Square size={14} />Stop</Button>}
            <Button disabled={busy || r.state !== 'running'} title={r.state !== 'running' ? 'Only a running instance can be rebooted' : undefined} onClick={() => act('reboot')}><RotateCcw size={14} />Reboot</Button>
            <Button variant="danger" onClick={() => confirm({
              title: `Terminate ${r.name}?`, danger: true, typeToConfirm: r.name, confirmLabel: 'Terminate',
              body: 'Its container is removed for good. Anything written inside it is lost (volumes arrive in Phase 4).',
              onConfirm: async () => { await api(`/v1/instances/${id}`, { method: 'DELETE' }); toast(`Terminating ${r.name}`); reload(); },
            })}><Trash2 size={14} />Terminate</Button>
          </>
        )} />
      {r.stateDetail && <Card className={`!py-2.5 text-[12.5px] ${r.state === 'failed' ? 'text-red' : 'text-muted'}`}>{r.stateDetail}</Card>}
      <Card>
        <div className="grid gap-x-6 gap-y-2 text-[12.5px]" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 220px), 1fr))' }}>
          {([
            ['Private IP', r.ip ?? '—'], ['DNS name (inside its subnet)', r.dnsName], ['Size', `${r.size} · ${cpu(SIZES[r.size].cpus)} · ${mem(SIZES[r.size].memBytes)}`],
            ['Port', r.port ? String(r.port) : 'none'], ['Automatic restarts', String(r.restarts)], ['Running since', r.startedAt && r.state === 'running' ? ago(r.startedAt) : '—'],
            ['Wanted state', r.desired], ['Subnet', r.subnetId],
            ['Volumes', vols.length ? vols.map((v) => `${v.name} at ${v.mountPath}`).join(', ') : 'none'],
            ['GPU', r.gpu ? 'GTX 1650 Ti (shared)' : 'none'],
            ['Environment', Object.keys(r.env ?? {}).length ? Object.entries(r.env).map(([k, v]) => `${k}=${v}`).join('  ') : 'none'],
          ] as const).map(([k, v]) => <div key={k}><div className="label">{k}</div><div className="font-mono break-all">{v}</div></div>)}
        </div>
      </Card>
      <Segmented value={tab} onChange={setTab} options={[{ value: 'events', label: 'Events' }, { value: 'logs', label: 'Logs' }]} />
      {tab === 'events' ? <Events path={`/v1/instances/${id}/events`} /> : <Logs path={`/v1/instances/${id}/logs`} />}
    </>
  );
}

// ================================================================== services
export function ServiceList({ go }: { go: Go }) {
  const [rows, setRows] = useState<ServiceView[] | null>(null);
  const [creating, setCreating] = useState(false);
  const busy = !!rows?.some((r) => r.state !== 'steady' && r.state !== 'failed');
  const reload = usePoll(async (alive) => { const x = await api<ServiceView[]>('/v1/services'); if (alive()) setRows(x); }, busy ? 2500 : 8000, []);
  return (
    <>
      <PageHeader title="Services" sub="Keep N copies of an app running. Broken copies are replaced, updates roll out one copy at a time. AWS: ECS service + load balancer"
        actions={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create service</Button>} />
      {!rows ? <Skeleton className="h-40" /> : rows.length === 0 ? (
        <Card className="!py-8 flex flex-col items-center text-center gap-3">
          <IconTile size={44}><Layers size={20} /></IconTile>
          <div className="text-[16px] font-semibold">Create your first service</div>
          <div className="text-muted max-w-[560px]">Try <b>whoami</b>, size <b>t.nano</b>, <b>1 copy</b>, in a <b>public</b> subnet. Then scale it to 3 and refresh its page: each copy answers with its own name.</div>
          <Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create service</Button>
        </Card>
      ) : (
        <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 340px), 1fr))' }}>
          {rows.map((s) => {
            const healthy = s.copies.filter((c) => c.state === 'healthy').length;
            return (
              <Card key={s.id} className="!p-0 overflow-hidden">
                <button className="w-full text-left p-4 hover:bg-surface2" onClick={() => go(`services/${s.id}`)}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0"><div className="font-semibold text-accent">{s.name}</div><div className="font-mono text-[12px] text-faint break-all">{s.image} · {s.size} · rev {s.revision}</div></div>
                    <StatusPill tone={STATE_TONE[s.state] ?? 'muted'}>{s.state}</StatusPill>
                  </div>
                  <div className="flex items-center gap-1.5 mt-3">
                    {Array.from({ length: Math.max(s.desiredCount, s.copies.length) }, (_, i) => {
                      const c = s.copies[i];
                      return <span key={i} className="h-3 flex-1 max-w-[42px] rounded" title={c ? `${c.name}: ${c.state}` : 'missing'} style={{ background: c ? `var(--${STATE_TONE[c.state] === 'muted' ? 'surface3' : STATE_TONE[c.state]})` : 'var(--surface3)' }} />;
                    })}
                  </div>
                  <div className="text-[12px] text-muted mt-2">{healthy} of {s.desiredCount} copies healthy{s.url ? ' · behind the load balancer' : ' · internal only'}</div>
                </button>
              </Card>
            );
          })}
        </div>
      )}
      {creating && <CreateService taken={(rows ?? []).map((r) => r.name)} onClose={() => setCreating(false)} onDone={(id) => { setCreating(false); reload(); go(`services/${id}`); }} />}
    </>
  );
}

function CreateService({ taken, onClose, onDone }: { taken: string[]; onClose: () => void; onDone: (id: string) => void }) {
  const { toast } = useApp();
  const images = useImages();
  const subnets = useSubnets();
  const q = useQuota();
  const [name, setName] = useState(taken.includes('web') ? '' : 'web');
  const [image, setImageRaw] = useState('traefik/whoami:v1.10.3');
  const [size, setSize] = useState<SizeName>('t.nano');
  const [env, setEnv] = useState<[string, string][]>([]);
  const gpu = useGpu();
  const setImage = (r: string) => { setImageRaw(r); const c = catalogImage(r); if (c?.gpu) setSize('g.small'); setEnv(envRows(c?.env)); };
  const [count, setCount] = useState(1);
  const [healthPath, setHealthPath] = useState('/');
  const [subnetPick, setSubnet] = useState('');
  const [busy, setBusy] = useState(false);
  const ready = (subnets?.subnets ?? []).filter((s) => s.state === 'available' || s.state === 'drifted');
  const subnetId = ready.some((s) => s.id === subnetPick) ? subnetPick : (ready.find((s) => s.type === 'public')?.id ?? ready[0]?.id ?? '');
  const sub = ready.find((s) => s.id === subnetId);
  const nameCheck = checkName(name, taken);
  const imgErr = checkImageRef(image).error;
  const need = { memBytes: SIZES[size].memBytes * count, cpus: SIZES[size].cpus * count };
  const quotaErr = q ? checkQuota(need, q.used, q.limit).error : null;
  const hpErr = /^\/[\w\-./]*$/.test(healthPath) ? null : 'Start with "/", e.g. /health.';
  const eErr = envErr(env);
  const problem = firstProblem([['Name', nameCheck.error], ['Image', imgErr], ['Subnet', !subnets ? 'Loading your subnets…' : !subnetId ? 'Create a VPC and a subnet first (Network → VPCs).' : null], ['Copies × size', gpuProblem(image, size, gpu) ?? quotaErr], ['Environment', eErr], ['Health check', hpErr]]);
  async function submit() {
    setBusy(true);
    try {
      const r = await api<ServiceView>('/v1/services', { method: 'POST', body: { name, image, size, subnetId, desiredCount: count, healthPath, env: envObj(env) } });
      toast(`Creating ${r.name}…`);
      onDone(r.id);
    } catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
  }
  return (
    <SlideOver title="Create service" sub="N identical copies. HomeCloud keeps them running and spreads traffic across them."
      summary={[
        { label: 'Name', value: name },
        { label: 'Image', value: <span className="font-mono">{image}</span> },
        { label: 'Copies × size', value: <>{count} × {size} = {+(SIZES[size].cpus * count).toFixed(2)} vCPU · {mem(SIZES[size].memBytes * count)}</> },
        { label: 'Subnet', value: subnetSummary(sub) },
        { label: 'Health check', value: <span className="font-mono">{healthPath}</span> },
        { label: 'Address', value: name ? <span className="font-mono">/svc/{name}/</span> : '' },
      ]}
      onClose={onClose}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={submit}>{busy ? 'Creating…' : 'Create service'}</Button></FormFooter>}>
      <Field label="Name" hint="Its address: /svc/<name>/ on the load balancer, <name>.home.internal inside the subnet" error={name ? nameCheck.error : null} fix={nameCheck.fix} onFix={setName}>
        <input value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!(name && nameCheck.error)} className={fieldCls(name ? nameCheck.error : null)} />
      </Field>
      <div><div className="text-[12.5px] font-medium mb-1">Image</div><ImagePicker images={images} value={image} onChange={setImage} /></div>
      <div><div className="text-[12.5px] font-medium mb-1">Size of each copy</div><SizePicker value={size} onChange={setSize} q={q} count={count} gpu={gpu} />
        {gpuProblem(image, size, gpu) && <div role="alert" className="text-[12px] text-red mt-1.5">{gpuProblem(image, size, gpu)}</div>}</div>
      <Field label={`Copies: ${count}`} hint="AWS: desired count">
        <input type="range" min={1} max={10} value={count} onChange={(e) => setCount(Number(e.target.value))} className="w-full accent-[var(--accent)]" aria-label="Copies" />
      </Field>
      {q && <QuotaMeter q={q} extra={need} />}
      <Field label="Subnet" hint={sub?.type === 'public' ? 'Public: the load balancer serves it on /svc/<name>/.' : 'Not public: reachable only inside its VPC (no load balancer).'} error={subnets && !subnetId ? 'Create a VPC and a subnet first (Network → VPCs).' : null}>
        <SubnetSelect value={subnetId} onChange={setSubnet} data={subnets} />
      </Field>
      <Field label="Health check path" hint="The load balancer asks this every 3 s; a copy that fails for 30 s is replaced." error={hpErr}>
        <input value={healthPath} onChange={(e) => setHealthPath(e.target.value.trim())} aria-invalid={!!hpErr} className={fieldCls(hpErr, 'font-mono')} />
      </Field>
      <Field group label="Environment variables (optional)" hint="Changing them later is a new revision, rolled out one copy at a time.">
        <EnvEditor value={env} onChange={setEnv} />
      </Field>
    </SlideOver>
  );
}

const TASK_LABEL: Record<TaskState, string> = { starting: 'starting', running: 'running', healthy: 'healthy', unhealthy: 'failing health check', stopping: 'draining' };

export function ServiceDetail({ id, go }: { id: string; go: Go }) {
  const { toast, confirm } = useApp();
  const q = useQuota();
  const [s, setS] = useState<ServiceView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tab, setTab] = useState<'copies' | 'deploy' | 'events' | 'logs'>('copies');
  const [target, setTarget] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const moving = !!s && s.state !== 'steady' && s.state !== 'failed';
  const reload = usePoll(async (alive) => {
    try { const x = await api<ServiceView>(`/v1/services/${id}`); if (alive()) { setS(x); setErr(null); } }
    catch (e) { if (alive()) setErr((e as Error).message); }
  }, moving ? 2000 : 6000, [id]);
  if (err && !s) return <Card className="text-red">Couldn’t load this service: {err} <Button small onClick={() => go('services')}>Back to services</Button></Card>;
  if (!s) return <Skeleton className="h-64" />;
  const count = target ?? s.desiredCount;
  const extra = { memBytes: SIZES[s.size].memBytes * Math.max(0, count - s.desiredCount), cpus: SIZES[s.size].cpus * Math.max(0, count - s.desiredCount) };
  const scaleErr = q && count > s.desiredCount ? checkQuota(extra, q.used, q.limit).error : null;
  const post = async (path: string, body: object | undefined, msg: string) => {
    setBusy(true);
    try { await api(`/v1/services/${id}/${path}`, { method: 'POST', body }); toast(msg); reload(); return true; }
    catch (e) { toast((e as Error).message, 'error'); return false; } finally { setBusy(false); }
  };
  const healthy = s.copies.filter((c) => c.state === 'healthy').length;
  const prev = s.revisions.find((r) => r.rev < s.revision && (r.image !== s.image || r.size !== s.size));
  return (
    <>
      <PageHeader title={s.name} chip={<IdChip id={s.id} />}
        sub={<><StatusPill tone={STATE_TONE[s.state] ?? 'muted'}>{s.state}</StatusPill> <span className="font-mono">{s.image}</span> · {s.size} · revision {s.revision} · <RegionBadge region="home-1" /></>}
        actions={<>
          {s.state === 'failed' && <Button variant="primary" disabled={busy} onClick={() => post('retry', undefined, 'Trying again')}><RefreshCw size={14} />Retry</Button>}
          <Button onClick={() => go('services')}>All services</Button>
          <Button variant="danger" onClick={() => confirm({
            title: `Delete service ${s.name}?`, danger: true, typeToConfirm: s.name, confirmLabel: 'Delete service',
            body: `All ${s.copies.length} copies are stopped and removed${s.url ? ', and the load balancer stops serving it' : ''}.`,
            onConfirm: async () => { await api(`/v1/services/${id}`, { method: 'DELETE' }); toast(`Deleting ${s.name}`); go('services'); },
          })}><Trash2 size={14} />Delete</Button>
        </>} />
      <Card className={`!py-2.5 text-[12.5px] ${s.state === 'failed' ? 'text-red' : 'text-muted'}`}>{s.stateDetail ?? `${healthy} of ${s.desiredCount} copies healthy`}</Card>
      {s.url ? (
        <Card className="flex flex-wrap items-center gap-3 !py-3">
          <div className="flex-1 min-w-[240px]">
            <div className="label">Open it</div>
            <a href={serviceUrl(s.url)} target="_blank" rel="noreferrer" className="font-mono text-accent break-all">{serviceUrl(s.url)}</a>
            <div className="text-[11.5px] text-faint mt-0.5">Through the load balancer (AWS: ALB). Refresh a few times: copies take turns. Inside the subnet: <span className="font-mono">{s.dnsName}</span></div>
          </div>
          <a href={serviceUrl(s.url)} target="_blank" rel="noreferrer"><Button><ExternalLink size={14} />Open</Button></a>
        </Card>
      ) : (
        <Card className="!py-2.5 text-[12.5px] text-muted">Internal only: not in a public subnet{s.port ? '' : ', and the image has no web port'}. Other machines in its subnet reach it as <span className="font-mono">{s.dnsName}</span>.</Card>
      )}
      <Segmented value={tab} onChange={setTab} options={[
        { value: 'copies', label: `Copies (${s.copies.length})` }, { value: 'deploy', label: 'Deploy & roll back' }, { value: 'events', label: 'Events' }, { value: 'logs', label: 'Logs' },
      ]} />
      {tab === 'copies' && (
        <>
          <Card>
            <div className="flex flex-wrap items-end gap-3">
              <div className="flex-1 min-w-[220px]">
                <div className="label mb-1">Copies wanted: <b className="text-fg">{count}</b>{count !== s.desiredCount && <span className="text-faint"> (now {s.desiredCount})</span>}</div>
                <input type="range" min={0} max={10} value={count} onChange={(e) => setTarget(Number(e.target.value))} className="w-full accent-[var(--accent)]" aria-label="Copies wanted" />
              </div>
              <Button variant="primary" disabled={busy || count === s.desiredCount || !!scaleErr} onClick={async () => { if (await post('scale', { desiredCount: count }, `Scaling ${s.name} to ${count}`)) setTarget(null); }}>Scale to {count}</Button>
            </div>
            {scaleErr && <div role="status" className="mt-2 text-[12px] text-red">{scaleErr}</div>}
            {q && count > s.desiredCount && !scaleErr && <div className="mt-3"><QuotaMeter q={q} extra={extra} /></div>}
          </Card>
          <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 230px), 1fr))' }}>
            {s.copies.map((c) => (
              <Card key={c.id} className="!p-3">
                <div className="flex items-center justify-between gap-2"><span className="font-mono text-[12px] truncate" title={c.name}>{c.name.replace(`hc-${s.id}-`, '')}</span><StatusPill tone={STATE_TONE[c.state] ?? 'muted'}>{TASK_LABEL[c.state]}</StatusPill></div>
                <div className="font-mono text-[12px] mt-1">{c.ip ?? '—'}</div>
                <div className="text-[11.5px] text-faint">revision {c.rev}{c.startedAt ? ` · up ${ago(c.startedAt).replace(' ago', '')}` : ''}</div>
              </Card>
            ))}
            {s.copies.length === 0 && <Card className="text-muted">No copies yet.</Card>}
          </div>
        </>
      )}
      {tab === 'deploy' && <Deploy s={s} q={q} busy={busy} onDeploy={(b) => post('deploy', b, `Deploying ${s.name}…`)} onRollback={prev ? () => post('rollback', undefined, `Rolling back ${s.name} to revision ${prev.rev}`) : null} prevRev={prev?.rev ?? null} />}
      {tab === 'events' && <Events path={`/v1/services/${id}/events`} />}
      {tab === 'logs' && <Logs path={`/v1/services/${id}/logs`} />}
    </>
  );
}

function Deploy({ s, q, busy, onDeploy, onRollback, prevRev }: {
  s: ServiceView; q: QuotaView | null; busy: boolean; onDeploy: (b: { image: string; size: SizeName }) => Promise<boolean>; onRollback: (() => void) | null; prevRev: number | null;
}) {
  const images = useImages();
  const [image, setImage] = useState(s.image);
  const [size, setSize] = useState<SizeName>(s.size);
  const same = image === s.image && size === s.size;
  const extra = { memBytes: Math.max(0, (SIZES[size].memBytes - SIZES[s.size].memBytes) * s.desiredCount), cpus: Math.max(0, (SIZES[size].cpus - SIZES[s.size].cpus) * s.desiredCount) };
  const quotaErr = q && extra.memBytes > 0 ? checkQuota(extra, q.used, q.limit).error : null;
  const problem = same ? 'Pick a different image or size to deploy.' : checkImageRef(image).error ?? quotaErr;
  return (
    <>
      <Card>
        <div className="font-semibold mb-1">Deploy a new version</div>
        <div className="text-[12.5px] text-muted mb-3">HomeCloud starts one new copy, waits until it is healthy, then retires one old copy, and repeats. Traffic keeps flowing the whole time. AWS: rolling update</div>
        <div className="grid gap-4 lg:grid-cols-2">
          <div><div className="text-[12.5px] font-medium mb-1">Image</div><ImagePicker images={images} value={image} onChange={setImage} /></div>
          <div><div className="text-[12.5px] font-medium mb-1">Size of each copy</div><SizePicker value={size} onChange={setSize} q={q} count={s.desiredCount} current={{ size: s.size, count: s.desiredCount }} /></div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 mt-3">
          {problem && <span role="status" className="mr-auto text-[12px] text-red">{problem}</span>}
          <Button variant="primary" disabled={busy || !!problem} onClick={() => void onDeploy({ image, size })}>Deploy revision {s.revision + 1}</Button>
        </div>
      </Card>
      <Card className="!p-0 overflow-hidden">
        <div className="px-4 py-3 border-b border-line flex flex-wrap items-center gap-2">
          <span className="font-semibold flex-1">Revisions</span>
          <Button disabled={busy || !onRollback} title={onRollback ? undefined : 'No earlier, different version yet'} onClick={() => onRollback?.()}><Undo2 size={14} />{prevRev ? `Roll back to revision ${prevRev}` : 'Roll back'}</Button>
        </div>
        <Table head={['Revision', 'Image', 'Size', 'Created']}>
          {s.revisions.map((r) => (
            <tr key={r.rev}><Td>{r.rev}{r.rev === s.revision && <span className="ml-2"><StatusPill tone="green">current</StatusPill></span>}</Td><Td mono>{r.image}</Td><Td mono>{r.size}</Td><Td>{ago(r.createdAt)}</Td></tr>
          ))}
        </Table>
      </Card>
    </>
  );
}

// ================================================================== images + dns
export function ImagesPage({ go }: { go: Go }) {
  const images = useImages();
  return (
    <>
      <PageHeader title="Images" sub="The starting point of an instance or service, pinned to an exact version so it never changes under you. Downloaded on first use. AWS: AMI / ECR" />
      <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 320px), 1fr))' }}>
        {(images ?? IMAGE_CATALOG.map((i) => ({ ...i, present: false, custom: false }))).map((i) => (
          <Card key={i.ref} className="flex flex-col gap-2">
            <div className="flex items-start gap-3">
              <IconTile tone={i.custom ? 'orange' : 'blue'}><Box size={16} /></IconTile>
              <div className="min-w-0 flex-1"><div className="font-semibold">{i.title}</div><div className="font-mono text-[12px] text-faint break-all">{i.ref}</div></div>
              {i.present ? <StatusPill tone="green">downloaded</StatusPill> : <StatusPill tone="muted">not yet</StatusPill>}
            </div>
            <div className="text-[12.5px] text-muted flex-1">{i.description}</div>
            <div className="flex items-center justify-between text-[12px] text-faint">
              <span>{i.port ? `port ${i.port}` : 'no web port'} · from {i.minSize}</span>
              <Button small onClick={() => { sessionStorage.setItem('hc-launch-image', i.ref); go('instances'); }}><Plus size={13} />Launch</Button>
            </div>
          </Card>
        ))}
      </div>
    </>
  );
}

export function DnsPage() {
  const [rows, setRows] = useState<DnsRecord[] | null>(null);
  usePoll(async (alive) => { const x = await api<DnsRecord[]>('/v1/dns'); if (alive()) setRows(x); }, 10_000, []);
  const narrow = useWidth() < 640;
  const sorted = useMemo(() => [...(rows ?? [])].sort((a, b) => a.name.localeCompare(b.name) || a.type.localeCompare(b.type)), [rows]);
  return (
    <>
      <PageHeader title="DNS" sub="Friendly names for your instances and services. AWS: Route 53 (private hosted zone home.internal)" />
      <Card className="!py-2.5 text-[12.5px] text-muted">Names answer <b>inside the same subnet</b> (Docker's DNS). Names across subnets arrive in a later phase. Services in a public subnet are also on the load balancer.</Card>
      {!rows ? <Skeleton className="h-40" /> : rows.length === 0 ? <Card className="text-muted">No records yet: launch an instance or create a service.</Card> : narrow ? (
        <div className="grid gap-2">{sorted.map((r, i) => <Card key={i} className="!p-3"><div className="font-mono text-[12.5px] break-all">{r.name}</div><div className="text-[12px] text-muted">{r.type} → <span className="font-mono">{r.value}</span></div><div className="text-[11.5px] text-faint">{r.subnet ? `subnet ${r.subnet} · ` : ''}{r.note}</div></Card>)}</div>
      ) : (
        <Card className="!p-0 overflow-hidden">
          <Table head={['Name', 'Type', 'Points to', 'Subnet', 'Note']}>
            {sorted.map((r, i) => <tr key={i}><Td mono>{r.name}</Td><Td>{r.type}</Td><Td mono>{r.value}</Td><Td>{r.subnet ?? '—'}</Td><Td>{r.note}</Td></tr>)}
          </Table>
        </Card>
      )}
    </>
  );
}
