// Phase 4 pages: Buckets (S3 via Garage) and Volumes (EBS-style disks for instances).
// Rules from CLAUDE.md: poll only through usePoll, forms explain every problem, phones get cards.
import { useRef, useState } from 'react';
import { Copy, Database, Download, FolderOpen, HardDrive, KeyRound, Link2, Plus, Trash2, Upload } from 'lucide-react';
import {
  checkBucketName, checkMountPath, checkName, formatMem, SHARE_EXPIRY,
  type BucketView, type InstanceView, type ObjectListView, type ShareExpiry, type ShareLinkView, type StorageStatus, type VolumeView,
} from '@homecloud/shared';
import { api } from '../api.ts';
import { Button, Card, IconTile, PageHeader, Segmented, Skeleton, StatusPill } from '../components/ui.tsx';
import { Field, FormFooter, SlideOver, fieldCls, firstProblem, inputCls } from '../components/forms.tsx';
import { useApp } from '../components/overlays.tsx';
import { usePoll } from '../poll.ts';
import { useWidth } from '../shell/Shell.tsx';
import { Table, Td } from './Networks.tsx';
import { ago } from '../format.ts';

type Go = (k: string) => void;
const mem = (b: number | null) => (b === null ? '—' : formatMem(b));
const pct = (a: number, b: number | null) => (b ? Math.min(100, (a / b) * 100) : 0);

function copy(text: string, toast: (m: string) => void) {
  void navigator.clipboard?.writeText(text).then(() => toast('Copied'), () => toast('Select the text and copy it'));
}

function UsageBar({ used, limit }: { used: number; limit: number | null }) {
  if (!limit) return <span className="text-faint text-[12px]">{mem(used)} · no limit</span>;
  const p = pct(used, limit);
  return (
    <div className="min-w-[140px]">
      <div className="h-1.5 rounded-full bg-surface3 overflow-hidden"><div className="h-full" style={{ width: `${p}%`, background: p > 90 ? 'var(--red)' : p > 75 ? 'var(--amber)' : 'var(--accent)' }} /></div>
      <div className="text-[11.5px] text-faint mt-1">{mem(used)} of {mem(limit)}</div>
    </div>
  );
}

// ================================================================== buckets
export function BucketList({ go }: { go: Go }) {
  const [rows, setRows] = useState<BucketView[] | null>(null);
  const [st, setSt] = useState<StorageStatus | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const narrow = useWidth() < 640;
  const reload = usePoll(async (alive) => {
    const s = await api<StorageStatus>('/v1/storage/status').catch(() => null);
    try { const b = await api<BucketView[]>('/v1/buckets'); if (alive()) { setRows(b); setErr(null); } }
    catch (e) { if (alive()) { setErr((e as Error).message); setRows((r) => r ?? []); } }
    if (alive()) setSt(s);
  }, 10_000, []);
  return (
    <>
      <PageHeader title="Buckets" sub="Store files (photos, backups, anything) on the laptop's SSD. Works with the real aws s3 command. AWS: S3"
        actions={<Button variant="primary" disabled={st?.garage === 'off'} onClick={() => setCreating(true)}><Plus size={14} />Create bucket</Button>} />
      {err && <Card className="!py-2.5 text-[12.5px] text-red">{err}</Card>}
      {!rows ? <Skeleton className="h-40" /> : rows.length === 0 ? (
        <Card className="!py-8 flex flex-col items-center text-center gap-3">
          <IconTile size={44}><Database size={20} /></IconTile>
          <div className="text-[16px] font-semibold">Create your first bucket</div>
          <div className="text-muted max-w-[520px]">A bucket is a folder in the cloud with a size limit. Try <b>photos</b> with a <b>5 GB</b> limit, then upload a picture and share a link to your phone.</div>
          <Button variant="primary" disabled={st?.garage === 'off'} onClick={() => setCreating(true)}><Plus size={14} />Create bucket</Button>
        </Card>
      ) : narrow ? (
        <div className="grid gap-2">{rows.map((b) => (
          <Card key={b.id} className="!p-3"><button className="w-full text-left" onClick={() => go(`buckets/${b.name}`)}>
            <div className="flex justify-between gap-2"><span className="font-medium text-accent">{b.name}</span><span className="text-[12px] text-faint">{b.objects} objects</span></div>
            <div className="mt-2"><UsageBar used={b.bytes} limit={b.quotaBytes} /></div>
          </button></Card>
        ))}</div>
      ) : (
        <Card className="!p-0 overflow-hidden">
          <Table head={['Name', 'Objects', 'Size', 'Access keys', 'Created']}>
            {rows.map((b) => (
              <tr key={b.id} className="hover:bg-surface2 cursor-pointer" onClick={() => go(`buckets/${b.name}`)}>
                <Td><span className="font-medium text-accent">{b.name}</span></Td>
                <Td>{b.objects}</Td>
                <Td><UsageBar used={b.bytes} limit={b.quotaBytes} /></Td>
                <Td>{b.keys.length}</Td>
                <Td>{ago(b.createdAt)}</Td>
              </tr>
            ))}
          </Table>
        </Card>
      )}
      {st && <Card className="!py-2.5 text-[12.5px] text-muted">S3 endpoint for tools: <span className="font-mono">{st.s3Endpoint}</span> · region <span className="font-mono">{st.region}</span> · storage {st.garage === 'ok' ? <StatusPill tone="green">ok</StatusPill> : <StatusPill tone="red">{st.garage}</StatusPill>}</Card>}
      {creating && <CreateBucket taken={(rows ?? []).map((b) => b.name)} onClose={() => setCreating(false)} onDone={(n) => { setCreating(false); reload(); go(`buckets/${n}`); }} />}
    </>
  );
}

function CreateBucket({ taken, onClose, onDone }: { taken: string[]; onClose: () => void; onDone: (name: string) => void }) {
  const { toast } = useApp();
  const [name, setName] = useState(taken.includes('photos') ? '' : 'photos');
  const [limit, setLimit] = useState('5');
  const [busy, setBusy] = useState(false);
  const c = checkBucketName(name, taken);
  const n = Number(limit);
  const limitErr = limit === '' ? null : !(n >= 0.1 && n <= 500) ? 'Choose 0.1 to 500 GB, or leave it empty for no limit.' : null;
  const problem = firstProblem([['Name', c.error], ['Size limit', limitErr]]);
  async function submit() {
    setBusy(true);
    try { await api('/v1/buckets', { method: 'POST', body: { name, quotaGiB: limit === '' ? null : n } }); toast(`Created ${name}`); onDone(name); }
    catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
  }
  return (
    <SlideOver title="Create bucket" sub="A named place for files, with an optional size limit." onClose={onClose}
      summary={[
        { label: 'Name', value: <span className="font-mono">{name}</span> },
        { label: 'Address', value: name ? <span className="font-mono">s3://{name}/</span> : '' },
        { label: 'Size limit', value: limit === '' ? 'no limit' : `${limit} GB` },
        { label: 'Region', value: 'home-1 (this laptop)' },
      ]}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={submit}>{busy ? 'Creating…' : 'Create bucket'}</Button></FormFooter>}>
      <Field label="Name" hint="3–63 lowercase letters, digits, dashes or dots. Used in the aws command: s3://<name>/" error={name ? c.error : null} fix={c.fix} onFix={setName}>
        <input value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!(name && c.error)} className={fieldCls(name ? c.error : null, 'font-mono')} />
      </Field>
      <Field label="Size limit (GB)" hint="Uploads that would go over it are refused. Leave empty for no limit." error={limitErr}>
        <input value={limit} onChange={(e) => setLimit(e.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" aria-invalid={!!limitErr} className={fieldCls(limitErr, '!w-[160px]')} />
      </Field>
    </SlideOver>
  );
}

export function BucketDetail({ name, go }: { name: string; go: Go }) {
  const { toast, confirm } = useApp();
  const [b, setB] = useState<BucketView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tab, setTab] = useState<'objects' | 'shares' | 'keys' | 'settings'>('objects');
  const reload = usePoll(async (alive) => {
    try { const list = await api<BucketView[]>('/v1/buckets'); const x = list.find((y) => y.name === name) ?? null; if (alive()) { setB(x); setErr(x ? null : 'This bucket no longer exists.'); } }
    catch (e) { if (alive()) setErr((e as Error).message); }
  }, 10_000, [name]);
  if (err && !b) return <Card className="text-red">{err} <Button small onClick={() => go('buckets')}>Back to buckets</Button></Card>;
  if (!b) return <Skeleton className="h-64" />;
  return (
    <>
      <PageHeader title={b.name} sub={<>{b.objects} object(s) · {mem(b.bytes)}{b.quotaBytes ? ` of ${mem(b.quotaBytes)}` : ' · no size limit'} · <span className="font-mono">s3://{b.name}/</span></>}
        actions={<>
          <Button onClick={() => go('buckets')}>All buckets</Button>
          <Button variant="danger" onClick={() => confirm({
            title: `Delete bucket ${b.name}?`, danger: true, typeToConfirm: b.name, confirmLabel: 'Delete bucket',
            body: b.objects ? `It still has ${b.objects} object(s); delete them first (HomeCloud never bulk-deletes your files).` : 'Its access keys and share links are removed too.',
            onConfirm: async () => { await api(`/v1/buckets/${b.name}`, { method: 'DELETE' }); toast(`Deleted ${b.name}`); go('buckets'); },
          })}><Trash2 size={14} />Delete</Button>
        </>} />
      <Segmented value={tab} onChange={setTab} options={[{ value: 'objects', label: 'Objects' }, { value: 'shares', label: 'Share links' }, { value: 'keys', label: `Access keys (${b.keys.length})` }, { value: 'settings', label: 'Size limit' }]} />
      {tab === 'objects' && <Objects b={b} onChange={reload} />}
      {tab === 'shares' && <Shares bucket={b.name} />}
      {tab === 'keys' && <Keys b={b} onChange={reload} />}
      {tab === 'settings' && <Quota b={b} onChange={reload} />}
    </>
  );
}

function Objects({ b, onChange }: { b: BucketView; onChange: () => void }) {
  const { toast, confirm } = useApp();
  const [prefix, setPrefix] = useState('');
  const [list, setList] = useState<ObjectListView | null>(null);
  const [up, setUp] = useState<{ name: string; pct: number } | null>(null);
  const [share, setShare] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const narrow = useWidth() < 640;
  const reload = usePoll(async (alive) => { const x = await api<ObjectListView>(`/v1/buckets/${b.name}/objects?prefix=${encodeURIComponent(prefix)}`); if (alive()) setList(x); }, 15_000, [b.name, prefix]);

  function upload(files: FileList | null) {
    const f = files?.[0];
    if (!f) return;
    if (f.size > 1024 ** 3) { toast('Files up to 1 GB can be uploaded here. Use the aws CLI for bigger ones.', 'error'); return; }
    if (b.quotaBytes && b.bytes + f.size > b.quotaBytes) { toast(`Not enough room: ${formatMem(f.size)} needed, ${formatMem(b.quotaBytes - b.bytes)} free.`, 'error'); return; }
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/v1/buckets/${encodeURIComponent(b.name)}/objects?key=${encodeURIComponent(prefix + f.name)}`);
    xhr.setRequestHeader('x-hc-csrf', '1');
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.setRequestHeader('x-file-type', f.type || 'application/octet-stream');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) setUp({ name: f.name, pct: Math.round((e.loaded / e.total) * 100) }); };
    xhr.onload = () => {
      setUp(null);
      if (xhr.status >= 200 && xhr.status < 300) { toast(`Uploaded ${f.name}`); reload(); onChange(); }
      else { let m = `Upload failed (HTTP ${xhr.status})`; try { m = JSON.parse(xhr.responseText).error ?? m; } catch { /* keep */ } toast(m, 'error'); }
    };
    xhr.onerror = () => { setUp(null); toast('Upload failed: connection lost.', 'error'); };
    setUp({ name: f.name, pct: 0 });
    xhr.send(f);
    if (input.current) input.current.value = '';
  }

  const crumbs = prefix.split('/').filter(Boolean);
  return (
    <>
      <Card className="flex flex-wrap items-center gap-2 !py-3">
        <div className="flex-1 min-w-[200px] font-mono text-[12.5px] flex flex-wrap items-center gap-1">
          <button className="text-accent" onClick={() => setPrefix('')}>{b.name}</button>
          {crumbs.map((c, i) => <span key={i}>/ <button className="text-accent" onClick={() => setPrefix(crumbs.slice(0, i + 1).join('/') + '/')}>{c}</button></span>)}
          <span>/</span>
        </div>
        <input ref={input} type="file" className="hidden" onChange={(e) => upload(e.target.files)} />
        <Button variant="primary" disabled={!!up} onClick={() => input.current?.click()}><Upload size={14} />{up ? `Uploading ${up.pct}%` : 'Upload file'}</Button>
      </Card>
      {up && <Card className="!py-2.5"><div className="text-[12.5px] mb-1.5">Uploading <b>{up.name}</b>: {up.pct}%</div><div className="h-2 rounded-full bg-surface3 overflow-hidden"><div className="h-full bg-accent transition-[width]" style={{ width: `${up.pct}%`, background: 'var(--accent)' }} /></div></Card>}
      {share && <ShareDialog bucket={b.name} objectKey={share} onClose={() => setShare(null)} />}
      {!list ? <Skeleton className="h-32" /> : list.folders.length + list.objects.length === 0 ? (
        <Card className="text-muted">Nothing here yet. Upload a file, or use <span className="font-mono">aws s3 cp</span> (Access keys tab).</Card>
      ) : (
        <Card className="!p-0 overflow-hidden">
          <Table head={narrow ? ['Name', ''] : ['Name', 'Size', 'Modified', '']}>
            {list.folders.map((f) => (
              <tr key={f} className="hover:bg-surface2 cursor-pointer" onClick={() => setPrefix(f)}>
                <Td><span className="inline-flex items-center gap-2"><FolderOpen size={14} className="text-amber" />{f.slice(prefix.length)}</span></Td>
                {!narrow && <><Td>—</Td><Td>—</Td></>}<Td />
              </tr>
            ))}
            {list.objects.map((o) => (
              <tr key={o.key}>
                <Td><div className="break-all">{o.name}</div>{narrow && <div className="text-[11.5px] text-faint">{mem(o.size)} · {ago(o.lastModified)}</div>}</Td>
                {!narrow && <><Td>{mem(o.size)}</Td><Td>{ago(o.lastModified)}</Td></>}
                <Td right>
                  <div className="flex justify-end gap-1">
                    <a href={`/api/v1/buckets/${encodeURIComponent(b.name)}/object?key=${encodeURIComponent(o.key)}`} aria-label={`Download ${o.name}`}><Button small variant="ghost"><Download size={13} /></Button></a>
                    <Button small variant="ghost" aria-label={`Share ${o.name}`} onClick={() => setShare(o.key)}><Link2 size={13} /></Button>
                    <Button small variant="ghost" aria-label={`Delete ${o.name}`} onClick={() => confirm({
                      title: `Delete ${o.name}?`, danger: true, confirmLabel: 'Delete', body: 'The file is removed from the bucket for good.',
                      onConfirm: async () => { await api(`/v1/buckets/${b.name}/object?key=${encodeURIComponent(o.key)}`, { method: 'DELETE' }); toast(`Deleted ${o.name}`); reload(); onChange(); },
                    })}><Trash2 size={13} /></Button>
                  </div>
                </Td>
              </tr>
            ))}
          </Table>
          {list.next && <div className="px-4 py-2 text-[12px] text-faint">Showing the first 500. Use the aws CLI to see everything.</div>}
        </Card>
      )}
    </>
  );
}

/** Links open on any device signed in to Tailscale, without a HomeCloud login (the token is the key). */
function ShareDialog({ bucket, objectKey, onClose }: { bucket: string; objectKey: string; onClose: () => void }) {
  const { toast } = useApp();
  const [expiry, setExpiry] = useState<ShareExpiry>('1d');
  const [link, setLink] = useState<string | null>(null);
  const [base, setBase] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  usePoll(async (alive) => { const n = await api<{ consoleUrl: string | null }>('/v1/notifications').catch(() => null); if (alive()) setBase(n?.consoleUrl ?? null); }, 600_000, []);
  async function create() {
    setBusy(true);
    try {
      const r = await api<ShareLinkView>(`/v1/buckets/${bucket}/shares`, { method: 'POST', body: { key: objectKey, expiry } });
      setLink(`${(base ?? window.location.origin).replace(/\/$/, '')}${r.path}`);
    } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  }
  return (
    <SlideOver title="Share a link" sub={<span className="font-mono break-all">{bucket}/{objectKey}</span>} onClose={onClose}
      footer={<><Button onClick={onClose}>Close</Button>{!link && <Button variant="primary" disabled={busy} onClick={create}><Link2 size={14} />Create link</Button>}</>}>
      <Field label="Link stops working after">
        <Segmented value={expiry} onChange={setExpiry} options={(Object.keys(SHARE_EXPIRY) as ShareExpiry[]).map((k) => ({ value: k, label: k === '1h' ? '1 hour' : k === '1d' ? '1 day' : '7 days' }))} />
      </Field>
      <div className="text-[12px] text-muted">Anyone with the link can download this one file until it expires, from any device on your Tailscale network (like an S3 presigned URL). You can revoke it on the Share links tab.</div>
      {!base && <div className="text-[12px] text-amber">Tip: set your Console's Tailscale address in Settings → Alerts, so links you make on the laptop also open on your phone.</div>}
      {link && (
        <div className="grid gap-2">
          <input readOnly value={link} className={`${inputCls} font-mono text-[12px]`} onFocus={(e) => e.target.select()} />
          <Button variant="primary" onClick={() => copy(link, toast)}><Copy size={14} />Copy link</Button>
        </div>
      )}
    </SlideOver>
  );
}

function Shares({ bucket }: { bucket: string }) {
  const { toast } = useApp();
  const [rows, setRows] = useState<ShareLinkView[] | null>(null);
  const reload = usePoll(async (alive) => { const x = await api<ShareLinkView[]>(`/v1/shares?bucket=${encodeURIComponent(bucket)}`); if (alive()) setRows(x); }, 15_000, [bucket]);
  if (!rows) return <Skeleton className="h-24" />;
  if (rows.length === 0) return <Card className="text-muted">No active links. Use the link button next to a file to make one.</Card>;
  return (
    <Card className="!p-0 overflow-hidden">
      <Table head={['File', 'Expires', 'Downloads', '']}>
        {rows.map((s) => (
          <tr key={s.id}>
            <Td mono>{s.key}</Td><Td>in {ago(2 * Date.now() - s.expiresAt).replace(' ago', '')}</Td><Td>{s.downloads}</Td>
            <Td right><Button small variant="ghost" onClick={() => api(`/v1/shares/${s.id}`, { method: 'DELETE' }).then(() => { toast('Link revoked'); reload(); }).catch((e) => toast((e as Error).message, 'error'))}>Revoke</Button></Td>
          </tr>
        ))}
      </Table>
    </Card>
  );
}

function Keys({ b, onChange }: { b: BucketView; onChange: () => void }) {
  const { toast, confirm } = useApp();
  const [label, setLabel] = useState('laptop');
  const [made, setMade] = useState<{ accessKeyId: string; secretAccessKey: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const labelErr = !label.trim() ? 'Give it a label, e.g. laptop.' : label.length > 40 ? 'Keep it under 40 characters.' : null;
  const endpoint = 'http://127.0.0.1:3900';
  const cli = made ? [
    `aws configure set aws_access_key_id ${made.accessKeyId} --profile homecloud`,
    `aws configure set aws_secret_access_key ${made.secretAccessKey} --profile homecloud`,
    'aws configure set region home-1 --profile homecloud',
    `aws --profile homecloud --endpoint-url ${endpoint} s3 ls s3://${b.name}/`,
  ].join('\n') : `aws --profile homecloud --endpoint-url ${endpoint} s3 ls s3://${b.name}/`;
  async function create() {
    setBusy(true);
    try { const k = await api<{ accessKeyId: string; secretAccessKey: string }>(`/v1/buckets/${b.name}/keys`, { method: 'POST', body: { label } }); setMade(k); onChange(); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  }
  return (
    <>
      <Card>
        <div className="font-semibold mb-1">Use this bucket from the aws command line</div>
        <div className="text-[12.5px] text-muted mb-3">Create a key, run the lines below once in PowerShell on the laptop, then any <span className="font-mono">aws s3</span> command works against HomeCloud. AWS: IAM access key</div>
        {!made && (
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Label" error={labelErr}><input value={label} onChange={(e) => setLabel(e.target.value)} className={fieldCls(labelErr, '!w-[200px]')} /></Field>
            <Button variant="primary" disabled={busy || !!labelErr} onClick={create}><KeyRound size={14} />Create access key</Button>
          </div>
        )}
        {made && <div className="text-[12.5px] text-amber mb-2">Copy these now: the secret is shown only once and HomeCloud doesn't keep it.</div>}
        <pre className="mt-3 text-[11.5px] font-mono bg-surface2 border border-line rounded-lg p-3 overflow-x-auto whitespace-pre">{cli}</pre>
        <div className="flex justify-end mt-2"><Button small onClick={() => copy(cli, toast)}><Copy size={13} />Copy</Button></div>
      </Card>
      {b.keys.length > 0 && (
        <Card className="!p-0 overflow-hidden">
          <Table head={['Key', 'Label', '']}>
            {b.keys.map((k) => (
              <tr key={k.id}><Td mono>{k.id}</Td><Td>{k.name.replace(`${b.name}: `, '')}</Td>
                <Td right><Button small variant="ghost" onClick={() => confirm({
                  title: `Delete key ${k.id}?`, danger: true, confirmLabel: 'Delete key', body: 'Anything using it (the aws CLI profile) stops working at once.',
                  onConfirm: async () => { await api(`/v1/buckets/${b.name}/keys/${k.id}`, { method: 'DELETE' }); toast('Key deleted'); onChange(); },
                })}><Trash2 size={13} /></Button></Td></tr>
            ))}
          </Table>
        </Card>
      )}
    </>
  );
}

function Quota({ b, onChange }: { b: BucketView; onChange: () => void }) {
  const { toast } = useApp();
  const [limit, setLimit] = useState(b.quotaBytes ? String(+(b.quotaBytes / 1024 ** 3).toFixed(2)) : '');
  const [busy, setBusy] = useState(false);
  const n = Number(limit);
  const err = limit === '' ? null : !(n >= 0.1 && n <= 500) ? 'Choose 0.1 to 500 GB, or leave it empty for no limit.' : n * 1024 ** 3 < b.bytes ? `It already holds ${mem(b.bytes)}; the limit can't be smaller.` : null;
  return (
    <Card>
      <div className="grid gap-3 max-w-[460px]">
        <UsageBar used={b.bytes} limit={b.quotaBytes} />
        <Field label="Size limit (GB)" hint="Leave empty for no limit." error={err}>
          <input value={limit} onChange={(e) => setLimit(e.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" aria-invalid={!!err} className={fieldCls(err, '!w-[160px]')} />
        </Field>
        <div className="flex justify-end"><Button variant="primary" disabled={busy || !!err} onClick={async () => {
          setBusy(true);
          try { await api(`/v1/buckets/${b.name}/quota`, { method: 'POST', body: { quotaGiB: limit === '' ? null : n } }); toast('Size limit saved'); onChange(); }
          catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
        }}>Save</Button></div>
      </div>
    </Card>
  );
}

// ================================================================== volumes
export function VolumeList({ go }: { go: Go }) {
  const { toast, confirm } = useApp();
  const [rows, setRows] = useState<VolumeView[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [attaching, setAttaching] = useState<VolumeView | null>(null);
  const narrow = useWidth() < 640;
  const reload = usePoll(async (alive) => { const x = await api<VolumeView[]>('/v1/volumes'); if (alive()) setRows(x); }, 10_000, []);
  const act = (v: VolumeView) => (
    <div className="flex justify-end gap-1">
      {v.instanceId
        ? <Button small onClick={() => api(`/v1/volumes/${v.id}/detach`, { method: 'POST' }).then(() => { toast(`Detached ${v.name}`); reload(); }).catch((e) => toast((e as Error).message, 'error'))}>Detach</Button>
        : <Button small onClick={() => setAttaching(v)}>Attach</Button>}
      <Button small variant="ghost" aria-label={`Delete ${v.name}`} onClick={() => confirm({
        title: `Delete volume ${v.name}?`, danger: true, typeToConfirm: v.name, confirmLabel: 'Delete volume', body: 'Everything stored on it is gone for good.',
        onConfirm: async () => { await api(`/v1/volumes/${v.id}`, { method: 'DELETE' }); toast(`Deleted ${v.name}`); reload(); },
      })}><Trash2 size={13} /></Button>
    </div>
  );
  const where = (v: VolumeView) => (v.instanceId ? <button className="text-accent" onClick={() => go(`instances/${v.instanceId}`)}>{v.instanceName}<span className="font-mono text-faint">:{v.mountPath}</span></button> : <span className="text-faint">not attached</span>);
  return (
    <>
      <PageHeader title="Volumes" sub="Disks for instances. Data on a volume survives when its instance is replaced or terminated. AWS: EBS"
        actions={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create volume</Button>} />
      {!rows ? <Skeleton className="h-40" /> : rows.length === 0 ? (
        <Card className="!py-8 flex flex-col items-center text-center gap-3">
          <IconTile size={44}><HardDrive size={20} /></IconTile>
          <div className="text-[16px] font-semibold">Create your first volume</div>
          <div className="text-muted max-w-[540px]">Try <b>data</b> with a <b>1 GB</b> limit, attach it to a stopped instance at <span className="font-mono">/data</span>, write a file, terminate the instance, launch a new one with the same volume: the file is still there.</div>
          <Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create volume</Button>
        </Card>
      ) : narrow ? (
        <div className="grid gap-2">{rows.map((v) => (
          <Card key={v.id} className="!p-3">
            <div className="flex justify-between gap-2"><span className="font-medium">{v.name}</span><StatusPill tone={v.state === 'over-quota' ? 'red' : v.state === 'in-use' ? 'green' : 'muted'}>{v.state}</StatusPill></div>
            <div className="mt-2"><UsageBar used={v.usedBytes ?? 0} limit={v.quotaBytes} /></div>
            <div className="text-[12px] mt-1.5">{where(v)}</div>
            <div className="mt-2">{act(v)}</div>
          </Card>
        ))}</div>
      ) : (
        <Card className="!p-0 overflow-hidden">
          <Table head={['Name', 'State', 'Used (checked every minute)', 'Attached to', '']}>
            {rows.map((v) => (
              <tr key={v.id}>
                <Td><div className="font-medium">{v.name}</div><div className="font-mono text-[11.5px] text-faint">{v.id}</div></Td>
                <Td><StatusPill tone={v.state === 'over-quota' ? 'red' : v.state === 'in-use' ? 'green' : 'muted'}>{v.state}</StatusPill></Td>
                <Td><UsageBar used={v.usedBytes ?? 0} limit={v.quotaBytes} /></Td>
                <Td>{where(v)}</Td>
                <Td right>{act(v)}</Td>
              </tr>
            ))}
          </Table>
        </Card>
      )}
      <Card className="!py-2.5 text-[12.5px] text-muted">The size limit is a <b>soft quota</b>: Docker can't stop a volume from growing, so HomeCloud measures it every minute and warns (and can alarm) when it's over.</Card>
      {creating && <CreateVolume taken={(rows ?? []).map((v) => v.name)} onClose={() => setCreating(false)} onDone={() => { setCreating(false); reload(); }} />}
      {attaching && <AttachVolume v={attaching} onClose={() => setAttaching(null)} onDone={() => { setAttaching(null); reload(); }} />}
    </>
  );
}

function CreateVolume({ taken, onClose, onDone }: { taken: string[]; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [name, setName] = useState(taken.includes('data') ? '' : 'data');
  const [size, setSize] = useState('1');
  const [busy, setBusy] = useState(false);
  const c = checkName(name, taken);
  const n = Number(size);
  const sizeErr = !size ? 'Enter a size, e.g. 1.' : !(n >= 0.1 && n <= 200) ? 'Choose 0.1 to 200 GB.' : null;
  const problem = firstProblem([['Name', c.error], ['Size limit', sizeErr]]);
  return (
    <SlideOver title="Create volume" sub="A disk you can attach to an instance." onClose={onClose}
      summary={[
        { label: 'Name', value: name },
        { label: 'Size limit (soft)', value: size ? `${size} GB` : '' },
        { label: 'Attached to', value: 'nothing yet (attach it to an instance next)' },
      ]}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={async () => {
        setBusy(true);
        try { await api('/v1/volumes', { method: 'POST', body: { name, quotaGiB: n } }); toast(`Created ${name}`); onDone(); }
        catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
      }}>{busy ? 'Creating…' : 'Create volume'}</Button></FormFooter>}>
      <Field label="Name" error={name ? c.error : null} fix={c.fix} onFix={setName}><input value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!(name && c.error)} className={fieldCls(name ? c.error : null)} /></Field>
      <Field label="Size limit (GB)" hint="Soft limit: measured every minute." error={sizeErr}><input value={size} onChange={(e) => setSize(e.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" aria-invalid={!!sizeErr} className={fieldCls(sizeErr, '!w-[160px]')} /></Field>
    </SlideOver>
  );
}

function AttachVolume({ v, onClose, onDone }: { v: VolumeView; onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const [inst, setInst] = useState<InstanceView[] | null>(null);
  const [pick, setPick] = useState('');
  const [path, setPath] = useState('/data');
  const [busy, setBusy] = useState(false);
  usePoll(async (alive) => { const x = await api<InstanceView[]>('/v1/instances'); if (alive()) setInst(x.filter((i) => i.desired !== 'terminated')); }, 10_000, []);
  const stopped = (inst ?? []).filter((i) => i.desired === 'stopped');
  const id = stopped.some((i) => i.id === pick) ? pick : stopped[0]?.id ?? '';
  const pathErr = checkMountPath(path).error;
  const problem = firstProblem([['Instance', !inst ? 'Loading your instances…' : !id ? 'Stop an instance first: volumes attach only to stopped instances.' : null], ['Folder', pathErr]]);
  return (
    <SlideOver title={`Attach ${v.name}`} sub="It appears as a folder inside the instance the next time it starts." onClose={onClose}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={async () => {
        setBusy(true);
        try { await api(`/v1/volumes/${v.id}/attach`, { method: 'POST', body: { instanceId: id, path } }); toast(`Attached ${v.name}. Start the instance to use it.`); onDone(); }
        catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
      }}>Attach</Button></FormFooter>}>
      <Field label="Stopped instance" hint={inst && inst.length > stopped.length ? `${inst.length - stopped.length} running instance(s) not shown: stop one to attach to it.` : undefined}>
        <select value={id} onChange={(e) => setPick(e.target.value)} className={inputCls}>
          {stopped.length === 0 && <option value="">No stopped instances</option>}
          {stopped.map((i) => <option key={i.id} value={i.id}>{i.name} · {i.image}</option>)}
        </select>
      </Field>
      <Field label="Folder inside the instance" hint="e.g. /data or /var/lib/app" error={pathErr}><input value={path} onChange={(e) => setPath(e.target.value.trim())} aria-invalid={!!pathErr} className={fieldCls(pathErr, 'font-mono')} /></Field>
    </SlideOver>
  );
}
