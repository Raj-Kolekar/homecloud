// App-wide overlays: toasts and the confirm dialog (with type-to-confirm and itemised lists).
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, AlertCircle } from 'lucide-react';

type ToastKind = 'ok' | 'warn' | 'error';
interface ConfirmSpec {
  title: string;
  body: ReactNode;
  danger?: boolean;
  typeToConfirm?: string;
  items?: { label: string; value: string }[];
  confirmLabel?: string;
  onConfirm: () => Promise<void> | void;
}

interface AppCtx {
  toast: (text: string, kind?: ToastKind) => void;
  confirm: (spec: ConfirmSpec) => void;
}

const Ctx = createContext<AppCtx | null>(null);
export const useApp = (): AppCtx => {
  const c = useContext(Ctx);
  if (!c) throw new Error('useApp outside <OverlayProvider>');
  return c;
};

export function OverlayProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<{ id: number; text: string; kind: ToastKind }[]>([]);
  const [spec, setSpec] = useState<ConfirmSpec | null>(null);
  const nextId = useRef(1);

  const toast = useCallback((text: string, kind: ToastKind = 'ok') => {
    const id = nextId.current++;
    setToasts((t) => [...t, { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3600);
  }, []);
  const value = useMemo(() => ({ toast, confirm: setSpec }), [toast]);

  return (
    <Ctx.Provider value={value}>
      {children}
      {spec && <ConfirmDialog spec={spec} onClose={() => setSpec(null)} />}
      <div className="fixed right-4 bottom-[76px] max-[779px]:bottom-[144px] z-50 flex flex-col gap-2" aria-live="polite">
        {toasts.map((t) => {
          const Icon = t.kind === 'ok' ? CheckCircle2 : t.kind === 'warn' ? AlertTriangle : AlertCircle;
          const color = t.kind === 'ok' ? 'text-green' : t.kind === 'warn' ? 'text-amber' : 'text-red';
          return (
            <div key={t.id} className="hc-in flex items-center gap-2 bg-surface border border-line2 rounded-xl px-3.5 py-2.5 text-[12.5px] shadow-[var(--shadow)] max-w-[360px]">
              <Icon size={15} className={`${color} shrink-0`} />
              {t.text}
            </div>
          );
        })}
      </div>
    </Ctx.Provider>
  );
}

function ConfirmDialog({ spec, onClose }: { spec: ConfirmSpec; onClose: () => void }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);
  const blocked = !!spec.typeToConfirm && typed !== spec.typeToConfirm;

  async function go() {
    setBusy(true);
    setError(null);
    try {
      await spec.onConfirm();
      onClose();
    } catch (e) {
      setError((e as Error).message); // stays in the box: it may say what to do
      setBusy(false);
    }
  }

  return (
    // No close on an outside click (owner feedback): only Cancel or Esc.
    <div data-hc-confirm className="fixed inset-0 z-[60] flex items-start justify-center pt-[14vh] px-4" style={{ background: 'var(--scrim)' }}>
      <div role="dialog" aria-modal="true" aria-label={spec.title} className="hc-in w-full max-w-[440px] bg-surface border border-line2 rounded-2xl shadow-[var(--shadow)] p-6" onMouseDown={(e) => e.stopPropagation()}>
        <h2 className="m-0 text-[16px] font-semibold flex items-center gap-2">
          {spec.danger && <AlertTriangle size={17} className="text-red" />}
          {spec.title}
        </h2>
        <div className="text-muted mt-2">{spec.body}</div>
        {spec.items && (
          <div className="mt-3 border border-line rounded-lg divide-y divide-[var(--border)]">
            {spec.items.map((i) => (
              <div key={i.label} className="flex justify-between gap-3 px-3 py-2 text-[12.5px]">
                <span>{i.label}</span>
                <span className="font-mono text-muted">{i.value}</span>
              </div>
            ))}
          </div>
        )}
        {spec.typeToConfirm && (
          <label className="block mt-3 text-[12.5px]">
            Type <span className="font-mono font-semibold">{spec.typeToConfirm}</span> to confirm
            <input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} className="mt-1.5 w-full h-8 rounded-[7px] bg-bg border border-line2 px-2.5 font-mono" />
          </label>
        )}
        {error && <div role="alert" className="mt-3 rounded-lg bg-red-bg text-red px-3 py-2 text-[12.5px] break-words">{error}</div>}
        <div className="flex justify-end gap-2 mt-5">
          <button onClick={onClose} disabled={busy} className="h-8 px-3 rounded-lg bg-surface border border-line hover:bg-surface2">Cancel</button>
          <button
            onClick={go}
            disabled={blocked || busy}
            autoFocus={!spec.typeToConfirm}
            className={`h-8 px-3 rounded-lg font-semibold shadow-card disabled:opacity-50 ${spec.danger ? 'bg-red text-white' : 'bg-primary hover:bg-primary-hover text-on-primary'}`}
          >
            {busy ? 'Working…' : spec.confirmLabel ?? 'Confirm'}
          </button>
        </div>
      </div>
    </div>
  );
}
