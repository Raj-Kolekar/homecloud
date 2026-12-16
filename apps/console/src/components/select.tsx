// HomeCloud's dropdown (owner feedback 2026-12-16: the browser's own list can't be styled and didn't fit the Console).
// Takes the same children as <select> (option, optgroup) and calls onChange with the same shape, so it drops in anywhere.
// Keyboard like the native one: arrows, Home/End, Enter, Esc, Tab, and typing the first letters.
import { Children, Fragment, isValidElement, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

interface Option { value: string; label: string; disabled: boolean; group: string | null }

const textOf = (n: ReactNode): string => Children.toArray(n).map((c) => (typeof c === 'string' || typeof c === 'number' ? String(c) : isValidElement<{ children?: ReactNode }>(c) ? textOf(c.props.children) : '')).join('');
function read(children: ReactNode, group: string | null = null): Option[] {
  return Children.toArray(children).flatMap((c): Option[] => {
    if (!isValidElement<{ value?: string; label?: string; disabled?: boolean; children?: ReactNode }>(c)) return [];
    if (c.type === 'optgroup') return read(c.props.children, c.props.label ?? null);
    if (c.type === Fragment) return read(c.props.children, group);
    if (c.type !== 'option') return [];
    const label = textOf(c.props.children);
    return [{ value: c.props.value ?? label, label, disabled: !!c.props.disabled, group }];
  });
}
/** "web · 10.0.1.0/24": the name, then the details in a quieter colour. */
function Label({ text }: { text: string }) {
  const at = text.indexOf(' · ');
  return at < 0 ? <>{text}</> : <>{text.slice(0, at)}<span className="text-faint">{text.slice(at)}</span></>;
}

interface Place { left?: number; right?: number; minWidth: number; maxWidth: number; top?: number; bottom?: number; maxHeight: number }

export function Select({ value, onChange, children, className = '', disabled, 'aria-label': ariaLabel }: {
  value: string; onChange: (e: { target: { value: string } }) => void; children: ReactNode; className?: string; disabled?: boolean; 'aria-label'?: string;
}) {
  const id = useId();
  const options = read(children);
  // Like <select>: when the value isn't in the list, the first option you can pick is shown.
  const at = options.findIndex((o) => o.value === value);
  const selected = at >= 0 ? at : options.findIndex((o) => !o.disabled);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [place, setPlace] = useState<Place | null>(null);
  const button = useRef<HTMLButtonElement>(null), list = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: '', at: 0 });

  const measure = useCallback(() => {
    const r = button.current?.getBoundingClientRect();
    if (!r) return;
    const below = window.innerHeight - r.bottom - 12, above = r.top - 12;
    const up = below < 220 && above > below;
    // As wide as the field, wider when the options need it (up to 400 px), and always inside the window.
    const rightHalf = r.left + r.width / 2 > window.innerWidth / 2;
    setPlace({ ...(rightHalf ? { right: Math.max(8, window.innerWidth - r.right) } : { left: Math.max(8, r.left) }), minWidth: r.width, maxWidth: Math.max(r.width, Math.min(400, (rightHalf ? r.right : window.innerWidth - r.left) - 8)), maxHeight: Math.min(320, up ? above : below), ...(up ? { bottom: window.innerHeight - r.top + 4 } : { top: r.bottom + 4 }) });
  }, []);
  const show = () => { if (disabled) return; measure(); setActive(selected); setOpen(true); };
  const close = () => setOpen(false);
  const pick = (i: number) => { const o = options[i]; if (!o || o.disabled) return; close(); if (o.value !== value) onChange({ target: { value: o.value } }); };

  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => { const t = e.target as Node; if (!button.current?.contains(t) && !list.current?.contains(t)) setOpen(false); };
    // Stay attached to the field while the page or a panel scrolls under it.
    const moved = (e: Event) => { if (!list.current?.contains(e.target as Node)) measure(); };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('scroll', moved, true);
    window.addEventListener('resize', measure);
    return () => { window.removeEventListener('pointerdown', outside, true); window.removeEventListener('scroll', moved, true); window.removeEventListener('resize', measure); };
  }, [open, measure]);
  useLayoutEffect(() => { if (open) list.current?.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest' }); }, [open, active]);

  const step = (from: number, by: 1 | -1) => { for (let i = from + by; i >= 0 && i < options.length; i += by) if (!options[i]!.disabled) return i; return from; };
  function onKeyDown(e: KeyboardEvent) {
    const k = e.key;
    if (!open) {
      if (k === 'ArrowDown' || k === 'ArrowUp') { e.preventDefault(); show(); return; }
    } else if (k === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; } // closes the list, not the form around it
    else if (k === 'Tab') { close(); return; }
    else if (k === 'Enter' || (k === ' ' && Date.now() - typed.current.at > 700)) { e.preventDefault(); pick(active); return; }
    else if (k === 'ArrowDown') { e.preventDefault(); setActive((i) => step(i, 1)); return; }
    else if (k === 'ArrowUp') { e.preventDefault(); setActive((i) => step(i, -1)); return; }
    else if (k === 'Home') { e.preventDefault(); setActive(step(-1, 1)); return; }
    else if (k === 'End') { e.preventDefault(); setActive(step(options.length, -1)); return; }
    if (k.length === 1 && k !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const now = Date.now(), text = (now - typed.current.at > 700 ? '' : typed.current.text) + k.toLowerCase();
      typed.current = { text, at: now };
      // The start of the label, then the start of any word in it ("g" finds hc-garage), then anywhere.
      const i = [(o: Option) => o.label.toLowerCase().startsWith(text), (o: Option) => o.label.toLowerCase().split(/[^a-z0-9]+/).some((w) => w.startsWith(text)), (o: Option) => o.label.toLowerCase().includes(text)].map((f) => options.findIndex((o) => !o.disabled && f(o))).find((n) => n >= 0);
      if (i !== undefined) { if (!open) show(); setActive(i); }
    }
  }

  return (
    <>
      <button ref={button} type="button" role="combobox" aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined} aria-activedescendant={open && active >= 0 ? `${id}-${active}` : undefined}
        aria-label={ariaLabel} disabled={disabled} value={value} onClick={() => (open ? close() : show())} onKeyDown={onKeyDown}
        className={`${className} relative !pr-8 text-left whitespace-nowrap overflow-hidden text-ellipsis disabled:opacity-60 aria-expanded:border-accent`}>
        {selected >= 0 ? <Label text={options[selected]!.label} /> : <span className="text-faint">Nothing to choose</span>}
        <ChevronDown size={14} className={`absolute right-2.5 top-1/2 -translate-y-1/2 text-muted transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && place && createPortal(
        // Keeps the focus on the field, so the keyboard keeps working after a click on the scrollbar.
        <div ref={list} id={id} role="listbox" aria-label={ariaLabel} onMouseDown={(e) => e.preventDefault()}
          className="hc-in fixed z-[70] overflow-y-auto overscroll-contain rounded-xl border border-line2 bg-surface p-1 shadow-[var(--shadow)] text-[13px]" style={place}>
          {options.map((o, i) => (
            <Fragment key={`${o.group ?? ''}/${o.value}/${i}`}>
              {o.group !== null && o.group !== options[i - 1]?.group && <div className="px-2.5 pt-2 pb-1 text-[11px] font-medium text-faint">{o.group}</div>}
              <div id={`${id}-${i}`} role="option" aria-selected={i === selected} aria-disabled={o.disabled || undefined} data-value={o.value} data-active={i === active ? '' : undefined}
                onPointerMove={() => { if (!o.disabled && i !== active) setActive(i); }} onClick={() => pick(i)}
                className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 max-[779px]:py-2.5 ${className.includes('font-mono') ? 'font-mono text-[12.5px]' : ''} ${o.disabled ? 'text-faint cursor-default' : 'cursor-pointer'} ${i === active ? 'bg-accent-bg' : ''} ${i === selected ? 'text-accent font-medium' : ''}`}>
                <span className="flex-1 min-w-0 break-words"><Label text={o.label} /></span>
                {i === selected && <Check size={14} className="shrink-0" />}
              </div>
            </Fragment>
          ))}
        </div>, document.body)}
    </>
  );
}
