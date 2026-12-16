// A small client for Ollama (hc-ai): model list, what's loaded, pulling, embeddings and streaming chat with tools.
// Every call has a timeout; nothing retries on its own (callers decide).

export interface ChatMessage { role: 'system' | 'user' | 'assistant' | 'tool'; content: string; tool_calls?: ToolCall[]; tool_name?: string }
export interface ToolCall { function: { name: string; arguments: Record<string, unknown> } }
export interface ToolSpec { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }
export interface ChatChunk { message?: { content?: string; tool_calls?: ToolCall[] }; done?: boolean; eval_count?: number; error?: string }

/**
 * Every call that can load a model asks for a memory-mapped load: measured with the GPU (2026-12-12), 384 MB of real
 * memory instead of 623 MB, and a faster load. (The VM stalls that day came from hc-ai losing the GPU and running the
 * model on the CPU; see the GPU watchdog in routes.ts and ADR-0010.)
 */
const LOAD = { use_mmap: true } as const;
/** How long a model stays loaded after its last use. Cheap now that it's mapped (ADR-0010 update). */
export const KEEP_ALIVE = '30m';

export class Ollama {
  private url: string;
  constructor(url: string) { this.url = url.replace(/\/$/, ''); }

  private async json<T>(path: string, body?: unknown, timeoutMs = 10_000): Promise<T> {
    const r = await fetch(`${this.url}${path}`, {
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(timeoutMs),
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    if (!r.ok) throw new Error(`hc-ai ${path}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    return (await r.json()) as T;
  }

  /** Models on disk (name → size). */
  async tags(): Promise<{ name: string; size: number }[]> {
    return (await this.json<{ models: { name: string; size: number }[] }>('/api/tags', undefined, 5000)).models ?? [];
  }

  /** Models in memory right now, and how much of each is on the GPU. */
  async ps(): Promise<{ name: string; size: number; size_vram: number }[]> {
    return (await this.json<{ models: { name: string; size: number; size_vram: number }[] }>('/api/ps', undefined, 5000)).models ?? [];
  }

  /** Downloads a model, calling `progress` with Ollama's status lines. Up to an hour (the chat model is ~1.9 GB). */
  async pull(model: string, progress: (p: { status: string; completed?: number; total?: number }) => void): Promise<void> {
    const r = await fetch(`${this.url}/api/pull`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, stream: true }), signal: AbortSignal.timeout(3600_000) });
    if (!r.ok || !r.body) throw new Error(`pull ${model}: HTTP ${r.status}`);
    for await (const line of lines(r.body)) {
      const p = JSON.parse(line) as { status?: string; completed?: number; total?: number; error?: string };
      if (p.error) throw new Error(`pull ${model}: ${p.error}`);
      progress({ status: p.status ?? '', completed: p.completed, total: p.total });
    }
  }

  /**
   * Loads a model into memory without answering anything. Cold, this takes ~45 s on the laptop (1.8 GiB of weights
   * from the WSL disk); warm, it returns at once. When Windows is nearly out of RAM it
   * takes 2 to 3.5 minutes (measured 2026-12-16), so it gets 5; giving up earlier only throws the work away.
   */
  async load(model: string, signal?: AbortSignal): Promise<void> {
    const limit = AbortSignal.timeout(300_000);
    const r = await fetch(`${this.url}/api/generate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, keep_alive: KEEP_ALIVE, options: LOAD }),
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
    if (!r.ok) throw new Error(`hc-ai load ${model}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    await r.text();
  }

  async embed(model: string, input: string[]): Promise<number[][]> {
    return (await this.json<{ embeddings: number[][] }>('/api/embed', { model, input, keep_alive: KEEP_ALIVE, options: LOAD }, 120_000)).embeddings;
  }

  /** One answer in exactly the shape of `schema` (JSON text). Temperature 0: the same request gives the same form. */
  async form(o: { model: string; messages: ChatMessage[]; schema: object; maxTokens: number; signal: AbortSignal }): Promise<{ json: string; tokens: number }> {
    const r = await fetch(`${this.url}/api/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: o.signal,
      body: JSON.stringify({ model: o.model, messages: o.messages, format: o.schema, stream: false, keep_alive: KEEP_ALIVE, options: { ...LOAD, temperature: 0, num_predict: o.maxTokens } }),
    });
    if (!r.ok) throw new Error(`hc-ai form: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    const j = (await r.json()) as ChatChunk;
    return { json: j.message?.content ?? '', tokens: j.eval_count ?? 0 };
  }

  /** Streams a chat answer chunk by chunk (tool calls arrive as a chunk with message.tool_calls). */
  async *chat(o: { model: string; messages: ChatMessage[]; tools?: ToolSpec[]; maxTokens: number; signal: AbortSignal }): AsyncGenerator<ChatChunk> {
    const r = await fetch(`${this.url}/api/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: o.signal,
      body: JSON.stringify({ model: o.model, messages: o.messages, tools: o.tools, stream: true, keep_alive: KEEP_ALIVE, options: { ...LOAD, temperature: 0.2, num_predict: o.maxTokens } }),
    });
    if (!r.ok || !r.body) throw new Error(`hc-ai chat: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    for await (const line of lines(r.body)) {
      const c = JSON.parse(line) as ChatChunk;
      if (c.error) throw new Error(`hc-ai: ${c.error}`);
      yield c;
    }
  }
}

/** Newline-delimited JSON from a streamed body. */
async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const dec = new TextDecoder();
  let buf = '';
  for await (const part of body as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(part, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (l) yield l;
    }
  }
  if (buf.trim()) yield buf.trim();
}
