// SlideOver + form fields + CidrInput (design: Global components). CidrInput validates while you type with the
// same IPAM code hc-api uses (packages/shared/src/ipam.ts), so the Console and the server never disagree.
import { useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X, CheckCircle2, AlertCircle } from 'lucide-react';
import { describe, type Check } from '@homecloud/shared';

export function SlideOver({ title, sub, onClose, children, footer }: { title: string; sub?: ReactNode; onClose: () => void; children: ReactNode; footer: ReactNode }) {
  useEffect(() => {
    const on = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [onClose]);
  // Portal: the page content animates in with a transform, which would make `fixed` relative to it, not the window.
  return createPortal(
    <div className="fixed inset-0 z-50 flex justify-end" style={{ background: 'var(--scrim)' }} onMouseDown={onClose}>
      <aside role="dialog" aria-modal="true" aria-label={title} className="hc-slide h-full w-[min(460px,100vw)] bg-surface border-l border-line2 shadow-[var(--shadow)] flex flex-col" onMouseDown={(e) => e.stopPropagation()}>
        <header className="px-5 py-4 border-b border-line flex items-start gap-3">
          <div className="flex-1">
            <div className="text-[16px] font-semibold">{title}</div>
            {sub && <div className="text-muted text-[12.5px] mt-0.5">{sub}</div>}
          </div>
          <button aria-label="Close" onClick={onClose} className="text-muted hover:text-fg"><X size={18} /></button>
        </header>
        <div className="flex-1 overflow-y-auto px-5 py-4 flex flex-col gap-[18px]">{children}</div>
        <footer className="px-5 py-3 border-t border-line flex items-center justify-end gap-2">{footer}</footer>
      </aside>
    </div>,
    document.body,
  );
}

/** A labelled form field. `error` turns it red and replaces the hint with a short reason;
 *  `fix` offers a one-click correction (e.g. "Use test-overlap"). */
export function Field({ label, hint, error, fix, onFix, children }: {
  label: string; hint?: ReactNode; error?: string | null; fix?: string | null; onFix?: (v: string) => void; children: ReactNode;
}) {
  return (
    <div className="block">
      <label className="block">
        <span className="block text-[12.5px] font-medium mb-1">{label}</span>
        {children}
      </label>
      {error ? (
        <span role="alert" className="mt-1.5 text-[12px] text-red flex items-start gap-1.5">
          <AlertCircle size={13} className="mt-[2px] shrink-0" />
          <span>{error}{fix && onFix && <> <button type="button" onClick={() => onFix(fix)} className="underline font-medium">Use “{fix}”</button></>}</span>
        </span>
      ) : hint ? <span className="block text-[11.5px] text-faint mt-1">{hint}</span> : null}
    </div>
  );
}

export const inputCls = 'w-full h-9 rounded-lg bg-surface2 border border-line2 px-3 text-fg outline-none focus:border-accent focus:ring-2 focus:ring-accent-bg';
/** Input classes with a red border when the field has an error. */
export const fieldCls = (error?: string | null, extra = '') => `${inputCls} ${error ? '!border-red focus:!ring-red-bg' : ''} ${extra}`;

/** The first thing stopping a form, as a plain sentence, or null. Pairs of [field label, problem]. */
export function firstProblem(list: [string, string | null | undefined | false][]): string | null {
  const bad = list.filter(([, p]) => !!p) as [string, string][];
  const top = bad[0];
  if (!top) return null;
  const [f, p] = top;
  return `${f}: ${p}${bad.length > 1 ? ` (and ${bad.length - 1} more)` : ''}`;
}

/** Slide-over footer: says why the main button is disabled, so nobody has to guess. */
export function FormFooter({ problem, children }: { problem: string | null; children: ReactNode }) {
  return (
    <>
      {problem && (
        <span className="mr-auto self-center text-[12px] text-red flex items-start gap-1.5 min-w-0" role="status">
          <AlertCircle size={13} className="mt-[2px] shrink-0" /><span className="min-w-0">{problem}</span>
        </span>
      )}
      {children}
    </>
  );
}

/** Mono CIDR field with a live verdict line. `check` is the shared IPAM result for the current text. */
export function CidrInput({ value, onChange, check, presets }: { value: string; onChange: (v: string) => void; check: Check | null; presets?: string[] }) {
  const ok = !!check?.ok;
  const border = !value ? 'border-line2' : ok ? 'border-green' : 'border-red';
  const d = ok && check?.cidr ? describe(check.cidr) : null;
  return (
    <div>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value.trim())}
        spellCheck={false}
        placeholder="10.10.0.0/16"
        className={`${inputCls} font-mono ${border}`}
      />
      {value && check && (
        <div className={`mt-1.5 text-[12px] flex items-start gap-1.5 ${ok ? 'text-green' : 'text-red'}`}>
          {ok ? <CheckCircle2 size={14} className="mt-px shrink-0" /> : <AlertCircle size={14} className="mt-px shrink-0" />}
          <span>
            {ok && d ? <>{d.size.toLocaleString()} addresses ({d.firstIp} – {d.lastIp}) · no overlap ✓</> : check.problems.join(' ')}
            {!ok && check.hint && (
              <button type="button" onClick={() => onChange(check.hint!)} className="ml-1 underline text-accent">Use {check.hint}</button>
            )}
          </span>
        </div>
      )}
      {presets && presets.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mt-2">
          {presets.map((p) => (
            <button key={p} type="button" onClick={() => onChange(p)} className="font-mono text-[11.5px] px-2 h-6 rounded-md border border-line bg-surface2 hover:border-line2">{p}</button>
          ))}
        </div>
      )}
    </div>
  );
}
