// Phase 9 (ADR-0010): the HomeCloud Assistant. Asks a local model on the laptop's GPU about HomeCloud; it answers from
// HomeCloud's own docs (numbered sources under every answer) and can read live status through read-only tools.
// Answers are shown as plain text (never HTML), so nothing a model writes can run in the page.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Cpu, Download, FileText, Loader2, RotateCcw, Send, Sparkles, Square, Wrench } from 'lucide-react';
import { ASSISTANT_LIMITS, ASSISTANT_STARTERS, formatSize, type AssistantEvent, type AssistantSource, type AssistantStatus } from '@homecloud/shared';
import { api } from '../api.ts';
import { Button, Card, IconTile, PageHeader, Skeleton, StatusPill } from '../components/ui.tsx';
import { useApp } from '../components/overlays.tsx';
import { usePoll } from '../poll.ts';

interface Turn { role: 'user' | 'assistant'; content: string; sources?: AssistantSource[]; tools?: string[]; ms?: number; refused?: boolean; error?: string; streaming?: boolean }
const KEY = 'hc-assistant-chat';
const TOOL_WORDS: Record<string, string> = { platform_status: 'checked platform health', list_resources: 'listed your resources', host_summary: 'read the laptop’s stats' };

export function AssistantPage() {
  const { toast } = useApp();
  const [st, setSt] = useState<AssistantStatus | null>(null);
  const [turns, setTurns] = useState<Turn[]>(() => { try { return JSON.parse(sessionStorage.getItem(KEY) ?? '[]') as Turn[]; } catch { return []; } });
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const stop = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const settingUp = !!st?.pull || !!st?.index.indexing;
  const reload = usePoll(async (alive) => { const s = await api<AssistantStatus>('/v1/assistant/status').catch(() => null); if (alive() && s) setSt(s); }, settingUp ? 2000 : 30_000, [settingUp]);
  useEffect(() => { sessionStorage.setItem(KEY, JSON.stringify(turns.filter((t) => !t.streaming).slice(-20))); }, [turns]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end', behavior: 'smooth' }); }, [turns]);

  async function ask(text: string) {
    const question = text.trim();
    if (!question || busy) return;
    const history = turns.filter((t) => !t.error && !t.refused).map((t) => ({ role: t.role, content: t.content })).slice(-ASSISTANT_LIMITS.historyMessages);
    setQ('');
    setBusy(true);
    setTurns((t) => [...t, { role: 'user', content: question }, { role: 'assistant', content: '', streaming: true, tools: [] }]);
    const patch = (f: (t: Turn) => Turn) => setTurns((all) => [...all.slice(0, -1), f(all.at(-1)!)]);
    const ctrl = new AbortController();
    stop.current = ctrl;
    try {
      const r = await fetch('/api/v1/assistant/chat', {
        method: 'POST', signal: ctrl.signal, headers: { 'content-type': 'application/json', 'x-hc-csrf': '1' },
        body: JSON.stringify({ messages: [...history, { role: 'user', content: question }] }),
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
          else if (e.type === 'token') patch((t) => ({ ...t, content: t.content + e.text }));
          else if (e.type === 'tool') patch((t) => ({ ...t, tools: [...(t.tools ?? []), TOOL_WORDS[e.name] ?? e.name] }));
          else if (e.type === 'done') patch((t) => ({ ...t, ms: e.ms, refused: e.refused, streaming: false }));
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
      reload();
    }
  }

  async function setup() {
    try { const r = await api<{ downloading: string[] }>('/v1/assistant/setup', { method: 'POST' }); toast(r.downloading.length ? `Downloading ${r.downloading.join(' and ')}` : 'Reading the docs'); reload(); }
    catch (e) { toast((e as Error).message, 'error'); }
  }

  const gpu = st?.loaded.reduce((n, m) => n + m.vramBytes, 0) ?? 0;
  return (
    <>
      <PageHeader title="Assistant" sub="Ask HomeCloud about itself: why it's built this way, how a feature works, or what's running now. A local model on the laptop's GPU answers from HomeCloud's own docs. AWS: Amazon Q"
        actions={turns.length > 0 && <Button onClick={() => { stop.current?.abort(); setTurns([]); }}><RotateCcw size={14} />New chat</Button>} />
      {!st ? <Skeleton className="h-40" /> : st.state === 'off' || st.state === 'down' ? (
        <Card className="grid gap-2">
          <div className="font-semibold">The Assistant isn't running</div>
          <div className="text-[12.5px] text-muted">{st.detail}</div>
          <div className="text-[12.5px] text-muted">It needs an NVIDIA GPU. In WSL, start its model server once:</div>
          <pre className="text-[11.5px] font-mono bg-surface2 border border-line rounded-lg p-3 overflow-x-auto">cd ~/homecloud && docker compose -f stacks/console.yml --profile ai up -d hc-ai</pre>
        </Card>
      ) : st.state === 'setup' ? (
        <Card className="grid gap-3">
          <div className="flex items-start gap-3">
            <IconTile size={40}><Sparkles size={18} /></IconTile>
            <div className="flex-1">
              <div className="font-semibold">Set up the Assistant</div>
              <div className="text-[12.5px] text-muted">Downloads two models once from ollama.com into the hc-ai volume: <b>{st.chat.name}</b> (answers, ~1.9 GB, runs on the GPU) and <b>{st.embed.name}</b> (search, ~0.3 GB). Then it reads HomeCloud's docs. Nothing leaves the laptop after that.</div>
            </div>
          </div>
          {st.pull ? (
            <div>
              <div className="text-[12.5px] mb-1.5">{st.pull.model}: {st.pull.status}{st.pull.total ? ` · ${formatSize(st.pull.completed)} of ${formatSize(st.pull.total)}` : ''}</div>
              <div className="h-2 rounded-full bg-surface3 overflow-hidden"><div className="h-full transition-[width]" style={{ width: `${st.pull.total ? Math.round((st.pull.completed / st.pull.total) * 100) : 3}%`, background: 'var(--accent)' }} /></div>
            </div>
          ) : st.index.indexing ? <div className="text-[12.5px] inline-flex items-center gap-2"><Loader2 size={14} className="animate-spin" />Reading the docs…</div>
            : <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" onClick={setup}><Download size={14} />{st.chat.present && st.embed.present ? 'Read the docs' : 'Download models'}</Button>
              {st.index.lastError && <span className="text-[12px] text-red">{st.index.lastError}</span>}
            </div>}
        </Card>
      ) : (
        <>
          <Card className="!py-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-muted">
            <span className="inline-flex items-center gap-1.5"><StatusPill tone="green">ready</StatusPill></span>
            <span className="inline-flex items-center gap-1.5"><Sparkles size={13} />{st.chat.name}</span>
            <span className="inline-flex items-center gap-1.5"><Cpu size={13} />{gpu ? `${formatSize(gpu)} on the GPU` : 'GPU idle (the model loads on the first question)'}</span>
            <span className="inline-flex items-center gap-1.5"><FileText size={13} />{st.index.chunks} passages from {st.index.sources} docs</span>
          </Card>
          <Card className="!p-0 overflow-hidden">
            <div className="max-h-[calc(100vh-330px)] min-h-[300px] overflow-y-auto p-4 grid gap-4 content-start">
              {turns.length === 0 && (
                <div className="grid gap-3 justify-items-center text-center py-6">
                  <IconTile size={44}><Sparkles size={20} /></IconTile>
                  <div className="text-[15px] font-semibold">Ask about HomeCloud</div>
                  <div className="flex flex-wrap justify-center gap-2 max-w-[720px]">
                    {ASSISTANT_STARTERS.map((s) => <Button key={s} small onClick={() => void ask(s)}>{s}</Button>)}
                  </div>
                </div>
              )}
              {turns.map((t, i) => <Bubble key={i} t={t} />)}
              <div ref={end} />
            </div>
            <form className="border-t border-line p-3 flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); void ask(q); }}>
              <div className="flex-1">
                <textarea value={q} onChange={(e) => setQ(e.target.value.slice(0, ASSISTANT_LIMITS.questionChars))} rows={2} placeholder="Ask why HomeCloud does something, how a feature works, or what's running…"
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void ask(q); } }}
                  className="w-full resize-none rounded-lg bg-surface2 border border-line2 px-3 py-2 text-fg outline-none focus:border-accent text-[13.5px]" />
                <div className="text-[11px] text-faint flex justify-between"><span>Enter to send · Shift+Enter for a new line · answers can be wrong: check the sources</span><span>{q.length}/{ASSISTANT_LIMITS.questionChars}</span></div>
              </div>
              {busy ? <Button onClick={() => stop.current?.abort()}><Square size={14} />Stop</Button>
                : <Button variant="primary" disabled={!q.trim()} type="submit"><Send size={14} />Ask</Button>}
            </form>
          </Card>
        </>
      )}
    </>
  );
}

/** Text with [n] citations shown as small badges. Plain text only: no HTML from the model is ever rendered. */
function withCitations(text: string): ReactNode[] {
  return text.split(/(\[\d+\])/g).map((part, i) => (/^\[\d+\]$/.test(part)
    ? <sup key={i} className="mx-0.5 px-1 rounded bg-accent-bg text-accent text-[10.5px] font-semibold">{part.slice(1, -1)}</sup>
    : <span key={i}>{part}</span>));
}

function Bubble({ t }: { t: Turn }) {
  if (t.role === 'user') return <div className="justify-self-end max-w-[85%] rounded-2xl rounded-br-md bg-accent text-white px-3.5 py-2 text-[13.5px] whitespace-pre-wrap break-words">{t.content}</div>;
  return (
    <div className="max-w-[92%] grid gap-2">
      {(t.tools?.length ?? 0) > 0 && <div className="flex flex-wrap gap-1.5">{t.tools!.map((x, i) => <span key={i} className="inline-flex items-center gap-1 text-[11.5px] text-muted bg-surface2 border border-line rounded-full px-2 py-0.5"><Wrench size={11} />{x}</span>)}</div>}
      <div className={`rounded-2xl rounded-bl-md border px-3.5 py-2.5 text-[13.5px] leading-relaxed whitespace-pre-wrap break-words ${t.refused ? 'bg-surface2 border-line text-muted' : 'bg-surface border-line'}`}>
        {t.content ? withCitations(t.content) : t.streaming ? <span className="inline-flex items-center gap-2 text-muted"><Loader2 size={14} className="animate-spin" />{t.sources ? 'Thinking on the GPU…' : 'Searching the docs…'}</span> : null}
        {t.error && <div className="text-red text-[12.5px] mt-1">{t.error}</div>}
      </div>
      {(t.sources?.length ?? 0) > 0 && !t.streaming && (
        <div className="grid gap-1">
          {t.sources!.map((s) => (
            <div key={s.n} className="text-[11.5px] text-muted flex items-start gap-1.5">
              <span className="shrink-0 px-1 rounded bg-accent-bg text-accent font-semibold">{s.n}</span>
              <span className="break-words">{s.source} › {s.heading} <span className="text-faint">· match {Math.round(s.score * 100)}%</span></span>
            </div>
          ))}
        </div>
      )}
      {t.ms !== undefined && <div className="text-[11px] text-faint">{(t.ms / 1000).toFixed(1)} s{t.refused ? ' · not a HomeCloud question' : ''}</div>}
    </div>
  );
}
