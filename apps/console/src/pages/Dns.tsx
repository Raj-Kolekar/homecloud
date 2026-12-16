// DNS (Route 53 private hosted zone home.internal). Automatic names for instances and services, plus records you add
// (ADR-0012): pick the type first, type the name, then say where it points.
import { useMemo, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { DNS_TYPES, dnsLabelProblem, ipv4Problem, type DnsRecord, type DnsType, type InstanceView, type ServiceView, type VpcView } from '@homecloud/shared';
import { api } from '../api.ts';
import { Button, Card, PageHeader, Segmented, Skeleton, StatusPill } from '../components/ui.tsx';
import { Field, FormFooter, SlideOver, fieldCls } from '../components/forms.tsx';
import { useApp } from '../components/overlays.tsx';
import { usePoll } from '../poll.ts';
import { useWidth } from '../shell/Shell.tsx';
import { Table, Td } from './Networks.tsx';
import { Select } from '../components/select.tsx';

export function DnsPage() {
  const { toast, confirm } = useApp();
  const [rows, setRows] = useState<DnsRecord[] | null>(null);
  const [creating, setCreating] = useState(false);
  const reload = usePoll(async (alive) => { const x = await api<DnsRecord[]>('/v1/dns'); if (alive()) setRows(x); }, 10_000, []);
  const narrow = useWidth() < 640;
  const sorted = useMemo(() => [...(rows ?? [])].sort((a, b) => Number(!!b.custom) - Number(!!a.custom) || a.name.localeCompare(b.name) || a.type.localeCompare(b.type)), [rows]);
  const remove = (r: DnsRecord) => confirm({
    title: `Delete ${r.name}?`, danger: true, confirmLabel: 'Delete record', body: 'The name stops answering. Running containers that use it lose it right away (Alias/CNAME) or when they are next created (A).',
    onConfirm: async () => { await api(`/v1/dns/records/${r.id}`, { method: 'DELETE' }); toast(`Deleted ${r.name}`); reload(); },
  });
  const typePill = (r: DnsRecord) => <StatusPill tone={r.custom ? 'blue' : 'muted'}>{r.type === 'ALIAS' ? 'Alias' : r.type}</StatusPill>;
  return (
    <>
      <PageHeader title="DNS" sub="Names in the private zone home.internal: automatic ones for every instance and service, and records you add. AWS: Route 53 (private hosted zone)"
        actions={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create record</Button>} />
      <Card className="!py-2.5 text-[12.5px] text-muted">Names answer <b>inside the target's subnet</b> (Docker's DNS is per network). <b>Alias</b> and <b>CNAME</b> records reach running containers within seconds; <b>A</b> records reach containers created from now on.</Card>
      {!rows ? <Skeleton className="h-40" /> : sorted.length === 0 ? <Card className="text-muted">No names yet: launch an instance, create a service, or add a record.</Card> : narrow ? (
        <div className="grid gap-2">{sorted.map((r, i) => (
          <Card key={r.id ?? i} className="!p-3 grid gap-1">
            <div className="flex items-center gap-2"><div className="font-mono text-[12.5px] break-all flex-1">{r.name}</div>{typePill(r)}</div>
            <div className="text-[12px] text-muted break-all">→ {r.value}</div>
            <div className="flex items-center gap-2 text-[11.5px] text-faint"><span className="flex-1">{r.note}</span>{r.custom && <Button small variant="ghost" aria-label={`Delete ${r.name}`} onClick={() => remove(r)}><Trash2 size={13} /></Button>}</div>
          </Card>
        ))}</div>
      ) : (
        <Card className="!p-0 overflow-hidden">
          <Table head={['Name', 'Type', 'Points to', 'Where it answers', '']}>
            {sorted.map((r, i) => (
              <tr key={r.id ?? i}><Td mono>{r.name}</Td><Td>{typePill(r)}</Td><Td mono>{r.value}</Td><Td>{r.subnet ? `subnet ${r.subnet} · ` : ''}{r.note}</Td>
                <Td>{r.custom ? <Button small variant="ghost" aria-label={`Delete ${r.name}`} onClick={() => remove(r)}><Trash2 size={13} /></Button> : <span className="text-[11px] text-faint">automatic</span>}</Td></tr>
            ))}
          </Table>
        </Card>
      )}
      {creating && <CreateRecord names={(rows ?? []).map((r) => r.name)} cnameTargets={(rows ?? []).filter((r) => r.type !== 'A' || !r.custom).map((r) => r.name)} onClose={() => setCreating(false)} onDone={reload} />}
    </>
  );
}

function CreateRecord({ names, cnameTargets, onClose, onDone }: { names: string[]; cnameTargets: string[]; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [type, setType] = useState<DnsType>('ALIAS');
  const [name, setName] = useState('');
  const [target, setTarget] = useState('');
  const [ips, setIps] = useState('');
  const [vpcId, setVpcId] = useState('');
  const [busy, setBusy] = useState(false);
  const [targets, setTargets] = useState<{ id: string; label: string }[] | null>(null);
  const [vpcs, setVpcs] = useState<VpcView[]>([]);
  usePoll(async (alive) => {
    const [i, s, v] = await Promise.all([api<InstanceView[]>('/v1/instances'), api<ServiceView[]>('/v1/services'), api<VpcView[]>('/v1/vpcs')]);
    if (!alive()) return;
    setTargets([...i.filter((x) => x.desired !== 'terminated').map((x) => ({ id: x.id, label: `instance · ${x.name}` })), ...s.map((x) => ({ id: x.id, label: `service · ${x.name}` }))]);
    setVpcs(v);
  }, 30_000, []);

  const label = name.replace(/\.home\.internal$/, '');
  const nameErr = name ? dnsLabelProblem(label) ?? (names.includes(`${label}.home.internal`) ? `${label}.home.internal already exists.` : null) : null;
  const ipList = ips.split(/[\s,]+/).filter(Boolean);
  const ipErr = type === 'A' && ips ? (ipList.length > 4 ? 'At most four addresses.' : ipList.map(ipv4Problem).find(Boolean) ?? null) : null;
  const cnameName = `${target.replace(/\.home\.internal$/, '')}.home.internal`;
  // A CNAME ends at an instance or service: not at an A record (fixed addresses live in hosts lines, not Docker DNS).
  const cnameErr = type === 'CNAME' && target && !cnameTargets.includes(cnameName) ? (names.includes(cnameName) ? 'That name is an A record; a CNAME must lead to an instance or service.' : 'Not a name in home.internal yet (see the list).') : null;
  const problem = !label ? 'Type a name.' : nameErr ?? (type === 'ALIAS' ? (!target ? 'Pick what it points at.' : null) : type === 'CNAME' ? (!target ? 'Type the name it points at.' : cnameErr) : (!ipList.length ? 'Type an IPv4 address.' : ipErr));
  const value = type === 'A' ? ipList.join(', ') : type === 'ALIAS' ? (targets?.find((t) => t.id === target)?.label ?? '—') : target ? `${target.replace(/\.home\.internal$/, '')}.home.internal` : '—';

  async function submit() {
    setBusy(true);
    try {
      await api('/v1/dns/records', { method: 'POST', body: { name: label, type, target: type === 'A' ? ipList.join(',') : target, vpcId: type === 'A' ? (vpcId || null) : null } });
      toast(`Created ${label}.home.internal`); onDone(); onClose();
    } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  }
  return (
    <SlideOver title="Create record" sub="Private zone home.internal" onClose={onClose}
      summary={[{ label: 'Record', value: label ? `${label}.home.internal` : '—' }, { label: 'Type', value: DNS_TYPES[type].label }, { label: 'Points to', value }]}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={submit}>{busy ? 'Creating…' : 'Create record'}</Button></FormFooter>}>
      <div className="grid gap-4">
        <Field label="Record type" group hint={<>{DNS_TYPES[type].about} <span className="text-faint">AWS: {DNS_TYPES[type].aws}</span></>}>
          <Segmented value={type} onChange={(t: DnsType) => { setType(t); setTarget(''); }} options={(Object.keys(DNS_TYPES) as DnsType[]).map((t) => ({ value: t, label: DNS_TYPES[t].label }))} />
        </Field>
        <Field label="Record name" error={nameErr} hint="One word, like api or shop. The zone is added for you.">
          <div className="flex items-center gap-2"><input className={fieldCls(nameErr, 'font-mono')} value={name} autoFocus placeholder="api" onChange={(e) => setName(e.target.value.trim().toLowerCase())} /><span className="font-mono text-[12.5px] text-muted shrink-0">.home.internal</span></div>
        </Field>
        {type === 'ALIAS' && (
          <Field label="Points to">
            {!targets ? <Skeleton className="h-9" /> : targets.length === 0 ? <div className="text-[12.5px] text-muted">No instances or services yet.</div> : (
              <Select className={fieldCls()} value={target} onChange={(e) => setTarget(e.target.value)}>
                <option value="">Choose an instance or service…</option>
                {targets.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
              </Select>
            )}
          </Field>
        )}
        {type === 'CNAME' && (
          <Field label="Points to (a name)" error={cnameErr} hint="An instance, a service or another record, e.g. web-1.home.internal.">
            <input className={fieldCls(cnameErr, 'font-mono')} value={target} placeholder="web-1.home.internal" onChange={(e) => setTarget(e.target.value.trim().toLowerCase())} />
          </Field>
        )}
        {type === 'A' && <>
          <Field label="IPv4 addresses" error={ipErr} hint="One to four, separated by commas.">
            <input className={fieldCls(ipErr, 'font-mono')} value={ips} placeholder="192.168.1.20" onChange={(e) => setIps(e.target.value)} />
          </Field>
          <Field label="Answers in">
            <Select className={fieldCls()} value={vpcId} onChange={(e) => setVpcId(e.target.value)}>
              <option value="">Every VPC</option>
              {vpcs.map((v) => <option key={v.id} value={v.id}>{v.name} ({v.cidr})</option>)}
            </Select>
          </Field>
        </>}
      </div>
    </SlideOver>
  );
}
