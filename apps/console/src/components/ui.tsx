// Primitives from the Batch 1 design (design/console-batch1/README.md > Global components).
import { useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Check, Copy, Info, AlertTriangle, AlertCircle, Loader2 } from 'lucide-react';
import { meterTone } from '../format.ts';
import { useApp } from './overlays.tsx';
import { useCopied } from './copy.tsx';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'icon' | 'accent';
const VARIANT: Record<Variant, string> = {
  primary: 'bg-primary text-on-primary font-semibold shadow-card hover:bg-primary-hover',
  secondary: 'bg-surface border border-line font-medium shadow-card hover:bg-surface2 hover:border-line2',
  ghost: 'bg-transparent text-muted hover:text-fg hover:bg-surface2',
  /** An action inside a card (Launch on an image): clearly clickable without competing with the page's main button. */
  accent: 'bg-transparent border border-accent text-accent font-medium hover:bg-accent-bg',
  danger: 'bg-transparent border border-red text-red font-medium hover:bg-red-bg',
  icon: 'bg-surface border border-line w-8 justify-center px-0 shadow-card hover:bg-surface2 hover:border-line2',
};

type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick'> & {
  variant?: Variant; small?: boolean;
  /** Return a promise (e.g. an api call) and the button shows a spinner and ignores clicks until it settles. */
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => unknown;
};

/**
 * The standard button. Async-aware: while a promise returned by onClick is pending it is busy (spinner instead of its
 * first icon, aria-busy, no double submits), so every action gives feedback even before its toast arrives.
 */
export function Button({ variant = 'secondary', small, className = '', onClick, disabled, children, ...rest }: ButtonProps) {
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  return (
    <button
      {...rest}
      disabled={disabled}
      aria-busy={busy || undefined}
      onClick={(e) => {
        if (busy) { e.preventDefault(); return; }
        const r = onClick?.(e);
        if (r && typeof (r as Promise<unknown>).then === 'function') {
          setBusy(true);
          (r as Promise<unknown>).catch(() => {}).finally(() => { if (live.current) setBusy(false); });
        }
      }}
      className={`inline-flex items-center gap-1.5 whitespace-nowrap ${small ? 'h-7 px-2.5 rounded-md text-[12px]' : 'h-8 px-3 rounded-[7px]'} ${VARIANT[variant]} disabled:opacity-50 disabled:cursor-not-allowed transition-[background-color,border-color,box-shadow] ${busy ? 'cursor-progress opacity-80 [&>svg:nth-of-type(2)]:hidden' : ''} ${className}`}
    >
      {busy && <Loader2 size={small ? 13 : 14} className="hc-spin animate-spin shrink-0" aria-hidden="true" />}
      {children}
    </button>
  );
}

type Tone = 'green' | 'amber' | 'red' | 'blue' | 'purple' | 'orange' | 'muted';
const TONE: Record<Tone, string> = {
  green: 'bg-green-bg text-green', amber: 'bg-amber-bg text-amber', red: 'bg-red-bg text-red', blue: 'bg-blue-bg text-blue',
  purple: 'bg-purple-bg text-purple', orange: 'bg-orange-bg text-orange', muted: 'bg-surface3 text-muted',
};

/** Status is never colour-only: dot + text. */
export function StatusPill({ tone, children, className = '' }: { tone: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap ${TONE[tone]} ${className}`}>
      <span className="size-1.5 rounded-full bg-current" />
      {children}
    </span>
  );
}

export function RegionBadge({ region }: { region: 'home-1' | 'ap-south-1' }) {
  const cls = region === 'home-1' ? 'bg-green-bg text-green' : 'bg-orange-bg text-orange';
  return <span className={`font-mono text-[10.5px] px-1.5 py-px rounded whitespace-nowrap ${cls}`}>{region}</span>;
}

export function IdChip({ id }: { id: string }) {
  const { toast } = useApp();
  const { state, copy } = useCopied(1500);
  return (
    <button
      type="button"
      onClick={async () => { if (await copy(id)) toast(`Copied ${id}`); else toast("Couldn't copy here: select the id and press Ctrl+C", 'error'); }}
      className={`inline-flex items-center gap-1 font-mono text-[11.5px] bg-bg border rounded-[5px] px-1.5 py-px hover:border-line2 ${state === 'copied' ? 'border-green' : 'border-line'}`}
      title={state === 'copied' ? 'Copied' : 'Copy'} aria-label={`${state === 'copied' ? 'Copied' : 'Copy'} ${id}`}
    >
      {id}
      {state === 'copied' ? <Check size={12} className="text-green" /> : <Copy size={12} className="text-faint" />}
    </button>
  );
}

export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`bg-surface border border-line rounded-xl shadow-card px-4 py-3.5 ${className}`}>{children}</div>;
}

export function Skeleton({ className = '', style }: { className?: string; style?: React.CSSProperties }) {
  return <div className={`hc-skel ${className}`} style={style} />;
}

export function Toggle({ on, onChange, label, disabled }: { on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={`relative w-10 h-[22px] rounded-full transition-colors disabled:opacity-50 ${on ? 'bg-primary' : 'bg-line2'}`}
    >
      <span className={`absolute top-[3px] size-4 rounded-full bg-white shadow transition-all ${on ? 'left-[21px]' : 'left-[3px]'}`} />
    </button>
  );
}

export function Segmented<T extends string>({ value, options, onChange, mono, disabled }: {
  value: T; options: { value: T; label: ReactNode; dot?: string }[]; onChange: (v: T) => void; mono?: boolean; disabled?: boolean;
}) {
  return (
    <div className="inline-flex max-w-full overflow-x-auto border border-line bg-surface2 rounded-lg p-0.5 gap-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          disabled={disabled}
          onClick={() => onChange(o.value)}
          className={`h-[26px] px-2.5 rounded-[5px] inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 ${mono ? 'font-mono text-[12px] font-medium' : 'text-[12px]'} ${value === o.value ? 'bg-surface text-fg shadow-card ring-1 ring-line2' : 'text-muted hover:text-fg'} disabled:opacity-50`}
        >
          {o.dot && <span className="size-[7px] rounded-full" style={{ background: o.dot }} />}
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** 6 px bar + mono value, coloured by used / limit (design: ResourceMeter). */
export function Bar({ ratio, tone, height = 6, className = '' }: { ratio: number; tone?: 'green' | 'amber' | 'red' | 'blue' | 'purple' | 'orange'; height?: number; className?: string }) {
  const t = tone ?? meterTone(ratio);
  return (
    <div className={`w-full bg-surface3 rounded-full overflow-hidden ${className}`} style={{ height }}>
      <div className="h-full rounded-full transition-[width] duration-500" style={{ width: `${Math.min(100, Math.max(0, ratio * 100))}%`, background: `var(--${t})` }} />
    </div>
  );
}

// ------------------------------------------------------------------ learn popovers
export const TIPS: Record<string, { title: string; body: string; aws: string }> = {
  meter: { title: 'Resource meter', body: 'RAM used by the laptop compared with the limit HomeCloud keeps for your workloads. Launches are blocked before you run out.', aws: 'Service quotas' },
  platform: { title: 'Platform services', body: 'The parts that run HomeCloud itself. If one is down, your workloads keep running; only management pauses.', aws: 'AWS control plane' },
  battery: { title: 'Battery = UPS', body: 'The laptop battery keeps everything running through a power cut, until it is empty. Create a "Running on battery" alarm so your phone tells you when mains power is lost.', aws: 'Multi-AZ power' },
  limits: { title: 'Workload limits', body: 'The most RAM and CPU your instances and services may use together. HomeCloud refuses launches that would go over.', aws: 'Service quotas / EC2 limits' },
  agent: { title: 'hc-agent', body: 'A small program on Windows that reads the real hardware (WSL2 only sees its own VM) and sends it here: every 2 seconds while a Console is open, every 10 seconds otherwise.', aws: 'SSM Agent' },
  desired: { title: 'Desired vs actual', body: 'You say what you want; the control plane keeps reality matching it and repairs anything that drifts.', aws: 'ECS desired count' },
};

export function Learn({ tip }: { tip: keyof typeof TIPS }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const t = TIPS[tip]!;
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', close);
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('keydown', close); };
  }, [open]);
  return (
    <span ref={ref} className="relative inline-flex">
      <button aria-label={`What is ${t.title}?`} onClick={() => setOpen((o) => !o)} className="text-faint hover:text-fg">
        <Info size={14} />
      </button>
      {open && (
        <span className="hc-in absolute z-40 top-6 -left-5 w-[280px] bg-surface border border-line2 rounded-xl px-3.5 py-3 shadow-[var(--shadow)] text-left normal-case tracking-normal font-normal text-[12.5px] text-fg">
          <span className="flex items-center gap-1.5 font-semibold mb-1"><Info size={14} className="text-accent" />{t.title}</span>
          <span className="block text-[12.5px] text-fg">{t.body}</span>
          <span className="block font-mono text-[11.5px] text-muted mt-1.5">AWS: {t.aws}</span>
        </span>
      )}
    </span>
  );
}

// ------------------------------------------------------------------ banners
export function Banner({ kind, lead, children, action }: { kind: 'error' | 'warning'; lead: string; children: ReactNode; action?: ReactNode }) {
  const cls = kind === 'error' ? 'bg-red-bg text-fg' : 'bg-amber-bg text-fg';
  const Icon = kind === 'error' ? AlertCircle : AlertTriangle;
  return (
    <div role={kind === 'error' ? 'alert' : 'status'} className={`flex items-center gap-2.5 px-4 py-[9px] text-[12.5px] ${cls} border-b border-line`}>
      <Icon size={15} className={kind === 'error' ? 'text-red shrink-0' : 'text-amber shrink-0'} />
      <span className="flex-1"><b>{lead}</b> {children}</span>
      {action}
    </div>
  );
}

export function PageHeader({ title, sub, chip, actions }: { title: string; sub?: ReactNode; chip?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h1 className="m-0 text-[20px] font-semibold tracking-[-0.01em] flex flex-wrap items-center gap-2 break-words">{title}{chip}</h1>
        {sub && <div className="text-muted mt-0.5">{sub}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** Soft tinted square for an icon (cards, controls, empty states). */
export function IconTile({ tone = 'accent', size = 32, children }: { tone?: 'accent' | 'green' | 'amber' | 'red' | 'blue' | 'purple' | 'orange'; size?: number; children: ReactNode }) {
  return (
    <span className="grid place-items-center rounded-lg shrink-0" style={{ width: size, height: size, background: `var(--${tone}-bg)`, color: `var(--${tone})` }}>
      {children}
    </span>
  );
}
