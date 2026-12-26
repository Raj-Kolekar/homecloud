// ADR-0010: the HomeCloud Assistant. Asks a local model on the laptop's GPU about HomeCloud; it answers from
// HomeCloud's own docs and can read live status through read-only tools. Answers are shown as formatted text (never
// HTML), so nothing a model writes can run in the page.
import { useEffect, useState } from 'react';
import { Cpu, Download, FileText, Loader2, RotateCcw, Sparkles } from 'lucide-react';
import { ASSISTANT_STARTERS, formatSize, type AssistantStatus } from '@homecloud/shared';
import { api } from '../api.ts';
import { Button, Card, IconTile, PageHeader, Skeleton, StatusPill } from '../components/ui.tsx';
import { useApp } from '../components/overlays.tsx';
import { ChatBubble, ChatInput, ChatScroll, useAssistantChat, warmAssistant } from '../components/assistant-chat.tsx';
import { usePoll } from '../poll.ts';

export function AssistantPage() {
  const { toast } = useApp();
  const [st, setSt] = useState<AssistantStatus | null>(null);
  const chat = useAssistantChat();
  const { turns, busy } = chat;
  const settingUp = !!st?.pull || !!st?.index.indexing;
  const reload = usePoll(async (alive) => { const s = await api<AssistantStatus>('/v1/assistant/status').catch(() => null); if (alive() && s) setSt(s); }, settingUp ? 2000 : st?.busy ? 5000 : 30_000, [settingUp, st?.busy]);
  useEffect(() => { if (!busy) reload(); }, [busy, reload]);
  useEffect(() => { if (st?.state === 'ready') warmAssistant(); }, [st?.state]);
  const ask = (q: string) => void chat.ask(q);

  async function setup() {
    try { const r = await api<{ downloading: string[] }>('/v1/assistant/setup', { method: 'POST' }); toast(r.downloading.length ? `Downloading ${r.downloading.join(' and ')}` : 'Reading the docs'); reload(); }
    catch (e) { toast((e as Error).message, 'error'); }
  }

  const gpu = st?.loaded.reduce((n, m) => n + m.vramBytes, 0) ?? 0;
  return (
    <>
      <PageHeader title="Assistant" sub="Ask how to do something, why it works that way, what's running now, or for a stack template. AWS: Amazon Q"
        actions={turns.length > 0 && <Button onClick={chat.reset}><RotateCcw size={14} />New chat</Button>} />
      {!st ? <Skeleton className="h-40" /> : st.state === 'off' || st.state === 'down' ? (
        <Card className="grid gap-2">
          <div className="font-semibold">The Assistant isn't running</div>
          <div className="text-[12.5px] text-muted">{st.detail}</div>
          <div className="text-[12.5px] text-muted">It needs an NVIDIA GPU. If its container doesn't exist yet, create it once in WSL:</div>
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
            <span className="inline-flex items-center gap-1.5">{st.busy ? <StatusPill tone="amber">loading</StatusPill> : <StatusPill tone="green">ready</StatusPill>}</span>
            <span className="inline-flex items-center gap-1.5"><Sparkles size={13} />{st.chat.name}</span>
            <span className="inline-flex items-center gap-1.5"><Cpu size={13} />{gpu ? `${formatSize(gpu)} on the GPU` : 'GPU idle (the model loads on the first question)'}</span>
            <span className="inline-flex items-center gap-1.5"><FileText size={13} />{st.index.chunks} passages from {st.index.sources} docs</span>
          </Card>
          {st.busy && <Card className="!py-2.5 border-amber text-[12.5px]">{st.busy} You can already type your question; it is answered as soon as the model is ready.</Card>}
          <Card className="!p-0 overflow-hidden">
            <ChatScroll turns={turns} className="max-h-[calc(100vh-390px)] min-h-[300px]"><div className="p-4 grid gap-4 content-start">
              {turns.length === 0 && (
                <div className="grid gap-3 justify-items-center text-center py-6">
                  <IconTile size={44}><Sparkles size={20} /></IconTile>
                  <div className="text-[15px] font-semibold">Ask about HomeCloud</div>
                  <div className="flex flex-wrap justify-center gap-2 max-w-[720px]">
                    {ASSISTANT_STARTERS.map((s) => <Button key={s} small className="!whitespace-normal !h-auto min-h-7 py-1 text-left max-w-full" onClick={() => ask(s)}>{s}</Button>)}
                  </div>
                </div>
              )}
              {turns.map((t, i) => <ChatBubble key={i} t={t} />)}
            </div></ChatScroll>
            <ChatInput busy={busy} onAsk={ask} onStop={chat.stop} placeholder="Ask why HomeCloud does something, how a feature works, or what's running…" />
          </Card>
        </>
      )}
    </>
  );
}
