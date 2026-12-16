// Pages: Buckets (S3 via Garage) and Volumes (EBS-style disks for instances).
// Rules from CLAUDE.md: poll only through usePoll, forms explain every problem, phones get cards.
import { useRef, useState } from 'react';
import { Database, Download, FolderOpen, FolderPlus, HardDrive, History, Images, KeyRound, Link2, List, Plus, RotateCcw, Trash2, Upload } from 'lucide-react';
import {
  checkBucketName, checkFolderName, checkMountPath, checkName, formatSize, isHeicName, isImageName, SHARE_EXPIRY, VERSION_KEEP,
  type BucketView, type DeletedObjectView, type InstanceView, type ObjectListView, type ObjectVersionView, type ObjectView, type ShareExpiry, type ShareLinkView, type StorageStatus, type VolumeView,
} from '@homecloud/shared';
import { api } from '../api.ts';
import { Button, Card, IconTile, PageHeader, Segmented, Skeleton, StatusPill, Toggle } from '../components/ui.tsx';
import { Gallery, objectUrl, storeImages, Viewer } from '../components/gallery.tsx';
import { Field, FormFooter, SlideOver, fieldCls, firstProblem, inputCls } from '../components/forms.tsx';
import { useApp } from '../components/overlays.tsx';
import { usePoll } from '../poll.ts';
import { useWidth } from '../shell/Shell.tsx';
import { Table, Td } from './Networks.tsx';
import { CopyButton } from '../components/copy.tsx';
import { ago } from '../format.ts';
import { Select } from '../components/select.tsx';

type Go = (k: string) => void;
const mem = (b: number | null) => (b === null ? '—' : formatSize(b));
const pct = (a: number, b: number | null) => (b ? Math.min(100, (a / b) * 100) : 0);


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
            <div className="flex justify-between gap-2"><span className="font-medium text-accent">{b.name}</span><span className="text-[12px] text-faint">{b.objects} object{b.objects === 1 ? '' : 's'}{savedCopies(b)}</span></div>
            <div className="mt-2"><UsageBar used={b.bytes} limit={b.quotaBytes} /></div>
          </button></Card>
        ))}</div>
      ) : (
        <Card className="!p-0 overflow-hidden">
          <Table head={['Name', 'Objects', 'Size', 'Access keys', 'Created']}>
            {rows.map((b) => (
              <tr key={b.id} className="hover:bg-surface2 cursor-pointer" onClick={() => go(`buckets/${b.name}`)}>
                <Td><span className="font-medium text-accent">{b.name}</span></Td>
                <Td>{b.objects}<span className="text-[12px] text-faint">{savedCopies(b)}</span></Td>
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

/** Old copies kept by versioning: they use space but are not in the object list. */
const savedCopies = (b: BucketView) => (b.versions ? ` · ${b.versions} saved cop${b.versions === 1 ? 'y' : 'ies'}` : '');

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
      <PageHeader title={b.name} sub={<>{b.objects} object{b.objects === 1 ? '' : 's'}{savedCopies(b)} · {mem(b.bytes)}{b.quotaBytes ? ` of ${mem(b.quotaBytes)}` : ' · no size limit'}{b.versioning ? ' · versioning on' : ''} · <span className="font-mono">s3://{b.name}/</span></>}
        actions={<>
          <Button onClick={() => go('buckets')}>All buckets</Button>
          <Button variant="danger" onClick={() => confirm({
            title: `Delete bucket ${b.name}?`, danger: true, typeToConfirm: b.name, confirmLabel: 'Delete bucket',
            body: b.objects ? `It still has ${b.objects} object(s); delete them first (HomeCloud never bulk-deletes your files).`
              : b.versions ? `It has no files left, but ${b.versions} saved cop${b.versions === 1 ? 'y' : 'ies'} of old ones. Remove them first in Settings → Versioning.` : 'Its access keys and share links are removed too.',
            onConfirm: async () => { await api(`/v1/buckets/${b.name}`, { method: 'DELETE' }); toast(`Deleted ${b.name}`); go('buckets'); },
          })}><Trash2 size={14} />Delete</Button>
        </>} />
      <Segmented value={tab} onChange={setTab} options={[{ value: 'objects', label: 'Objects' }, { value: 'shares', label: 'Share links' }, { value: 'keys', label: `Access keys (${b.keys.length})` }, { value: 'settings', label: 'Settings' }]} />
      {tab === 'objects' && <Objects b={b} onChange={reload} />}
      {tab === 'shares' && <Shares bucket={b.name} />}
      {tab === 'keys' && <Keys b={b} onChange={reload} />}
      {tab === 'settings' && <><Quota b={b} onChange={reload} /><Versioning b={b} onChange={reload} /></>}
    </>
  );
}

function Objects({ b, onChange }: { b: BucketView; onChange: () => void }) {
  const { toast, confirm } = useApp();
  const [prefix, setPrefix] = useState('');
  const [list, setList] = useState<ObjectListView | null>(null);
  const [up, setUp] = useState<{ name: string; n: number; of: number; pct: number } | null>(null);
  const [share, setShare] = useState<string | null>(null);
  const [versionsOf, setVersionsOf] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [newFolder, setNewFolder] = useState(false);
  const [view, setViewState] = useState<'gallery' | 'list' | null>(() => localStorage.getItem(`hc-bucket-view:${b.name}`) as 'gallery' | 'list' | null);
  const input = useRef<HTMLInputElement>(null);
  const narrow = useWidth() < 640;
  const reload = usePoll(async (alive) => { const x = await api<ObjectListView>(`/v1/buckets/${b.name}/objects?prefix=${encodeURIComponent(prefix)}`); if (alive()) setList(x); }, 15_000, [b.name, prefix]);
  const photos = (list?.objects ?? []).filter((o) => isImageName(o.name)).sort((x, y) => y.lastModified - x.lastModified);
  // Remembered per bucket; until chosen, a bucket that's mostly photos opens as a gallery.
  const shown = view ?? (photos.length > 0 && photos.length * 2 >= (list?.objects.length ?? 0) ? 'gallery' : 'list');
  const setView = (v: 'gallery' | 'list') => { localStorage.setItem(`hc-bucket-view:${b.name}`, v); setViewState(v); };

  /** One file: PUT with progress; resolves true when stored. */
  const sendOne = (f: File, n: number, of: number) => new Promise<boolean>((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/v1/buckets/${encodeURIComponent(b.name)}/objects?key=${encodeURIComponent(prefix + f.name)}`);
    xhr.setRequestHeader('x-hc-csrf', '1');
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.setRequestHeader('x-file-type', f.type || 'application/octet-stream');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) setUp({ name: f.name, n, of, pct: Math.round((e.loaded / e.total) * 100) }); };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) { resolve(true); return; }
      let m = `Upload failed (HTTP ${xhr.status})`; try { m = JSON.parse(xhr.responseText).error ?? m; } catch { /* keep */ }
      toast(`${f.name}: ${m}`, 'error'); resolve(false);
    };
    xhr.onerror = () => { toast(`${f.name}: upload failed, connection lost.`, 'error'); resolve(false); };
    setUp({ name: f.name, n, of, pct: 0 });
    xhr.send(f);
  });

  async function upload(files: FileList | null) {
    const all = [...(files ?? [])];
    if (input.current) input.current.value = '';
    if (!all.length) return;
    const big = all.find((f) => f.size > 1024 ** 3);
    if (big) { toast(`${big.name}: files up to 1 GB can be uploaded here. Use the aws CLI for bigger ones.`, 'error'); return; }
    const total = all.reduce((n, f) => n + f.size, 0);
    if (b.quotaBytes && b.bytes + total > b.quotaBytes) { toast(`Not enough room: ${formatSize(total)} needed, ${formatSize(Math.max(0, b.quotaBytes - b.bytes))} free.`, 'error'); return; }
    let ok = 0;
    for (const [i, f] of all.entries()) {
      if (!(await sendOne(f, i + 1, all.length))) continue;
      ok++;
      // The thumbnail is made from the file still in memory: no second download, no work for the laptop.
      if (isImageName(f.name)) await storeImages(b.name, prefix + f.name, f);
    }
    setUp(null);
    if (ok) toast(ok === 1 ? `Uploaded ${all.length === 1 ? all[0]!.name : '1 file'}` : `Uploaded ${ok} files`);
    reload(); onChange();
  }

  const remove = (o: ObjectView, after?: () => void) => confirm({
    title: `Delete ${o.name}?`, danger: true, confirmLabel: 'Delete',
    body: b.versioning ? `It moves to Recently deleted (Settings tab) and can be restored for ${VERSION_KEEP.days} days.` : 'The file is removed from the bucket for good. (Turn on versioning in Settings to keep deleted files for 30 days.)',
    onConfirm: async () => { await api(`/v1/buckets/${b.name}/object?key=${encodeURIComponent(o.key)}`, { method: 'DELETE' }); toast(`Deleted ${o.name}`); after?.(); reload(); onChange(); },
  });

  const removeFolder = () => confirm({
    title: `Delete the folder ${crumbs.at(-1)}?`, danger: true, confirmLabel: 'Delete folder', body: 'It is empty, so no files are lost.',
    onConfirm: async () => {
      await api(`/v1/buckets/${b.name}/folders?prefix=${encodeURIComponent(prefix)}`, { method: 'DELETE' });
      toast(`Deleted ${crumbs.at(-1)}`); setPrefix(crumbs.slice(0, -1).map((c) => `${c}/`).join('')); onChange();
    },
  });

  const crumbs = prefix.split('/').filter(Boolean);
  const others = (list?.objects.length ?? 0) - photos.length;
  return (
    <>
      <Card className="flex flex-wrap items-center gap-2 !py-3">
        <div className="flex-1 min-w-[200px] font-mono text-[12.5px] flex flex-wrap items-center gap-1">
          <button className="text-accent" onClick={() => setPrefix('')}>{b.name}</button>
          {crumbs.map((c, i) => <span key={i}>/ <button className="text-accent" onClick={() => setPrefix(crumbs.slice(0, i + 1).join('/') + '/')}>{c}</button></span>)}
          <span>/</span>
        </div>
        <Segmented value={shown} onChange={setView} options={[{ value: 'gallery', label: <span className="inline-flex items-center gap-1.5"><Images size={13} />Photos</span> }, { value: 'list', label: <span className="inline-flex items-center gap-1.5"><List size={13} />List</span> }]} />
        <input ref={input} type="file" multiple className="hidden" onChange={(e) => void upload(e.target.files)} />
        <Button disabled={!list || !!up} onClick={() => setNewFolder(true)}><FolderPlus size={14} />Create folder</Button>
        <Button variant="primary" disabled={!!up} onClick={() => input.current?.click()}><Upload size={14} />{up ? `Uploading ${up.of > 1 ? `${up.n}/${up.of} · ` : ''}${up.pct}%` : 'Upload files'}</Button>
      </Card>
      {up && <Card className="!py-2.5"><div className="text-[12.5px] mb-1.5">Uploading <b>{up.name}</b>{up.of > 1 ? ` (${up.n} of ${up.of})` : ''}: {up.pct}%</div><div className="h-2 rounded-full bg-surface3 overflow-hidden"><div className="h-full bg-accent transition-[width]" style={{ width: `${up.pct}%`, background: 'var(--accent)' }} /></div></Card>}
      {newFolder && <CreateFolder bucket={b.name} prefix={prefix} taken={list?.prefix === prefix ? list.folders.map((f) => f.slice(prefix.length, -1)) : []}
        onClose={() => setNewFolder(false)} onDone={(p) => { setNewFolder(false); setPrefix(p); onChange(); }} />}
      {share && <ShareDialog bucket={b.name} objectKey={share} onClose={() => setShare(null)} />}
      {versionsOf && <Versions b={b} objectKey={versionsOf} onClose={() => setVersionsOf(null)} onChange={() => { reload(); onChange(); }} />}
      {open !== null && photos[open] && (
        <Viewer bucket={b.name} photos={photos} index={open} onIndex={setOpen} onClose={() => setOpen(null)}
          onShare={(o) => { setOpen(null); setShare(o.key); }}
          onVersions={b.versioning ? (o) => { setOpen(null); setVersionsOf(o.key); } : null}
          onDelete={(o) => remove(o, () => setOpen((i) => (i === null ? null : photos.length <= 1 ? null : Math.min(i, photos.length - 2))))} />
      )}
      {!list || list.prefix !== prefix ? <Skeleton className="h-32" /> : list.folders.length + list.objects.length === 0 ? prefix ? (
        <Card className="flex flex-wrap items-center gap-3 text-muted">
          <span className="flex-1 min-w-[200px]">This folder is empty. Upload files to put them in here.</span>
          <Button small onClick={removeFolder}><Trash2 size={13} />Delete folder</Button>
        </Card>
      ) : (
        <Card className="text-muted">Nothing here yet. Upload photos or files, or use <span className="font-mono">aws s3 cp</span> (Access keys tab).</Card>
      ) : shown === 'gallery' ? (
        <Card>
          {list.folders.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mb-3">{list.folders.map((f) => (
              <Button key={f} small onClick={() => setPrefix(f)}><FolderOpen size={13} className="text-amber" />{f.slice(prefix.length).replace(/\/$/, '')}</Button>
            ))}</div>
          )}
          {photos.length ? <Gallery bucket={b.name} photos={photos} onOpen={setOpen} /> : <div className="text-muted text-[12.5px]">No photos in this folder.</div>}
          {others > 0 && <div className="text-[12px] text-faint mt-3">{others} other file{others === 1 ? '' : 's'} here: <button className="text-accent" onClick={() => setView('list')}>show the list</button>.</div>}
        </Card>
      ) : (
        <Card className="!p-0 overflow-hidden">
          <Table head={narrow ? ['Name', ''] : ['Name', 'Size', 'Modified', '']}>
            {list.folders.map((f) => (
              <tr key={f} className="hover:bg-surface2 cursor-pointer" onClick={() => setPrefix(f)}>
                <Td><span className="inline-flex items-center gap-2"><FolderOpen size={14} className="text-amber" />{f.slice(prefix.length)}</span></Td>
                {!narrow && <><Td>—</Td><Td>—</Td></>}<Td />
              </tr>
            ))}
            {list.objects.map((o) => {
              const pi = photos.findIndex((p) => p.key === o.key);
              return (
                <tr key={o.key}>
                  <Td><div className="break-all">{pi >= 0 ? <button className="text-accent text-left" onClick={() => setOpen(pi)}>{o.name}</button> : o.name}</div>{narrow && <div className="text-[11.5px] text-faint">{mem(o.size)} · {ago(o.lastModified)}</div>}</Td>
                  {!narrow && <><Td>{mem(o.size)}</Td><Td>{ago(o.lastModified)}</Td></>}
                  <Td right>
                    <div className="flex justify-end gap-1">
                      <a href={objectUrl(b.name, o.key)} aria-label={`Download ${o.name}`}><Button small variant="ghost"><Download size={13} /></Button></a>
                      <Button small variant="ghost" aria-label={`Share ${o.name}`} onClick={() => setShare(o.key)}><Link2 size={13} /></Button>
                      {b.versioning && <Button small variant="ghost" aria-label={`Versions of ${o.name}`} onClick={() => setVersionsOf(o.key)}><History size={13} /></Button>}
                      <Button small variant="ghost" aria-label={`Delete ${o.name}`} onClick={() => remove(o)}><Trash2 size={13} /></Button>
                    </div>
                  </Td>
                </tr>
              );
            })}
          </Table>
          {list.next && <div className="px-4 py-2 text-[12px] text-faint">Showing the first 500. Use the aws CLI to see everything.</div>}
        </Card>
      )}
    </>
  );
}

function CreateFolder({ bucket, prefix, taken, onClose, onDone }: { bucket: string; prefix: string; taken: string[]; onClose: () => void; onDone: (prefix: string) => void }) {
  const { toast } = useApp();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const c = checkFolderName(name, prefix, taken);
  async function submit() {
    setBusy(true);
    try { const r = await api<{ prefix: string }>(`/v1/buckets/${bucket}/folders`, { method: 'POST', body: { prefix, folder: name } }); toast(`Created ${name}`); onDone(r.prefix); }
    catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
  }
  return (
    <SlideOver title="Create folder" sub="Keeps files in a bucket together, for example by trip or year." onClose={onClose}
      footer={<FormFooter problem={c.error && `Name: ${c.error}`}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !c.ok} onClick={submit}>{busy ? 'Creating…' : 'Create folder'}</Button></FormFooter>}>
      <Field label="Name" hint={<>It will be at <span className="font-mono break-all">s3://{bucket}/{prefix}{name || '<name>'}/</span></>} error={name ? c.error : null}>
        <input autoFocus value={name} placeholder="trip-2026" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && c.ok && !busy) void submit(); }} aria-invalid={!!(name && c.error)} className={fieldCls(name ? c.error : null)} />
      </Field>
      <div className="text-[12px] text-muted">A folder can't be renamed later, like on AWS. AWS: an S3 folder (a key prefix ending in "/")</div>
    </SlideOver>
  );
}

/** Saved copies of one file: open, download, make current again, or remove. */
function Versions({ b, objectKey, onClose, onChange }: { b: BucketView; objectKey: string; onClose: () => void; onChange: () => void }) {
  const { toast, confirm } = useApp();
  const [rows, setRows] = useState<ObjectVersionView[] | null>(null);
  const reload = usePoll(async (alive) => { const x = await api<ObjectVersionView[]>(`/v1/buckets/${b.name}/versions?key=${encodeURIComponent(objectKey)}`); if (alive()) setRows(x); }, 30_000, [b.name, objectKey]);
  const vKey = (id: string) => `.hc/versions/${objectKey}/${id}`;
  const when = (id: string) => new Date(Number(id)).toLocaleString();
  return (
    <SlideOver title="Versions" sub={<span className="font-mono break-all">{b.name}/{objectKey}</span>} onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      <div className="text-[12px] text-muted">An old copy is saved each time this file is replaced or deleted. The newest {VERSION_KEEP.max} are kept for {VERSION_KEEP.days} days, and they count toward the bucket's size limit. AWS: S3 Versioning</div>
      {!rows ? <Skeleton className="h-24" /> : rows.length === 0 ? <Card className="text-muted">No saved versions yet. One appears the next time this file is replaced.</Card> : (
        <div className="grid gap-2">{rows.map((v) => (
          <Card key={v.id} className="!p-3 flex flex-wrap items-center gap-2">
            {isImageName(objectKey) && !isHeicName(objectKey) && <a href={objectUrl(b.name, vKey(v.id), true)} target="_blank" rel="noreferrer" className="shrink-0"><img src={objectUrl(b.name, vKey(v.id), true)} alt="" loading="lazy" className="size-12 rounded-md object-cover bg-surface2" /></a>}
            <div className="flex-1 min-w-[140px]"><div className="text-[13px]">{when(v.id)}</div><div className="text-[11.5px] text-faint">{mem(v.size)} · saved {ago(v.savedAt)}</div></div>
            <a href={objectUrl(b.name, vKey(v.id))} aria-label={`Download the version from ${when(v.id)}`}><Button small variant="ghost"><Download size={13} /></Button></a>
            <Button small onClick={() => confirm({
              title: 'Restore this version?', confirmLabel: 'Restore',
              body: `The file goes back to how it was on ${when(v.id)}. The current file is saved as a version first, so nothing is lost.`,
              onConfirm: async () => { await api(`/v1/buckets/${b.name}/versions/restore`, { method: 'POST', body: { key: objectKey, id: v.id } }); toast('Version restored'); reload(); onChange(); },
            })}><RotateCcw size={13} />Restore</Button>
            <Button small variant="ghost" aria-label={`Delete the version from ${when(v.id)}`} onClick={() => confirm({
              title: 'Delete this version?', danger: true, confirmLabel: 'Delete version', body: 'This saved copy is removed for good. The current file is not touched.',
              onConfirm: async () => { await api(`/v1/buckets/${b.name}/versions?key=${encodeURIComponent(objectKey)}&id=${v.id}`, { method: 'DELETE' }); toast('Version deleted'); reload(); onChange(); },
            })}><Trash2 size={13} /></Button>
          </Card>
        ))}</div>
      )}
    </SlideOver>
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
          <CopyButton variant="primary" text={link} label="Copy link" copiedLabel="Link copied" what="link" />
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

const INSTALL_AWS = 'winget install -e --id Amazon.AWSCLI';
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
        <div className="text-[12.5px] text-muted mb-3">Create a key, run the lines below once in a terminal on the laptop, then any <span className="font-mono">aws s3</span> command works against HomeCloud. AWS: IAM access key</div>
        <div className="text-[12.5px] text-muted mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
          <span>First time? Install the AWS CLI, then open a <b>new</b> terminal:</span>
          <span className="inline-flex items-center gap-1"><code className="font-mono text-[11.5px] bg-surface2 border border-line rounded px-1.5 py-0.5">{INSTALL_AWS}</code><CopyButton small text={INSTALL_AWS} what="install command" /></span>
        </div>
        {!made && (
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Label" error={labelErr}><input value={label} onChange={(e) => setLabel(e.target.value)} className={fieldCls(labelErr, '!w-[200px]')} /></Field>
            <Button variant="primary" disabled={busy || !!labelErr} onClick={create}><KeyRound size={14} />Create access key</Button>
          </div>
        )}
        {made && <div className="text-[12.5px] text-amber mb-2">Copy these now: the secret is shown only once and HomeCloud doesn't keep it.</div>}
        <pre className="mt-3 text-[11.5px] font-mono bg-surface2 border border-line rounded-lg p-3 overflow-x-auto whitespace-pre">{cli}</pre>
        <div className="flex justify-end mt-2"><CopyButton small text={cli} what="command" /></div>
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

/** Settings → Versioning: the switch, Recently deleted, and removing all saved copies. */
function Versioning({ b, onChange }: { b: BucketView; onChange: () => void }) {
  const { toast, confirm } = useApp();
  const [busy, setBusy] = useState(false);
  const [gone, setGone] = useState<DeletedObjectView[] | null>(null);
  const reload = usePoll(async (alive) => { const x = await api<DeletedObjectView[]>(`/v1/buckets/${b.name}/deleted`).catch(() => []); if (alive()) setGone(x); }, 30_000, [b.name]);
  async function toggle(on: boolean) {
    setBusy(true);
    try { await api(`/v1/buckets/${b.name}/versioning`, { method: 'PUT', body: { enabled: on } }); toast(on ? 'Versioning on: old copies are kept' : 'Versioning off'); onChange(); }
    catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  }
  return (
    <Card>
      <div className="grid gap-3">
        <div className="flex flex-wrap items-start gap-3">
          <div className="flex-1 min-w-[240px]">
            <div className="font-semibold">Versioning</div>
            <div className="text-[12.5px] text-muted">Keep the old copy whenever a file is replaced or deleted, so a mistake can be undone. The newest {VERSION_KEEP.max} copies of each file are kept for {VERSION_KEEP.days} days and count toward the size limit. Uploads straight from the aws CLI aren't versioned. AWS: S3 Versioning</div>
          </div>
          <Toggle on={b.versioning} disabled={busy} onChange={(v) => void toggle(v)} label="Keep old versions" />
        </div>
        <div>
          <div className="text-[12.5px] font-semibold mb-1.5">Recently deleted</div>
          {!gone ? <Skeleton className="h-12" /> : gone.length === 0 ? <div className="text-[12.5px] text-faint">Nothing deleted{b.versioning ? ' yet' : ' with versioning on'}.</div> : (
            <div className="grid gap-1.5">{gone.map((g) => (
              <div key={g.key} className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-3 py-2">
                <div className="flex-1 min-w-[160px]"><div className="text-[13px] break-all">{g.key}</div><div className="text-[11.5px] text-faint">deleted {ago(g.deletedAt)} · {mem(g.size)} · {g.versions} saved cop{g.versions === 1 ? 'y' : 'ies'}</div></div>
                <Button small onClick={async () => {
                  try { await api(`/v1/buckets/${b.name}/versions/restore`, { method: 'POST', body: { key: g.key, id: String(g.deletedAt).padStart(13, '0') } }); toast(`Restored ${g.key}`); reload(); onChange(); }
                  catch (e) { toast((e as Error).message, 'error'); }
                }}><RotateCcw size={13} />Restore</Button>
              </div>
            ))}</div>
          )}
        </div>
        <div className="flex justify-end">
          <Button variant="danger" small onClick={() => confirm({
            title: `Remove every saved version in ${b.name}?`, danger: true, typeToConfirm: b.name, confirmLabel: 'Remove saved versions',
            body: 'Old copies and Recently deleted files are removed for good. Current files are not touched.',
            onConfirm: async () => { const r = await api<{ removed: number }>(`/v1/buckets/${b.name}/versions/purge`, { method: 'POST', body: { confirm: b.name } }); toast(`Removed ${r.removed} saved version(s)`); reload(); onChange(); },
          })}><Trash2 size={13} />Remove all saved versions</Button>
        </div>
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
        <Select value={id} onChange={(e) => setPick(e.target.value)} className={inputCls}>
          {stopped.length === 0 && <option value="">No stopped instances</option>}
          {stopped.map((i) => <option key={i.id} value={i.id}>{i.name} · {i.image}</option>)}
        </Select>
      </Field>
      <Field label="Folder inside the instance" hint="e.g. /data or /var/lib/app" error={pathErr}><input value={path} onChange={(e) => setPath(e.target.value.trim())} aria-invalid={!!pathErr} className={fieldCls(pathErr, 'font-mono')} /></Field>
    </SlideOver>
  );
}
