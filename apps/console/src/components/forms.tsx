// SlideOver + form fields + CidrInput (design: Global components). CidrInput validates while you type with the
// same IPAM code hc-api uses (packages/shared/src/ipam.ts), so the Console and the server never disagree.
import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, X, CheckCircle2, AlertCircle } from 'lucide-react';
import { describe, type Check } from '@homecloud/shared';

/**
 * A create/edit form as its own page (owner feedback 2026-12-10: overlays that vanish on an outside click were easy to
 * lose). Covers the whole window with a "Back" bar, never closes on a stray click, adds "/new" to the address so the
 * browser's Back button closes it, and keeps the footer (with the reason a button is disabled) always visible.
 * The name stays SlideOver so every form in the Console switched at once.
 */
/** One line of a create form's Summary (AWS: the box next to "Launch instance"). */
export interface SummaryRow { label: string; value: ReactNode }

/**
 * Full-page form. With `summary`, wide screens get a sticky Summary card on the right (what will be created, the
 * problem that blocks it, Cancel + the main button), like AWS's launch pages; phones keep the bottom bar.
 */
export function SlideOver({ title, sub, onClose, children, footer, summary }: { title: string; sub?: ReactNode; onClose: () => void; children: ReactNode; footer: ReactNode; summary?: SummaryRow[] }) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const token = Math.random().toString(36).slice(2);
    const prevUrl = window.location.href;
    const prevState = window.history.state;
    const base = window.location.hash.replace(/\/new$/, '') || '#/';
    window.history.pushState({ hcForm: token }, '', `${base}/new`);
    let closed = false;
    const onPop = () => { if (!closed) { closed = true; closeRef.current(); } };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('[data-hc-confirm]')) window.history.back(); };
    window.addEventListener('popstate', onPop);
    window.addEventListener('keydown', onKey);
    return () => {
      closed = true;
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('keydown', onKey);
      // Closed by Cancel/Create (not by Back): put the address back, unless the form already navigated elsewhere.
      if ((window.history.state as { hcForm?: string } | null)?.hcForm === token) window.history.replaceState(prevState, '', prevUrl);
    };
  }, []);
  const wide = !!summary;
  const w = wide ? 'max-w-[1180px]' : 'max-w-[820px]';
  const rows = summary && (
    <dl className="grid gap-3 m-0 text-[12.5px]">
      {summary.map((r) => (
        <div key={r.label} className="min-w-0">
          <dt className="text-muted underline decoration-dotted decoration-line2 underline-offset-[3px]">{r.label}</dt>
          <dd className="m-0 mt-0.5 font-medium break-words">{r.value === '' || r.value === null || r.value === undefined ? <span className="text-faint font-normal">—</span> : r.value}</dd>
        </div>
      ))}
    </dl>
  );
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={title} className="hc-in fixed inset-0 z-50 bg-bg flex flex-col">
      <header className="h-14 shrink-0 border-b border-line bg-surface">
        <div className={`h-full ${w} mx-auto px-4 flex items-center gap-3`}>
          <button type="button" aria-label="Back" onClick={onClose} className="h-8 px-2.5 -ml-2 rounded-lg inline-flex items-center gap-1.5 text-muted hover:text-fg hover:bg-surface2 text-[12.5px]">
            <ArrowLeft size={16} />Back
          </button>
          <div className="min-w-0">
            <div className="text-[15px] font-semibold truncate">{title}</div>
            {sub && <div className="text-muted text-[12px] truncate">{sub}</div>}
          </div>
          <button type="button" aria-label="Close" onClick={onClose} className="ml-auto text-muted hover:text-fg"><X size={18} /></button>
        </div>
      </header>
      <div className="flex-1 overflow-y-auto">
        {wide ? (
          <div className={`${w} mx-auto px-4 py-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px] items-start`}>
            <div className="flex flex-col gap-[18px] min-w-0">
              {children}
              <section aria-label="Summary" className="lg:hidden bg-surface border border-line rounded-xl p-4">
                <h2 className="text-[14px] font-semibold m-0 mb-3">Summary</h2>{rows}
              </section>
            </div>
            <aside aria-label="Summary" className="hidden lg:block sticky top-0">
              <div className="bg-surface border border-line rounded-xl shadow-card">
                <h2 className="text-[15px] font-semibold m-0 px-4 pt-4 pb-3">Summary</h2>
                <div className="px-4 pb-4">{rows}</div>
                <div className="border-t border-line px-4 py-3 flex flex-wrap items-center justify-end gap-2 [&>[role=status]]:basis-full [&>[role=status]]:mb-1">{footer}</div>
              </div>
            </aside>
          </div>
        ) : (
          <div className={`${w} mx-auto px-4 py-6 flex flex-col gap-[18px]`}>{children}</div>
        )}
      </div>
      <footer className={`shrink-0 border-t border-line bg-surface ${wide ? 'lg:hidden' : ''}`}>
        <div className={`${w} mx-auto px-4 py-3 flex items-center justify-end gap-2`}>{footer}</div>
      </footer>
    </div>,
    document.body,
  );
}

/** A labelled form field. `error` turns it red and replaces the hint with a short reason;
 *  `fix` offers a one-click correction (e.g. "Use test-overlap"). */
export function Field({ label, hint, error, fix, onFix, children, group }: {
  label: string; hint?: ReactNode; error?: string | null; fix?: string | null; onFix?: (v: string) => void; children: ReactNode;
  /** Several controls (buttons, a list of inputs): a labelled group instead of a <label>, which would give its whole
   *  text to the first button as its name. */
  group?: boolean;
}) {
  return (
    <div className="block">
      {group ? (
        <div role="group" aria-label={label}>
          <span className="block text-[12.5px] font-medium mb-1">{label}</span>
          {children}
        </div>
      ) : (
        <label className="block">
          <span className="block text-[12.5px] font-medium mb-1">{label}</span>
          {children}
        </label>
      )}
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
