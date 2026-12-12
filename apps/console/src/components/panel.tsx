// Panel: a box you can collapse, maximize to the whole screen (Esc to return), or resize by dragging its corner
// (wider = more grid columns, taller = more room for the chart or table), like the widgets on AWS Console Home.
// Inside a PanelGrid boxes also work like AWS Console Home: heights snap to small rows so shorter boxes stack next
// to a tall one (no holes), the box being resized or moved gets a blue outline, and the ⠿ grip drags a box to
// another place. Everything is remembered per box in this browser; "Reset to default layout" puts a page back.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, GripVertical, Maximize2, Minimize2 } from 'lucide-react';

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
  for (const k of Object.keys(localStorage)) {
    if (k.startsWith(`hc-panel:${prefix}`) || k.startsWith(`hc-panel-size:${prefix}`) || k.startsWith(`hc-panel-order:${prefix}`)) localStorage.removeItem(k);
  }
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

// ------------------------------------------------------------ motion
// Every box is two layers: the outer element holds its place in the grid (it never animates, so it always tells the
// true layout), the inner card ([data-panel-card]) is what you see. When a resize, move, collapse or reset changes the
// layout, each card glides from where it is on screen to its new place and size (FLIP). A change in the middle of a
// glide starts the next one from the current on-screen position, so a drag feels like the box follows the hand.
const DUR = 340;
const EASE = 'cubic-bezier(.25,1,.5,1)'; // ease-out quart: fast start, soft landing
const easeOut = (p: number) => 1 - (1 - p) ** 4; // the same curve in JS, to know where a card is mid-glide
interface Rect { x: number; y: number; w: number; h: number }
const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
const rectIn = (el: Element, o: DOMRect): Rect => { const r = el.getBoundingClientRect(); return { x: r.left - o.left, y: r.top - o.top, w: r.width, h: r.height }; };
const same = (a: Rect, b: Rect) => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.w - b.w) < 0.5 && Math.abs(a.h - b.h) < 0.5;
const boxesIn = (c: HTMLElement) => Array.from(c.children).filter((e): e is HTMLElement => e instanceof HTMLElement && !!e.dataset.panelId);
const cardOf = (box: HTMLElement) => box.querySelector<HTMLElement>(':scope > [data-panel-card]');

/** Classes of the inner card (the visible box). */
export const cardCls = 'relative h-full bg-surface border rounded-xl shadow-card transition-shadow';

function useGlide(container: React.RefObject<HTMLElement | null>) {
  const st = useRef({ raf: 0, until: 0, last: new Map<HTMLElement, Rect>(), runs: new Map<HTMLElement, { from: Rect; to: Rect; t0: number; anim: Animation }>() });
  /** Call right before something changes the layout; watches it for `ms` and animates whatever moved. */
  return useCallback((ms = 450) => {
    const c = container.current;
    if (!c || reducedMotion()) return;
    const s = st.current;
    if (!s.raf) { const o = c.getBoundingClientRect(); s.last = new Map(boxesIn(c).map((b) => [b, rectIn(b, o)])); }
    s.until = Math.max(s.until, performance.now() + ms);
    if (s.raf) return;
    const tick = (now: number) => {
      // A frame that comes very late (the tab was hidden) would replay an old change: stop quietly instead.
      if (now > s.until + 250) { s.raf = 0; return; }
      const o = c.getBoundingClientRect();
      for (const box of boxesIn(c)) {
        const to = rectIn(box, o), prev = s.last.get(box);
        s.last.set(box, to);
        if (!prev || same(prev, to)) continue;
        const card = cardOf(box);
        if (!card) continue;
        // Where the card is on screen right now: mid-glide, or (still) its previous place.
        const run = s.runs.get(box);
        let from = prev;
        if (run && run.anim.playState === 'running') {
          const p = easeOut(Math.min(1, (now - run.t0) / DUR));
          from = { x: run.from.x + (run.to.x - run.from.x) * p, y: run.from.y + (run.to.y - run.from.y) * p, w: run.from.w + (run.to.w - run.from.w) * p, h: run.from.h + (run.to.h - run.from.h) * p };
        }
        run?.anim.cancel();
        card.style.overflow = 'hidden'; // content must not spill while the card is smaller than it
        const anim = card.animate([
          { transform: `translate(${from.x - to.x}px, ${from.y - to.y}px)`, width: `${from.w}px`, height: `${from.h}px` },
          { transform: 'translate(0px, 0px)', width: `${to.w}px`, height: `${to.h}px` },
        ], { duration: DUR, easing: EASE });
        anim.onfinish = () => { if (s.runs.get(box)?.anim === anim) { card.style.overflow = ''; s.runs.delete(box); } };
        s.runs.set(box, { from, to, t0: now, anim });
      }
      s.raf = now < s.until ? requestAnimationFrame(tick) : 0;
    };
    s.raf = requestAnimationFrame(tick);
  }, [container]);
}

// ------------------------------------------------------------ PanelGrid: rows, dense packing, order
const ROW = 8; // px: heights snap to this (plus the gap)

interface GridCtx { gap: number; orderOf: (id: string) => number; register: (id: string) => () => void; move: (id: string, target: string) => void; step: (id: string, d: -1 | 1) => void; glide: (ms?: number) => void }
const GridContext = createContext<GridCtx | null>(null);

/**
 * The grid for a page's boxes. Every child must be a Panel (or use usePanelSize): the grid's rows are only 8 px tall
 * and each box spans as many as its content needs. `id` should start with the page's ResetLayout prefix.
 */
export function PanelGrid({ id, min, fit = false, gap = 12, className = '', children }: {
  id: string; /** Narrowest column, px. */ min: number; /** Stretch boxes into empty columns (auto-fit) instead of keeping column width. */ fit?: boolean; gap?: number; className?: string; children: ReactNode;
}) {
  const key = `hc-panel-order:${id}`;
  const read = (): string[] => { try { const v = JSON.parse(localStorage.getItem(key) ?? '[]'); return Array.isArray(v) ? v as string[] : []; } catch { return []; } };
  const [saved, setSaved] = useState<string[]>(read);
  const [present, setPresent] = useState<string[]>([]);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const glide = useGlide(boxRef);
  useEffect(() => {
    const on = (e: Event) => { if (id.startsWith((e as CustomEvent<string>).detail)) { glide(700); setSaved([]); } };
    window.addEventListener(RESET, on);
    return () => window.removeEventListener(RESET, on);
  }, [id, glide]);
  const order = useMemo(() => [...saved.filter((x) => present.includes(x)), ...present.filter((x) => !saved.includes(x))], [saved, present]);
  const orderRef = useRef(order);
  orderRef.current = order;
  const persist = useCallback((next: string[]) => { setSaved(next); localStorage.setItem(key, JSON.stringify(next)); }, [key]);
  // Stable on purpose: a box registers once, so its place in the default (DOM) order never shifts.
  const register = useCallback((x: string) => {
    setPresent((p) => (p.includes(x) ? p : [...p, x]));
    return () => setPresent((p) => p.filter((y) => y !== x));
  }, []);
  const ctx = useMemo<GridCtx>(() => ({
    gap,
    orderOf: (x) => order.indexOf(x),
    register,
    glide,
    move: (x, target) => {
      const cur = orderRef.current, to = cur.indexOf(target);
      if (to < 0 || x === target) return;
      const next = cur.filter((y) => y !== x);
      next.splice(to, 0, x);
      glide();
      persist(next);
    },
    step: (x, d) => {
      const cur = [...orderRef.current], i = cur.indexOf(x), j = i + d;
      if (i < 0 || j < 0 || j >= cur.length) return;
      [cur[i], cur[j]] = [cur[j]!, cur[i]!];
      glide();
      persist(cur);
    },
  }), [gap, order, persist, register, glide]);
  return (
    <GridContext.Provider value={ctx}>
      <div ref={boxRef} data-panel-grid={id} className={`grid ${className}`}
        style={{ gridTemplateColumns: `repeat(${fit ? 'auto-fit' : 'auto-fill'}, minmax(min(100%, ${min}px), 1fr))`, gridAutoRows: ROW, gridAutoFlow: 'row dense', gap }}>
        {children}
      </div>
    </GridContext.Provider>
  );
}

/** Size of one box (columns it spans, body height), saved per box; inside a PanelGrid also its rows and place. */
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

  // In a PanelGrid: register for ordering, and span as many 8 px rows as the content (measureRef) needs.
  const grid = useContext(GridContext);
  const register = grid?.register;
  useEffect(() => register?.(id), [register, id]);
  const measureRef = useRef<HTMLDivElement | null>(null);
  const [rows, setRows] = useState(0);
  const gap = grid ? grid.gap : null;
  useEffect(() => {
    const el = measureRef.current;
    if (gap === null || !el) return;
    const fit = () => setRows(Math.max(1, Math.ceil((el.offsetHeight + 2 + gap) / (ROW + gap)))); // +2 = borders
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    fit();
    return () => ro.disconnect();
  }, [gap]);
  const [active, setActive] = useState(false);

  const style: CSSProperties = {};
  if (span && span > 1) style.gridColumn = `span ${span} / span ${span}`;
  if (grid) { if (rows) style.gridRow = `span ${rows} / span ${rows}`; style.order = grid.orderOf(id); }
  if (active) style.zIndex = 10;
  const glide = grid?.glide ?? noop;
  return { id, ref, measureRef, size, save, style, cols, span: span ?? 1, grid, active, setActive, glide };
}
const noop = () => {};

/** The outline a box's card gets while it is being resized or moved. */
export const activeCls = 'ring-2 ring-accent';

/** The ⠿ grip of a box in a PanelGrid: drag it onto another box to swap places (or arrow keys). Nothing outside a grid. */
export function MoveHandle({ title, panel }: { title: string; panel: ReturnType<typeof usePanelSize> }) {
  const { grid, id, ref, setActive } = panel;
  if (!grid) return null;
  const onDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const box = ref.current, parent = box?.parentElement;
    if (!box || !parent) return;
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'grabbing';
    setActive(true);
    let last: string | null = null;
    const move = (ev: PointerEvent) => {
      const over = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest<HTMLElement>('[data-panel-id]');
      const other = over && over.parentElement === parent ? over.dataset.panelId ?? null : null;
      if (!other || other === id) { last = null; return; }
      if (other === last) return; // boxes of different sizes: don't swap back and forth under a still pointer
      last = other;
      grid.move(id, other);
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      setActive(false);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); grid.step(id, -1); }
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); grid.step(id, 1); }
  };
  return (
    <button type="button" aria-label={`Move ${title}`} title="Drag to move · arrow keys" onPointerDown={onDown} onKeyDown={onKey}
      className="-ml-2 size-6 shrink-0 rounded-md grid place-items-center text-faint hover:text-fg hover:bg-surface2 cursor-grab active:cursor-grabbing touch-none">
      <GripVertical size={14} />
    </button>
  );
}

/** The smallest height `el` can have without hiding content (its min-content height), measured in place. */
export function contentMinHeight(el: HTMLElement | null): number {
  if (!el) return 0;
  const { height, minHeight, overflow } = el.style;
  el.style.minHeight = '0';
  el.style.overflow = 'visible';
  el.style.height = 'min-content';
  const h = el.offsetHeight;
  el.style.height = height; el.style.minHeight = minHeight; el.style.overflow = overflow;
  return h;
}

/** The corner grip: drag (or arrow keys) to resize, double-click to go back to the default size. */
export function ResizeHandle({ title, panel, bodyRef, defaultH, minH }: {
  title: string; panel: ReturnType<typeof usePanelSize>; bodyRef: React.RefObject<HTMLDivElement | null>; defaultH: number;
  /** Smallest body height that still shows the content; measured when a resize starts. */ minH?: () => number;
}) {
  const { ref, size, save, cols, span, setActive, glide } = panel;
  const curH = () => size.h ?? bodyRef.current?.clientHeight ?? defaultH;
  const floor = () => Math.max(MIN_H, Math.ceil(minH?.() ?? 0));
  const onDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const box = ref.current;
    if (!box) return;
    const g = gridOf(box);
    const { width: startW, height: startBoxH } = box.getBoundingClientRect();
    const lo = floor();
    const startH = Math.max(lo, curH());
    const x0 = e.clientX, y0 = e.clientY;
    const colW = g.cols > 1 ? (g.width - g.gap * (g.cols - 1)) / g.cols : 0;
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    document.body.style.userSelect = 'none';
    setActive(true);
    // A translucent outline follows the pointer exactly; the box itself glides to the nearest column/row size.
    const ghost = document.createElement('div');
    ghost.className = 'hc-ghost';
    const room = (box.parentElement?.getBoundingClientRect().right ?? 0) - box.getBoundingClientRect().left;
    const minW = g.cols > 1 ? colW : startW, maxW = g.cols > 1 ? Math.max(startW, room) : startW;
    const place = (dx: number, dy: number) => {
      ghost.style.width = `${Math.min(maxW, Math.max(minW, startW + dx))}px`;
      ghost.style.height = `${Math.max(startBoxH - (startH - lo), startBoxH + dy)}px`;
    };
    place(0, 0);
    box.appendChild(ghost);
    let last: Size = { ...size };
    const move = (ev: PointerEvent) => {
      place(ev.clientX - x0, ev.clientY - y0);
      const next: Size = { h: Math.max(lo, clampH(startH + ev.clientY - y0)) };
      if (g.cols > 1) next.span = Math.min(g.cols, Math.max(1, Math.round((startW + ev.clientX - x0 + g.gap) / (colW + g.gap))));
      if (next.span !== last.span || next.h !== last.h) { last = next; glide(); save(next); }
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      document.body.style.userSelect = '';
      setActive(false);
      if (reducedMotion()) ghost.remove();
      else ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180, easing: 'ease-out' }).onfinish = () => ghost.remove();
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
    glide();
    if (k === 'ArrowUp' || k === 'ArrowDown') save({ ...size, h: Math.max(floor(), clampH(curH() + (k === 'ArrowDown' ? step : -step))) });
    else save({ ...size, span: Math.min(cols, Math.max(1, span + (k === 'ArrowRight' ? 1 : -1))) });
  };
  return (
    <button
      type="button"
      aria-label={`Resize ${title}`}
      title={`Drag to resize${cols > 1 ? ' (width snaps to columns)' : ''} · arrow keys · double-click for the default size`}
      onPointerDown={onDown}
      onKeyDown={onKey}
      onDoubleClick={() => { glide(); save({}); }}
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

/**
 * The maximized view of one panel: a large centered window (up to 1200 × 820, at most 94 % of the screen) over a dimmed
 * page, like an expanded widget on AWS Console Home. Esc, the Back button or a click outside closes it.
 * `children` gets the height left for a chart; the area is a flex column, so a body with `flex-1` fills it.
 */
export function Maximized({ title, onClose, children }: { title: ReactNode; onClose: () => void; children: (height: number) => ReactNode }) {
  const box = () => ({ h: Math.min(820, Math.round(window.innerHeight * 0.9)) });
  const [{ h }, setBox] = useState(box);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    const r = () => setBox(box());
    window.addEventListener('keydown', k);
    window.addEventListener('resize', r);
    return () => { window.removeEventListener('keydown', k); window.removeEventListener('resize', r); };
  }, [onClose]);
  return createPortal(
    <div className="hc-fade fixed inset-0 z-50 grid place-items-center p-[3vw] bg-[rgba(8,12,20,.55)]" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : 'Maximized box'}
        className="hc-pop w-[min(1200px,94vw)] bg-surface border border-line rounded-xl shadow-[var(--shadow)] flex flex-col overflow-hidden" style={{ height: h }}>
        <div className="h-14 shrink-0 px-5 flex items-center gap-3 border-b border-line">
          <div className="font-semibold flex-1 min-w-0 truncate">{title}</div>
          <button type="button" className="h-8 px-3 rounded-lg border border-line text-[12.5px] inline-flex items-center gap-1.5 hover:bg-surface2" onClick={onClose}>
            <Minimize2 size={14} />Back <span className="text-faint">(Esc)</span>
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-auto p-5 flex flex-col">{children(Math.max(200, h - 56 - 40 - 64))}</div>
      </div>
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
    <section ref={size.ref} data-panel-id={id} style={size.style} className={`relative min-w-0 ${collapsed && !size.grid ? 'self-start' : ''}`}>
      <div data-panel-card className={`${cardCls} border-line ${size.active ? activeCls : ''} ${className}`}>
        <div ref={size.measureRef} className="flow-root">
          <header className={`flex items-center gap-2 px-4 ${collapsed ? 'py-2.5' : 'pt-3 pb-1'}`}>
            <MoveHandle title={label} panel={size} />
            <div className="flex-1 min-w-0 font-semibold text-[13px] truncate">{title}</div>
            {!collapsed && actions}
            <PanelButtons collapsed={collapsed} onToggle={() => { size.glide(); toggle(); }} onMaximize={() => setMax(true)} title={label} />
          </header>
          {!collapsed && (
            <div ref={bodyRef} className={`px-4 pb-4 ${!fn && h ? 'overflow-auto' : ''} ${bodyClassName}`} style={!fn && h ? { height: h } : undefined}>
              {render(false, fn && h ? Math.max(60, h - 16) : height)}
            </div>
          )}
        </div>
        {!collapsed && resizable && <ResizeHandle title={label} panel={size} bodyRef={bodyRef} defaultH={height + 16} minH={fn ? undefined : () => Math.min(200, contentMinHeight(bodyRef.current))} />}
      </div>
      {max && <Maximized title={title} onClose={() => setMax(false)}>{(mh) => render(true, mh)}</Maximized>}
    </section>
  );
}
