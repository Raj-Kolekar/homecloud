// Standard feedback for small actions: a Copy button that says "Copied" (or how to copy by hand when the browser
// refuses), and useBusy for buttons that check or refresh something (spinner + disabled while it runs).
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Copy, RefreshCw } from 'lucide-react';
import { Button } from './ui.tsx';
import { useApp } from './overlays.tsx';

/** Copies text. Uses the Clipboard API, and the old textarea trick where that is missing (plain-http pages). */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fall back below */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

/** Copied state that resets itself after `ms`. */
export function useCopied(ms = 2000) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const t = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(t.current), []);
  const copy = async (text: string) => {
    const ok = await copyText(text);
    setState(ok ? 'copied' : 'failed');
    window.clearTimeout(t.current);
    t.current = window.setTimeout(() => setState('idle'), ms);
    return ok;
  };
  return { state, copy };
}

/** A Copy button: turns into "Copied" with a tick for 2 s, or explains how to copy by hand. Screen readers hear it. */
export function CopyButton({ text, label = 'Copy', copiedLabel = 'Copied', variant, small, className = '', what }: {
  text: string; label?: string; copiedLabel?: string; variant?: 'primary' | 'secondary' | 'ghost'; small?: boolean; className?: string;
  /** e.g. "link" → toast "Link copied" */ what?: string;
}) {
  const { toast } = useApp();
  const { state, copy } = useCopied();
  const size = small ? 13 : 14;
  return (
    <Button variant={variant} small={small} className={`${className} ${state === 'copied' && variant !== 'primary' ? '!border-green !text-green' : ''}`}
      onClick={async () => {
        const ok = await copy(text);
        if (ok) toast(what ? `${what[0]!.toUpperCase()}${what.slice(1)} copied` : 'Copied');
        else toast("Couldn't copy here: select the text and press Ctrl+C", 'error');
      }}>
      {state === 'copied' ? <Check size={size} /> : <Copy size={size} />}
      <span aria-live="polite">{state === 'copied' ? copiedLabel : state === 'failed' ? 'Press Ctrl+C' : label}</span>
    </Button>
  );
}

/** For check / refresh buttons: `busy` while `run`'s promise is pending; a second click meanwhile is ignored. */
export function useBusy() {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const run = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    if (running.current) return undefined;
    running.current = true; setBusy(true);
    try { return await fn(); } finally { running.current = false; setBusy(false); }
  };
  return { busy, run };
}

/** The refresh icon, spinning while busy. */
export function BusyIcon({ busy, size = 14, icon }: { busy: boolean; size?: number; icon?: ReactNode }) {
  return busy || !icon ? <RefreshCw size={size} className={busy ? 'animate-spin' : ''} /> : <>{icon}</>;
}
