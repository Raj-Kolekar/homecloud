// The HomeCloud Assistant's chat, shared by the Assistant page and the floating help chat on every page.
// Answers stream in as Server-Sent Events and are shown as plain text (never HTML), so nothing a model writes can
// run in the page. One conversation per browser tab (sessionStorage), the same in both places.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Globe, Loader2, Send, Square, Wrench } from 'lucide-react';
import { ASSISTANT_LIMITS, type AssistantEvent, type AssistantPageContext, type AssistantSource } from '@homecloud/shared';
import { Button } from './ui.tsx';

export interface Turn { role: 'user' | 'assistant'; content: string; sources?: AssistantSource[]; tools?: string[]; ms?: number; refused?: boolean; general?: boolean; error?: string; streaming?: boolean; loading?: boolean }
const KEY = 'hc-assistant-chat';
const TOOL_WORDS: Record<string, string> = { platform_status: 'checked platform health', list_resources: 'listed your resources', host_summary: 'read the laptop’s stats' };
const CHANGED = 'hc-assistant-chat-changed';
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
          if (e.type === 'sources') patch((t) => ({ ...t, sources: e.sources }));
          else if (e.type === 'loading') patch((t) => ({ ...t, loading: true }));
          else if (e.type === 'token') patch((t) => ({ ...t, loading: false, content: t.content + e.text }));
          else if (e.type === 'tool') patch((t) => ({ ...t, loading: false, tools: [...(t.tools ?? []), TOOL_WORDS[e.name] ?? e.name] }));
          else if (e.type === 'done') patch((t) => ({ ...t, ms: e.ms, refused: e.refused, general: e.general, streaming: false }));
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

/** Text with [n] citations shown as small badges. */
function withCitations(text: string): ReactNode[] {
  return text.split(/(\[\d+\])/g).map((part, i) => (/^\[\d+\]$/.test(part)
    ? <sup key={i} className="mx-0.5 px-1 rounded bg-accent-bg text-accent text-[10.5px] font-semibold">{part.slice(1, -1)}</sup>
    : <span key={i}>{part}</span>));
}

export function ChatBubble({ t, compact }: { t: Turn; compact?: boolean }) {
  if (t.role === 'user') return <div className="justify-self-end max-w-[85%] rounded-2xl rounded-br-md bg-accent text-white px-3.5 py-2 text-[13.5px] whitespace-pre-wrap break-words">{t.content}</div>;
  const sources = compact ? t.sources?.slice(0, 3) : t.sources;
  return (
    <div className={`${compact ? 'max-w-full' : 'max-w-[92%]'} grid gap-2`}>
      {(t.tools?.length ?? 0) > 0 && <div className="flex flex-wrap gap-1.5">{t.tools!.map((x, i) => <span key={i} className="inline-flex items-center gap-1 text-[11.5px] text-muted bg-surface2 border border-line rounded-full px-2 py-0.5"><Wrench size={11} />{x}</span>)}</div>}
      <div className={`rounded-2xl rounded-bl-md border px-3.5 py-2.5 text-[13.5px] leading-relaxed whitespace-pre-wrap break-words ${t.refused ? 'bg-surface2 border-line text-muted' : 'bg-surface border-line'}`}>
        {t.content ? (t.general ? t.content : withCitations(t.content)) : t.streaming ? <span className="inline-flex items-center gap-2 text-muted"><Loader2 size={14} className="animate-spin" />{t.loading ? 'Loading the model onto the GPU (about 30 s after a quiet half hour)…' : t.sources ? 'Thinking on the GPU…' : 'Searching the docs…'}</span> : null}
        {t.error && <div className="text-red text-[12.5px] mt-1">{t.error}</div>}
      </div>
      {(sources?.length ?? 0) > 0 && !t.streaming && (
        <div className="grid gap-1">
          {sources!.map((s) => (
            <div key={s.n} className="text-[11.5px] text-muted flex items-start gap-1.5">
              <span className="shrink-0 px-1 rounded bg-accent-bg text-accent font-semibold">{s.n}</span>
              <span className="break-words">{s.source} › {s.heading.split(' › ').slice(-2).join(' › ')}{!compact && <span className="text-faint"> · match {Math.round(s.score * 100)}%</span>}</span>
            </div>
          ))}
        </div>
      )}
      {t.ms !== undefined && (
        <div className="text-[11px] text-faint flex flex-wrap items-center gap-x-1.5">
          {t.general && <span className="inline-flex items-center gap-1 rounded-full border border-line px-1.5 py-px"><Globe size={10} />General knowledge · not from HomeCloud's docs</span>}
          <span>{(t.ms / 1000).toFixed(1)} s{t.refused ? ' · not a HomeCloud question' : ''}</span>
        </div>
      )}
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
        <div className="text-[11px] text-faint flex justify-between gap-2"><span className="truncate">Enter to send · answers can be wrong: check the sources</span><span>{q.length}/{ASSISTANT_LIMITS.questionChars}</span></div>
      </div>
      {busy ? <Button onClick={onStop}><Square size={14} />Stop</Button>
        : <Button variant="primary" disabled={!q.trim()} type="submit" aria-label="Ask"><Send size={14} /></Button>}
    </form>
  );
}
