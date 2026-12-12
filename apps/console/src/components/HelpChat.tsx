// The floating "Ask HomeCloud" help chat on every Console page (Phase 9, ADR-0010). It sends the page you're on with
// each question, so "what does this page do?" finds the right docs. Same conversation as the Assistant page.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Maximize2, RotateCcw, Sparkles, X } from 'lucide-react';
import type { AssistantStatus } from '@homecloud/shared';
import { api } from '../api.ts';
import { findItem } from '../nav.ts';
import { usePoll } from '../poll.ts';
import { ChatBubble, ChatInput, useAssistantChat, warmAssistant } from './assistant-chat.tsx';
import { Button } from './ui.tsx';

/** Questions that make sense on any page. */
const PAGE_STARTERS = (label: string) => [`What is ${label} for?`, `How does ${label} work in HomeCloud?`, 'Is everything healthy right now?'];

export function HelpChat({ view, go, mobile }: { view: string; go: (k: string) => void; mobile: boolean }) {
  const [open, setOpen] = useState(false);
  const item = findItem(view);
  const page = item ? { key: view, label: item.label, about: item.explainer } : undefined;
  const label = item?.label ?? 'this page';
  const chat = useAssistantChat(page);
  const [st, setSt] = useState<AssistantStatus | null>(null);
  const end = useRef<HTMLDivElement>(null);
  // Status only while the panel is open: a closed button costs no requests.
  usePoll(async (alive) => { if (!open) return; const s = await api<AssistantStatus>('/v1/assistant/status').catch(() => null); if (alive() && s) setSt(s); }, 60_000, [open]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [chat.turns, open]);
  useEffect(() => {
    if (!open) return;
    warmAssistant();
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [open]);

  const button = (
    <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={open ? 'Close help chat' : 'Ask HomeCloud'}
      className={`fixed right-4 ${mobile ? 'bottom-[84px]' : 'bottom-5'} z-30 h-12 rounded-full shadow-[var(--shadow)] text-white flex items-center gap-2 transition-[width,transform] duration-200 hover:scale-[1.04] active:scale-95 ${open ? 'w-12 justify-center' : 'pl-4 pr-5'}`}
      style={{ background: 'linear-gradient(135deg, #5b7cfa, #22c3ee)' }}>
      {open ? <X size={20} /> : <><Sparkles size={18} />{!mobile && <span className="text-[13.5px] font-medium">Ask HomeCloud</span>}</>}
    </button>
  );
  const ready = st?.state === 'ready';
  const panel = open && createPortal(
    <div role="dialog" aria-label="HomeCloud help chat"
      className={`hc-pop fixed z-30 bg-surface border border-line shadow-[var(--shadow)] flex flex-col overflow-hidden ${mobile ? 'inset-x-2 top-16 bottom-[148px] rounded-2xl' : 'right-4 bottom-[84px] w-[400px] h-[min(600px,calc(100vh-120px))] rounded-2xl'}`}>
      <div className="h-12 shrink-0 px-3 flex items-center gap-2 border-b border-line">
        <Sparkles size={16} className="text-accent" />
        <div className="flex-1 min-w-0"><div className="text-[13.5px] font-semibold leading-tight">Ask HomeCloud</div><div className="text-[11px] text-faint truncate">About {label} or anything else in HomeCloud</div></div>
        {chat.turns.length > 0 && <button type="button" className="size-8 grid place-items-center rounded-md text-muted hover:text-fg hover:bg-surface2" onClick={chat.reset} aria-label="New chat" title="New chat"><RotateCcw size={15} /></button>}
        <button type="button" className="size-8 grid place-items-center rounded-md text-muted hover:text-fg hover:bg-surface2" onClick={() => { setOpen(false); go('assistant'); }} aria-label="Open the full Assistant" title="Open the full Assistant"><Maximize2 size={15} /></button>
      </div>
      {!st ? <div className="flex-1" /> : !ready ? (
        <div className="flex-1 grid place-items-center p-6 text-center">
          <div className="grid gap-3 justify-items-center">
            <div className="text-[13.5px] text-muted">{st.state === 'setup' ? 'The Assistant needs a one-time setup (it downloads its models).' : "The Assistant isn't running on this laptop."}</div>
            <Button variant="primary" onClick={() => { setOpen(false); go('assistant'); }}>Open Assistant</Button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex-1 min-h-0 overflow-y-auto p-3 grid gap-3 content-start">
            {chat.turns.length === 0 && (
              <div className="grid gap-2 py-2">
                <div className="text-[13px] text-muted">Hi! Ask about {label}, why HomeCloud works the way it does, or what's running, or just say hello. A local model on the laptop's GPU answers from HomeCloud's own docs.</div>
                <div className="flex flex-wrap gap-1.5">{PAGE_STARTERS(label).map((s) => <Button key={s} small onClick={() => void chat.ask(s)}>{s}</Button>)}</div>
              </div>
            )}
            {chat.turns.map((t, i) => <ChatBubble key={i} t={t} compact />)}
            <div ref={end} />
          </div>
          <ChatInput busy={chat.busy} onAsk={(q) => void chat.ask(q)} onStop={chat.stop} placeholder={`Ask about ${label}…`} autoFocus={!mobile} />
        </>
      )}
    </div>,
    document.body,
  );
  return <>{button}{panel}</>;
}
