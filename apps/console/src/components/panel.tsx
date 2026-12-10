// Panel: a box you can collapse (remembered per box in this browser) or maximize to the whole screen (Esc to return).
// Used for charts and big boxes across the Console, so you can build your own focused view (e.g. only CPU, full screen).
import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, Maximize2, Minimize2 } from 'lucide-react';

type Body = ReactNode | ((o: { maximized: boolean; height: number }) => ReactNode);

function usePanelState(id: string) {
  const key = `hc-panel:${id}`;
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(key) === 'collapsed');
  const toggle = () => setCollapsed((c) => { const n = !c; if (n) localStorage.setItem(key, 'collapsed'); else localStorage.removeItem(key); return n; });
  return { collapsed, toggle };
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

export function Panel({ id, title, actions, children, className = '', bodyClassName = '', height = 160 }: {
  id: string; title: ReactNode; actions?: ReactNode; children: Body; className?: string; bodyClassName?: string; height?: number;
}) {
  const { collapsed, toggle } = usePanelState(id);
  const [max, setMax] = useState(false);
  const render = (maximized: boolean, h: number) => (typeof children === 'function' ? children({ maximized, height: h }) : children);
  const label = typeof title === 'string' ? title : id;
  return (
    <section className={`bg-surface border border-line rounded-xl shadow-card min-w-0 ${className}`}>
      <header className={`flex items-center gap-2 px-4 ${collapsed ? 'py-2.5' : 'pt-3 pb-1'}`}>
        <div className="flex-1 min-w-0 font-semibold text-[13px] truncate">{title}</div>
        {!collapsed && actions}
        <PanelButtons collapsed={collapsed} onToggle={toggle} onMaximize={() => setMax(true)} title={label} />
      </header>
      {!collapsed && <div className={`px-4 pb-4 ${bodyClassName}`}>{render(false, height)}</div>}
      {max && <Maximized title={title} onClose={() => setMax(false)}>{(h) => render(true, h)}</Maximized>}
    </section>
  );
}
