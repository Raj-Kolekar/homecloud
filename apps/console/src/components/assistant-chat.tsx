// The HomeCloud Assistant's chat, shared by the Assistant page and the floating help chat on every page.
// Answers stream in as Server-Sent Events and are shown as formatted text (never HTML), so nothing a model writes can
// run in the page. One conversation per browser tab (sessionStorage), the same in both places.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, Globe, Loader2, Send, Square, Wrench } from 'lucide-react';
import { ASSISTANT_LIMITS, type AssistantEvent, type AssistantPageContext } from '@homecloud/shared';
import { Markdown } from './markdown.tsx';
import { Button } from './ui.tsx';

export interface Turn { role: 'user' | 'assistant'; content: string; tools?: string[]; refused?: boolean; general?: boolean; error?: string; streaming?: boolean; /** What it's doing before the first word arrives. */ step?: 'searching' | 'loading' | 'thinking' | 'building' }
const KEY = 'hc-assistant-chat';
const TOOL_WORDS: Record<string, string> = { platform_status: 'checked platform health', list_resources: 'listed your resources', host_summary: 'read the laptop’s stats' };
const CHANGED = 'hc-assistant-chat-changed';
/** On sign-out and when the session ends: the next person at this browser must not read the last one's chat. */
export const clearChat = () => { try { sessionStorage.removeItem(KEY); } catch { /* private mode */ } };
const read = (): Turn[] => { try { return JSON.parse(sessionStorage.getItem(KEY) ?? '[]') as Turn[]; } catch { return []; } };

let lastWarm = 0;
/** Opening the chat starts loading the model on the GPU (~30 s when cold), so the first answer doesn't wait for it. */
export function warmAssistant() {
  if (Date.now() - lastWarm < 60_000) return;
  lastWarm = Date.now();
  void fetch('/api/v1/assistant/warm', { method: 'POST', headers: { 'x-hc-csrf': '1' } }).catch(() => {});
}

export function useAssistantChat(page?: AssistantPageContext) {
  const [turns, setTurns] = useState<Turn[]>(read);
  const [busy, setBusy] = useState(false);
  const stop = useRef<AbortController | null>(null);
  const me = useRef(Math.random());
  // Keep the page and the floating chat in step (same tab). Each copy ignores its own change notices.
  useEffect(() => {
    const on = (e: Event) => { if ((e as CustomEvent<number>).detail !== me.current && !stop.current) setTurns(read()); };
    window.addEventListener(CHANGED, on);
    // Closing the chat (or leaving the page) mid-answer stops it, so the server isn't left busy for 90 s.
    return () => { window.removeEventListener(CHANGED, on); stop.current?.abort(); };
  }, []);
  const save = (t: Turn[]) => {
    const next = JSON.stringify(t.filter((x) => !x.streaming).slice(-20));
    if (next === sessionStorage.getItem(KEY)) return;
    sessionStorage.setItem(KEY, next);
    window.dispatchEvent(new CustomEvent(CHANGED, { detail: me.current }));
  };
  useEffect(() => { if (!busy) save(turns); }, [turns, busy]);

  async function ask(text: string) {
    const question = text.trim();
    if (!question || busy) return;
    const history = turns.filter((t) => !t.error && !t.refused).map((t) => ({ role: t.role, content: t.content })).slice(-ASSISTANT_LIMITS.historyMessages);
    setBusy(true);
    setTurns((t) => [...t, { role: 'user', content: question }, { role: 'assistant', content: '', streaming: true, tools: [] }]);
    // Only ever change the answer being streamed (New chat may have cleared the list meanwhile).
    const patch = (f: (t: Turn) => Turn) => setTurns((all) => (all.at(-1)?.streaming ? [...all.slice(0, -1), f(all.at(-1)!)] : all));
    const ctrl = new AbortController();
    stop.current = ctrl;
    try {
      const r = await fetch('/api/v1/assistant/chat', {
        method: 'POST', signal: ctrl.signal, headers: { 'content-type': 'application/json', 'x-hc-csrf': '1' },
        body: JSON.stringify({ messages: [...history, { role: 'user', content: question }], page }),
      });
      if (!r.ok || !r.body) { const j = await r.json().catch(() => ({})) as { error?: string }; throw new Error(j.error ?? `HTTP ${r.status}`); }
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (!line.startsWith('data: ')) continue;
          const e = JSON.parse(line.slice(6)) as AssistantEvent;
          if (e.type === 'sources') patch((t) => ({ ...t, step: 'thinking' }));
          else if (e.type === 'loading') patch((t) => ({ ...t, step: 'loading' }));
          else if (e.type === 'building') patch((t) => ({ ...t, content: '', step: 'building' }));
          else if (e.type === 'token') patch((t) => ({ ...t, content: t.content + e.text }));
          else if (e.type === 'tool') patch((t) => ({ ...t, tools: [...(t.tools ?? []), (Object.hasOwn(TOOL_WORDS, e.name) ? TOOL_WORDS[e.name]! : e.name)] }));
          else if (e.type === 'done') patch((t) => ({ ...t, refused: e.refused, general: e.general, streaming: false }));
          else if (e.type === 'error') patch((t) => ({ ...t, error: e.message, streaming: false }));
        }
      }
      patch((t) => ({ ...t, streaming: false }));
    } catch (e) {
      const stopped = (e as Error).name === 'AbortError';
      patch((t) => ({ ...t, streaming: false, error: stopped ? 'Stopped.' : (e as Error).message }));
    } finally {
      stop.current = null;
      setBusy(false);
    }
  }
  return { turns, busy, ask, stop: () => stop.current?.abort(), reset: () => { stop.current?.abort(); setTurns([]); } };
}

const STEP_WORDS = {
  searching: 'Searching the docs…', loading: 'Loading the model onto the GPU. This can take a few minutes when Windows is low on memory…',
  thinking: 'Thinking on the GPU…', building: 'Writing and checking the template…',
} as const;

/**
 * The scrolling list of messages. It follows a new answer only while you are at the bottom: scroll up and it stays where
 * you put it; go back down (or ask something new) and it follows again.
 */
export function ChatScroll({ turns, className, children }: { turns: Turn[]; className: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null), inner = useRef<HTMLDivElement>(null);
  const follow = useRef(true), lastTop = useRef(0);
  const [away, setAway] = useState(false);
  const toEnd = useCallback(() => { const b = box.current; if (b) { b.scrollTop = b.scrollHeight; lastTop.current = b.scrollTop; } }, []);
  const onScroll = () => {
    const b = box.current!;
    const atEnd = b.scrollHeight - b.scrollTop - b.clientHeight < 24;
    // Any move up is the reader's (following only ever moves down), however small.
    if (b.scrollTop < lastTop.current - 1 && !atEnd) follow.current = false; else if (atEnd) follow.current = true;
    lastTop.current = b.scrollTop;
    setAway(!follow.current);
  };
  // A new question always goes to the end.
  const asked = turns.filter((t) => t.role === 'user').length;
  useLayoutEffect(() => { follow.current = true; setAway(false); toEnd(); }, [asked, toEnd]);
  useEffect(() => {
    const o = new ResizeObserver(() => { if (follow.current) toEnd(); });
    if (inner.current) o.observe(inner.current);
    return () => o.disconnect();
  }, [toEnd]);
  return (
    <div className={`relative flex flex-col min-h-0 ${className}`}>
      {/* overscroll-contain: reaching the end doesn't start scrolling the page behind the chat */}
      <div ref={box} onScroll={onScroll} onWheel={(e) => { if (e.deltaY < 0 && box.current!.scrollTop > 0) follow.current = false; }} className="flex-1 min-h-0 overflow-y-auto overscroll-contain" data-testid="chat-scroll">
        <div ref={inner}>{children}</div>
      </div>
      {away && (
        <button type="button" onClick={() => { follow.current = true; setAway(false); toEnd(); }} aria-label="Go to the latest message" title="Go to the latest message"
          className="absolute bottom-3 left-1/2 -translate-x-1/2 size-8 grid place-items-center rounded-full bg-surface border border-line2 text-muted hover:text-fg shadow-[var(--shadow)]"><ArrowDown size={15} /></button>
      )}
    </div>
  );
}

export function ChatBubble({ t, compact }: { t: Turn; compact?: boolean }) {
  if (t.role === 'user') return <div className="justify-self-end max-w-[85%] rounded-2xl rounded-br-md bg-accent text-white px-3.5 py-2 text-[13.5px] whitespace-pre-wrap break-words">{t.content}</div>;
  return (
    <div className={`${compact ? 'max-w-full' : 'max-w-[92%]'} min-w-0 grid gap-2`}>
      {(t.tools?.length ?? 0) > 0 && <div className="flex flex-wrap gap-1.5">{t.tools!.map((x, i) => <span key={i} className="inline-flex items-center gap-1 text-[11.5px] text-muted bg-surface2 border border-line rounded-full px-2 py-0.5"><Wrench size={11} />{x}</span>)}</div>}
      <div className={`min-w-0 rounded-2xl rounded-bl-md border px-3.5 py-2.5 text-[13.5px] leading-relaxed ${t.refused ? 'bg-surface2 border-line text-muted' : 'bg-surface border-line'}`}>
        {t.content ? <Markdown text={t.content} /> : t.streaming ? <span className="inline-flex items-center gap-2 text-muted"><Loader2 size={14} className="animate-spin shrink-0" />{STEP_WORDS[t.step ?? 'searching']}</span> : null}
        {t.error && <div className="text-red text-[12.5px] mt-1">{t.error}</div>}
      </div>
      {t.general && !t.streaming && <div className="text-[11px] text-faint"><span className="inline-flex items-center gap-1 rounded-full border border-line px-1.5 py-px"><Globe size={10} />General knowledge · not from HomeCloud's docs</span></div>}
    </div>
  );
}

export function ChatInput({ busy, onAsk, onStop, placeholder, autoFocus }: { busy: boolean; onAsk: (q: string) => void; onStop: () => void; placeholder: string; autoFocus?: boolean }) {
  const [q, setQ] = useState('');
  const send = () => { if (q.trim()) { onAsk(q); setQ(''); } };
  return (
    <form className="border-t border-line p-3 flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <div className="flex-1 min-w-0">
        <textarea value={q} autoFocus={autoFocus} onChange={(e) => setQ(e.target.value.slice(0, ASSISTANT_LIMITS.questionChars))} rows={2} placeholder={placeholder} aria-label="Your question"
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
          className="w-full resize-none rounded-lg bg-surface2 border border-line2 px-3 py-2 text-fg outline-none focus:border-accent text-[13.5px]" />
        <div className="text-[11px] text-faint flex justify-between gap-2"><span className="truncate">Enter to send · answers can be wrong</span><span>{q.length}/{ASSISTANT_LIMITS.questionChars}</span></div>
      </div>
      {busy ? <Button onClick={onStop}><Square size={14} />Stop</Button>
        : <Button variant="primary" disabled={!q.trim()} type="submit" aria-label="Ask"><Send size={14} /></Button>}
    </form>
  );
}
