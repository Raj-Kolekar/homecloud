// Photos in a bucket, like Google Photos: a grid of thumbnails grouped by day, and a full-screen viewer (swipe,
// arrow keys, download/share/versions/delete). Thumbnails are made HERE, in the browser (canvas → ~20 KB WebP), and
// stored next to the photo (.hc/thumbs/), so the laptop serves small files and never resizes an image itself.
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, Download, History, ImageOff, Link2, Loader2, Trash2, X } from 'lucide-react';
import { formatSize, type ObjectView } from '@homecloud/shared';

const enc = encodeURIComponent;
// `v` (the file's modified time) changes the address when the file changes: inline answers are cached for an hour.
export const objectUrl = (bucket: string, key: string, inline = false, v?: number) => `/api/v1/buckets/${enc(bucket)}/object?key=${enc(key)}${inline ? '&inline=1' : ''}${v ? `&v=${v}` : ''}`;
const thumbUrl = (bucket: string, o: ObjectView, bust = '') => `/api/v1/buckets/${enc(bucket)}/thumb?key=${enc(o.key)}&v=${o.lastModified}${bust}`;

/** A small WebP (JPEG where the browser can't make WebP) of at most `max` px on the long side, or null. */
export async function makeThumb(blob: Blob, max = 480): Promise<Blob | null> {
  try {
    const bmp = await createImageBitmap(blob); // honours the photo's EXIF rotation
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(bmp.width * k));
    c.height = Math.max(1, Math.round(bmp.height * k));
    c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close();
    const webp = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/webp', 0.8));
    if (webp?.type === 'image/webp') return webp;
    return await new Promise<Blob | null>((r) => c.toBlob(r, 'image/jpeg', 0.82));
  } catch { return null; }
}

export async function uploadThumb(bucket: string, key: string, thumb: Blob): Promise<boolean> {
  const r = await fetch(`/api/v1/buckets/${enc(bucket)}/thumb?key=${enc(key)}`, {
    method: 'PUT', body: thumb, headers: { 'x-hc-csrf': '1', 'content-type': 'application/octet-stream', 'x-file-type': thumb.type },
  }).catch(() => null);
  return !!r?.ok;
}

// Photos uploaded before (or with the aws CLI) get their thumbnail the first time the gallery shows them: two at a
// time, so opening a big bucket doesn't pull every full-size photo at once.
const queue: (() => Promise<void>)[] = [];
let running = 0;
function enqueue(job: () => Promise<void>) {
  queue.push(job);
  const next = () => {
    while (running < 2 && queue.length) {
      const j = queue.shift()!;
      running++;
      void j().finally(() => { running--; next(); });
    }
  };
  next();
}
async function backfill(bucket: string, o: ObjectView): Promise<boolean> {
  const r = await fetch(objectUrl(bucket, o.key, true, o.lastModified)).catch(() => null);
  if (!r?.ok) return false;
  const t = await makeThumb(await r.blob());
  return !!t && uploadThumb(bucket, o.key, t);
}

function Thumb({ bucket, o, onOpen }: { bucket: string; o: ObjectView; onOpen: () => void }) {
  const [src, setSrc] = useState(() => thumbUrl(bucket, o));
  const [broken, setBroken] = useState(false);
  const tried = useRef(false);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setSrc(thumbUrl(bucket, o)); setBroken(false); tried.current = false; }, [bucket, o.key, o.lastModified]);
  const missing = () => {
    if (tried.current) { setBroken(true); return; }
    tried.current = true;
    enqueue(async () => { if (await backfill(bucket, o)) setSrc(thumbUrl(bucket, o, `&t=${Date.now()}`)); else setBroken(true); });
  };
  return (
    <button type="button" onClick={onOpen} aria-label={`Open ${o.name}`} title={o.name}
      className="relative aspect-square overflow-hidden rounded-lg bg-surface2 group focus-visible:ring-2 focus-visible:ring-accent outline-none">
      {broken ? <span className="absolute inset-0 grid place-items-center text-faint"><ImageOff size={20} /></span>
        : <img src={src} alt={o.name} loading="lazy" decoding="async" onError={missing} draggable={false}
          className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.04]" />}
      <span className="absolute inset-x-0 bottom-0 px-1.5 py-1 text-[11px] text-white truncate bg-gradient-to-t from-black/60 to-transparent opacity-0 group-hover:opacity-100 transition-opacity">{o.name}</span>
    </button>
  );
}

const dayLabel = (t: number) => {
  const d = new Date(t), today = new Date();
  const same = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  const y = new Date(today); y.setDate(today.getDate() - 1);
  if (same(d, today)) return 'Today';
  if (same(d, y)) return 'Yesterday';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
};

/** Photos newest first, grouped by the day they were uploaded. */
export function Gallery({ bucket, photos, onOpen }: { bucket: string; photos: ObjectView[]; onOpen: (index: number) => void }) {
  const groups = useMemo(() => {
    const out: { label: string; items: { o: ObjectView; i: number }[] }[] = [];
    photos.forEach((o, i) => {
      const label = dayLabel(o.lastModified);
      if (out.at(-1)?.label !== label) out.push({ label, items: [] });
      out.at(-1)!.items.push({ o, i });
    });
    return out;
  }, [photos]);
  return (
    <div className="grid gap-4">
      {groups.map((g) => (
        <section key={g.label}>
          <div className="text-[12.5px] font-semibold text-muted mb-2">{g.label}</div>
          <div className="grid gap-1.5 grid-cols-[repeat(auto-fill,minmax(104px,1fr))] sm:grid-cols-[repeat(auto-fill,minmax(150px,1fr))]">
            {g.items.map(({ o, i }) => <Thumb key={o.key} bucket={bucket} o={o} onOpen={() => onOpen(i)} />)}
          </div>
        </section>
      ))}
    </div>
  );
}

/** Full-screen viewer. Swipe or ←/→ to move, swipe down or Esc to close. */
export function Viewer({ bucket, photos, index, onIndex, onClose, onShare, onVersions, onDelete }: {
  bucket: string; photos: ObjectView[]; index: number; onIndex: (i: number) => void; onClose: () => void;
  onShare: (o: ObjectView) => void; onVersions: ((o: ObjectView) => void) | null; onDelete: (o: ObjectView) => void;
}) {
  const o = photos[index];
  const [loaded, setLoaded] = useState(false);
  const start = useRef<{ x: number; y: number } | null>(null);
  const go = (d: -1 | 1) => { const j = index + d; if (j >= 0 && j < photos.length) onIndex(j); };
  useEffect(() => { setLoaded(false); }, [o?.key]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowLeft') go(-1);
      if (e.key === 'ArrowRight') go(1);
    };
    window.addEventListener('keydown', k);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', k); document.body.style.overflow = overflow; };
  });
  // Load the neighbours ahead, so the next swipe shows the photo at once.
  useEffect(() => {
    for (const j of [index - 1, index + 1]) if (photos[j]) new Image().src = objectUrl(bucket, photos[j]!.key, true, photos[j]!.lastModified);
  }, [bucket, photos, index]);
  if (!o) return null;
  const down = (e: ReactPointerEvent) => { start.current = { x: e.clientX, y: e.clientY }; };
  const up = (e: ReactPointerEvent) => {
    const s = start.current;
    start.current = null;
    if (!s) return;
    const dx = e.clientX - s.x, dy = e.clientY - s.y;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) go(dx < 0 ? 1 : -1);
    else if (dy > 110) onClose();
  };
  const btn = 'size-9 grid place-items-center rounded-full text-white/85 hover:text-white hover:bg-white/10';
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={o.name} className="hc-fade fixed inset-0 z-[45] bg-black text-white flex flex-col select-none">
      <div className="flex items-center gap-1 px-3 h-14 shrink-0">
        <button type="button" className={btn} onClick={onClose} aria-label="Close"><X size={20} /></button>
        <div className="flex-1 min-w-0 px-2">
          <div className="truncate text-[13.5px] font-medium">{o.name}</div>
          <div className="text-[11.5px] text-white/60">{index + 1} of {photos.length} · {formatSize(o.size)} · {new Date(o.lastModified).toLocaleString()}</div>
        </div>
        <a className={btn} href={objectUrl(bucket, o.key)} aria-label={`Download ${o.name}`} title="Download"><Download size={18} /></a>
        <button type="button" className={btn} onClick={() => onShare(o)} aria-label={`Share ${o.name}`} title="Share a link"><Link2 size={18} /></button>
        {onVersions && <button type="button" className={btn} onClick={() => onVersions(o)} aria-label={`Versions of ${o.name}`} title="Versions"><History size={18} /></button>}
        <button type="button" className={btn} onClick={() => onDelete(o)} aria-label={`Delete ${o.name}`} title="Delete"><Trash2 size={18} /></button>
      </div>
      <div className="relative flex-1 min-h-0 touch-none" onPointerDown={down} onPointerUp={up}>
        {!loaded && <Loader2 size={26} className="absolute left-1/2 top-1/2 -ml-[13px] -mt-[13px] animate-spin text-white/60" />}
        <img key={`${o.key}@${o.lastModified}`} src={objectUrl(bucket, o.key, true, o.lastModified)} alt={o.name} draggable={false} onLoad={() => setLoaded(true)}
          className={`absolute inset-0 m-auto max-w-full max-h-full object-contain transition-opacity duration-200 ${loaded ? 'opacity-100' : 'opacity-0'}`} />
        {index > 0 && <button type="button" onClick={() => go(-1)} aria-label="Previous photo" className="absolute left-2 top-1/2 -translate-y-1/2 size-11 grid place-items-center rounded-full bg-black/40 hover:bg-black/60 max-sm:hidden"><ChevronLeft size={24} /></button>}
        {index < photos.length - 1 && <button type="button" onClick={() => go(1)} aria-label="Next photo" className="absolute right-2 top-1/2 -translate-y-1/2 size-11 grid place-items-center rounded-full bg-black/40 hover:bg-black/60 max-sm:hidden"><ChevronRight size={24} /></button>}
      </div>
    </div>,
    document.body,
  );
}
