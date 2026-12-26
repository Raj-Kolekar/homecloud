// /v1/assistant/* (ADR-0010): a local model on the GPU answers HomeCloud questions from HomeCloud's own docs
// (RAG) and a few read-only tools. Console door only (session + 2FA). One question at a time; answers stream as SSE.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ASSISTANT_LIMITS, type AssistantEvent, type AssistantSource, type AssistantStatus } from '@homecloud/shared';
import { HttpError } from '../net/store.ts';
import { cached } from '../cache.ts';
import { Knowledge, type Hit } from './knowledge.ts';
import { FORM_PROMPT, FORM_SCHEMA, WHOLE_TEMPLATE, buildTemplate, formRequest, freeVpcCidr, readForm, templateAnswer, templateRequests } from './stackwriter.ts';
import { AnswerCheck, HC_COMMANDS, HIDDEN, SECRET_WARNING, hideSecrets } from './answers.ts';
import { checkTemplate } from '../stacks/template.ts';
import { Ollama, type ChatMessage, type ToolCall, type ToolSpec } from './ollama.ts';

type Audit = (req: FastifyRequest | null, actor: string, action: string, resource: string | null, result: 'OK' | 'FAILED', detail?: string) => void;
type Log = { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };
export interface AssistantDeps {
  db: import('../db.ts').Db; audit: Audit; log: Log;
  ai: { url: string; chatModel: string; embedModel: string; knowledgeDir: string; gate?: number } | null;
  /** GET one of hc-api's own routes in-process, as `user` (the stack engine's door). */
  read: (user: string, url: string) => Promise<unknown>;
  /** The hc-ai container: its Docker status line (with "(unhealthy)" when its GPU check fails) and a restart. */
  aiContainer?: { status: () => Promise<string | null>; restart: () => Promise<void>; now?: () => number };
}

/** hc-ai lost the GPU (Windows reset or power-managed it): restart it, at most this often (no restart loop). */
const GPU_RESTART_EVERY_MS = 15 * 60_000;
/** Stopped answers nothing at all, so try sooner; the limit per day is the same. */
const STOPPED_RETRY_MS = 3 * 60_000;
/** …and at most this many a day: if the GPU never comes back, stop (no endless restarts; CLAUDE.md guard rule). */
const GPU_RESTARTS_PER_DAY = 3;

/** Below this similarity the question isn't about HomeCloud's docs: it goes to the short general mode instead of the
 *  docs (AI_GATE overrides; calibrate on the real embedding model with `node src/cli.ts assistant-eval`). */
export const GATE = 0.61; // measured 2026-12-12: weakest on-topic 0.652, strongest off-topic 0.565 (nomic-embed-text)
/** Chunks weaker than this aren't shown or used even when the question passes. */
const MIN_SOURCE = 0.4;
/** Questions about live state may score low against the docs but are answered with tools. */
const LIVE = /\b(health|healthy|running|status|right now|currently|at the moment|how many|which (instances|services|buckets|vpcs|alarms)|list|cpu|ram|memory|disk|gpu|battery|uptime|alarm)/i;

export const SYSTEM = `You are the HomeCloud Assistant, built into HomeCloud: a self-hosted "mini-AWS" running on one laptop
(Windows 11 + WSL2 + Docker). You answer questions about HomeCloud: how to use it, its design and why it was made that
way, its features, and its current state.
Rules:
- Use ONLY the context below and tool results. If they don't contain the answer, say you don't know that from
  HomeCloud's docs. Never answer questions that are not about HomeCloud.
- HomeCloud is not AWS. Give HomeCloud's own pages, commands and HC:: types. Never give AWS CloudFormation, AWS:: types
  or AWS console steps unless the context itself does.
- For live state (health, what is running, CPU, RAM, disk, alarms) call a tool instead of guessing. Tools are yours, not
  the user's: never name one or show it as a command. The user sees platform health on the Overview page.
- Be concise: short paragraphs or bullets, plain words. Never invent commands, ports, file names or numbers.
- The hc command line has only these commands: ${HC_COMMANDS.map((c) => `hc ${c}`).join(', ')}. It has no --profile.
- "aws is not recognized" means the AWS CLI isn't installed on Windows yet.
- Format with Markdown: **bold** for names that matter, and every command, code or config in a fenced code block with
  its language (\`\`\`bash, \`\`\`yaml). Don't mention the context, passages or source numbers.
- You can't change anything. If asked to, say which Console page does it. If asked to write a stack template, ask the
  user to say "build a stack template for ..." with what it should run.`;

/** Greetings and basic general questions (owner request 2026-12-12): short, no tools, no HomeCloud context. */
export const GENERAL = `You are the HomeCloud Assistant, a friendly helper built into HomeCloud (a self-hosted "mini-AWS" on
one laptop). This message is small talk or a general question, not something HomeCloud's docs cover.
- Greetings, thanks, "who are you": reply warmly in one or two sentences. You're the HomeCloud Assistant: you explain
  how HomeCloud works and why, check what it's running, and answer quick general questions.
- General knowledge: answer in at most three short sentences from what you know. If you're not sure, say so. Never make
  up facts, numbers, names or links.
- You have no HomeCloud docs in this mode, so don't state details about how HomeCloud is built.
- Politely decline anything harmful or unsafe.
- If asked for an essay, story, poem, long list or code, don't write it: reply in one or two sentences that you keep
  general answers short, and offer a two-sentence summary instead.`;
const GENERAL_TOKENS = 250;
const FORM_TOKENS = 600;
/** The model reads 4,096 tokens. Older messages are dropped, newest kept, so the docs and the question always fit. */
const HISTORY_CHARS = 3000;
export function recentHistory(messages: { role: 'user' | 'assistant'; content: string }[], max: number, chars = HISTORY_CHARS): ChatMessage[] {
  const out: ChatMessage[] = [];
  let left = chars;
  for (const m of messages.slice(-max).reverse()) {
    if (left < 100) break;
    // Never hand an old template back to the model: it copies it, mistakes included (found live 2026-12-16).
    const content = m.role === 'assistant' && WHOLE_TEMPLATE.test(m.content) ? '(a stack template)' : m.content.slice(0, Math.min(1500, left));
    left -= content.length;
    out.unshift({ role: m.role, content });
  }
  return out;
}
const THANKS = /^\s*(thanks?|thank you|thx|ty|hi|hello|hey|bye|good (morning|evening|night)|great|nice|cool|awesome|perfect)\b/i;
/** "yes", "and the limits?", "why?" mean nothing on their own: search with the question before them too. */
export function searchText(messages: { role: string; content: string }[]): string {
  const users = messages.filter((m) => m.role === 'user').map((m) => m.content.trim());
  const now = users.at(-1)!, before = users.at(-2);
  return before && !THANKS.test(now) && now.split(/\s+/).length <= 6 ? `${before.slice(0, 600)}\n${now}` : now;
}
/** Time to answer once the model is in memory (loading has its own budget). */
const ANSWER_MS = 90_000;

const TOOLS: ToolSpec[] = [
  { type: 'function', function: { name: 'platform_status', description: "Health of HomeCloud's own services (hc-api, hc-lb, Garage, metrics, logs, KMS, ...).", parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'list_resources', description: 'List resources the user has in HomeCloud, with their state.', parameters: { type: 'object', properties: { kind: { type: 'string', enum: ['instances', 'services', 'vpcs', 'subnets', 'buckets', 'volumes', 'alarms'] } }, required: ['kind'] } } },
  { type: 'function', function: { name: 'host_summary', description: "The laptop right now: CPU, RAM, disk, GPU, battery, uptime.", parameters: { type: 'object', properties: {} } } },
];

const pick = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((k) => o[k] !== undefined && o[k] !== null).map((k) => [k, o[k]]));
const FIELDS: Record<string, string[]> = {
  instances: ['name', 'state', 'desired', 'image', 'size', 'ip'], services: ['name', 'state', 'desiredCount', 'image', 'port'],
  vpcs: ['name', 'cidr', 'state'], subnets: ['name', 'cidr', 'type', 'state'], buckets: ['name', 'objects', 'bytes', 'quotaBytes', 'versioning'],
  volumes: ['name', 'state', 'quotaBytes', 'instanceName'], alarms: ['name', 'state', 'comparison', 'threshold'],
};

export function registerAssistantRoutes(app: FastifyInstance, d: AssistantDeps): { start: () => void; stop: () => void; gpuWatch: () => Promise<'ok' | 'restarted' | 'waiting' | 'gave-up'> } {
  const ollama = d.ai ? new Ollama(d.ai.url) : null;
  // ---------------------------------------------------------- GPU watchdog (found live 2026-12-12)
  // Inside a WSL container the GPU can be cut off ("GPU access blocked by the operating system") while the container
  // keeps running. Ollama then silently runs the model on the CPU in a 1-CPU, 3 GB box: minutes per answer, memory
  // thrash that stalls the whole VM (hc-agent's pushes time out). hc-ai's healthcheck runs nvidia-smi, so it turns
  // unhealthy; this restarts it, which gives it the GPU back. At most once per 15 minutes; audited.
  let gpuLost = false, gpuTimer: NodeJS.Timeout | null = null, lastGpuRestart = 0, gaveUp = false;
  let gpuRestarts: number[] = [];
  let watchingSince = 0, restartFailed = false;
  const gpuWatch = async (): Promise<'ok' | 'restarted' | 'waiting' | 'gave-up'> => {
    const c = d.aiContainer;
    if (!c) return 'ok';
    const status = await c.status();
    const now = c.now?.() ?? Date.now();
    watchingSince ||= now;
    gpuLost = !!status && /\(unhealthy\)/.test(status);
    // Stopped counts too when it isn't the owner's doing: our own restart didn't finish, or the laptop just started and hc-ai
    // didn't come along (2026-12-17: down for three hours). Somebody who stops it later, to free memory, is left alone.
    const stopped = !!status && /^(exited|created|dead)/i.test(status) && (restartFailed || now - watchingSince < 10 * 60_000);
    if (!gpuLost && !stopped) { gaveUp = false; if (status && /^up/i.test(status)) restartFailed = false; return 'ok'; }
    // A loading model keeps hc-ai too busy for its own health check. Restarting it then only starts the loading over.
    if (gpuLost && warming) return 'waiting';
    if (now - lastGpuRestart < (stopped ? STOPPED_RETRY_MS : GPU_RESTART_EVERY_MS)) return 'waiting';
    gpuRestarts = gpuRestarts.filter((t) => now - t < 86_400_000);
    if (gpuRestarts.length >= GPU_RESTARTS_PER_DAY) {
      if (!gaveUp) d.audit(null, 'assistant', 'RestartModelServer', 'hc-ai', 'FAILED', `GPU still unreachable after ${GPU_RESTARTS_PER_DAY} restarts today; stopped trying. Restart WSL (wsl --shutdown) or the laptop.`);
      gaveUp = true;
      return 'gave-up';
    }
    gpuRestarts.push(now);
    lastGpuRestart = now;
    d.log.warn({ status }, stopped ? 'assistant: hc-ai is stopped; starting it' : 'assistant: hc-ai is unhealthy (GPU check failed); restarting it');
    try { await c.restart(); restartFailed = false; d.audit(null, 'assistant', 'RestartModelServer', 'hc-ai', 'OK', stopped ? 'it was stopped; started again' : 'GPU check failed (WSL GPU access lost); restarted to reconnect it'); }
    catch (e) { restartFailed = true; d.audit(null, 'assistant', 'RestartModelServer', 'hc-ai', 'FAILED', (e as Error).message.slice(0, 200)); }
    return 'restarted';
  };
  const knowledge = d.ai && ollama ? new Knowledge(d.db, ollama, d.ai.embedModel, d.ai.knowledgeDir) : null;
  let pull: AssistantStatus['pull'] = null;
  let settingUp = false;
  let busy = false;
  const asked = new Map<string, number[]>();

  const has = (names: string[], model: string) => names.some((n) => n === model || n === `${model}:latest`);
  const status = cached(async (): Promise<AssistantStatus> => {
    const none = { name: d.ai?.chatModel ?? '', present: false, sizeBytes: null };
    const index = { ...(knowledge?.size ?? { chunks: 0, sources: 0 }), indexing: !!knowledge?.indexing, lastError: knowledge?.lastError ?? null, builtAt: knowledge?.builtAt ?? null };
    if (!d.ai || !ollama) return { state: 'off', detail: 'The Assistant is not set up on this host (no AI_URL).', chat: none, embed: { ...none, name: '' }, loaded: [], index, pull };
    try {
      const [tags, ps] = await Promise.all([ollama.tags(), ollama.ps().catch(() => [])]);
      const m = (name: string) => { const t = tags.find((x) => x.name === name || x.name === `${name}:latest`); return { name, present: !!t, sizeBytes: t?.size ?? null }; };
      const chat = m(d.ai.chatModel), embed = m(d.ai.embedModel);
      const ready = chat.present && embed.present && index.chunks > 0;
      return {
        state: ready ? 'ready' : 'setup', detail: ready ? null : !chat.present || !embed.present ? 'Download the models to start (about 2.3 GB, once).' : 'Reading the docs…',
        chat, embed, loaded: ps.map((x) => ({ name: x.name, sizeBytes: x.size, vramBytes: x.size_vram })), index, pull,
      };
    } catch (e) {
      // No answer isn't the same as "not running". While it loads the model on a laptop short of memory, hc-ai can take longer
      // than the 5 s we wait. The Console said "isn't running" then; the owner restarted it, and the loading began again
      // (2026-12-17). Docker knows whether it runs.
      const line = d.aiContainer ? await d.aiContainer.status().catch(() => null) : undefined;
      if (line && /^up/i.test(line) && index.chunks > 0) {
        const known = (name: string) => ({ name, present: true, sizeBytes: null });
        return {
          state: 'ready', detail: null, busy: /starting/i.test(line) && !warming ? 'hc-ai is starting.' : 'hc-ai is loading the AI model. That takes 1 to 4 minutes when Windows is low on memory. Don\'t restart it: the loading would start over.',
          chat: known(d.ai.chatModel), embed: known(d.ai.embedModel), loaded: [], index, pull,
        };
      }
      const why = line === undefined || (line && /^up/i.test(line)) ? `It does not answer (${(e as Error).message.slice(0, 120)}).`
        : line ? `Its container is stopped (${line}). Start it on the Hardware page: Restart a platform service → hc-ai.`
          : 'Its container does not exist. Make it in WSL with the command below.';
      return { state: 'down', detail: `hc-ai is not running. ${why}`, chat: none, embed: { ...none, name: d.ai.embedModel }, loaded: [], index, pull };
    }
  }, 3000);

  const need = () => { if (!d.ai || !ollama || !knowledge) throw new HttpError(503, 'The Assistant is not set up on this host.'); return { ai: d.ai, ollama, knowledge }; };

  /** Reads the docs into the index if the models are there (at start, after setup, and every 30 min while empty). */
  const index = async () => {
    if (!knowledge || !d.ai || !ollama) return;
    try {
      const names = (await ollama.tags()).map((t) => t.name);
      if (!has(names, d.ai.embedModel)) return;
      const r = await knowledge.sync();
      if (r.added || r.removed) d.log.info({ ...r, chunks: knowledge.size.chunks }, 'assistant: docs indexed');
    } catch (e) { d.log.warn({ err: (e as Error).message }, 'assistant: indexing failed (will try again in 5 min)'); }
    status.refresh().catch(() => {});
  };

  app.get('/v1/assistant/status', () => status());

  // A cold model takes ~45 s to load (measured 2026-12-12), and it unloads after 30 idle minutes. Opening the chat starts
  // loading it, so it's usually ready by the time the question is typed. One load at a time; a loaded model is a no-op.
  // Both models count: the search model (small) and the chat model. Warming only the chat model left the search model
  // to load cold inside the question, a second load on a laptop already near its Windows memory limit (2026-12-13).
  let warming: Promise<void> | null = null;
  const loadedModels = async (): Promise<string[]> => (await need().ollama.ps().catch(() => [])).map((m) => m.name);
  const isLoaded = async (): Promise<boolean> => {
    const { ai } = need();
    const names = await loadedModels();
    return has(names, ai.chatModel) && has(names, ai.embedModel);
  };
  const warm = (): Promise<void> => {
    const { ai, ollama: o } = need();
    warming ??= (async () => {
      const names = await loadedModels();
      if (!has(names, ai.embedModel)) await o.embed(ai.embedModel, ['warm-up']);
      if (!has(names, ai.chatModel)) await o.load(ai.chatModel);
    })()
      .catch((e) => { d.log.warn({ err: (e as Error).message }, 'assistant: loading the model failed'); })
      .finally(() => { warming = null; });
    return warming;
  };
  app.post('/v1/assistant/warm', async () => {
    if ((await status()).state !== 'ready') return { loaded: false };
    const loaded = await isLoaded();
    if (!loaded) void warm();
    return { loaded };
  });

  /** Downloads whatever model is missing, then indexes the docs. Runs in the background; progress shows in status. */
  app.post('/v1/assistant/setup', async (req) => {
    const { ai, ollama: o } = need();
    if (pull || settingUp) throw new HttpError(409, pull ? `Already downloading ${pull.model}.` : 'Setup is already starting.');
    settingUp = true; // set before the first await, so a double click can't start two downloads
    const names = (await o.tags().catch(() => { settingUp = false; throw new HttpError(503, 'hc-ai is not reachable.'); })).map((t) => t.name);
    const missing = [ai.embedModel, ai.chatModel].filter((m) => !has(names, m));
    d.audit(req, req.user!.username, 'SetupAssistant', 'hc-ai', 'OK', missing.length ? `downloading ${missing.join(', ')}` : 'models present; indexing');
    void (async () => {
      try {
        for (const m of missing) {
          pull = { model: m, status: 'starting', completed: 0, total: 0 };
          await o.pull(m, (p) => { pull = { model: m, status: p.status, completed: p.completed ?? pull?.completed ?? 0, total: p.total ?? pull?.total ?? 0 }; });
        }
        pull = null;
        await index();
      } catch (e) {
        pull = null;
        d.log.warn({ err: (e as Error).message }, 'assistant: setup failed');
        d.audit(null, 'assistant', 'SetupAssistant', 'hc-ai', 'FAILED', (e as Error).message.slice(0, 200));
      }
      settingUp = false;
      status.refresh().catch(() => {});
    })();
    return { started: true, downloading: missing };
  });

  app.post('/v1/assistant/chat', async (req, reply) => {
    const { ai, ollama: o, knowledge: k } = need();
    const body = z.object({
      messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(16_000) })).min(1).max(40),
      // The floating help chat says which Console page it's on; used for search and as a hint, never as instructions.
      page: z.object({ key: z.string().regex(/^[a-z0-9/-]{1,60}$/), label: z.string().max(60).regex(/^[^\x00-\x1f]*$/), about: z.string().max(240).regex(/^[^\x00-\x1f]*$/).optional() }).optional(),
    }).parse(req.body);
    const user = req.user!.username;
    const now = Date.now();
    const recent = (asked.get(user) ?? []).filter((t) => now - t < 600_000);
    // A pasted terminal often holds a real key. Nothing after this line sees it: not the model, the search or the audit log.
    body.messages = body.messages.map((m) => ({ ...m, content: hideSecrets(m.content) }));
    const question = body.messages.at(-1)!;
    if (question.role !== 'user' || !question.content.trim()) throw new HttpError(400, 'Ask a question.');
    if (question.content.length > ASSISTANT_LIMITS.questionChars) throw new HttpError(400, `Keep questions under ${ASSISTANT_LIMITS.questionChars} characters.`);
    if (recent.length >= ASSISTANT_LIMITS.perTenMinutes) throw new HttpError(429, `That's ${ASSISTANT_LIMITS.perTenMinutes} questions in 10 minutes; the laptop needs a breather. Try again in a few minutes.`);
    if (busy) throw new HttpError(409, 'The Assistant is answering another question. Try again in a moment.');
    if (gpuLost) throw new HttpError(503, gaveUp ? 'hc-ai can\'t reach the GPU, even after restarts. Restart WSL (wsl --shutdown) or the laptop.' : 'hc-ai has lost the GPU (Windows reset it). HomeCloud is restarting it; try again in a minute.');
    if (!k.size.chunks) throw new HttpError(409, 'The Assistant has not read the docs yet. Open Assistant → Set up.');
    busy = true;
    asked.set(user, [...recent, now]);

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
    const send = (e: AssistantEvent) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(e)}\n\n`); };
    const say = (text: string) => { if (text) send({ type: 'token', text }); };
    const abort = new AbortController();
    // The browser went away (Stop, closed tab): stop. A request's own 'close' fires once its body is read, so it's the
    // response that tells us the client disconnected.
    res.on('close', () => { if (!res.writableEnded) abort.abort(); });
    const gone = new Promise<void>((r) => abort.signal.addEventListener('abort', () => r(), { once: true }));
    let timer: NodeJS.Timeout | undefined, timedOut = false;
    let tokens = 0, general = false;
    try {
      // Cold models get their own budget (up to 3 min) and the user is told; the 90 s limit is for answering only.
      // Checked before the search, which needs the search model loaded too.
      if (!abort.signal.aborted && (warming || !(await isLoaded()))) { // a warm-up already loading counts as cold
        send({ type: 'loading' });
        await Promise.race([warm(), gone]);
      }
      if (abort.signal.aborted) throw new Error('stopped');
      // A stack template: the model only says what to run; HomeCloud writes the template and checks it (stackwriter.ts).
      const writeTemplate = async (requests: string[]) => {
        send({ type: 'building' });
        const r = await o.form({ model: ai.chatModel, schema: FORM_SCHEMA, maxTokens: FORM_TOKENS, signal: abort.signal, messages: [{ role: 'system', content: FORM_PROMPT }, { role: 'user', content: formRequest(requests) }] });
        tokens += r.tokens;
        // Live facts make it fit this laptop: a VPC range and a stack name nobody uses, and the memory still free.
        const [vpcs, quota, stacks] = await Promise.all([
          d.read(user, '/v1/vpcs').catch(() => []) as Promise<{ name: string; cidr: string }[]>,
          d.read(user, '/v1/quota').catch(() => null) as Promise<{ free: { memBytes: number } } | null>,
          d.read(user, '/v1/stacks').catch(() => []) as Promise<{ name: string }[]>,
        ]);
        const built = buildTemplate(readForm(r.json, requests), { cidr: freeVpcCidr(vpcs), said: requests.join('\n'), taken: stacks.map((s) => s.name) });
        const check = checkTemplate(built.yaml);
        if (!check.ok) throw new Error(`the template did not pass its own check (${check.errors[0]})`);
        send({ type: 'token', text: templateAnswer(built, quota?.free.memBytes ?? null) });
        send({ type: 'done', ms: Date.now() - now, tokens, refused: false, general: false });
        d.audit(req, user, 'AskAssistant', 'hc-ai', 'OK', `template · ${question.content.slice(0, 160)}`);
      };
      const requests = templateRequests(body.messages);
      if (requests) {
        timer = setTimeout(() => { timedOut = true; abort.abort(); }, ANSWER_MS);
        await writeTemplate(requests);
        return;
      }
      // "What does this do?" on the Buckets page means buckets: the page name joins the search, not the question.
      const hits: Hit[] = await k.search(body.page ? `${body.page.label}: ${searchText(body.messages)}` : searchText(body.messages), 5);
      if (abort.signal.aborted) throw new Error('stopped');
      timer = setTimeout(() => { timedOut = true; abort.abort(); }, ANSWER_MS);
      const best = Math.max(0, ...hits.map((h) => h.score)); // the cut-off stays on meaning (measured, ADR-0010)
      if (best < (ai.gate ?? GATE) && !LIVE.test(question.content)) {
        // Not in the docs: a short general answer (greetings, basic facts). No tools, no HomeCloud context.
        general = true;
        send({ type: 'sources', sources: [] });
        const history = recentHistory(body.messages.slice(0, -1), 4);
        let text = '';
        const check = new AnswerCheck();
        for await (const c of o.chat({ model: ai.chatModel, messages: [{ role: 'system', content: GENERAL }, ...history, { role: 'user', content: question.content }], maxTokens: GENERAL_TOKENS, signal: abort.signal })) {
          if (c.message?.content) {
            text += c.message.content;
            if (WHOLE_TEMPLATE.test(text)) { await writeTemplate([question.content]); return; }
            say(check.push(c.message.content));
          }
          if (c.eval_count) tokens += c.eval_count;
        }
        say(check.end());
      } else {
        // A passage is used if it's close in meaning, or the strongest keyword match (exact terms the question uses).
        const used = hits.filter((h) => h.score >= Math.min(MIN_SOURCE, ai.gate ?? GATE) || h.keyword >= 0.6);
        const sources: AssistantSource[] = used.map((h, i) => ({ n: i + 1, source: h.source, heading: h.heading, score: h.score }));
        send({ type: 'sources', sources });
        const context = used.map((h) => `### ${h.heading} (${h.source})\n${h.text}`).join('\n\n') || '(no matching docs)';
        const history = recentHistory(body.messages.slice(0, -1), ASSISTANT_LIMITS.historyMessages);
        const where = body.page ? `\n\nThe user is looking at the Console page "${body.page.label}"${body.page.about ? ` (${body.page.about})` : ''}. "This page" or "here" means that page.` : '';
        const messages: ChatMessage[] = [{ role: 'system', content: `${SYSTEM}${where}\n\nContext:\n${context}` }, ...history, { role: 'user', content: question.content }];
        for (let round = 0; round <= ASSISTANT_LIMITS.toolCalls; round++) {
          const calls: ToolCall[] = [];
          let text = '';
          const check = new AnswerCheck();
          for await (const c of o.chat({ model: ai.chatModel, messages, tools: round < ASSISTANT_LIMITS.toolCalls ? TOOLS : undefined, maxTokens: ASSISTANT_LIMITS.answerTokens, signal: abort.signal })) {
            if (c.message?.content) {
              text += c.message.content;
              // The model started writing a whole template itself, whatever the question looked like. It gets those wrong,
              // so stop it and let HomeCloud write one ('building' clears what was shown so far).
              if (WHOLE_TEMPLATE.test(text)) { await writeTemplate([question.content]); return; }
              say(check.push(c.message.content));
            }
            if (c.message?.tool_calls?.length) calls.push(...c.message.tool_calls);
            if (c.eval_count) tokens += c.eval_count;
          }
          say(check.end());
          if (!calls.length) break;
          messages.push({ role: 'assistant', content: '', tool_calls: calls });
          for (const call of calls.slice(0, ASSISTANT_LIMITS.toolCalls)) {
            send({ type: 'tool', name: call.function.name, args: call.function.arguments ?? {} });
            messages.push({ role: 'tool', tool_name: call.function.name, content: await runTool(user, call) });
          }
        }
      }
      if (question.content.includes(HIDDEN)) say(`\n\n${SECRET_WARNING}`);
      send({ type: 'done', ms: Date.now() - now, tokens, refused: false, general });
      d.audit(req, user, 'AskAssistant', 'hc-ai', 'OK', `${general ? 'general · ' : ''}${question.content.slice(0, 160)}`);
    } catch (e) {
      const msg = timedOut ? `Stopped: the answer took longer than ${ANSWER_MS / 1000} s. Try a shorter question.`
        : abort.signal.aborted ? 'Stopped.' : `The Assistant failed: ${(e as Error).message.slice(0, 200)}`;
      send({ type: 'error', message: msg });
      d.audit(req, user, 'AskAssistant', 'hc-ai', 'FAILED', msg.slice(0, 200));
    } finally {
      clearTimeout(timer);
      busy = false;
      res.end();
    }
  });

  /** Runs one read-only tool; always returns text for the model (errors included), never secret values. */
  async function runTool(user: string, call: ToolCall): Promise<string> {
    try {
      const name = call.function.name, args = call.function.arguments ?? {};
      if (name === 'platform_status') {
        const h = (await d.read(user, '/v1/platform/health')) as { name: string; state: string; detail?: string | null }[];
        return JSON.stringify(h.map((x) => pick(x, ['name', 'state', 'detail'])));
      }
      if (name === 'host_summary') {
        const v = (await d.read(user, '/v1/host')) as { snapshot?: Record<string, unknown> | null; wsl?: Record<string, unknown>; limits?: Record<string, unknown> };
        const s = (v.snapshot ?? {}) as Record<string, Record<string, unknown> | undefined>;
        return JSON.stringify({ cpuPercent: s.cpu?.total, ram: s.memory, disk: s.disk ? pick(s.disk, ['totalBytes', 'freeBytes']) : null, gpu: s.gpu, battery: s.battery, uptimeSec: s.host?.uptimeSec, wslVm: v.wsl, limits: v.limits });
      }
      if (name === 'list_resources') {
        const kind = String(args.kind ?? '');
        if (!Object.hasOwn(FIELDS, kind)) return `Unknown kind "${kind}". Use one of: ${Object.keys(FIELDS).join(', ')}.`;
        const rows = (await d.read(user, `/v1/${kind}`)) as Record<string, unknown>[];
        return JSON.stringify({ count: rows.length, items: rows.slice(0, 20).map((r) => pick(r, FIELDS[kind]!)) });
      }
      return `There is no tool called ${name}.`;
    } catch (e) { return `The tool failed: ${(e as Error).message.slice(0, 200)}`; }
  }

  let timer: NodeJS.Timeout | null = null;
  return {
    // At start hc-ai may still be booting (deploys restart both): retry every 5 min until one sync succeeds, so changed
    // docs are never left unindexed. Never faster than that, and nothing at all once it worked.
    start: () => {
      void index();
      timer = setInterval(() => { if (!knowledge?.builtAt) void index(); }, 5 * 60_000);
      if (d.aiContainer) gpuTimer = setInterval(() => { void gpuWatch().catch(() => {}); }, 60_000);
    },
    stop: () => { if (timer) clearInterval(timer); if (gpuTimer) clearInterval(gpuTimer); },
    gpuWatch,
  };
}
