// App service pages: Parameter Store, Secrets Manager, KMS keys, SQS queues, SNS topics, AppConfig.
// Rules from CLAUDE.md: poll only through usePoll, forms explain every problem, phones get cards.
import { useState, type ReactNode } from 'react';
import { Eye, KeyRound, Lock, MessageSquare, Plus, RefreshCw, Rocket, Send, SlidersHorizontal, Trash2, Undo2, Webhook } from 'lucide-react';
import {
  checkParamName, checkQueueName, checkSecretName, checkSimpleName,
  type AppConfigView, type KmsKeyView, type MessageView, type ParamType, type ParamVersionView, type ParamView, type QueueView, type SecretView, type TopicView,
} from '@homecloud/shared';
import { api } from '../api.ts';
import { Button, Card, IconTile, PageHeader, Segmented, Skeleton, StatusPill, Toggle } from '../components/ui.tsx';
import { Field, FormFooter, SlideOver, fieldCls, firstProblem, inputCls } from '../components/forms.tsx';
import { useApp } from '../components/overlays.tsx';
import { usePoll } from '../poll.ts';
import { useWidth } from '../shell/Shell.tsx';
import { Table, Td } from './Networks.tsx';
import { ago } from '../format.ts';
import { Select } from '../components/select.tsx';

interface AppSvcStatus { kms: 'ok' | 'down' | 'off'; sqs: 'ok' | 'down' | 'off'; gpu: boolean; endpoints: boolean; endpointHosts: string[]; sqsEndpoint: string }

/** A table on wide screens, cards on phones (same columns). */
function Rows<T>({ rows, cols, keyOf, empty }: { rows: T[]; cols: { head: string; cell: (r: T) => ReactNode; right?: boolean }[]; keyOf: (r: T) => string; empty: ReactNode }) {
  const narrow = useWidth() < 640;
  if (rows.length === 0) return <>{empty}</>;
  if (narrow) return (
    <div className="grid gap-2">{rows.map((r) => (
      <Card key={keyOf(r)} className="!p-3 grid gap-1.5">
        {cols.map((c, i) => <div key={i} className={i === 0 ? 'font-medium' : 'text-[12.5px]'}>{i > 0 && c.head && <span className="text-faint mr-1.5">{c.head}:</span>}{c.cell(r)}</div>)}
      </Card>
    ))}</div>
  );
  return (
    <Card className="!p-0 overflow-hidden">
      <Table head={cols.map((c) => c.head)}>
        {rows.map((r) => <tr key={keyOf(r)}>{cols.map((c, i) => <Td key={i} right={c.right}>{c.cell(r)}</Td>)}</tr>)}
      </Table>
    </Card>
  );
}

function Empty({ icon, title, children, action }: { icon: ReactNode; title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <Card className="!py-8 flex flex-col items-center text-center gap-3">
      <IconTile size={44}>{icon}</IconTile>
      <div className="text-[16px] font-semibold">{title}</div>
      <div className="text-muted max-w-[560px]">{children}</div>
      {action}
    </Card>
  );
}

function useStatus() {
  const [st, setSt] = useState<AppSvcStatus | null>(null);
  usePoll(async (alive) => { const x = await api<AppSvcStatus>('/v1/appsvc/status'); if (alive()) setSt(x); }, 30_000, []);
  return st;
}
function Down({ what, st }: { what: 'kms' | 'sqs'; st: AppSvcStatus | null }) {
  if (!st || st[what] === 'ok') return null;
  return <Card className="!py-2.5 text-[12.5px] border-amber"><b>{what === 'kms' ? 'KMS (hc-kms)' : 'SQS (hc-sqs)'} is {st[what] === 'off' ? 'not set up on this host' : 'not answering'}.</b> {what === 'kms' ? 'Secure values can’t be read or written until it is back.' : 'Queues can’t be listed or used until it is back.'}</Card>;
}

const err = (toast: (m: string, k?: 'ok' | 'warn' | 'error') => void) => (e: unknown) => toast((e as Error).message, 'error');

// ================================================================== Parameter Store
export function ParametersPage() {
  const { toast, confirm } = useApp();
  const [rows, setRows] = useState<ParamView[] | null>(null);
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<ParamView | 'new' | null>(null);
  const [open, setOpen] = useState<(ParamView & { history: ParamVersionView[] }) | null>(null);
  const st = useStatus();
  const reload = usePoll(async (alive) => { const x = await api<ParamView[]>('/v1/parameters'); if (alive()) setRows(x); }, 15_000, []);
  const shown = (rows ?? []).filter((p) => !q || p.name.toLowerCase().includes(q.toLowerCase()));
  const show = (p: ParamView, decrypt: boolean) => api<ParamView & { history: ParamVersionView[] }>(`/v1/parameters/item?name=${encodeURIComponent(p.name)}&decrypt=${decrypt ? 1 : 0}`).then(setOpen).catch(err(toast));
  return (
    <>
      <PageHeader title="Parameter Store" sub="Settings your apps read at start-up, in folders like /web/db-url. SecureString values are encrypted with KMS. AWS: SSM Parameter Store"
        actions={<Button variant="primary" onClick={() => setEditing('new')}><Plus size={14} />Create parameter</Button>} />
      <Down what="kms" st={st} />
      {rows && rows.length > 0 && <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by name, e.g. /web" className={`${inputCls} !w-full sm:!w-[320px]`} />}
      {!rows ? <Skeleton className="h-40" /> : (
        <Rows rows={shown} keyOf={(p) => p.name} empty={
          <Empty icon={<SlidersHorizontal size={20} />} title={q ? 'Nothing matches' : 'Create your first parameter'} action={!q && <Button variant="primary" onClick={() => setEditing('new')}><Plus size={14} />Create parameter</Button>}>
            Try <span className="font-mono">/web/greeting</span> = <b>hello</b>. Then launch an instance with the variable <span className="font-mono">GREETING=ssm:/web/greeting</span>: HomeCloud fills in the value when it starts.
          </Empty>}
          cols={[
            { head: 'Name', cell: (p) => <button className="font-mono text-accent text-left break-all" onClick={() => void show(p, false)}>{p.name}</button> },
            { head: 'Type', cell: (p) => <StatusPill tone={p.type === 'SecureString' ? 'purple' : 'muted'}>{p.type === 'SecureString' && <Lock size={11} />}{p.type}</StatusPill> },
            { head: 'Value', cell: (p) => p.value === null ? <span className="text-faint">encrypted</span> : <span className="font-mono text-[12px] break-all">{p.value.length > 60 ? `${p.value.slice(0, 60)}…` : p.value}</span> },
            { head: 'Version', cell: (p) => `v${p.version}` },
            { head: 'Changed', cell: (p) => <span className="text-faint">{ago(p.updatedAt)} by {p.updatedBy}</span> },
            { head: '', right: true, cell: (p) => (
              <div className="flex justify-end gap-1">
                <Button small onClick={() => setEditing(p)}>New version</Button>
                <Button small variant="ghost" aria-label={`Delete ${p.name}`} onClick={() => confirm({ title: `Delete ${p.name}?`, danger: true, confirmLabel: 'Delete parameter', body: 'Instances that use it keep the value they started with, but will fail to start again until it exists.',
                  onConfirm: async () => { await api(`/v1/parameters/item?name=${encodeURIComponent(p.name)}`, { method: 'DELETE' }); toast(`Deleted ${p.name}`); reload(); } })}><Trash2 size={13} /></Button>
              </div>) },
          ]} />
      )}
      {editing && <EditParam p={editing === 'new' ? null : editing} taken={(rows ?? []).map((p) => p.name)} onClose={() => setEditing(null)} onDone={() => { setEditing(null); reload(); }} />}
      {open && (
        <SlideOver title={open.name} sub={`${open.type} · version ${open.version}`} onClose={() => setOpen(null)} footer={<Button onClick={() => setOpen(null)}>Close</Button>}>
          <Field group label="Value">
            {open.value === null
              ? <div className="flex items-center gap-2"><span className="text-faint">Encrypted with {open.kmsKey}.</span><Button small onClick={() => void show(open, true)}><Eye size={13} />Decrypt (audited)</Button></div>
              : <pre className="font-mono text-[12.5px] bg-surface2 border border-line rounded-lg p-3 whitespace-pre-wrap break-all">{open.value}</pre>}
          </Field>
          {open.description && <Field label="Description"><div>{open.description}</div></Field>}
          <Field group label="Use it">
            <div className="text-[12.5px] text-muted grid gap-1">
              <div>Instance or service variable: <span className="font-mono">MY_VAR=ssm:{open.name}</span></div>
              <div>aws CLI: <span className="font-mono">aws ssm get-parameter --name {open.name}{open.type === 'SecureString' ? ' --with-decryption' : ''} --profile homecloud-api</span></div>
            </div>
          </Field>
          <Field group label="History (last 20 versions)">
            <div className="grid gap-1 text-[12.5px]">{open.history.map((h) => (
              <div key={h.version} className="flex gap-3"><span className="w-10">v{h.version}</span><span className="text-faint w-28">{ago(h.createdAt)}</span><span className="text-faint w-24 truncate">{h.by}</span><span className="font-mono truncate">{h.value ?? 'encrypted'}</span></div>
            ))}</div>
          </Field>
        </SlideOver>
      )}
    </>
  );
}

const DEFAULT_KEY = 'alias/homecloud-default';
/** Which KMS key encrypts a value (AWS: KeyId / KmsKeyId). Enabled keys only; the default first. */
function useKmsKeys(): KmsKeyView[] | null {
  const [keys, setKeys] = useState<KmsKeyView[] | null>(null);
  usePoll(async (alive) => { const x = await api<KmsKeyView[]>('/v1/kms/keys').catch(() => [] as KmsKeyView[]); if (alive()) setKeys(x); }, 60_000, []);
  return keys;
}
function KmsKeyPicker({ value, onChange, keys, hint }: { value: string; onChange: (v: string) => void; keys: KmsKeyView[] | null; hint?: ReactNode }) {
  const usable = (keys ?? []).filter((k) => k.state === 'Enabled').sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || (a.alias ?? a.id).localeCompare(b.alias ?? b.id));
  const chosen = (keys ?? []).find((k) => (k.alias ?? k.id) === value);
  const err = chosen && chosen.state !== 'Enabled' ? `${value} is ${chosen.state === 'PendingDeletion' ? 'scheduled for deletion' : 'disabled'}; pick an enabled key.` : null;
  return (
    <Field label="KMS key" error={err} hint={hint ?? <>Encrypts the value before it's stored. Make more keys on the KMS keys page. AWS: KMS key (KeyId)</>}>
      {!keys ? <Skeleton className="h-9" /> : (
        <Select className={fieldCls(err, 'font-mono')} value={value} onChange={(e) => onChange(e.target.value)}>
          {usable.map((k) => <option key={k.id} value={k.alias ?? k.id}>{k.alias ?? k.id}{k.isDefault ? ' (default)' : ''}{k.description ? ` · ${k.description.slice(0, 40)}` : ''}</option>)}
          {chosen && chosen.state !== 'Enabled' && <option value={value}>{value} ({chosen.state.toLowerCase()})</option>}
        </Select>
      )}
    </Field>
  );
}

function EditParam({ p, taken, onClose, onDone }: { p: ParamView | null; taken: string[]; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [name, setName] = useState(p?.name ?? '/');
  const [type, setType] = useState<ParamType>(p?.type ?? 'String');
  const [value, setValue] = useState(p && p.type !== 'SecureString' ? p.value ?? '' : '');
  const [desc, setDesc] = useState(p?.description ?? '');
  const [kmsKey, setKmsKey] = useState(p?.kmsKey ?? DEFAULT_KEY);
  const keys = useKmsKeys();
  const [busy, setBusy] = useState(false);
  const nameErr = p ? null : name === '/' ? 'Enter a name like /web/db-url.' : checkParamName(name).error ?? (taken.includes(name) ? 'That name is taken; open it and make a new version instead.' : null);
  const valErr = !value ? 'Enter a value.' : value.length > 4096 ? 'Up to 4 KB (use Secrets Manager or a bucket for bigger things).' : type === 'StringList' && /,\s*,|^,|,$/.test(value) ? 'Comma-separated, with no empty items.' : null;
  const problem = firstProblem([['Name', nameErr], ['Value', valErr]]);
  return (
    <SlideOver title={p ? `New version of ${p.name}` : 'Create parameter'} sub={p ? `Now version ${p.version}. The old versions stay in the history.` : 'A named setting your apps can read.'} onClose={onClose}
      summary={[
        { label: 'Name', value: <span className="font-mono">{name}</span> },
        { label: 'Type', value: type === 'SecureString' ? 'SecureString (encrypted with KMS)' : type },
        ...(type === 'SecureString' ? [{ label: 'KMS key', value: <span className="font-mono">{kmsKey}</span> }] : []),
        { label: 'Value', value: type === 'SecureString' ? (value ? 'hidden' : '') : value ? <span className="font-mono">{value.length > 60 ? `${value.slice(0, 60)}…` : value}</span> : '' },
        { label: 'Version', value: p ? `${p.version} → ${p.version + 1}` : '1' },
      ]}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={async () => {
        setBusy(true);
        try { await api('/v1/parameters/item', { method: 'PUT', body: { name, type, value, description: desc, kmsKey: type === 'SecureString' ? kmsKey : null, overwrite: !!p } }); toast(p ? `Saved ${name} as a new version` : `Created ${name}`); onDone(); }
        catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
      }}>{busy ? 'Saving…' : p ? 'Save new version' : 'Create parameter'}</Button></FormFooter>}>
      <Field label="Name" hint="Folders keep things tidy: /app/setting" error={name !== '/' || p ? nameErr : null}>
        <input value={name} disabled={!!p} onChange={(e) => setName(e.target.value.trim())} spellCheck={false} aria-invalid={!!nameErr} className={fieldCls(name !== '/' ? nameErr : null, 'font-mono')} />
      </Field>
      <Field group label="Type" hint={type === 'SecureString' ? 'Encrypted with the KMS key below before it is stored.' : type === 'StringList' ? 'Comma-separated values, e.g. a,b,c' : 'Plain text.'}>
        <Segmented value={type} onChange={setType} options={[{ value: 'String', label: 'String' }, { value: 'StringList', label: 'StringList' }, { value: 'SecureString', label: 'SecureString' }]} />
      </Field>
      {type === 'SecureString' && <KmsKeyPicker value={kmsKey} onChange={setKmsKey} keys={keys} />}
      <Field label="Value" error={value ? valErr : null}>
        <textarea value={value} onChange={(e) => setValue(e.target.value)} rows={3} spellCheck={false} placeholder={p?.type === 'SecureString' ? 'Type the new value' : ''} className={fieldCls(value ? valErr : null, 'font-mono !h-auto py-2')} />
      </Field>
      <Field label="Description (optional)"><input value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={200} className={inputCls} /></Field>
    </SlideOver>
  );
}

// ================================================================== Secrets Manager
export function SecretsPage() {
  const { toast, confirm } = useApp();
  const [rows, setRows] = useState<SecretView[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [putting, setPutting] = useState<SecretView | null>(null);
  const [shown, setShown] = useState<{ name: string; value: string } | null>(null);
  const st = useStatus();
  const reload = usePoll(async (alive) => { const x = await api<SecretView[]>('/v1/secrets'); if (alive()) setRows(x); }, 15_000, []);
  return (
    <>
      <PageHeader title="Secrets Manager" sub="Passwords and keys, encrypted with KMS, with versions and one-click rotation. AWS: Secrets Manager"
        actions={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create secret</Button>} />
      <Down what="kms" st={st} />
      {!rows ? <Skeleton className="h-40" /> : (
        <Rows rows={rows} keyOf={(s) => s.name} empty={
          <Empty icon={<KeyRound size={20} />} title="Create your first secret" action={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create secret</Button>}>
            Try <b>db-password</b> and let HomeCloud generate it. The Postgres image in the catalog reads it as <span className="font-mono">POSTGRES_PASSWORD=secret:db-password</span>.
          </Empty>}
          cols={[
            { head: 'Name', cell: (s) => <span className="font-mono break-all">{s.name}</span> },
            { head: 'Versions', cell: (s) => <span className="text-[12px]">{s.versions.length} · current {s.versions.find((v) => v.stages.includes('AWSCURRENT'))?.id.slice(0, 8)}</span> },
            { head: 'Used by', cell: (s) => (s.usedBy.length ? s.usedBy.join(', ') : <span className="text-faint">nothing yet</span>) },
            { head: 'Rotated', cell: (s) => <span className="text-faint">{s.lastRotatedAt ? ago(s.lastRotatedAt) : 'never'}</span> },
            { head: '', right: true, cell: (s) => (
              <div className="flex justify-end gap-1 flex-wrap">
                <Button small onClick={() => api<{ value: string }>('/v1/secrets/reveal', { method: 'POST', body: { name: s.name } }).then((r) => setShown({ name: s.name, value: r.value })).catch(err(toast))}><Eye size={13} />Show</Button>
                <Button small onClick={() => setPutting(s)}>New value</Button>
                <Button small onClick={() => confirm({ title: `Rotate ${s.name}?`, confirmLabel: 'Rotate', body: <>HomeCloud makes a new random password (24 characters). The old one stays as <b>AWSPREVIOUS</b>.{s.usedBy.length > 0 && <> <b>{s.usedBy.join(', ')}</b> keep the old value until they are created again (a restart is not enough).</>}</>,
                  onConfirm: async () => { await api('/v1/secrets/rotate', { method: 'POST', body: { name: s.name } }); toast(`Rotated ${s.name}`); reload(); } })}><RefreshCw size={13} />Rotate</Button>
                <Button small variant="ghost" aria-label={`Delete ${s.name}`} disabled={s.usedBy.length > 0} title={s.usedBy.length ? `Used by ${s.usedBy.join(', ')}` : undefined}
                  onClick={() => confirm({ title: `Delete ${s.name}?`, danger: true, typeToConfirm: s.name, confirmLabel: 'Delete secret', body: 'All its versions are deleted for good.',
                    onConfirm: async () => { await api(`/v1/secrets/item?name=${encodeURIComponent(s.name)}`, { method: 'DELETE' }); toast(`Deleted ${s.name}`); reload(); } })}><Trash2 size={13} /></Button>
              </div>) },
          ]} />
      )}
      <Card className="!py-2.5 text-[12.5px] text-muted">Use a secret as an instance or service variable: <span className="font-mono">DB_PASSWORD=secret:db-password</span>, or one field of a JSON secret: <span className="font-mono">secret:db#password</span>. Values are filled in when a container starts; every “Show” is written to the audit log.</Card>
      {creating && <CreateSecret taken={(rows ?? []).map((s) => s.name)} onClose={() => setCreating(false)} onDone={() => { setCreating(false); reload(); }} />}
      {putting && <PutSecret s={putting} onClose={() => setPutting(null)} onDone={() => { setPutting(null); reload(); }} />}
      {shown && (
        <SlideOver title={shown.name} sub="Current value (AWSCURRENT). This view was written to the audit log." onClose={() => setShown(null)} footer={<Button onClick={() => setShown(null)}>Close</Button>}>
          <pre className="font-mono text-[13px] bg-surface2 border border-line rounded-lg p-3 whitespace-pre-wrap break-all select-all">{shown.value}</pre>
        </SlideOver>
      )}
    </>
  );
}

function CreateSecret({ taken, onClose, onDone }: { taken: string[]; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [name, setName] = useState(taken.includes('db-password') ? '' : 'db-password');
  const [mode, setMode] = useState<'generate' | 'type'>('generate');
  const [value, setValue] = useState('');
  const [length, setLength] = useState('24');
  const [kmsKey, setKmsKey] = useState(DEFAULT_KEY);
  const keys = useKmsKeys();
  const [busy, setBusy] = useState(false);
  const nameErr = checkSecretName(name).error ?? (taken.includes(name) ? 'That name is taken.' : null);
  const len = Number(length);
  const problem = firstProblem([['Name', nameErr], [mode === 'type' ? 'Value' : 'Length', mode === 'type' ? (!value ? 'Enter the value, or let HomeCloud generate one.' : null) : !(len >= 12 && len <= 64) ? 'Choose 12 to 64 characters.' : null]]);
  return (
    <SlideOver title="Create secret" sub="Stored encrypted with the KMS key you choose." onClose={onClose}
      summary={[
        { label: 'Name', value: name },
        { label: 'Value', value: mode === 'generate' ? `generated, ${length} characters` : value ? 'typed (hidden)' : '' },
        { label: 'KMS key', value: <span className="font-mono">{kmsKey}</span> },
      ]}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={async () => {
        setBusy(true);
        try { await api('/v1/secrets', { method: 'POST', body: mode === 'type' ? { name, value, kmsKey } : { name, generate: len, kmsKey } }); toast(`Created ${name}`); onDone(); }
        catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
      }}>{busy ? 'Creating…' : 'Create secret'}</Button></FormFooter>}>
      <Field label="Name" hint="e.g. db-password or web/api-key" error={name ? nameErr : null}><input value={name} onChange={(e) => setName(e.target.value.trim())} spellCheck={false} aria-invalid={!!(name && nameErr)} className={fieldCls(name ? nameErr : null, 'font-mono')} /></Field>
      <Field group label="Value"><Segmented value={mode} onChange={setMode} options={[{ value: 'generate', label: 'Generate a password' }, { value: 'type', label: 'I’ll type it' }]} /></Field>
      {mode === 'generate'
        ? <Field label="Length" hint="Letters, digits and - _ . (safe in URLs and shells)"><input value={length} onChange={(e) => setLength(e.target.value.replace(/\D/g, ''))} inputMode="numeric" className={fieldCls(null, '!w-[120px]')} /></Field>
        : <Field label="Secret value" hint='Plain text, or JSON like {"user":"app","password":"..."}'><textarea value={value} onChange={(e) => setValue(e.target.value)} rows={3} spellCheck={false} className={fieldCls(null, 'font-mono !h-auto py-2')} /></Field>}
      <KmsKeyPicker value={kmsKey} onChange={setKmsKey} keys={keys} hint={<>Encrypts every version of this secret. AWS: KmsKeyId</>} />
    </SlideOver>
  );
}

function PutSecret({ s, onClose, onDone }: { s: SecretView; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const problem = !value ? 'Value: enter the new value.' : null;
  return (
    <SlideOver title={`New value for ${s.name}`} sub="Becomes AWSCURRENT; the current one becomes AWSPREVIOUS." onClose={onClose}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={async () => {
        setBusy(true);
        try { await api('/v1/secrets/put', { method: 'POST', body: { name: s.name, value } }); toast(`Saved a new version of ${s.name}`); onDone(); }
        catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
      }}>{busy ? 'Saving…' : 'Save'}</Button></FormFooter>}>
      <Field label="New value" hint={s.usedBy.length ? `${s.usedBy.join(', ')} keep the old value until they are created again (a restart is not enough).` : undefined}><textarea value={value} onChange={(e) => setValue(e.target.value)} rows={3} spellCheck={false} className={fieldCls(null, 'font-mono !h-auto py-2')} /></Field>
    </SlideOver>
  );
}

// ================================================================== KMS
export function KmsPage() {
  const { toast, confirm } = useApp();
  const [rows, setRows] = useState<KmsKeyView[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const reload = usePoll(async (alive) => {
    try { const x = await api<KmsKeyView[]>('/v1/kms/keys'); if (alive()) { setRows(x); setFailed(null); } }
    catch (e) { if (alive()) setFailed((e as Error).message); }
  }, 20_000, []);
  const act = (k: KmsKeyView, action: string, label: string) => api(`/v1/kms/keys/${k.id}/${action}`, { method: 'POST' }).then(() => { toast(`${label}: ${k.alias ?? k.id}`); reload(); }).catch(err(toast));
  return (
    <>
      <PageHeader title="KMS keys" sub="Encryption keys. HomeCloud never stores a secret value in plain text: each one is sealed with a fresh data key from KMS. AWS: KMS"
        actions={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create key</Button>} />
      {failed && <Card className="!py-2.5 text-[12.5px] border-amber">{failed}</Card>}
      {!rows && !failed ? <Skeleton className="h-32" /> : rows && (
        <Rows rows={rows} keyOf={(k) => k.id} empty={<Empty icon={<Lock size={20} />} title="No keys yet">The default key is created the first time you store a SecureString or a secret.</Empty>}
          cols={[
            { head: 'Alias', cell: (k) => <div><span className="font-mono">{k.alias ?? '—'}</span>{k.isDefault && <StatusPill tone="blue" className="ml-2">default</StatusPill>}</div> },
            { head: 'Key id', cell: (k) => <span className="font-mono text-[11.5px] text-faint break-all">{k.id}</span> },
            { head: 'State', cell: (k) => <StatusPill tone={k.state === 'Enabled' ? 'green' : k.state === 'Disabled' ? 'amber' : 'red'}>{k.state}{k.deletionAt ? ` · ${new Date(k.deletionAt).toLocaleDateString()}` : ''}</StatusPill> },
            { head: 'Description', cell: (k) => <span className="text-muted">{k.description}</span> },
            { head: '', right: true, cell: (k) => k.isDefault ? <span className="text-faint text-[12px]">protects API keys</span> : (
              <div className="flex justify-end gap-1">
                {k.state === 'Enabled' && <Button small onClick={() => confirm({ title: `Disable ${k.alias}?`, confirmLabel: 'Disable', body: 'Anything encrypted with it can’t be read until you enable it again (instances using those values won’t start).', onConfirm: () => act(k, 'disable', 'Disabled') })}>Disable</Button>}
                {k.state === 'Disabled' && <Button small onClick={() => void act(k, 'enable', 'Enabled')}>Enable</Button>}
                {k.state === 'PendingDeletion'
                  ? <Button small onClick={() => void act(k, 'cancel-deletion', 'Deletion cancelled')}><Undo2 size={13} />Cancel deletion</Button>
                  : <Button small variant="ghost" aria-label={`Schedule deletion of ${k.alias}`} onClick={() => confirm({ title: `Schedule deletion of ${k.alias}?`, danger: true, typeToConfirm: k.alias ?? k.id, confirmLabel: 'Schedule deletion', body: 'After 7 days the key is gone for good, and anything it encrypted can never be read again. You can cancel within the 7 days.', onConfirm: () => act(k, 'schedule-deletion', 'Deletion scheduled') })}><Trash2 size={13} /></Button>}
              </div>) },
          ]} />
      )}
      {creating && <CreateKey taken={(rows ?? []).map((k) => k.alias ?? '')} onClose={() => setCreating(false)} onDone={() => { setCreating(false); reload(); }} />}
    </>
  );
}

function CreateKey({ taken, onClose, onDone }: { taken: string[]; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [alias, setAlias] = useState('');
  const [desc, setDesc] = useState('');
  const [busy, setBusy] = useState(false);
  const full = alias.startsWith('alias/') ? alias : `alias/${alias}`;
  const aliasErr = !alias ? 'Enter a name, e.g. web-app.' : !/^alias\/[A-Za-z0-9/_-]{1,50}$/.test(full) || full.startsWith('alias/aws/') ? 'Letters, digits, "/", "_" and "-" (not starting with aws/).' : taken.includes(full) ? 'That alias is taken.' : null;
  return (
    <SlideOver title="Create KMS key" sub="A symmetric key (AES-256) for your own parameters and secrets." onClose={onClose}
      summary={[
        { label: 'Alias', value: alias ? <span className="font-mono">alias/{alias.replace(/^alias\//, '')}</span> : '' },
        { label: 'Description', value: desc },
        { label: 'Key spec', value: 'symmetric, AES-256' },
      ]}
      footer={<FormFooter problem={firstProblem([['Alias', aliasErr]])}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!aliasErr} onClick={async () => {
        setBusy(true);
        try { await api('/v1/kms/keys', { method: 'POST', body: { alias: full, description: desc } }); toast(`Created ${full}`); onDone(); }
        catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
      }}>{busy ? 'Creating…' : 'Create key'}</Button></FormFooter>}>
      <Field label="Alias" hint={`Saved as ${full}`} error={alias ? aliasErr : null}><input value={alias} onChange={(e) => setAlias(e.target.value.trim())} spellCheck={false} className={fieldCls(alias ? aliasErr : null, 'font-mono')} /></Field>
      <Field label="Description (optional)"><input value={desc} onChange={(e) => setDesc(e.target.value)} maxLength={200} className={inputCls} /></Field>
    </SlideOver>
  );
}

// ================================================================== SQS
export function QueuesPage() {
  const { toast, confirm } = useApp();
  const [rows, setRows] = useState<QueueView[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<QueueView | null>(null);
  const st = useStatus();
  const reload = usePoll(async (alive) => {
    try { const x = await api<QueueView[]>('/v1/queues'); if (alive()) { setRows(x); setFailed(null); } }
    catch (e) { if (alive()) setFailed((e as Error).message); }
  }, 5_000, []);
  return (
    <>
      <PageHeader title="Queues" sub="Message queues: one part of your app drops work in, another picks it up. Standard or FIFO, with dead-letter queues. AWS: SQS"
        actions={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create queue</Button>} />
      <Down what="sqs" st={st} />
      {failed && !st && <Card className="!py-2.5 text-[12.5px] border-amber">{failed}</Card>}
      {!rows && !failed ? <Skeleton className="h-32" /> : rows && (
        <Rows rows={rows} keyOf={(q) => q.name} empty={
          <Empty icon={<MessageSquare size={20} />} title="Create your first queue" action={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create queue</Button>}>
            Try <b>jobs</b>, send a message from here, then poll it back. From Windows: <span className="font-mono">aws sqs list-queues --endpoint-url {st?.sqsEndpoint ?? 'http://127.0.0.1:9324'}</span>
          </Empty>}
          cols={[
            { head: 'Name', cell: (q) => <button className="font-mono text-accent" onClick={() => setOpen(q)}>{q.name}</button> },
            { head: 'Type', cell: (q) => <StatusPill tone={q.fifo ? 'purple' : 'muted'}>{q.fifo ? 'FIFO' : 'Standard'}</StatusPill> },
            { head: 'Waiting', cell: (q) => <b>{q.visible}</b> },
            { head: 'Being worked on', cell: (q) => q.inFlight },
            { head: 'Dead-letter', cell: (q) => (q.deadLetter ? <span className="text-[12px]">{q.deadLetter.target} after {q.deadLetter.maxReceives} tries</span> : <span className="text-faint">—</span>) },
            { head: '', right: true, cell: (q) => (
              <div className="flex justify-end gap-1">
                <Button small onClick={() => setOpen(q)}>Send / poll</Button>
                <Button small onClick={() => confirm({ title: `Purge ${q.name}?`, danger: true, confirmLabel: 'Purge', body: `All ${q.visible + q.inFlight} message(s) are deleted.`, onConfirm: async () => { await api(`/v1/queues/${encodeURIComponent(q.name)}/purge`, { method: 'POST' }); toast(`Purged ${q.name}`); reload(); } })}>Purge</Button>
                <Button small variant="ghost" aria-label={`Delete ${q.name}`} onClick={() => confirm({ title: `Delete queue ${q.name}?`, danger: true, typeToConfirm: q.name, confirmLabel: 'Delete queue', body: 'The queue and its messages are deleted.', onConfirm: async () => { await api(`/v1/queues/${encodeURIComponent(q.name)}`, { method: 'DELETE' }); toast(`Deleted ${q.name}`); reload(); } })}><Trash2 size={13} /></Button>
              </div>) },
          ]} />
      )}
      <Card className="!py-2.5 text-[12.5px] text-muted">Honest limit: queue settings survive restarts, but messages waiting in a queue live in memory and are lost if hc-sqs restarts. Inside a VPC with endpoints on, apps use <span className="font-mono">http://sqs.home.internal</span>.</Card>
      {creating && <CreateQueue queues={rows ?? []} onClose={() => setCreating(false)} onDone={() => { setCreating(false); reload(); }} />}
      {open && <QueueConsole q={open} onClose={() => { setOpen(null); reload(); }} />}
    </>
  );
}

function CreateQueue({ queues, onClose, onDone }: { queues: QueueView[]; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [fifo, setFifo] = useState(false);
  const [name, setName] = useState(queues.some((q) => q.name === 'jobs') ? '' : 'jobs');
  const [vis, setVis] = useState('30');
  const [dl, setDl] = useState('');
  const [tries, setTries] = useState('5');
  const [busy, setBusy] = useState(false);
  const nameErr = checkQueueName(name, fifo).error ?? (queues.some((q) => q.name === name) ? 'That name is taken.' : null);
  const fixName = fifo && name && !name.endsWith('.fifo') ? `${name.replace(/\.fifo$/, '')}.fifo` : !fifo && name.endsWith('.fifo') ? name.replace(/\.fifo$/, '') : null;
  const v = Number(vis);
  const problem = firstProblem([['Name', nameErr], ['Visibility timeout', !(v >= 0 && v <= 43200) ? '0 to 43200 seconds.' : null], ['Tries', dl && !(Number(tries) >= 1 && Number(tries) <= 1000) ? '1 to 1000.' : null]]);
  return (
    <SlideOver title="Create queue" sub="Standard: fast, at-least-once. FIFO: in order, exactly once." onClose={onClose}
      summary={[
        { label: 'Name', value: name },
        { label: 'Type', value: fifo ? 'FIFO (in order, exactly once)' : 'Standard (fast, at-least-once)' },
        { label: 'Visibility timeout', value: `${vis || 0} s` },
        { label: 'Dead-letter queue', value: dl ? `${dl} after ${tries} tries` : 'none' },
      ]}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={async () => {
        setBusy(true);
        try { await api('/v1/queues', { method: 'POST', body: { name, fifo, visibilityTimeout: v, deadLetter: dl ? { target: dl, maxReceives: Number(tries) } : null } }); toast(`Created ${name}`); onDone(); }
        catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
      }}>{busy ? 'Creating…' : 'Create queue'}</Button></FormFooter>}>
      <Field group label="Type"><Segmented value={fifo ? 'fifo' : 'std'} onChange={(x) => setFifo(x === 'fifo')} options={[{ value: 'std', label: 'Standard' }, { value: 'fifo', label: 'FIFO' }]} /></Field>
      <Field label="Name" error={name ? nameErr : null} fix={fixName} onFix={setName}><input value={name} onChange={(e) => setName(e.target.value.trim())} spellCheck={false} className={fieldCls(name ? nameErr : null, 'font-mono')} /></Field>
      <Field label="Visibility timeout (seconds)" hint="How long a picked-up message stays hidden before someone else may try it."><input value={vis} onChange={(e) => setVis(e.target.value.replace(/\D/g, ''))} inputMode="numeric" className={fieldCls(null, '!w-[140px]')} /></Field>
      <Field group label="Dead-letter queue (optional)" hint="Messages that fail this many times move there, so they don't block the rest.">
        <div className="flex gap-2 items-center flex-wrap">
          <Select value={dl} onChange={(e) => setDl(e.target.value)} className={`${inputCls} !w-[220px]`}>
            <option value="">None</option>
            {queues.filter((q) => q.fifo === fifo).map((q) => <option key={q.name} value={q.name}>{q.name}</option>)}
          </Select>
          {dl && <><span className="text-muted">after</span><input value={tries} onChange={(e) => setTries(e.target.value.replace(/\D/g, ''))} className={fieldCls(null, '!w-[80px]')} /><span className="text-muted">tries</span></>}
        </div>
      </Field>
    </SlideOver>
  );
}

function QueueConsole({ q, onClose }: { q: QueueView; onClose: () => void }) {
  const { toast } = useApp();
  const [body, setBody] = useState('{"job": "resize", "photo": "cat.jpg"}');
  const [group, setGroup] = useState('default');
  const [msgs, setMsgs] = useState<MessageView[] | null>(null);
  const [busy, setBusy] = useState(false);
  const base = `/v1/queues/${encodeURIComponent(q.name)}`;
  return (
    <SlideOver title={q.name} sub={`${q.fifo ? 'FIFO' : 'Standard'} queue · ${q.url}`} onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      <Field label="Send a message">
        <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={3} spellCheck={false} className={fieldCls(null, 'font-mono !h-auto py-2')} />
      </Field>
      {q.fifo && <Field label="Message group" hint="Messages in one group come out in order."><input value={group} onChange={(e) => setGroup(e.target.value)} className={fieldCls(null, '!w-[200px]')} /></Field>}
      <div className="flex gap-2 flex-wrap">
        <Button variant="primary" disabled={!body || busy} onClick={() => { setBusy(true); void api<{ id: string }>(`${base}/send`, { method: 'POST', body: { body, groupId: q.fifo ? group : undefined } }).then((r) => toast(`Sent ${r.id.slice(0, 8)}`)).catch(err(toast)).finally(() => setBusy(false)); }}><Send size={13} />Send</Button>
        <Button disabled={busy} onClick={() => { setBusy(true); void api<MessageView[]>(`${base}/receive`, { method: 'POST', body: { max: 10, visibility: 30 } }).then(setMsgs).catch(err(toast)).finally(() => setBusy(false)); }}>Poll for messages</Button>
      </div>
      {msgs && (msgs.length === 0 ? <div className="text-muted text-[12.5px]">No messages waiting (ones being worked on stay hidden until their visibility timeout ends).</div> : (
        <div className="grid gap-2">
          <div className="text-[12px] text-faint">These are hidden from other consumers for 30 s. Delete the ones you have handled.</div>
          {msgs.map((m) => (
            <Card key={m.receiptHandle} className="!p-3">
              <div className="flex justify-between gap-2 text-[12px] text-faint"><span className="font-mono">{m.id.slice(0, 8)}</span><span>received {m.receives}×{m.sentAt ? ` · sent ${ago(m.sentAt)}` : ''}</span></div>
              <pre className="font-mono text-[12.5px] whitespace-pre-wrap break-all mt-1.5">{m.body}</pre>
              <div className="mt-2"><Button small onClick={() => api(`${base}/delete-message`, { method: 'POST', body: { receiptHandle: m.receiptHandle } }).then(() => { setMsgs((x) => (x ?? []).filter((y) => y.receiptHandle !== m.receiptHandle)); toast('Deleted'); }).catch(err(toast))}>Delete (done)</Button></div>
            </Card>
          ))}
        </div>
      ))}
    </SlideOver>
  );
}

// ================================================================== SNS
export function TopicsPage() {
  const { toast, confirm } = useApp();
  const [rows, setRows] = useState<TopicView[] | null>(null);
  const [queues, setQueues] = useState<QueueView[]>([]);
  const [name, setName] = useState('');
  const [sub, setSub] = useState<TopicView | null>(null);
  const [pub, setPub] = useState<TopicView | null>(null);
  const reload = usePoll(async (alive) => {
    const [t, q] = await Promise.all([api<TopicView[]>('/v1/topics'), api<QueueView[]>('/v1/queues').catch(() => [] as QueueView[])]);
    if (alive()) { setRows(t); setQueues(q); }
  }, 10_000, []);
  const nameErr = name ? checkSimpleName(name, 'topic').error ?? ((rows ?? []).some((t) => t.name === name) ? 'That name is taken.' : null) : null;
  return (
    <>
      <PageHeader title="Topics" sub="Publish once, deliver to many: your phone, a queue, or a web address. Alarms can publish here too. AWS: SNS" />
      <Card className="!py-3 flex gap-2 items-start flex-wrap">
        <div className="flex-1 min-w-[220px]"><Field label="New topic" error={nameErr}><input value={name} onChange={(e) => setName(e.target.value.trim())} placeholder="e.g. alerts" className={fieldCls(nameErr, 'font-mono')} /></Field></div>
        <Button variant="primary" className="mt-[21px]" disabled={!name || !!nameErr} onClick={() => api('/v1/topics', { method: 'POST', body: { name } }).then(() => { toast(`Created ${name}`); setName(''); reload(); }).catch(err(toast))}><Plus size={14} />Create topic</Button>
      </Card>
      {!rows ? <Skeleton className="h-32" /> : rows.length === 0 ? (
        <Empty icon={<Webhook size={20} />} title="Create your first topic">Try <b>alerts</b>, subscribe your phone, and publish a test. Then pick the topic on an alarm.</Empty>
      ) : rows.map((t) => (
        <Card key={t.id} className="grid gap-2"><div role="group" aria-label={`Topic ${t.name}`} className="grid gap-2">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-mono font-semibold">{t.name}</span><span className="font-mono text-[11.5px] text-faint">{t.id}</span>
            <div className="ml-auto flex gap-1">
              <Button small onClick={() => setSub(t)}><Plus size={13} />Subscribe</Button>
              <Button small disabled={t.subscriptions.length === 0} title={t.subscriptions.length === 0 ? 'Add a subscription first' : undefined} onClick={() => setPub(t)}><Send size={13} />Publish</Button>
              <Button small variant="ghost" aria-label={`Delete ${t.name}`} onClick={() => confirm({ title: `Delete topic ${t.name}?`, danger: true, confirmLabel: 'Delete topic', body: 'Its subscriptions go too. Alarms that published here stop doing so.', onConfirm: async () => { await api(`/v1/topics/${t.id}`, { method: 'DELETE' }); toast(`Deleted ${t.name}`); reload(); } })}><Trash2 size={13} /></Button>
            </div>
          </div>
          {t.subscriptions.length === 0 ? <div className="text-faint text-[12.5px]">No subscriptions yet.</div> : (
            <div className="flex flex-wrap gap-1.5">{t.subscriptions.map((s) => (
              <span key={s.id} className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-line bg-surface2 text-[12px]">
                <b>{s.protocol}</b><span className="font-mono">{s.endpoint}</span>
                <button aria-label="Remove subscription" className="text-faint hover:text-red" onClick={() => api(`/v1/subscriptions/${s.id}`, { method: 'DELETE' }).then(reload).catch(err(toast))}><Trash2 size={12} /></button>
              </span>
            ))}</div>
          )}
          {t.deliveries.length > 0 && (
            <details className="text-[12px]"><summary className="cursor-pointer text-muted">Last deliveries ({t.deliveries.filter((d) => !d.ok).length} failed)</summary>
              <div className="grid gap-0.5 mt-1.5">{t.deliveries.map((d, i) => <div key={i} className="flex gap-3"><span className="text-faint w-24">{ago(d.ts)}</span><StatusPill tone={d.ok ? 'green' : 'red'}>{d.ok ? 'ok' : 'failed'}</StatusPill><span className="font-mono truncate">{d.to}</span><span className="text-faint truncate">{d.detail}</span></div>)}</div>
            </details>
          )}
        </div></Card>
      ))}
      {sub && <Subscribe t={sub} queues={queues} onClose={() => setSub(null)} onDone={() => { setSub(null); reload(); }} />}
      {pub && <Publish t={pub} onClose={() => setPub(null)} onDone={() => { setPub(null); reload(); }} />}
    </>
  );
}

function Subscribe({ t, queues, onClose, onDone }: { t: TopicView; queues: QueueView[]; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [protocol, setProtocol] = useState<'phone' | 'sqs' | 'http'>('phone');
  const [endpoint, setEndpoint] = useState('');
  const [busy, setBusy] = useState(false);
  const ep = protocol === 'sqs' ? endpoint || queues[0]?.name || '' : endpoint;
  const epErr = protocol === 'phone' ? null : protocol === 'sqs' ? (!ep ? 'Create a queue first.' : null) : !/^https?:\/\/\S+$/.test(ep) ? 'An http(s):// address, e.g. http://10.10.1.20:8080/hook' : null;
  return (
    <SlideOver title={`Subscribe to ${t.name}`} sub="Where messages published to this topic go." onClose={onClose}
      footer={<FormFooter problem={firstProblem([['Endpoint', epErr]])}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!epErr} onClick={async () => {
        setBusy(true);
        try { await api(`/v1/topics/${t.id}/subscriptions`, { method: 'POST', body: { protocol, endpoint: ep } }); toast('Subscribed'); onDone(); }
        catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
      }}>Subscribe</Button></FormFooter>}>
      <Field group label="Deliver to"><Segmented value={protocol} onChange={(p) => { setProtocol(p); setEndpoint(''); }} options={[{ value: 'phone', label: 'My phone' }, { value: 'sqs', label: 'A queue' }, { value: 'http', label: 'A web address' }]} /></Field>
      {protocol === 'phone' && <div className="text-muted text-[12.5px]">Uses the same ntfy topic as your alarms (Settings → Alerts).</div>}
      {protocol === 'sqs' && <Field label="Queue" error={epErr}><Select value={ep} onChange={(e) => setEndpoint(e.target.value)} className={inputCls}>{queues.length === 0 && <option value="">No queues yet</option>}{queues.map((q) => <option key={q.name} value={q.name}>{q.name}</option>)}</Select></Field>}
      {protocol === 'http' && <Field label="Address" hint="HomeCloud POSTs the message as JSON. Its own containers and the host are off limits." error={endpoint ? epErr : null}><input value={endpoint} onChange={(e) => setEndpoint(e.target.value.trim())} className={fieldCls(endpoint ? epErr : null, 'font-mono')} /></Field>}
    </SlideOver>
  );
}

function Publish({ t, onClose, onDone }: { t: TopicView; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [subject, setSubject] = useState('Hello from HomeCloud');
  const [message, setMessage] = useState('This is a test message.');
  const [busy, setBusy] = useState(false);
  return (
    <SlideOver title={`Publish to ${t.name}`} sub={`Goes to ${t.subscriptions.length} subscription(s).`} onClose={onClose}
      footer={<FormFooter problem={!message ? 'Message: enter some text.' : null}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !message} onClick={async () => {
        setBusy(true);
        try { const r = await api<TopicView>(`/v1/topics/${t.id}/publish`, { method: 'POST', body: { subject, message } }); const bad = r.deliveries.slice(0, t.subscriptions.length).filter((d) => !d.ok); toast(bad.length ? `${bad.length} delivery failed: ${bad[0]!.detail}` : 'Published', bad.length ? 'warn' : 'ok'); onDone(); }
        catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
      }}><Send size={13} />Publish</Button></FormFooter>}>
      <Field label="Subject"><input value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={100} className={inputCls} /></Field>
      <Field label="Message"><textarea value={message} onChange={(e) => setMessage(e.target.value)} rows={4} className={fieldCls(null, '!h-auto py-2')} /></Field>
    </SlideOver>
  );
}

// ================================================================== AppConfig
export function AppConfigPage() {
  const { toast, confirm } = useApp();
  const [rows, setRows] = useState<AppConfigView[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [profileFor, setProfileFor] = useState<AppConfigView | null>(null);
  const [editing, setEditing] = useState<{ app: AppConfigView; profileId: string } | null>(null);
  const reload = usePoll(async (alive) => { const x = await api<AppConfigView[]>('/v1/appconfig'); if (alive()) setRows(x); }, 5_000, []);
  const deploy = (envId: string, profileId: string, version: number, strategy: 'all-at-once' | 'linear-25') =>
    api(`/v1/appconfig/environments/${envId}/deploy`, { method: 'POST', body: { profileId, version, strategy } }).then(() => { toast(`Deploying v${version}`); reload(); }).catch(err(toast));
  return (
    <>
      <PageHeader title="AppConfig" sub="Feature flags and settings you can change without a redeploy, rolled out all at once or 25 % at a time, with rollback. AWS: AppConfig"
        actions={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create application</Button>} />
      {!rows ? <Skeleton className="h-32" /> : rows.length === 0 ? (
        <Empty icon={<Rocket size={20} />} title="Create your first application" action={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create application</Button>}>
          Make <b>shop</b> with a <b>flags</b> profile, turn <span className="font-mono">new-checkout</span> on, and deploy it 25 % at a time. Apps read it at <span className="font-mono break-all">http://appconfig.home.internal/applications/shop/environments/production/configurations/flags</span>.
        </Empty>
      ) : rows.map((a) => (
        <Card key={a.id} className="grid gap-3"><div role="group" aria-label={`Application ${a.name}`} className="grid gap-3">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-semibold text-[15px]">{a.name}</span>
            <div className="ml-auto flex gap-1">
              <Button small onClick={() => setProfileFor(a)}><Plus size={13} />Profile</Button>
              <Button small variant="ghost" aria-label={`Delete ${a.name}`} onClick={() => confirm({ title: `Delete ${a.name}?`, danger: true, typeToConfirm: a.name, confirmLabel: 'Delete application', body: 'Its environments, profiles, versions and deployments are deleted. Apps reading it get 404.', onConfirm: async () => { await api(`/v1/appconfig/${a.id}`, { method: 'DELETE' }); toast(`Deleted ${a.name}`); reload(); } })}><Trash2 size={13} /></Button>
            </div>
          </div>
          {a.profiles.length === 0 ? <div className="text-faint text-[12.5px]">No configuration profiles yet.</div> : a.profiles.map((p) => (
            <div key={p.id} className="border border-line rounded-lg p-3 grid gap-2">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-mono font-medium">{p.name}</span><StatusPill tone={p.type === 'flags' ? 'purple' : 'muted'}>{p.type === 'flags' ? 'feature flags' : 'JSON'}</StatusPill>
                <span className="text-faint text-[12px]">latest v{p.latest}</span>
                <Button small className="ml-auto" onClick={() => setEditing({ app: a, profileId: p.id })}>Edit (new version)</Button>
              </div>
              {a.environments.map((e) => {
                const d = e.deployment && e.deployment.profileId === p.id ? e.deployment : null;
                return (
                  <div key={e.id} className="flex items-center gap-2 flex-wrap text-[12.5px]">
                    <span className="w-24 text-muted">{e.name}</span>
                    {d ? <>
                      <StatusPill tone={d.state === 'complete' ? 'green' : d.state === 'rolling' ? 'blue' : 'amber'}>{d.state === 'rolling' ? `v${d.version} · ${d.percent} %` : d.state === 'complete' ? `v${d.version} live` : `rolled back to v${d.previous ?? '—'}`}</StatusPill>
                      {d.state === 'rolling' && <div className="w-24 h-1.5 rounded-full bg-surface3 overflow-hidden"><div className="h-full bg-accent" style={{ width: `${d.percent}%` }} /></div>}
                    </> : <span className="text-faint">not deployed</span>}
                    <div className="ml-auto flex gap-1">
                      {(!d || d.state !== 'rolling') && (d?.version !== p.latest || d.state === 'rolled-back') && <>
                        <Button small onClick={() => void deploy(e.id, p.id, p.latest, 'linear-25')}>Deploy v{p.latest} · 25 % steps</Button>
                        <Button small onClick={() => void deploy(e.id, p.id, p.latest, 'all-at-once')}>All at once</Button>
                      </>}
                      {d && d.state !== 'rolled-back' && d.previous !== null && <Button small onClick={() => api(`/v1/appconfig/environments/${e.id}/rollback`, { method: 'POST' }).then(() => { toast(`Rolled back to v${d.previous}`); reload(); }).catch(err(toast))}><Undo2 size={13} />Roll back</Button>}
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
        </div></Card>
      ))}
      {creating && <CreateApp taken={(rows ?? []).map((a) => a.name)} onClose={() => setCreating(false)} onDone={() => { setCreating(false); reload(); }} />}
      {profileFor && <ProfileForm app={profileFor} onClose={() => setProfileFor(null)} onDone={() => { setProfileFor(null); reload(); }} />}
      {editing && <ProfileForm app={editing.app} profileId={editing.profileId} onClose={() => setEditing(null)} onDone={() => { setEditing(null); reload(); }} />}
    </>
  );
}

function CreateApp({ taken, onClose, onDone }: { taken: string[]; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [name, setName] = useState(taken.includes('shop') ? '' : 'shop');
  const [envs, setEnvs] = useState('production');
  const [busy, setBusy] = useState(false);
  const list = envs.split(',').map((x) => x.trim()).filter(Boolean);
  const nameErr = checkSimpleName(name, 'application').error ?? (taken.includes(name) ? 'That name is taken.' : null);
  const envErr = list.length === 0 ? 'Add at least one, e.g. production.' : list.length > 5 ? 'Up to 5.' : list.map((e) => checkSimpleName(e, 'environment').error).find(Boolean) ?? null;
  return (
    <SlideOver title="Create application" sub="An app with its environments (where configuration is deployed)." onClose={onClose}
      summary={[
        { label: 'Name', value: name },
        { label: 'Environments', value: envs.split(/[\s,]+/).filter(Boolean).join(', ') },
      ]}
      footer={<FormFooter problem={firstProblem([['Name', nameErr], ['Environments', envErr]])}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!nameErr || !!envErr} onClick={async () => {
        setBusy(true);
        try { await api('/v1/appconfig', { method: 'POST', body: { name, environments: list } }); toast(`Created ${name}`); onDone(); }
        catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
      }}>Create application</Button></FormFooter>}>
      <Field label="Name" error={name ? nameErr : null}><input value={name} onChange={(e) => setName(e.target.value.trim())} className={fieldCls(name ? nameErr : null, 'font-mono')} /></Field>
      <Field label="Environments" hint="Comma-separated, e.g. production, staging" error={envErr}><input value={envs} onChange={(e) => setEnvs(e.target.value)} className={fieldCls(envErr, 'font-mono')} /></Field>
    </SlideOver>
  );
}

function ProfileForm({ app, profileId, onClose, onDone }: { app: AppConfigView; profileId?: string; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const existing = app.profiles.find((p) => p.id === profileId) ?? null;
  const [name, setName] = useState(existing?.name ?? (app.profiles.some((p) => p.name === 'flags') ? '' : 'flags'));
  const [type, setType] = useState<'json' | 'flags'>(existing?.type ?? 'flags');
  const [content, setContent] = useState(existing ? '' : '{\n  "new-checkout": { "enabled": false }\n}');
  const [loaded, setLoaded] = useState(!existing);
  const [busy, setBusy] = useState(false);
  usePoll(async (alive) => {
    if (!existing || loaded) return;
    const v = await api<{ content: string }>(`/v1/appconfig/profiles/${existing.id}/versions/${existing.latest}`);
    if (alive()) { setContent(JSON.stringify(JSON.parse(v.content), null, 2)); setLoaded(true); }
  }, 3_600_000, []);
  let jsonErr: string | null = null;
  try {
    const j = JSON.parse(content) as unknown;
    if (type === 'flags') {
      if (typeof j !== 'object' || j === null || Array.isArray(j)) jsonErr = 'Flags are an object like {"new-checkout": {"enabled": true}}.';
      else for (const [k, v] of Object.entries(j as Record<string, unknown>)) if (typeof (v as { enabled?: unknown } | null)?.enabled !== 'boolean') { jsonErr = `Flag "${k}" needs "enabled": true or false.`; break; }
    }
  } catch (e) { jsonErr = `Not valid JSON: ${(e as Error).message.slice(0, 80)}`; }
  const nameErr = existing ? null : checkSimpleName(name, 'profile').error ?? (app.profiles.some((p) => p.name === name) ? 'That name is taken.' : null);
  const problem = firstProblem([['Name', nameErr], ['Content', loaded ? jsonErr : 'Loading the current version…']]);
  return (
    <SlideOver title={existing ? `${app.name} / ${existing.name}: new version` : `New profile in ${app.name}`} sub={existing ? `Saves v${existing.latest + 1}. Nothing changes for apps until you deploy it.` : 'Version 1 is saved; deploy it to an environment afterwards.'} onClose={onClose}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={async () => {
        setBusy(true);
        try {
          if (existing) await api(`/v1/appconfig/profiles/${existing.id}/versions`, { method: 'POST', body: { content } });
          else await api(`/v1/appconfig/${app.id}/profiles`, { method: 'POST', body: { name, type, content } });
          toast('Saved'); onDone();
        } catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
      }}>Save</Button></FormFooter>}>
      {!existing && <>
        <Field label="Name" error={name ? nameErr : null}><input value={name} onChange={(e) => setName(e.target.value.trim())} className={fieldCls(name ? nameErr : null, 'font-mono')} /></Field>
        <Field group label="Type"><Segmented value={type} onChange={setType} options={[{ value: 'flags', label: 'Feature flags' }, { value: 'json', label: 'Any JSON' }]} /></Field>
      </>}
      {type === 'flags' && loaded && !jsonErr && (
        <Field group label="Flags">
          <div className="grid gap-1.5">{Object.entries(JSON.parse(content) as Record<string, { enabled: boolean }>).map(([k, v]) => (
            <div key={k} className="flex items-center gap-3"><Toggle on={v.enabled} label={k} onChange={(on) => { const j = JSON.parse(content) as Record<string, { enabled: boolean }>; j[k] = { ...j[k], enabled: on }; setContent(JSON.stringify(j, null, 2)); }} /><span className="font-mono">{k}</span></div>
          ))}</div>
        </Field>
      )}
      <Field label="Content (JSON)" error={loaded ? jsonErr : null}><textarea value={content} onChange={(e) => setContent(e.target.value)} rows={10} spellCheck={false} className={fieldCls(loaded ? jsonErr : null, 'font-mono !h-auto py-2 text-[12.5px]')} /></Field>
    </SlideOver>
  );
}
