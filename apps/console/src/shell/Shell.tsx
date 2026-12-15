// App shell: sidebar (228/56 px), top bar (3 breakpoints), mobile drawer + bottom tabs, command palette.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Bell, ChevronsLeft, ChevronsRight, Cloud, Cpu, Home, List, Menu, Moon, Search, Server, Sun, X, LogOut, Settings as Cog } from 'lucide-react';
import { NAV, ALL_ITEMS } from '../nav.ts';
import { useLive, useRam } from '../data.tsx';
import { gb, meterTone } from '../format.ts';
import { Bar, Learn, Segmented } from '../components/ui.tsx';
import { HelpChat } from '../components/HelpChat.tsx';
import { usePoll } from '../poll.ts';
import { api } from '../api.ts';
import type { AlarmView } from '@homecloud/shared';

export type Region = 'home-1' | 'ap-south-1' | 'all';

export function useWidth(): number {
  const [w, setW] = useState(window.innerWidth);
  useEffect(() => {
    const on = () => setW(window.innerWidth);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return w;
}

interface ShellProps {
  view: string;
  go: (key: string) => void;
  region: Region;
  setRegion: (r: Region) => void;
  theme: 'dark' | 'light';
  setTheme: (t: 'dark' | 'light') => void;
  username: string;
  onSignOut: () => void;
  banners: ReactNode;
  children: ReactNode;
}

export function Shell(p: ShellProps) {
  const width = useWidth();
  const mobile = width < 780;
  const wide = width >= 1200;
  const xl = width >= 1440;
  const [collapsed, setCollapsed] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState(false);
  const title = ALL_ITEMS.find((i) => i.key === p.view)?.label ?? '';

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((o) => !o); }
      if (e.key === 'Escape') { setPalette(false); setDrawer(false); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const go = (k: string) => { p.go(k); setDrawer(false); setPalette(false); };

  return (
    <div className="h-full flex">
      {!mobile && <Sidebar view={p.view} go={go} collapsed={collapsed} setCollapsed={setCollapsed} />}
      {mobile && drawer && (
        <div className="fixed inset-0 z-40" style={{ background: 'var(--scrim)' }} onClick={() => setDrawer(false)}>
          <div className="hc-in h-full w-[260px]" onClick={(e) => e.stopPropagation()}>
            <Sidebar view={p.view} go={go} collapsed={false} setCollapsed={() => setDrawer(false)} drawer />
          </div>
        </div>
      )}
      <div className="flex-1 min-w-0 flex flex-col">
        <TopBar {...p} mobile={mobile} wide={wide} xl={xl} title={title} openDrawer={() => setDrawer(true)} openPalette={() => setPalette(true)} />
        {p.banners}
        {/* The bottom padding lets the last row scroll clear of the floating "Ask HomeCloud" button (and the phone tabs). */}
        <main className={`hc-glow flex-1 overflow-auto ${mobile ? `px-3.5 pt-4 ${p.view === 'assistant' ? 'pb-24' : 'pb-36'}` : `px-6 pt-6 ${p.view === 'assistant' ? 'pb-6' : 'pb-20'}`}`}>
          <div key={p.view} className="hc-in max-w-[1280px] mx-auto flex flex-col gap-4">{p.children}</div>
        </main>
      </div>
      {mobile && <MobileTabs view={p.view} go={go} />}
      {p.view !== 'assistant' && <HelpChat view={p.view} go={go} mobile={mobile} />}
      {palette && <CommandPalette close={() => setPalette(false)} go={go} setTheme={p.setTheme} theme={p.theme} />}
    </div>
  );
}

function Sidebar({ view, go, collapsed, setCollapsed, drawer }: { view: string; go: (k: string) => void; collapsed: boolean; setCollapsed: (c: boolean) => void; drawer?: boolean }) {
  const { snapshot } = useLive();
  return (
    <aside className={`h-full shrink-0 bg-surface border-r border-line flex flex-col transition-[width] duration-200 ${collapsed ? 'w-14' : drawer ? 'w-[260px]' : 'w-[228px]'}`}>
      <div className="h-[56px] flex items-center gap-2.5 px-3.5 border-b border-line">
        <div className="size-[28px] rounded-lg grid place-items-center text-[13px] font-semibold text-white shadow-card shrink-0" style={{ background: 'linear-gradient(135deg, #5b7cfa, #22c3ee)' }}>hc</div>
        {!collapsed && <div className="leading-tight"><div className="text-[13.5px] font-semibold">HomeCloud</div><div className="text-[11px] text-faint">Console</div></div>}
        {drawer && <button className="ml-auto text-muted" aria-label="Close menu" onClick={() => setCollapsed(false)}><X size={18} /></button>}
      </div>
      <nav className="flex-1 overflow-y-auto py-2 px-2 flex flex-col gap-3">
        {NAV.map((g, gi) => (
          <div key={gi} className="flex flex-col gap-px">
            {g.label && !collapsed && <div className="text-[10.5px] font-medium uppercase tracking-[.08em] text-faint px-2.5 pb-1">{g.label}</div>}
            {g.items.map((it) => {
              const active = it.key === view;
              const Icon = it.icon;
              return (
                <button
                  key={it.key}
                  title={collapsed ? it.label : undefined}
                  onClick={() => go(it.key)}
                  className={`relative h-8 px-2.5 rounded-lg flex items-center gap-2.5 text-left transition-colors ${active ? 'bg-accent-bg text-fg font-medium' : 'text-muted hover:bg-surface2 hover:text-fg'}`}
                >
                  {active && <span className="absolute left-0 top-1.5 bottom-1.5 w-[3px] rounded-full bg-accent" />}
                  <Icon size={16} strokeWidth={1.75} className={`shrink-0 ${active ? 'text-accent' : ''}`} />
                  {!collapsed && <span className="truncate">{it.label}</span>}
                </button>
              );
            })}
          </div>
        ))}
      </nav>
      <div className="border-t border-line px-3 h-11 flex items-center gap-2">
        {!collapsed && <span className="font-mono text-[11px] text-faint truncate">{snapshot?.host.name ?? 'homecloud'} · v1.0</span>}
        {!drawer && (
          <button className="ml-auto text-faint hover:text-fg" aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} onClick={() => setCollapsed(!collapsed)}>
            {collapsed ? <ChevronsRight size={16} /> : <ChevronsLeft size={16} />}
          </button>
        )}
      </div>
    </aside>
  );
}

function TopBar(p: ShellProps & { mobile: boolean; wide: boolean; xl: boolean; title: string; openDrawer: () => void; openPalette: () => void }) {
  const ram = useRam();
  const { snapshot } = useLive();
  const [menu, setMenu] = useState<'user' | 'bell' | null>(null);
  const [firing, setFiring] = useState<AlarmView[]>([]);
  usePoll(async (alive) => { const a = await api<AlarmView[]>('/v1/alarms').catch(() => null); if (alive() && a) setFiring(a.filter((x) => x.enabled && x.state === 'ALARM')); }, 30_000, []);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setMenu(null); };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [menu]);
  const tone = ram ? meterTone(ram.ratio) : 'green';
  const cpu = snapshot ? Math.round(snapshot.cpu.total) : null;
  const disk = snapshot ? Math.round(((snapshot.disk.totalBytes - snapshot.disk.freeBytes) / snapshot.disk.totalBytes) * 100) : null;

  return (
    <header ref={ref} className="h-[56px] shrink-0 bg-surface/90 backdrop-blur border-b border-line flex items-center gap-2 px-3 relative z-20">
      {p.mobile && <button aria-label="Menu" onClick={p.openDrawer} className="size-8 grid place-items-center text-muted"><Menu size={18} /></button>}
      {p.mobile ? (
        <div className="font-semibold">{p.title}</div>
      ) : (
        <Segmented
          mono
          value={p.region}
          onChange={p.setRegion}
          options={[
            { value: 'home-1', label: 'home-1', dot: 'var(--green)' },
            { value: 'ap-south-1', label: 'ap-south-1', dot: 'var(--orange)' },
            { value: 'all', label: 'All', dot: 'var(--muted)' },
          ]}
        />
      )}
      <div className="flex-1 min-w-0 flex">
        {!p.mobile && (p.wide ? (
          <button onClick={p.openPalette} className="h-8 w-full max-w-[320px] min-w-[150px] rounded-lg bg-surface2 border border-line px-2.5 flex items-center gap-2 text-faint text-left hover:border-line2">
            <Search size={14} className="shrink-0" />
            <span className="flex-1 truncate">Search or jump to… try “hardware” or “audit”</span>
            <kbd className="shrink-0 font-mono text-[10.5px] border border-line rounded px-1">Ctrl K</kbd>
          </button>
        ) : (
          <button aria-label="Search (Ctrl K)" onClick={p.openPalette} className="size-8 rounded-lg bg-surface2 border border-line grid place-items-center text-faint hover:border-line2"><Search size={14} /></button>
        ))}
      </div>
      {/* shrink-0 + nowrap: the meter must never wrap or get squeezed by the search box (bug fix 2026-12-09) */}
      <div className="shrink-0 whitespace-nowrap flex items-center gap-2.5 border border-line bg-surface2 rounded-lg h-8 px-3" title="RAM used inside WSL2 (HomeCloud + workloads)">
        <span className="text-[11px] font-medium text-faint">RAM</span>
        {p.wide && <div className="w-[56px] shrink-0"><Bar ratio={ram?.ratio ?? 0} tone={tone} /></div>}
        {/* fixed widths (monospace ch): the meter must not grow or shrink as numbers change (owner, 2026-12-12) */}
        <span className="font-mono text-[12px] font-medium inline-block min-w-[12ch] text-right" style={{ color: `var(--${tone})` }}>{ram ? `${gb(ram.used)} / ${gb(ram.total)} GB` : '—'}</span>
        {p.xl && <>
          <span className="w-px h-4 bg-line2" />
          <span className="text-[11px] font-medium text-faint">CPU</span><span className="font-mono text-[12px] font-medium inline-block w-[4ch] text-right">{cpu ?? '—'}%</span>
          <span className="w-px h-4 bg-line2" />
          <span className="text-[11px] font-medium text-faint">Disk</span><span className="font-mono text-[12px] font-medium inline-block w-[4ch] text-right">{disk ?? '—'}%</span>
        </>}
        {!p.mobile && <Learn tip="meter" />}
      </div>
      {p.xl && (
        <span className="shrink-0 flex items-center gap-1.5 text-[12px] text-muted" title={snapshot?.network.tailscaleIp ? `Tailscale ${snapshot.network.tailscaleIp}` : 'Tailscale'}>
          <span className="size-[7px] rounded-full bg-green" style={{ boxShadow: '0 0 0 3px var(--green-bg)' }} />Tailscale
        </span>
      )}
      <button aria-label={firing.length ? `${firing.length} alarm(s) firing` : 'Alarms'} onClick={() => setMenu(menu === 'bell' ? null : 'bell')} className="relative shrink-0 size-8 rounded-lg border border-line grid place-items-center text-muted hover:bg-surface2 hover:text-fg">
        <Bell size={15} />
        {firing.length > 0 && <span className="absolute -top-1.5 -right-1.5 min-w-[18px] h-[18px] px-1 rounded-full bg-red text-white text-[10.5px] font-bold grid place-items-center" style={{ background: 'var(--red)' }}>{firing.length}</span>}
      </button>
      {!p.mobile && (
        <button aria-label="Switch theme" onClick={() => p.setTheme(p.theme === 'dark' ? 'light' : 'dark')} className="shrink-0 size-8 rounded-lg border border-line grid place-items-center text-muted hover:bg-surface2 hover:text-fg">
          {p.theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
        </button>
      )}
      <button aria-label="Account" onClick={() => setMenu(menu === 'user' ? null : 'user')} className="shrink-0 size-8 rounded-full text-[12px] font-semibold text-white shadow-card" style={{ background: 'linear-gradient(135deg, #7c5cff, #5b7cfa)' }}>
        {p.username.slice(0, 2).toUpperCase()}
      </button>

      {menu === 'bell' && (
        <div className="hc-in absolute z-40 top-14 right-3 w-[360px] max-w-[calc(100vw-24px)] bg-surface border border-line2 rounded-lg shadow-[var(--shadow)]">
          <div className="px-3.5 py-2.5 border-b border-line font-semibold">Alarms · {firing.length} firing</div>
          {firing.length === 0
            ? <div className="px-3.5 py-4 text-muted text-[12.5px]">All quiet. Alarms that fire also push to your phone.</div>
            : firing.map((a) => (
              <button key={a.id} onClick={() => { p.go('alarms'); setMenu(null); }} className="w-full text-left px-3.5 py-2.5 border-b border-line hover:bg-surface2">
                <div className="text-[12.5px] font-medium text-red">{a.name}</div>
                <div className="text-[11.5px] text-faint">{a.targetName ?? 'laptop'} · value {a.lastValue ?? '—'} {a.comparison} {a.threshold}</div>
              </button>
            ))}
          <button onClick={() => { p.go('alarms'); setMenu(null); }} className="w-full text-left px-3.5 py-2.5 text-[12.5px] text-accent hover:bg-surface2">Open alarms →</button>
        </div>
      )}
      {menu === 'user' && (
        <div className="hc-in absolute z-40 top-14 right-3 w-[240px] bg-surface border border-line2 rounded-lg shadow-[var(--shadow)] py-1.5">
          <div className="px-3.5 py-2 border-b border-line mb-1">
            <div className="font-semibold">{p.username}</div>
            <div className="text-[11.5px] text-faint">2FA on · signed in over Tailscale</div>
          </div>
          <MenuItem icon={p.theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />} onClick={() => { p.setTheme(p.theme === 'dark' ? 'light' : 'dark'); setMenu(null); }}>
            Switch to {p.theme === 'dark' ? 'light' : 'dark'} mode
          </MenuItem>
          <MenuItem icon={<Cog size={14} />} onClick={() => { p.go('settings'); setMenu(null); }}>Settings</MenuItem>
          <div className="h-px bg-line my-1" />
          <MenuItem icon={<LogOut size={14} />} onClick={p.onSignOut}>Sign out</MenuItem>
        </div>
      )}
    </header>
  );
}

function MenuItem({ icon, children, onClick }: { icon: ReactNode; children: ReactNode; onClick: () => void }) {
  return <button onClick={onClick} className="w-full flex items-center gap-2.5 px-3.5 h-8 text-left hover:bg-surface2">{icon}{children}</button>;
}

function MobileTabs({ view, go }: { view: string; go: (k: string) => void }) {
  const tabs = [
    { key: 'overview', label: 'Overview', icon: Home },
    { key: 'audit', label: 'Audit', icon: List },
    { key: 'hardware', label: 'Hardware', icon: Cpu },
    { key: 'aws', label: 'AWS', icon: Cloud },
    { key: 'instances', label: 'Instances', icon: Server },
  ];
  return (
    <nav className="fixed bottom-0 inset-x-0 z-30 bg-surface border-t border-line flex" style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}>
      {tabs.map((t) => {
        const Icon = t.icon;
        const active = view === t.key;
        return (
          <button key={t.key} onClick={() => go(t.key)} className={`flex-1 min-h-12 flex flex-col items-center justify-center gap-0.5 text-[10.5px] font-medium ${active ? 'text-accent' : 'text-muted'}`}>
            <Icon size={20} />{t.label}
          </button>
        );
      })}
    </nav>
  );
}

function CommandPalette({ close, go, setTheme, theme }: { close: () => void; go: (k: string) => void; setTheme: (t: 'dark' | 'light') => void; theme: 'dark' | 'light' }) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const items = useMemo(() => {
    const all = [
      ...ALL_ITEMS.map((i) => ({ label: `Go to ${i.label}`, hint: 'page', run: () => go(i.key) })),
      { label: `Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`, hint: 'action', run: () => { setTheme(theme === 'dark' ? 'light' : 'dark'); close(); } },
    ];
    const s = q.trim().toLowerCase();
    return s ? all.filter((i) => i.label.toLowerCase().includes(s)) : all;
  }, [q, go, close, setTheme, theme]);
  useEffect(() => setSel(0), [q]);

  return (
    <div className="fixed inset-0 z-50 flex justify-center pt-[14vh] px-4" style={{ background: 'var(--scrim)' }} onMouseDown={close}>
      <div role="dialog" aria-label="Command palette" className="hc-in w-full max-w-[600px] h-fit bg-surface border border-line2 rounded-[10px] shadow-[var(--shadow)] overflow-hidden" onMouseDown={(e) => e.stopPropagation()}>
        <div className="h-12 flex items-center gap-2.5 px-3.5 border-b border-line">
          <Search size={16} className="text-faint" />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(items.length - 1, s + 1)); }
              if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
              if (e.key === 'Enter') items[sel]?.run();
            }}
            placeholder="Type a page or an action…"
            className="flex-1 bg-transparent outline-none text-[14px]"
          />
          <kbd className="font-mono text-[10.5px] text-faint border border-line rounded px-1">Esc</kbd>
        </div>
        <div className="max-h-[50vh] overflow-y-auto py-1.5">
          {items.length === 0 && <div className="px-4 py-3 text-muted">Nothing matches “{q}”. Try a page name like “hardware”.</div>}
          {items.map((it, i) => (
            <button key={it.label} onMouseEnter={() => setSel(i)} onClick={it.run} className={`w-full flex items-center justify-between px-4 h-9 text-left ${i === sel ? 'bg-surface2' : ''}`}>
              <span>{it.label}</span>
              <span className="font-mono text-[11px] text-faint">{it.hint}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
