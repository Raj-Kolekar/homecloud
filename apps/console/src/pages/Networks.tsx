// Pages: VPCs, VPC detail (CIDR map, subnets, security groups, reachability, firewall), Subnets, Security groups.
// Words are explained inline because the owner is learning networking (docs/explainers/HomeCloud-Networking-Basics.pdf).
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, CheckCircle2, Globe, Lock, Plus, Radar, Shield, Share2, Trash2, Wrench, XCircle } from 'lucide-react';
import {
  checkName, checkSubnet, checkVpc, cidr as parseCidr, first, intToIp, last, reservedRanges, size,
  type ReachabilityResult, type SecurityGroupView, type SgProtocol, type SubnetType, type SubnetView, type VpcView,
} from '@homecloud/shared';
import { api } from '../api.ts';
import { Button, Card, IconTile, IdChip, PageHeader, RegionBadge, Segmented, Skeleton, StatusPill, Toggle } from '../components/ui.tsx';
import { CidrInput, Field, FormFooter, SlideOver, fieldCls, firstProblem, inputCls } from '../components/forms.tsx';
import { usePoll } from '../poll.ts';
import { useWidth } from '../shell/Shell.tsx';
import { useApp } from '../components/overlays.tsx';
import { Select } from '../components/select.tsx';

type Detail = { vpc: VpcView; subnets: SubnetView[]; securityGroups: SecurityGroupView[] };

const TYPE_META: Record<SubnetType, { label: string; color: string; bg: string; line: string; icon: typeof Globe }> = {
  public: { label: 'Public', color: 'var(--blue)', bg: 'var(--blue-bg)', line: 'In and out, through the load balancer.', icon: Globe },
  private: { label: 'Private', color: 'var(--amber)', bg: 'var(--amber-bg)', line: 'Out to the internet only; nothing can come in.', icon: ArrowRight },
  data: { label: 'Data', color: 'var(--purple)', bg: 'var(--purple-bg)', line: 'No internet at all; only its own VPC can reach it.', icon: Lock },
};

function stateTone(s: SubnetView['state']) {
  return s === 'available' ? 'green' : s === 'failed' ? 'red' : s === 'drifted' ? 'purple' : 'amber';
}

function useVpcs() {
  const [vpcs, setVpcs] = useState<VpcView[] | null>(null);
  const reload = usePoll(async (alive) => {
    try { const v = await api<VpcView[]>('/v1/vpcs'); if (alive()) setVpcs(v); } catch { if (alive()) setVpcs((x) => x ?? []); }
  }, 15_000, []);
  return { vpcs, reload };
}

/** Name field state shared by the create forms: the check, plus "touched" so an empty field isn't red at first. */
function useName(initial: string, taken: string[]) {
  const [name, setName] = useState(initial);
  const c = checkName(name, taken);
  return { name, setName, check: c, fieldError: name ? c.error : null };
}

// ================================================================== VPC list
export function VpcList({ go }: { go: (k: string) => void }) {
  const { vpcs, reload } = useVpcs();
  const [creating, setCreating] = useState(false);
  return (
    <>
      <PageHeader
        title="VPCs"
        sub={<>Your own private networks. Each one is a block of addresses (a CIDR, like <span className="font-mono">10.10.0.0/16</span>) you cut into subnets. AWS: VPC</>}
        actions={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create VPC</Button>}
      />
      {!vpcs ? <Skeleton className="h-40" /> : vpcs.length === 0 ? (
        <Card className="!py-8 flex flex-col items-center text-center gap-3">
          <IconTile size={44}><Share2 size={20} /></IconTile>
          <div className="text-[16px] font-semibold">Create your first VPC</div>
          <div className="text-muted max-w-[520px]">A VPC is a private network that only exists in software. Start with <span className="font-mono">10.10.0.0/16</span>:
            65,536 addresses, room for 256 subnets of 256 addresses each.</div>
          <Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create VPC</Button>
        </Card>
      ) : (
        <Card className="!p-0 overflow-hidden">
          <Table head={['Name', 'ID', 'CIDR', 'Subnets', 'Security groups', 'Region']}>
            {vpcs.map((v) => (
              <tr key={v.id} className="hover:bg-surface2 cursor-pointer" onClick={() => go(`vpcs/${v.id}`)}>
                <Td><span className="font-medium text-accent">{v.name}</span></Td>
                <Td><span onClick={(e) => e.stopPropagation()}><IdChip id={v.id} /></span></Td>
                <Td mono>{v.cidr}</Td>
                <Td>{v.subnets}</Td>
                <Td>{v.securityGroups}</Td>
                <Td><RegionBadge region="home-1" /></Td>
              </tr>
            ))}
          </Table>
        </Card>
      )}
      {creating && <CreateVpc existing={vpcs ?? []} onClose={() => setCreating(false)} onDone={(id) => { setCreating(false); void reload(); go(`vpcs/${id}`); }} />}
    </>
  );
}

function CreateVpc({ existing, onClose, onDone }: { existing: VpcView[]; onClose: () => void; onDone: (id: string) => void }) {
  const { toast } = useApp();
  const n = useName(existing.length === 0 ? 'home-vpc' : '', existing.map((v) => v.name));
  const name = n.name;
  const [cidrText, setCidr] = useState(existing.length === 0 ? '10.10.0.0/16' : '10.30.0.0/16');
  const [busy, setBusy] = useState(false);
  const check = useMemo(() => (cidrText ? checkVpc(cidrText, existing.map((v) => ({ name: v.name, cidr: v.cidr })), reservedRanges()) : null), [cidrText, existing]);
  const problem = firstProblem([['Name', n.check.error], ['Address block', !cidrText ? 'Enter a CIDR, e.g. 10.10.0.0/16.' : check && !check.ok ? (check.problems[0] ?? 'Not a valid block.') : null]]);
  async function submit() {
    setBusy(true);
    try {
      const v = await api<VpcView>('/v1/vpcs', { method: 'POST', body: { name, cidr: cidrText } });
      toast(`Created ${v.name}`);
      onDone(v.id);
    } catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
  }
  return (
    <SlideOver title="Create VPC" sub="A private block of addresses. You'll cut it into subnets next." onClose={onClose}
      summary={[
        { label: 'Name', value: name },
        { label: 'Address block (CIDR)', value: <span className="font-mono">{cidrText}</span> },
        { label: 'Check', value: !cidrText ? '' : check?.ok ? <span className="text-green">free and valid</span> : <span className="text-red">{check?.problems[0] ?? 'not valid'}</span> },
        { label: 'Next step', value: 'Add subnets' },
      ]}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={submit}>{busy ? 'Creating…' : 'Create VPC'}</Button></FormFooter>}>
      <Field label="Name" hint="Lowercase letters, digits and dashes, e.g. home-vpc." error={n.fieldError} fix={n.check.fix} onFix={n.setName}>
        <input value={name} onChange={(e) => n.setName(e.target.value)} aria-invalid={!!n.fieldError} className={fieldCls(n.fieldError)} />
      </Field>
      <Field label="Address block (CIDR)" hint="/16 is the usual VPC size. Bigger number after the slash = smaller block.">
        <CidrInput value={cidrText} onChange={setCidr} check={check} presets={['10.10.0.0/16', '10.30.0.0/16', '10.40.0.0/20']} />
      </Field>
      <ReservedMap />
    </SlideOver>
  );
}

/** Small picture of the blocks a VPC must avoid (chapter 11 of the networking PDF). */
function ReservedMap() {
  const rows = [...reservedRanges(), { name: 'existing VPCs', cidr: 'listed on the VPCs page' }];
  return (
    <div className="rounded-xl border border-line bg-surface2 p-3">
      <div className="label mb-2">Already taken (a VPC can't overlap these)</div>
      <div className="grid gap-1 text-[12px]">
        {rows.map((r) => (
          <div key={r.name} className="flex justify-between gap-3"><span className="text-muted">{r.name}</span><span className="font-mono">{r.cidr}</span></div>
        ))}
      </div>
    </div>
  );
}

// ================================================================== VPC detail
type Tab = 'subnets' | 'sgs' | 'reach' | 'firewall';

export function VpcDetail({ id, go }: { id: string; go: (k: string) => void }) {
  const { toast, confirm } = useApp();
  const [d, setD] = useState<Detail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('subnets');
  const [newSubnet, setNewSubnet] = useState(false);

  // Faster polling only while something is changing (pending/deleting/drifted); never re-run because data changed.
  const changing = !!d?.subnets.some((s) => s.state !== 'available');
  const load = usePoll(async (alive) => {
    try {
      const x = await api<Detail>(`/v1/vpcs/${id}`);
      if (alive()) { setD(x); setErr(null); }
    } catch (e) { if (alive()) setErr((e as Error).message); }
  }, changing ? 2500 : 10_000, [id]);

  if (err && !d) return <Card className="text-red">Couldn’t load this VPC: {err} <Button small onClick={() => go('vpcs')}>Back to VPCs</Button></Card>;
  if (!d) return <Skeleton className="h-64" />;
  const { vpc, subnets, securityGroups } = d;

  function del() {
    confirm({
      title: `Delete ${vpc.name}?`, danger: true, typeToConfirm: vpc.name,
      body: subnets.length + securityGroups.length > 0 ? 'Delete its subnets and security groups first; the server will refuse otherwise.' : 'The address block becomes free again.',
      confirmLabel: 'Delete VPC',
      onConfirm: async () => { await api(`/v1/vpcs/${vpc.id}`, { method: 'DELETE' }); toast(`Deleted ${vpc.name}`); go('vpcs'); },
    });
  }

  return (
    <>
      <PageHeader
        title={vpc.name}
        chip={<IdChip id={vpc.id} />}
        sub={<><span className="font-mono">{vpc.cidr}</span> · {size(parseCidr(vpc.cidr).prefix).toLocaleString()} addresses · {subnets.length} subnet(s) · <RegionBadge region="home-1" /></>}
        actions={<><Button onClick={() => go('vpcs')}>All VPCs</Button><Button variant="danger" onClick={del}><Trash2 size={14} />Delete</Button></>}
      />
      {err && <Card className="!py-2.5 text-[12.5px] text-amber">Lost contact with HomeCloud ({err}). Showing the last data; retrying automatically.</Card>}
      <CidrMap vpc={vpc} subnets={subnets} />
      <Card className="!py-3 flex items-center gap-3 flex-wrap">
        <Toggle on={vpc.endpoints} label="VPC endpoints" onChange={(on) => void api(`/v1/vpcs/${vpc.id}/endpoints`, { method: 'PUT', body: { enabled: on } }).then(() => { toast(on ? 'Endpoints on: give it a few seconds' : 'Endpoints off'); load(); }).catch((e) => toast((e as Error).message, 'error'))} />
        <div className="min-w-0 flex-1 text-[12.5px]">
          <div className="font-medium">VPC endpoints {vpc.endpoints ? 'on' : 'off'} <span className="text-faint font-normal">· AWS: interface endpoints</span></div>
          <div className="text-muted">{vpc.endpoints
            ? <>Inside this VPC, apps reach <span className="font-mono">ssm. secretsmanager. sqs. sns. appconfig.</span><span className="font-mono">home.internal</span> without any keys (like an instance role: read parameters and secrets, use queues and topics).</>
            : 'Turn on to let instances and services in this VPC read parameters, secrets and AppConfig, and use queues and topics, by name and without keys.'}</div>
        </div>
      </Card>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segmented value={tab} onChange={setTab} options={[
          { value: 'subnets', label: `Subnets (${subnets.length})` },
          { value: 'sgs', label: `Security groups (${securityGroups.length})` },
          { value: 'reach', label: 'Reachability' },
          { value: 'firewall', label: 'Firewall' },
        ]} />
        {tab === 'subnets' && <Button variant="primary" onClick={() => setNewSubnet(true)}><Plus size={14} />Create subnet</Button>}
      </div>
      {tab === 'subnets' && <SubnetsTab subnets={subnets} sgs={securityGroups} reload={load} />}
      {tab === 'sgs' && <SgTab vpc={vpc} subnets={subnets} sgs={securityGroups} reload={load} />}
      {tab === 'reach' && <ReachTab subnets={subnets} />}
      {tab === 'firewall' && <FirewallTab />}
      {newSubnet && <CreateSubnet vpc={vpc} subnets={subnets} onClose={() => setNewSubnet(false)} onDone={() => { setNewSubnet(false); void load(); }} />}
    </>
  );
}

/** The signature element: the VPC block as a grid of equal cells (256 for a /16, one per /24), subnets coloured in.
 *  A plain bar made small subnets invisible; a grid keeps a /24 inside a /16 easy to see and to count. */
function CidrMap({ vpc, subnets }: { vpc: VpcView; subnets: SubnetView[] }) {
  const v = parseCidr(vpc.cidr);
  const total = size(v.prefix);
  const cellPrefix = Math.min(28, v.prefix + 8);
  const cells = 2 ** (cellPrefix - v.prefix);
  const cellSize = size(cellPrefix);
  const [hover, setHover] = useState<SubnetView | null>(null);
  const used = subnets.reduce((a, s) => a + size(parseCidr(s.cidr).prefix), 0);
  const owner = (i: number) => {
    const lo = first(v) + i * cellSize;
    const hi = lo + cellSize - 1;
    return subnets.find((s) => { const c = parseCidr(s.cidr); return first(c) <= hi && last(c) >= lo; }) ?? null;
  };
  const narrow = useWidth() < 640;
  // Same 32 columns on every screen; on phones the cells become small squares so the map stays compact.
  const cols = cells >= 64 ? 32 : 16;
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <span className="label">Address map · {vpc.cidr} · each square is one /{cellPrefix} ({cellSize.toLocaleString()} addresses)</span>
        <span className="text-[12px] text-faint">{((used / total) * 100).toFixed(1)}% used · {(total - used).toLocaleString()} addresses free</span>
      </div>
      <div className={`grid ${narrow ? 'gap-[2px]' : 'gap-[3px]'}`} style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }} onMouseLeave={() => setHover(null)}>
        {Array.from({ length: cells }, (_, i) => {
          const s = owner(i);
          const on = s && hover?.id === s.id;
          return (
            <div key={i} onMouseEnter={() => setHover(s)} onClick={() => setHover(s)}
              className={`${narrow ? 'aspect-square rounded-[2px]' : 'h-3.5 rounded-[3px]'} ${s ? '' : 'bg-surface3'} ${on ? 'ring-2 ring-fg/40' : ''}`}
              style={s ? { background: TYPE_META[s.type].color, opacity: s.state === 'available' ? 1 : 0.45 } : undefined}
              title={s ? `${s.name} ${s.cidr}` : `${intToIp(first(v) + i * cellSize)}/${cellPrefix} · free`} />
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 mt-2.5 text-[12px] text-muted">
        <div className="flex flex-wrap gap-4">
          {(Object.keys(TYPE_META) as SubnetType[]).map((t) => <span key={t} className="inline-flex items-center gap-1.5"><span className="size-2.5 rounded-sm" style={{ background: TYPE_META[t].color }} />{TYPE_META[t].label}</span>)}
          <span className="inline-flex items-center gap-1.5"><span className="size-2.5 rounded-sm bg-surface3" />Free</span>
        </div>
        <span className="font-mono text-[11.5px] text-faint">{hover ? `${hover.name} · ${hover.cidr} · gateway ${hover.gateway} · ${hover.usable} usable` : narrow ? 'tap a coloured square for details' : 'point at a coloured square for details'}</span>
      </div>
    </Card>
  );
}

function SubnetsTab({ subnets, sgs, reload }: { subnets: SubnetView[]; sgs: SecurityGroupView[]; reload: () => void }) {
  const { toast, confirm } = useApp();
  const narrow = useWidth() < 640;
  if (subnets.length === 0) {
    return <Card className="text-muted">No subnets yet. A typical start is three: <b>public</b> 10.10.1.0/24, <b>private</b> 10.10.2.0/24 and <b>data</b> 10.10.3.0/24.</Card>;
  }
  const sgNames = (s: SubnetView) => (s.securityGroupIds.length ? s.securityGroupIds.map((g) => sgs.find((x) => x.id === g)?.name ?? g).join(', ') : null);
  const actions = (s: SubnetView) => (
    <div className="flex justify-end gap-1">
      {(s.state === 'drifted' || s.state === 'failed') && <Button small onClick={() => api(`/v1/subnets/${s.id}/repair`, { method: 'POST' }).then(() => { toast('Repair started'); reload(); }).catch((e) => toast((e as Error).message, 'error'))}><Wrench size={13} />Repair</Button>}
      <Button small variant="ghost" aria-label={`Delete ${s.name}`} onClick={() => confirm({
        title: `Delete subnet ${s.name}?`, danger: true, typeToConfirm: s.name, confirmLabel: 'Delete subnet',
        body: <>Its Docker network <span className="font-mono">{s.dockerNetwork}</span> is removed. Anything still attached keeps it from being deleted.</>,
        onConfirm: async () => { await api(`/v1/subnets/${s.id}`, { method: 'DELETE' }); toast(`Deleting ${s.name}`); reload(); },
      })}><Trash2 size={13} /></Button>
    </div>
  );
  if (narrow) {
    // Phones: one card per subnet instead of an 8-column table that needs sideways scrolling.
    return (
      <div className="grid gap-2">
        {subnets.map((s) => {
          const m = TYPE_META[s.type];
          return (
            <Card key={s.id} className="!p-3">
              <div className="flex items-start gap-2">
                <div className="flex-1 min-w-0">
                  <div className="font-medium flex flex-wrap items-center gap-2"><span>{s.name}</span>
                    <span className="inline-flex items-center gap-1 text-[11.5px] font-medium px-2 py-0.5 rounded-full" style={{ background: m.bg, color: m.color }}><m.icon size={11} />{m.label}</span>
                  </div>
                  <div className="font-mono text-[12px] mt-1">{s.cidr} <span className="text-faint">· gateway {s.gateway} · {s.usable} usable</span></div>
                  <div className="text-[12px] text-muted mt-1">Security groups: {sgNames(s) ?? 'none'}</div>
                </div>
                <StatusPill tone={stateTone(s.state)}>{s.state}</StatusPill>
              </div>
              {s.stateDetail && <div className="text-[11.5px] text-faint mt-1.5">{s.stateDetail}</div>}
              <div className="flex items-center justify-between mt-2"><IdChip id={s.id} />{actions(s)}</div>
            </Card>
          );
        })}
      </div>
    );
  }
  return (
    <Card className="!p-0 overflow-hidden">
      <Table head={['Name', 'Type', 'CIDR', 'Gateway', 'Usable', 'Security groups', 'State', '']}>
        {subnets.map((s) => {
          const m = TYPE_META[s.type];
          return (
            <tr key={s.id} className="hover:bg-surface2">
              <Td><div className="font-medium">{s.name}</div><div className="mt-0.5"><IdChip id={s.id} /></div></Td>
              <Td><span className="inline-flex items-center gap-1.5 text-[12px] font-medium px-2 py-0.5 rounded-full" style={{ background: m.bg, color: m.color }}><m.icon size={12} />{m.label}</span></Td>
              <Td mono>{s.cidr}</Td>
              <Td mono>{s.gateway}</Td>
              <Td>{s.usable}</Td>
              <Td>{sgNames(s) ?? <span className="text-faint">none (all allowed inside the VPC)</span>}</Td>
              <Td>
                <StatusPill tone={stateTone(s.state)}>{s.state}</StatusPill>
                {s.stateDetail && <div className="text-[11.5px] text-faint mt-1 max-w-[220px]">{s.stateDetail}</div>}
              </Td>
              <Td right>{actions(s)}</Td>
            </tr>
          );
        })}
      </Table>
    </Card>
  );
}

function CreateSubnet({ vpc, subnets, onClose, onDone }: { vpc: VpcView; subnets: SubnetView[]; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const used = new Set(subnets.map((s) => s.type));
  const firstType: SubnetType = !used.has('public') ? 'public' : !used.has('private') ? 'private' : 'data';
  const [type, setType] = useState<SubnetType>(firstType);
  const n = useName(subnets.some((s) => s.name === firstType) ? '' : firstType, subnets.map((s) => s.name));
  const { name, setName } = n;
  const [cidrText, setCidr] = useState('');
  const [busy, setBusy] = useState(false);
  // Suggest the next free /24 ONCE when the panel opens, and never overwrite what you typed. (It used to re-run on
  // every background refresh, which reset the field while you were typing.)
  const subnetsAtOpen = useRef(subnets);
  useEffect(() => {
    let alive = true;
    api<{ cidr: string | null }>(`/v1/vpcs/${vpc.id}/next-subnet`).then((r) => {
      if (!alive || !r.cidr) return;
      // Skip x.x.0.0/24 so the first subnet reads naturally as .1.0
      const c = r.cidr.endsWith('.0.0/24') ? r.cidr.replace(/\.0\.0\/24$/, '.1.0/24') : r.cidr;
      const pick = subnetsAtOpen.current.some((s) => s.cidr === c) ? r.cidr : c;
      setCidr((typed) => typed || pick);
    }).catch(() => {});
    return () => { alive = false; };
  }, [vpc.id]);
  const check = useMemo(() => (cidrText ? checkSubnet(cidrText, { name: vpc.name, cidr: vpc.cidr }, subnets.map((s) => ({ name: s.name, cidr: s.cidr }))) : null), [cidrText, vpc, subnets]);
  const problem = firstProblem([['Name', n.check.error], ['Address block', !cidrText ? 'Enter a CIDR, e.g. 10.10.4.0/24.' : check && !check.ok ? (check.problems[0] ?? 'Not a valid block.') : null]]);
  async function submit() {
    setBusy(true);
    try {
      await api('/v1/subnets', { method: 'POST', body: { vpcId: vpc.id, name, cidr: cidrText, type } });
      toast(`Creating ${name}…`);
      onDone();
    } catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
  }
  return (
    <SlideOver title="Create subnet" sub={<>A slice of <span className="font-mono">{vpc.name} {vpc.cidr}</span>. HomeCloud makes it a real Docker network.</>} onClose={onClose}
      summary={[
        { label: 'VPC', value: <>{vpc.name} · <span className="font-mono">{vpc.cidr}</span></> },
        { label: 'Name', value: name },
        { label: 'Type', value: type },
        { label: 'Address block (CIDR)', value: <span className="font-mono">{cidrText}</span> },
        { label: 'Check', value: !cidrText ? '' : check?.ok ? <span className="text-green">fits in the VPC, no overlap</span> : <span className="text-red">{check?.problems[0] ?? 'not valid'}</span> },
      ]}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={submit}>{busy ? 'Creating…' : 'Create subnet'}</Button></FormFooter>}>
      <Field label="Type">
        <div className="grid gap-2">
          {(Object.keys(TYPE_META) as SubnetType[]).map((t) => {
            const m = TYPE_META[t];
            const on = t === type;
            return (
              <button key={t} type="button" onClick={() => { setType(t); if (!name || Object.keys(TYPE_META).includes(name)) setName(t); }}
                className={`text-left rounded-xl border px-3 py-2.5 flex gap-3 items-start ${on ? 'border-accent ring-2 ring-accent-bg bg-surface' : 'border-line bg-surface2 hover:border-line2'}`}>
                <span className="size-8 rounded-lg grid place-items-center shrink-0" style={{ background: m.bg, color: m.color }}><m.icon size={16} /></span>
                <span><span className="block font-medium">{m.label}</span><span className="block text-[12px] text-muted">{m.line}</span></span>
              </button>
            );
          })}
        </div>
      </Field>
      <Field label="Name" hint="Lowercase letters, digits and dashes, e.g. private." error={n.fieldError} fix={n.check.fix} onFix={setName}>
        <input value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!n.fieldError} className={fieldCls(n.fieldError)} />
      </Field>
      <Field label="Address block (CIDR)" hint="/24 = 256 addresses (253 usable: HomeCloud keeps the network, gateway .1 and broadcast).">
        <CidrInput value={cidrText} onChange={setCidr} check={check} />
      </Field>
    </SlideOver>
  );
}

// ================================================================== security groups
function SgTab({ vpc, subnets, sgs, reload }: { vpc: VpcView; subnets: SubnetView[]; sgs: SecurityGroupView[]; reload: () => void }) {
  const { toast, confirm } = useApp();
  const [creating, setCreating] = useState(false);
  const n = useName(sgs.some((g) => g.name === 'db-sg') ? '' : 'db-sg', sgs.map((g) => g.name));
  const { name, setName } = n;
  const [desc, setDesc] = useState('');
  const [busy, setBusy] = useState(false);
  const descError = desc.length > 200 ? `Keep it to 200 characters (now ${desc.length}).` : null;
  const problem = firstProblem([['Name', n.check.error], ['Description', descError]]);
  return (
    <>
      <Card className="flex flex-wrap items-center gap-3 !py-3">
        <IconTile tone="green"><Shield size={16} /></IconTile>
        <div className="flex-1 min-w-[240px] text-[12.5px] text-muted">
          A <b className="text-fg">security group</b> is a guest list for a door. Attach one to a subnet and only the listed sources and ports can open
          <i> new</i> connections into it; replies always flow back. Without one, everything inside the VPC may connect. AWS: Security group
        </div>
        <Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create security group</Button>
      </Card>
      {sgs.map((g) => (
        <SgCard key={g.id} g={g} subnets={subnets} sgs={sgs} reload={reload} onDelete={() => confirm({
          title: `Delete ${g.name}?`, danger: true, typeToConfirm: g.name, confirmLabel: 'Delete',
          body: 'Subnets it was attached to go back to “everything inside the VPC may connect”.',
          onConfirm: async () => { await api(`/v1/security-groups/${g.id}`, { method: 'DELETE' }); toast(`Deleted ${g.name}`); reload(); },
        })} />
      ))}
      {creating && (
        <SlideOver title="Create security group" sub={`In ${vpc.name}. Add rules and attach it to a subnet next.`} onClose={() => setCreating(false)}
          summary={[
            { label: 'VPC', value: vpc.name },
            { label: 'Name', value: name },
            { label: 'Description', value: desc },
            { label: 'Rules', value: 'none yet: nothing new comes in until you add one' },
          ]}
          footer={<FormFooter problem={problem}><Button onClick={() => setCreating(false)}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={async () => {
            setBusy(true);
            try { await api('/v1/security-groups', { method: 'POST', body: { vpcId: vpc.id, name, description: desc } }); toast(`Created ${name}`); setCreating(false); setName(''); setDesc(''); reload(); }
            catch (e) { toast((e as Error).message, 'error'); }
            finally { setBusy(false); }
          }}>{busy ? 'Creating…' : 'Create'}</Button></FormFooter>}>
          <Field label="Name" hint="Lowercase letters, digits and dashes, e.g. db-sg." error={n.fieldError} fix={n.check.fix} onFix={setName}>
            <input value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!n.fieldError} className={fieldCls(n.fieldError)} />
          </Field>
          <Field label="Description (optional)" error={descError}><input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="e.g. database: only the API may connect" className={fieldCls(descError)} /></Field>
        </SlideOver>
      )}
    </>
  );
}

const PRESETS: { label: string; protocol: SgProtocol; port: number | null }[] = [
  { label: 'PostgreSQL 5432', protocol: 'tcp', port: 5432 },
  { label: 'HTTP 80', protocol: 'tcp', port: 80 },
  { label: 'HTTPS 443', protocol: 'tcp', port: 443 },
  { label: 'All traffic', protocol: 'all', port: null },
];

/** Port text → [from, to] or a plain reason. Accepts "5432" or "8000-8100". */
export function parsePorts(text: string): { ok: true; from: number; to: number } | { ok: false; error: string } {
  if (!text) return { ok: false, error: 'Enter a port, e.g. 5432, or a range like 8000-8100.' };
  const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(text);
  if (!m) return { ok: false, error: 'Use one port (5432) or a range (8000-8100).' };
  const from = Number(m[1]);
  const to = m[2] ? Number(m[2]) : from;
  if (from < 1 || to > 65535 || from > 65535) return { ok: false, error: 'Ports go from 1 to 65535.' };
  if (from > to) return { ok: false, error: `Put the smaller port first: ${to}-${from}.` };
  return { ok: true, from, to };
}

function SgCard({ g, subnets, sgs, reload, onDelete }: { g: SecurityGroupView; subnets: SubnetView[]; sgs: SecurityGroupView[]; reload: () => void; onDelete: () => void }) {
  const { toast } = useApp();
  const [protocol, setProtocol] = useState<SgProtocol>('tcp');
  const [port, setPort] = useState('');
  const [source, setSource] = useState(subnets.find((s) => s.type === 'private')?.cidr ?? subnets[0]?.cidr ?? 'vpc');
  const [busy, setBusy] = useState(false);
  const sourceName = (src: string) => sgs.find((x) => x.id === src)?.name ?? subnets.find((s) => s.cidr === src)?.name;
  const hasPorts = protocol === 'tcp' || protocol === 'udp';
  const ports = hasPorts ? parsePorts(port) : null;
  const portError = port && ports && !ports.ok ? ports.error : null;
  const portMissing = hasPorts && !port;
  const duplicate = g.rules.some((r) => r.protocol === protocol && r.source === source
    && (hasPorts ? ports?.ok && r.portFrom === ports.from && r.portTo === ports.to : r.portFrom === null));
  const ruleProblem = portError ? `Port: ${portError}` : !source ? 'Source: pick where connections may come from.' : duplicate ? 'This rule already exists.' : null;

  async function add() {
    if (ruleProblem || portMissing || busy || (ports && !ports.ok)) return;
    setBusy(true);
    try {
      await api(`/v1/security-groups/${g.id}/rules`, { method: 'POST', body: { protocol, portFrom: ports?.ok ? ports.from : null, portTo: ports?.ok ? ports.to : null, source } });
      toast('Rule added; the firewall applies it right away');
      // Empty the form: otherwise it would still hold the rule just added and complain that it already exists.
      setProtocol('tcp');
      setPort('');
      reload();
    } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  }
  async function toggle(subnetId: string, on: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      await api(`/v1/security-groups/${g.id}/${on ? 'attach' : 'detach'}`, { method: 'POST', body: { subnetId } });
      toast(on ? 'Attached' : 'Detached');
      reload();
    } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  }

  return (
    <Card className="!p-0 overflow-hidden">
      <div className="px-4 py-3 border-b border-line flex flex-wrap items-center gap-3">
        <div className="flex-1">
          <div className="font-semibold flex items-center gap-2">{g.name} <IdChip id={g.id} /></div>
          {g.description && <div className="text-[12px] text-muted">{g.description}</div>}
        </div>
        <Button small variant="ghost" onClick={onDelete}><Trash2 size={13} />Delete</Button>
      </div>
      <div className="px-4 py-3 border-b border-line">
        <div className="label mb-2">Attached to (inbound rules apply to these subnets)</div>
        <div className="flex flex-wrap gap-2">
          {subnets.map((s) => {
            const on = g.subnetIds.includes(s.id);
            return (
              <button key={s.id} disabled={busy} onClick={() => void toggle(s.id, !on)}
                className={`h-7 px-2.5 rounded-full border text-[12px] inline-flex items-center gap-1.5 ${on ? 'border-accent bg-accent-bg text-fg' : 'border-line text-muted hover:border-line2'}`}>
                {on ? <CheckCircle2 size={13} className="text-accent" /> : <span className="size-[13px] rounded-full border border-line2" />}{s.name} <span className="font-mono text-faint">{s.cidr}</span>
              </button>
            );
          })}
          {subnets.length === 0 && <span className="text-faint text-[12px]">Create a subnet first.</span>}
        </div>
      </div>
      <Table head={['Inbound rule', 'Ports', 'Source', '']}>
        {g.rules.map((r) => (
          <tr key={r.id}>
            <Td>{r.protocol.toUpperCase()}</Td>
            <Td mono>{r.portFrom === null ? 'all' : r.portTo !== r.portFrom ? `${r.portFrom}-${r.portTo}` : r.portFrom}</Td>
            <Td><span className="font-mono">{r.source}</span>{sourceName(r.source) && <span className="text-faint"> ({sourceName(r.source)})</span>}</Td>
            <Td right><Button small variant="ghost" aria-label="Remove rule" onClick={() => api(`/v1/security-groups/${g.id}/rules/${r.id}`, { method: 'DELETE' }).then(() => { toast('Rule removed'); reload(); }).catch((e) => toast((e as Error).message, 'error'))}><Trash2 size={13} /></Button></Td>
          </tr>
        ))}
        {g.rules.length === 0 && <tr><Td><span className="text-faint">No rules: nothing new can connect in (default deny).</span></Td><Td /><Td /><Td /></tr>}
      </Table>
      <div className="px-4 py-3 border-t border-line bg-surface2 flex flex-wrap items-end gap-2">
        <label className="text-[11.5px] text-faint">Protocol
          <Select value={protocol} onChange={(e) => setProtocol(e.target.value as SgProtocol)} className={`${inputCls} !h-8 !w-[96px] block mt-0.5`}>
            {['tcp', 'udp', 'icmp', 'all'].map((p) => <option key={p} value={p}>{p.toUpperCase()}</option>)}
          </Select>
        </label>
        {(protocol === 'tcp' || protocol === 'udp') && (
          <label className="text-[11.5px] text-faint">Port or range
            <input value={port} onChange={(e) => setPort(e.target.value.replace(/[^\d-]/g, ''))} aria-invalid={!!portError} placeholder="e.g. 5432" onKeyDown={(e) => { if (e.key === 'Enter') void add(); }} className={`${fieldCls(portError)} !h-8 !w-[110px] block mt-0.5 font-mono`} />
          </label>
        )}
        <label className="text-[11.5px] text-faint flex-1 min-w-[200px]">Source (CIDR, or another security group)
          <Select value={source} onChange={(e) => setSource(e.target.value)} className={`${inputCls} !h-8 block mt-0.5 font-mono`}>
            {subnets.map((s) => <option key={s.id} value={s.cidr}>{s.cidr} · subnet {s.name}</option>)}
            {sgs.filter((x) => x.id !== g.id).map((x) => <option key={x.id} value={x.id}>{x.id} · security group {x.name}</option>)}
            <option value="vpc">whole VPC</option>
          </Select>
        </label>
        <Button variant="primary" disabled={busy || !!ruleProblem || portMissing} onClick={add}><Plus size={14} />Add rule</Button>
        {portMissing && <div role="status" className="w-full text-[12px] text-faint">Enter a port (5432) or a range (8000-8100), or pick one below.</div>}
        {ruleProblem && <div role="status" className="w-full text-[12px] text-red flex items-center gap-1.5"><XCircle size={13} />{ruleProblem}</div>}
        <div className="w-full flex flex-wrap gap-1.5">
          {PRESETS.map((p) => <button key={p.label} onClick={() => { setProtocol(p.protocol); setPort(p.port ? String(p.port) : ''); }} className="text-[11.5px] px-2 h-6 rounded-md border border-line bg-surface hover:border-line2">{p.label}</button>)}
        </div>
      </div>
    </Card>
  );
}

// ================================================================== reachability
function ReachTab({ subnets }: { subnets: SubnetView[] }) {
  const ready = subnets.filter((s) => s.state === 'available');
  const [fromPick, setFrom] = useState('');
  const [toPick, setTo] = useState<string>('internet');
  const [port, setPort] = useState('5432');
  const [busy, setBusy] = useState(false);
  // Only the answer for what's selected now: change the selection and it's gone (older checks are in the audit log).
  const [last, setLast] = useState<{ key: string; r: ReachabilityResult } | null>(null);
  // Derived, so subnets that appear or disappear while the tab is open never leave a stale choice behind.
  const from = ready.some((s) => s.id === fromPick) ? fromPick : (ready.find((s) => s.type === 'private')?.id ?? ready[0]?.id ?? '');
  const to = toPick === 'internet' || (toPick !== from && ready.some((s) => s.id === toPick)) ? toPick : 'internet';
  const portN = Number(port);
  const portError = to === 'internet' ? null : !port ? 'Enter a port, e.g. 5432.' : portN < 1 || portN > 65535 ? 'Ports go from 1 to 65535.' : null;
  const key = `${from}|${to}|${to === 'internet' ? '' : portN}`;
  const r = last?.key === key ? last.r : null;
  async function run() {
    if (busy || portError || !from) return;
    setBusy(true);
    setLast(null);
    try {
      const r = await api<ReachabilityResult>('/v1/reachability', { method: 'POST', body: { fromSubnetId: from, to, port: to === 'internet' ? null : Number(port) || null } });
      setLast({ key, r });
    } catch (e) {
      const name = (id: string) => ready.find((s) => s.id === id)?.name ?? id;
      setLast({ key, r: { ok: false, from: name(from), to: to === 'internet' ? 'the internet' : name(to), port: to === 'internet' ? null : portN, reachable: false, reason: (e as Error).message, durationMs: 0, steps: [] } });
    } finally { setBusy(false); }
  }
  if (ready.length === 0) return <Card className="text-muted">Create a subnet first; the check runs real test containers inside it.</Card>;
  return (
    <>
      <Card>
        <div className="flex items-start gap-3 mb-3">
          <IconTile tone="blue"><Radar size={16} /></IconTile>
          <div className="text-[12.5px] text-muted">Starts tiny test containers in the real networks and tries a real connection, so the answer shows exactly what the
            firewall does. Takes a few seconds. AWS: Reachability Analyzer</div>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-[11.5px] text-faint">From subnet
            <Select value={from} disabled={busy} onChange={(e) => setFrom(e.target.value)} className={`${inputCls} !h-8 block mt-0.5`}>{ready.map((s) => <option key={s.id} value={s.id}>{s.name} · {s.cidr}</option>)}</Select>
          </label>
          <ArrowRight size={16} className="text-faint mb-2" />
          <label className="text-[11.5px] text-faint">To
            <Select value={to} disabled={busy} onChange={(e) => setTo(e.target.value)} className={`${inputCls} !h-8 block mt-0.5`}>
              <option value="internet">the internet (1.1.1.1:80)</option>
              {ready.filter((s) => s.id !== from).map((s) => <option key={s.id} value={s.id}>subnet {s.name} · {s.cidr}</option>)}
            </Select>
          </label>
          {to !== 'internet' && (
            <label className="text-[11.5px] text-faint">Port
              <input value={port} disabled={busy} onKeyDown={(e) => { if (e.key === 'Enter') void run(); }} onChange={(e) => setPort(e.target.value.replace(/\D/g, '').slice(0, 5))} aria-invalid={!!portError} className={`${fieldCls(portError)} !h-8 !w-[90px] block mt-0.5 font-mono`} />
            </label>
          )}
          <Button variant="primary" disabled={busy || !from || !!portError} onClick={run}>{busy ? 'Checking…' : 'Run check'}</Button>
        </div>
        {portError && <div role="status" className="mt-2 text-[12px] text-red flex items-center gap-1.5"><XCircle size={13} />Port: {portError}</div>}
      </Card>
      {r && (
        <Card className={`!py-3 border-l-4 ${!r.ok ? '!border-l-[var(--amber)]' : r.reachable ? '!border-l-[var(--green)]' : '!border-l-[var(--red)]'}`}>
          <div role="status" className="flex items-center gap-2 font-semibold">
            {!r.ok ? <AlertTriangle size={16} className="text-amber" /> : r.reachable ? <CheckCircle2 size={16} className="text-green" /> : <XCircle size={16} className="text-red" />}
            {r.from} → {r.to}{r.port ? `:${r.port}` : ''}: {!r.ok ? 'could not check' : r.reachable ? 'reachable' : 'blocked'}
            <span className="ml-auto text-faint font-normal text-[12px]">{(r.durationMs / 1000).toFixed(1)} s</span>
          </div>
          <div className="text-[12.5px] mt-1">{r.reason}</div>
          {r.steps.length > 0 && <div className="mt-1.5 font-mono text-[11.5px] text-faint">{r.steps.join('  ·  ')}</div>}
        </Card>
      )}
    </>
  );
}

// ================================================================== firewall status
function FirewallTab() {
  const [fw, setFw] = useState<{ desiredHash: string; applied: { hash: string | null; ok: boolean; message: string; at: number } | null; inSync: boolean; filter: string; nat: string } | null>(null);
  usePoll(async (alive) => { const x = await api<typeof fw>('/v1/network/firewall'); if (alive()) setFw(x); }, 5000, []);
  if (!fw) return <Skeleton className="h-40" />;
  return (
    <Card>
      <div className="flex flex-wrap items-center gap-3 mb-3">
        <StatusPill tone={fw.inSync ? 'green' : 'amber'}>{fw.inSync ? 'In sync' : 'Applying…'}</StatusPill>
        <span className="text-[12.5px] text-muted">hc-netd applies these rules to the laptop's firewall (iptables). Desired <span className="font-mono">{fw.desiredHash}</span>,
          applied <span className="font-mono">{fw.applied?.hash ?? 'never'}</span>{fw.applied ? ` · ${fw.applied.message}` : ''}</span>
      </div>
      <details>
        <summary className="cursor-pointer text-[12.5px] text-accent">Show the generated rules (for the curious)</summary>
        <pre className="mt-2 text-[11px] font-mono bg-surface2 border border-line rounded-lg p-3 overflow-x-auto whitespace-pre">{fw.filter}{'\n'}{fw.nat}</pre>
      </details>
    </Card>
  );
}

// ================================================================== flat lists for the Subnets / Security groups menu items
export function AllSubnets({ go }: { go: (k: string) => void }) {
  const [rows, setRows] = useState<SubnetView[] | null>(null);
  const { vpcs } = useVpcs();
  usePoll(async (alive) => {
    try { const x = await api<SubnetView[]>('/v1/subnets'); if (alive()) setRows(x); } catch { if (alive()) setRows((r) => r ?? []); }
  }, 10_000, []);
  const vpcName = (id: string) => vpcs?.find((v) => v.id === id)?.name ?? id;
  return (
    <>
      <PageHeader title="Subnets" sub="Slices of your VPCs. Each one is a real Docker network on the laptop. AWS: Subnet" />
      {!rows ? <Skeleton className="h-40" /> : rows.length === 0 ? <Card className="text-muted">No subnets yet. Open a VPC to create one. <Button small onClick={() => go('vpcs')}>Go to VPCs</Button></Card> : (
        <Card className="!p-0 overflow-hidden">
          <Table head={['Name', 'VPC', 'Type', 'CIDR', 'State']}>
            {rows.map((s) => (
              <tr key={s.id} className="hover:bg-surface2 cursor-pointer" onClick={() => go(`vpcs/${s.vpcId}`)}>
                <Td><span className="font-medium">{s.name}</span></Td><Td>{vpcName(s.vpcId)}</Td>
                <Td><span style={{ color: TYPE_META[s.type].color }}>{TYPE_META[s.type].label}</span></Td><Td mono>{s.cidr}</Td>
                <Td><StatusPill tone={stateTone(s.state)}>{s.state}</StatusPill></Td>
              </tr>
            ))}
          </Table>
        </Card>
      )}
    </>
  );
}

export function AllSecurityGroups({ go }: { go: (k: string) => void }) {
  const { vpcs } = useVpcs();
  const [list, setList] = useState<SecurityGroupView[] | null>(null);
  // One request for all groups (it used to be one request per VPC).
  usePoll(async (alive) => {
    try { const x = await api<SecurityGroupView[]>('/v1/security-groups'); if (alive()) setList(x); } catch { if (alive()) setList((r) => r ?? []); }
  }, 10_000, []);
  const rows = list?.map((g) => ({ ...g, vpcName: vpcs?.find((v) => v.id === g.vpcId)?.name ?? g.vpcId })) ?? null;
  return (
    <>
      <PageHeader title="Security groups" sub="Guest lists for subnet doors: who may open new connections, on which ports. AWS: Security group" />
      {!rows ? <Skeleton className="h-40" /> : rows.length === 0 ? <Card className="text-muted">No security groups yet. Open a VPC → Security groups. <Button small onClick={() => go('vpcs')}>Go to VPCs</Button></Card> : (
        <Card className="!p-0 overflow-hidden">
          <Table head={['Name', 'VPC', 'Inbound rules', 'Attached subnets']}>
            {rows.map((g) => (
              <tr key={g.id} className="hover:bg-surface2 cursor-pointer" onClick={() => go(`vpcs/${g.vpcId}`)}>
                <Td><span className="font-medium">{g.name}</span></Td><Td>{g.vpcName}</Td><Td>{g.rules.length}</Td><Td>{g.subnetIds.length}</Td>
              </tr>
            ))}
          </Table>
        </Card>
      )}
    </>
  );
}

// ================================================================== table helpers
export function Table({ head, children }: { head: string[]; children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] border-collapse text-[12.5px]">
        <thead><tr>{head.map((h, i) => <th key={i} className={`label font-medium px-4 py-2.5 border-b border-line bg-surface2 ${i === head.length - 1 && !h ? 'text-right' : 'text-left'}`}>{h}</th>)}</tr></thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function Td({ children, mono, right }: { children?: React.ReactNode; mono?: boolean; right?: boolean }) {
  return <td className={`px-4 py-2.5 border-b border-line align-top ${mono ? 'font-mono text-[12px]' : ''} ${right ? 'text-right' : ''}`}>{children}</td>;
}
