// Panel: a box you can collapse, maximize to the whole screen (Esc to return), or resize by dragging its corner
// (wider = more grid columns, taller = more room for the chart or table), like the widgets on AWS Console Home.
// Everything is remembered per box in this browser; "Reset to default layout" puts a page back.
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, Maximize2, Minimize2 } from 'lucide-react';

type Body = ReactNode | ((o: { maximized: boolean; height: number }) => ReactNode);

const RESET = 'hc-panels-reset';

function usePanelState(id: string) {
  const key = `hc-panel:${id}`;
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(key) === 'collapsed');
  const toggle = () => setCollapsed((c) => { const n = !c; if (n) localStorage.setItem(key, 'collapsed'); else localStorage.removeItem(key); return n; });
  useEffect(() => {
    const on = (e: Event) => { if (id.startsWith((e as CustomEvent<string>).detail)) setCollapsed(false); };
    window.addEventListener(RESET, on);
    return () => window.removeEventListener(RESET, on);
  }, [id]);
  return { collapsed, toggle };
}

/** Puts every box whose id starts with `prefix` (e.g. "overview:") back to its default size and opens it again. */
export function resetLayout(prefix: string): void {
  for (const k of Object.keys(localStorage)) if (k.startsWith(`hc-panel:${prefix}`) || k.startsWith(`hc-panel-size:${prefix}`)) localStorage.removeItem(k);
  window.dispatchEvent(new CustomEvent(RESET, { detail: prefix }));
}

interface Size { span?: number; h?: number }
const MIN_H = 80, MAX_H = 1200;
const clampH = (h: number) => Math.round(Math.min(MAX_H, Math.max(MIN_H, h)));

/** How many columns the parent grid has right now, and the gap between them (1 when it isn't a grid). */
function gridOf(el: HTMLElement | null): { cols: number; gap: number; width: number } {
  const parent = el?.parentElement;
  if (!parent) return { cols: 1, gap: 0, width: 0 };
  const cs = getComputedStyle(parent);
  // Count every track, also the empty ones auto-fit collapses to 0px: a box can grow into them.
  const cols = cs.display.includes('grid') ? cs.gridTemplateColumns.split(' ').filter(Boolean).length : 1;
  return { cols: Math.max(1, cols), gap: parseFloat(cs.columnGap) || 0, width: parent.clientWidth };
}

/** Size of one box (columns it spans, body height), saved per box. */
export function usePanelSize(id: string) {
  const key = `hc-panel-size:${id}`;
  const read = (): Size => { try { return JSON.parse(localStorage.getItem(key) ?? '{}') as Size; } catch { return {}; } };
  const [size, setSize] = useState<Size>(read);
  const ref = useRef<HTMLElement | null>(null);
  const [cols, setCols] = useState(1);
  useEffect(() => {
    const on = (e: Event) => { if (id.startsWith((e as CustomEvent<string>).detail)) setSize({}); };
    window.addEventListener(RESET, on);
    const parent = ref.current?.parentElement;
    const ro = parent ? new ResizeObserver(() => setCols(gridOf(ref.current).cols)) : null;
    if (parent && ro) ro.observe(parent);
    setCols(gridOf(ref.current).cols);
    return () => { window.removeEventListener(RESET, on); ro?.disconnect(); };
  }, [id]);
  const save = (s: Size) => { setSize(s); if (s.span || s.h) localStorage.setItem(key, JSON.stringify(s)); else localStorage.removeItem(key); };
  const span = size.span ? Math.min(size.span, cols) : undefined;
  const style: CSSProperties = span && span > 1 ? { gridColumn: `span ${span} / span ${span}` } : {};
  return { ref, size, save, style, cols, span: span ?? 1 };
}

/** The corner grip: drag (or arrow keys) to resize, double-click to go back to the default size. */
export function ResizeHandle({ title, panel, bodyRef, defaultH }: {
  title: string; panel: ReturnType<typeof usePanelSize>; bodyRef: React.RefObject<HTMLDivElement | null>; defaultH: number;
}) {
  const { ref, size, save, cols, span } = panel;
  const curH = () => size.h ?? bodyRef.current?.clientHeight ?? defaultH;
  const onDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const box = ref.current;
    if (!box) return;
    const g = gridOf(box);
    const startW = box.getBoundingClientRect().width;
    const startH = curH();
    const x0 = e.clientX, y0 = e.clientY;
    const colW = g.cols > 1 ? (g.width - g.gap * (g.cols - 1)) / g.cols : 0;
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    document.body.style.userSelect = 'none';
    let last: Size = { ...size };
    const move = (ev: PointerEvent) => {
      const next: Size = { h: clampH(startH + ev.clientY - y0) };
      if (g.cols > 1) next.span = Math.min(g.cols, Math.max(1, Math.round((startW + ev.clientX - x0 + g.gap) / (colW + g.gap))));
      if (next.span !== last.span || next.h !== last.h) { last = next; save(next); }
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      document.body.style.userSelect = '';
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };
  const onKey = (e: ReactKeyboardEvent) => {
    const k = e.key;
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(k)) return;
    e.preventDefault();
    const step = e.shiftKey ? 80 : 20;
    if (k === 'ArrowUp' || k === 'ArrowDown') save({ ...size, h: clampH(curH() + (k === 'ArrowDown' ? step : -step)) });
    else save({ ...size, span: Math.min(cols, Math.max(1, span + (k === 'ArrowRight' ? 1 : -1))) });
  };
  return (
    <button
      type="button"
      aria-label={`Resize ${title}`}
      title={`Drag to resize${cols > 1 ? ' (width snaps to columns)' : ''} · arrow keys · double-click for the default size`}
      onPointerDown={onDown}
      onKeyDown={onKey}
      onDoubleClick={() => save({})}
      className="absolute right-1 bottom-1 size-6 rounded-md grid place-items-center text-faint hover:text-fg hover:bg-surface2 cursor-nwse-resize touch-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M11 4L4 11M11 8L8 11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
    </button>
  );
}

/** "Reset to default layout" for a page's boxes (ids starting with `prefix`). */
export function ResetLayout({ prefix }: { prefix: string }) {
  return (
    <button type="button" onClick={() => resetLayout(prefix)} className="h-8 px-3 rounded-[7px] border border-line2 bg-surface text-[12.5px] hover:bg-surface2 whitespace-nowrap">
      Reset to default layout
    </button>
  );
}

const iconBtn = 'size-7 rounded-md grid place-items-center text-faint hover:text-fg hover:bg-surface2';

export function PanelButtons({ collapsed, onToggle, onMaximize, title }: { collapsed: boolean; onToggle: () => void; onMaximize: () => void; title: string }) {
  return (
    <span className="flex items-center gap-0.5 shrink-0">
      <button type="button" className={iconBtn} onClick={onMaximize} aria-label={`Maximize ${title}`} title="Maximize (Esc to return)"><Maximize2 size={14} /></button>
      <button type="button" className={iconBtn} onClick={onToggle} aria-expanded={!collapsed} aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${title}`} title={collapsed ? 'Expand' : 'Collapse'}>
        {collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
      </button>
    </span>
  );
}

/** The full-screen view of one panel. */
export function Maximized({ title, onClose, children }: { title: ReactNode; onClose: () => void; children: (height: number) => ReactNode }) {
  const [h, setH] = useState(() => window.innerHeight);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    const r = () => setH(window.innerHeight);
    window.addEventListener('keydown', k);
    window.addEventListener('resize', r);
    return () => { window.removeEventListener('keydown', k); window.removeEventListener('resize', r); };
  }, [onClose]);
  return createPortal(
    <div className="fixed inset-0 z-50 bg-bg flex flex-col" role="dialog" aria-modal="true">
      <div className="h-14 shrink-0 px-5 flex items-center gap-3 border-b border-line bg-surface">
        <div className="font-semibold flex-1 min-w-0 truncate">{title}</div>
        <button type="button" className="h-8 px-3 rounded-lg border border-line text-[12.5px] inline-flex items-center gap-1.5 hover:bg-surface2" onClick={onClose}>
          <Minimize2 size={14} />Back <span className="text-faint">(Esc)</span>
        </button>
      </div>
      <div className="flex-1 min-h-0 overflow-auto p-5">{children(Math.max(240, h - 56 - 40 - 70))}</div>
    </div>,
    document.body,
  );
}

export function Panel({ id, title, label: labelProp, actions, children, className = '', bodyClassName = '', height = 160, resizable = true }: {
  id: string; title: ReactNode; /** Spoken name when the title isn't plain text. */ label?: string; actions?: ReactNode; children: Body; className?: string; bodyClassName?: string; height?: number; resizable?: boolean;
}) {
  const { collapsed, toggle } = usePanelState(id);
  const [max, setMax] = useState(false);
  const size = usePanelSize(id);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const fn = typeof children === 'function';
  // Charts get the chosen height; lists and tables scroll inside it.
  const render = (maximized: boolean, h: number) => (fn ? (children as (o: { maximized: boolean; height: number }) => ReactNode)({ maximized, height: h }) : children);
  const label = labelProp ?? (typeof title === 'string' ? title : id);
  const h = size.size.h;
  return (
    <section ref={size.ref} style={size.style} className={`relative bg-surface border border-line rounded-xl shadow-card min-w-0 ${collapsed ? 'self-start' : ''} ${className}`}>
      <header className={`flex items-center gap-2 px-4 ${collapsed ? 'py-2.5' : 'pt-3 pb-1'}`}>
        <div className="flex-1 min-w-0 font-semibold text-[13px] truncate">{title}</div>
        {!collapsed && actions}
        <PanelButtons collapsed={collapsed} onToggle={toggle} onMaximize={() => setMax(true)} title={label} />
      </header>
      {!collapsed && (
        <div ref={bodyRef} className={`px-4 pb-4 ${!fn && h ? 'overflow-auto' : ''} ${bodyClassName}`} style={!fn && h ? { height: h } : undefined}>
          {render(false, fn && h ? Math.max(60, h - 16) : height)}
        </div>
      )}
      {!collapsed && resizable && <ResizeHandle title={label} panel={size} bodyRef={bodyRef} defaultH={height + 16} />}
      {max && <Maximized title={title} onClose={() => setMax(false)}>{(mh) => render(true, mh)}</Maximized>}
    </section>
  );
}
