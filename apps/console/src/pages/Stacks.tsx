// Phase 6 Part B pages: Stacks (templates). A stack is a set of resources made from one YAML file; HomeCloud shows
// the change set first, then creates / updates / rolls back / deletes in the right order.
import { useState } from 'react';
import { FileCode2, LayoutTemplate, Plus, Rocket, Trash2 } from 'lucide-react';
import { checkStackName, stackBusy, stackTone, type Change, type StackEventView, type StackView, type TemplateCheck } from '@homecloud/shared';
import { api } from '../api.ts';
import { Button, Card, IconTile, PageHeader, Segmented, Skeleton, StatusPill } from '../components/ui.tsx';
import { Field, FormFooter, SlideOver, fieldCls, firstProblem, inputCls } from '../components/forms.tsx';
import { useApp } from '../components/overlays.tsx';
import { Panel } from '../components/panel.tsx';
import { usePoll } from '../poll.ts';
import { useWidth } from '../shell/Shell.tsx';
import { Table, Td } from './Networks.tsx';
import { ago } from '../format.ts';

type Go = (k: string) => void;
const toneOf = (s: string) => ({ ok: 'green', busy: 'blue', bad: 'red' } as const)[stackTone(s as StackView['status'])];
const resTone = (s: string) => (s.endsWith('IN_PROGRESS') ? 'blue' : /FAILED/.test(s) ? 'red' : 'green') as 'blue' | 'red' | 'green';
const ACTION_TONE: Record<string, 'green' | 'amber' | 'red' | 'muted'> = { Add: 'green', Modify: 'amber', Replace: 'red', Remove: 'red', None: 'muted' };

const SAMPLE = `# A small app: VPC, subnet, a parameter and a web service that reads it.
Parameters:
  Copies: { Type: Number, Default: 1 }
Resources:
  Vpc:
    Type: HC::EC2::VPC
    Properties: { Name: !Sub "\${HC::StackName}-vpc", CidrBlock: 10.60.0.0/16 }
  Public:
    Type: HC::EC2::Subnet
    Properties: { VpcId: !Ref Vpc, Name: public, CidrBlock: 10.60.1.0/24, Type: public }
  Greeting:
    Type: HC::SSM::Parameter
    Properties: { Name: !Sub "/\${HC::StackName}/greeting", Value: hello }
  Web:
    Type: HC::ECS::Service
    Properties:
      Name: !Sub "\${HC::StackName}-web"
      Image: traefik/whoami:v1.10.3
      Size: t.nano
      SubnetId: !Ref Public
      DesiredCount: !Ref Copies
      Port: 80
      Environment: { GREETING: !Sub "ssm:\${Greeting}" }
Outputs:
  Url: { Value: !GetAtt Web.Url }
`;

export function StackList({ go }: { go: Go }) {
  const [rows, setRows] = useState<StackView[] | null>(null);
  const [deploying, setDeploying] = useState(false);
  const narrow = useWidth() < 640;
  const busy = (rows ?? []).some((s) => stackBusy(s.status));
  const reload = usePoll(async (alive) => { const x = await api<StackView[]>('/v1/stacks'); if (alive()) setRows(x); }, busy ? 2_000 : 10_000, [busy]);
  return (
    <>
      <PageHeader title="Stacks" sub="One YAML template creates a whole setup in the right order, shows what will change first, rolls back on failure, and deletes it all again. AWS: CloudFormation"
        actions={<Button variant="primary" onClick={() => setDeploying(true)}><Plus size={14} />Create stack</Button>} />
      {!rows ? <Skeleton className="h-40" /> : rows.length === 0 ? (
        <Card className="!py-8 flex flex-col items-center text-center gap-3">
          <IconTile size={44}><LayoutTemplate size={20} /></IconTile>
          <div className="text-[16px] font-semibold">Create your first stack</div>
          <div className="text-muted max-w-[580px]">Start from the sample (a VPC, a subnet, a parameter and a web service). Or from a terminal: <span className="font-mono">hc stack deploy web-demo -f templates/web-demo.yaml</span></div>
          <Button variant="primary" onClick={() => setDeploying(true)}><Plus size={14} />Create stack</Button>
        </Card>
      ) : narrow ? (
        <div className="grid gap-2">{rows.map((s) => (
          <Card key={s.id} className="!p-3">
            <button className="font-medium text-accent" onClick={() => go(`templates/${s.name}`)}>{s.name}</button>
            <div className="mt-1.5"><StatusPill tone={toneOf(s.status)}>{s.status}</StatusPill></div>
            <div className="text-[12px] text-faint mt-1">{s.resources.length} resources · {ago(s.updatedAt)}</div>
          </Card>
        ))}</div>
      ) : (
        <Card className="!p-0 overflow-hidden">
          <Table head={['Name', 'Status', 'Resources', 'Updated', '']}>
            {rows.map((s) => (
              <tr key={s.id}>
                <Td><button className="font-medium text-accent" onClick={() => go(`templates/${s.name}`)}>{s.name}</button></Td>
                <Td><StatusPill tone={toneOf(s.status)}>{s.status}</StatusPill>{s.statusReason && <div className="text-[11.5px] text-faint mt-1 max-w-[420px]">{s.statusReason}</div>}</Td>
                <Td>{s.resources.length}</Td>
                <Td><span className="text-faint">{ago(s.updatedAt)}</span></Td>
                <Td right><Button small onClick={() => go(`templates/${s.name}`)}>Open</Button></Td>
              </tr>
            ))}
          </Table>
        </Card>
      )}
      {deploying && <DeployStack onClose={() => setDeploying(false)} onDone={(name) => { setDeploying(false); reload(); go(`templates/${name}`); }} />}
    </>
  );
}

/** Create or update: write/paste the template, check it, see the change set, then deploy. */
function DeployStack({ existing, onClose, onDone }: { existing?: StackView & { template: string }; onClose: () => void; onDone: (name: string) => void }) {
  const { toast } = useApp();
  const [name, setName] = useState(existing?.name ?? 'demo');
  const [text, setText] = useState(existing?.template ?? SAMPLE);
  const [params, setParams] = useState<Record<string, string>>(existing?.parameters ?? {});
  const [check, setCheck] = useState<TemplateCheck | null>(null);
  const [changes, setChanges] = useState<Change[] | null>(null);
  const [checked, setChecked] = useState('');
  const [busy, setBusy] = useState(false);
  const key = JSON.stringify([name, text, params]);
  const stale = checked !== key;
  const nameErr = existing ? null : checkStackName(name).error;
  const preview = async () => {
    setBusy(true);
    try {
      const c = await api<TemplateCheck>('/v1/stacks/validate', { method: 'POST', body: { template: text, parameters: params } });
      setCheck(c);
      setChanges(c.ok ? (await api<{ changes: Change[] }>('/v1/stacks/preview', { method: 'POST', body: { name, template: text, parameters: params } })).changes : null);
      setChecked(key);
    } catch (e) { toast((e as Error).message, 'error'); }
    setBusy(false);
  };
  const real = (changes ?? []).filter((c) => c.action !== 'None');
  const problem = firstProblem([
    ['Name', nameErr], ['Template', !text.trim() ? 'Paste or write a template.' : null],
    ['Change set', stale ? 'Press “Check and preview” to see what will change.' : check && !check.ok ? `${check.errors.length} problem(s) to fix (listed above).` : changes && real.length === 0 && JSON.stringify(params) === JSON.stringify(existing?.parameters ?? {}) && existing ? 'Nothing to change.' : null],
  ]);
  return (
    <SlideOver title={existing ? `Update ${existing.name}` : 'Create stack'} sub="Check the template and review the change set before anything is made." onClose={onClose}
      summary={[
        { label: 'Stack name', value: name },
        { label: 'Parameters', value: Object.keys(params).length ? `${Object.keys(params).length} set` : 'none' },
        { label: 'Template', value: check && !stale ? (check.ok ? <span className="text-green">valid</span> : <span className="text-red">{check.errors.length} problem(s)</span>) : 'not checked yet' },
        { label: 'Change set', value: changes && !stale ? `${real.filter((c) => c.action === 'Add').length} add · ${real.filter((c) => c.action === 'Modify' || c.action === 'Replace').length} change · ${real.filter((c) => c.action === 'Remove').length} remove` : 'press “Check and preview”' },
      ]}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button>
        <Button disabled={busy || !text.trim() || !!nameErr} onClick={() => void preview()}>{busy && stale ? 'Checking…' : 'Check and preview'}</Button>
        <Button variant="primary" disabled={busy || !!problem} onClick={async () => {
          setBusy(true);
          try { await api('/v1/stacks', { method: 'POST', body: { name, template: text, parameters: params } }); toast(`${existing ? 'Updating' : 'Creating'} ${name}…`); onDone(name); }
          catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
        }}><Rocket size={13} />{existing ? 'Deploy update' : 'Create stack'}</Button></FormFooter>}>
      {!existing && <Field label="Stack name" hint="Used in names through ${HC::StackName}." error={name ? nameErr : null}><input value={name} onChange={(e) => setName(e.target.value.trim())} className={fieldCls(name ? nameErr : null, 'font-mono !w-[260px]')} /></Field>}
      <Field label="Template (YAML)" hint="Types: HC::EC2::VPC/Subnet/SecurityGroup/Instance, HC::ECS::Service, HC::S3::Bucket, HC::EBS::Volume, HC::SSM::Parameter, HC::SecretsManager::Secret, HC::SQS::Queue, HC::SNS::Topic, HC::CloudWatch::Alarm, HC::AppConfig::Application. References: !Ref, !GetAtt, !Sub.">
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={18} spellCheck={false} className={fieldCls(check && !check.ok && !stale ? 'x' : null, 'font-mono !h-auto py-2 text-[12px] leading-[1.5]')} />
      </Field>
      {check && check.parameters.length > 0 && (
        <Field group label="Parameters">
          <div className="grid gap-2">{check.parameters.map((p) => (
            <div key={p.name} className="flex items-center gap-2 flex-wrap">
              <span className="font-mono w-40">{p.name}</span>
              <input value={params[p.name] ?? p.default ?? ''} onChange={(e) => setParams({ ...params, [p.name]: e.target.value })} className={`${inputCls} !w-[220px]`} />
              <span className="text-faint text-[12px]">{p.type}{p.description ? ` · ${p.description}` : ''}</span>
            </div>
          ))}</div>
        </Field>
      )}
      {check && !check.ok && !stale && (
        <Card className="border-red !py-3"><div className="font-medium text-red mb-1.5">Fix these first</div><ul className="list-disc pl-5 grid gap-1 text-[12.5px]">{check.errors.map((e, i) => <li key={i}>{e}</li>)}</ul></Card>
      )}
      {changes && !stale && (
        <Field group label={`Change set: ${real.length ? `${real.length} change${real.length === 1 ? '' : 's'}` : 'no changes'}`}>
          <div className="grid gap-1">{changes.map((c) => (
            <div key={c.logicalId} className={`flex items-center gap-2 flex-wrap text-[12.5px] ${c.action === 'None' ? 'opacity-60' : ''}`}>
              <StatusPill tone={ACTION_TONE[c.action] ?? 'muted'} className="w-[76px] justify-center">{c.action}</StatusPill>
              <span className="font-mono">{c.logicalId}</span><span className="text-faint">{c.type}</span>
              {c.changed.length > 0 && <span className="text-[12px]">({c.changed.join(', ')})</span>}
              {c.note && <span className="text-faint text-[12px]">{c.note}</span>}
            </div>
          ))}</div>
        </Field>
      )}
    </SlideOver>
  );
}

export function StackDetail({ name, go }: { name: string; go: Go }) {
  const { toast, confirm } = useApp();
  const [s, setS] = useState<(StackView & { template: string; events: StackEventView[] }) | null>(null);
  const [gone, setGone] = useState(false);
  const [tab, setTab] = useState<'resources' | 'events' | 'outputs' | 'template'>('resources');
  const [updating, setUpdating] = useState(false);
  const busy = !!s && stackBusy(s.status);
  const reload = usePoll(async (alive) => {
    try { const x = await api<StackView & { template: string; events: StackEventView[] }>(`/v1/stacks/${encodeURIComponent(name)}`); if (alive()) setS(x); }
    catch { if (alive()) setGone(true); }
  }, busy ? 1_500 : 10_000, [busy, name]);
  if (gone) return <Card className="!py-6 text-center">Stack <b>{name}</b> does not exist (any more). <Button small onClick={() => go('templates')}>All stacks</Button></Card>;
  if (!s) return <Skeleton className="h-60" />;
  return (
    <>
      <PageHeader title={s.name} sub={<>Stack · created {ago(s.createdAt)} · {s.resources.length} resources</>}
        chip={<StatusPill tone={toneOf(s.status)}>{s.status}</StatusPill>}
        actions={<>
          <Button disabled={busy} title={busy ? 'Wait for the current operation to finish' : undefined} onClick={() => setUpdating(true)}><FileCode2 size={14} />Update</Button>
          <Button variant="danger" disabled={busy} title={busy ? 'Wait for the current operation to finish' : undefined} onClick={() => confirm({
            title: `Delete stack ${s.name}?`, danger: true, typeToConfirm: s.name, confirmLabel: 'Delete stack and its resources',
            body: 'Everything the stack made is removed, newest first. Buckets that still hold files are kept and the delete stops there (HomeCloud never deletes your files in bulk).',
            items: s.resources.map((r) => ({ label: r.logicalId, value: `${r.type}${r.physicalId ? ` · ${r.physicalId}` : ''}` })),
            onConfirm: async () => { await api(`/v1/stacks/${encodeURIComponent(s.name)}`, { method: 'DELETE' }); toast(`Deleting ${s.name}…`); reload(); },
          })}><Trash2 size={14} />Delete</Button>
        </>} />
      {s.statusReason && <Card className={`!py-2.5 text-[12.5px] ${stackTone(s.status) === 'bad' ? 'border-red' : ''}`}>{s.statusReason}</Card>}
      <Segmented value={tab} onChange={setTab} options={[{ value: 'resources', label: `Resources (${s.resources.length})` }, { value: 'events', label: 'Events' }, { value: 'outputs', label: 'Outputs' }, { value: 'template', label: 'Template' }]} />
      {tab === 'resources' && (
        <Panel id="stack-resources" title="Resources" bodyClassName="!px-0 !pb-0">
          {() => s.resources.length === 0 ? <div className="text-faint p-4">No resources.</div> : (
            <Table head={['Logical id', 'Type', 'Physical id', 'Status', '']}>
              {s.resources.map((r) => (
                <tr key={r.logicalId}>
                  <Td mono>{r.logicalId}</Td><Td><span className="text-faint">{r.type}</span></Td>
                  <Td mono>{r.physicalId ?? '—'}</Td>
                  <Td><StatusPill tone={resTone(r.status)}>{r.status}</StatusPill>{r.reason && <div className="text-[11.5px] text-faint mt-1 max-w-[360px]">{r.reason}</div>}</Td>
                  <Td right>{r.page && <Button small onClick={() => go(r.page!)}>Open</Button>}</Td>
                </tr>
              ))}
            </Table>
          )}
        </Panel>
      )}
      {tab === 'events' && (
        <Card className="!p-0 overflow-hidden">
          <Table head={['Time', 'Resource', 'Status', 'Reason']}>
            {s.events.map((e, i) => (
              <tr key={i}><Td><span className="text-faint whitespace-nowrap">{new Date(e.ts).toLocaleTimeString()}</span></Td><Td mono>{e.logicalId}</Td><Td><StatusPill tone={resTone(e.status)}>{e.status}</StatusPill></Td><Td>{e.reason}</Td></tr>
            ))}
          </Table>
        </Card>
      )}
      {tab === 'outputs' && (
        <Card>{Object.keys(s.outputs).length === 0 ? <span className="text-faint">This template has no Outputs.</span> : (
          <div className="grid gap-1.5">{Object.entries(s.outputs).map(([k, v]) => <div key={k} className="flex gap-3 flex-wrap"><span className="font-mono w-40">{k}</span><span className="font-mono break-all select-all">{v}</span></div>)}</div>
        )}</Card>
      )}
      {tab === 'template' && <Card><pre className="font-mono text-[12px] whitespace-pre-wrap break-all">{s.template}</pre></Card>}
      {updating && <DeployStack existing={s} onClose={() => setUpdating(false)} onDone={() => { setUpdating(false); reload(); }} />}
    </>
  );
}
