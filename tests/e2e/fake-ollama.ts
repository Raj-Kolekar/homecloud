// A pretend Ollama (hc-ai) for tests and the throwaway e2e stack: model list/pull, word-based embeddings (texts that
// share words score high, so retrieval behaves), and a streaming chat that calls a tool for live-state questions.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const DIM = 256;
function embed(text: string): number[] {
  const v = new Array<number>(DIM).fill(0);
  const words = text.toLowerCase().replace(/^search_(document|query):/, '').match(/[a-z0-9]{3,}/g) ?? [];
  for (const w of words) {
    let h = 2166136261;
    for (const ch of w) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    v[(h >>> 0) % DIM]! += 1;
  }
  return v;
}

/** loadMs: how long loading a cold model takes (the real one: ~45 s). POST /__unload drops loaded models (tests only). */
export async function fakeOllama(o: { models?: string[]; loadMs?: number } = {}) {
  let epoch = 0; // bumped by /__unload, so a load still in flight doesn't mark the model loaded afterwards
  const models = new Set(o.models ?? []);
  const loaded = new Set<string>();
  const calls = { chat: 0, embed: 0, load: 0, form: 0, lastChat: null as null | { messages: { role: string; content: string }[]; tools?: unknown[]; format?: unknown } };
  const body = async (req: import('node:http').IncomingMessage) => { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; };
  const server = createServer(async (req, res) => {
    const url = req.url ?? '';
    const json = (x: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(x)); };
    if (url === '/api/tags') return json({ models: [...models].map((name) => ({ name: name.includes(':') ? name : `${name}:latest`, size: 1_000_000 })) });
    if (url === '/__unload') { loaded.clear(); epoch++; res.writeHead(204); return res.end(); }
    if (url === '/api/ps') return json({ models: [...loaded].map((name) => ({ name, size: 1, size_vram: 1 })) });
    const b = await body(req);
    if (url === '/api/pull') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      for (const [completed, status] of [[0, 'pulling manifest'], [50, 'downloading'], [100, 'success']] as const) res.write(`${JSON.stringify({ status, completed, total: 100 })}\n`);
      models.add(b.model);
      return res.end();
    }
    if (url === '/api/generate') {
      calls.load++;
      const e = epoch;
      if (!loaded.has(b.model) && o.loadMs) await new Promise((r) => setTimeout(r, o.loadMs));
      if (e === epoch) loaded.add(b.model);
      return json({ model: b.model, done: true });
    }
    if (url === '/api/embed') { calls.embed++; loaded.add(b.model); return json({ embeddings: (b.input as string[]).map(embed) }); } // real Ollama keeps it loaded too
    if (url === '/api/chat') {
      calls.chat++;
      calls.lastChat = b;
      loaded.add(b.model);
      const msgs = b.messages as { role: string; content: string }[];
      const q = [...msgs].reverse().find((m) => m.role === 'user')?.content ?? '';
      // A structured answer was asked for: the template form. Like the real model, it gets the role of a website wrong.
      if (b.format) {
        calls.form++;
        return json({ message: { role: 'assistant', content: JSON.stringify({ name: 'template-stack', apps: [{ name: 'web', role: 'api', image: '', port: 0, copies: /3 copies/.test(q) ? 3 : 1, size: 'auto' }, { name: 'db', role: 'postgres', image: '', port: 0, copies: 1, size: 'auto' }], buckets: ['extra'], queues: [], parameters: [], secrets: [], featureFlags: [], alerts: false }) }, done: true, eval_count: 90 });
      }
      const toolResult = msgs.find((m) => m.role === 'tool');
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      if (b.tools && !toolResult && /healthy|running|status/i.test(q)) {
        res.write(`${JSON.stringify({ message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'platform_status', arguments: {} } }] }, done: true, eval_count: 3 })}\n`);
        return res.end();
      }
      // Like the real model on 2026-12-16: asked something near it, it writes an AWS template from memory.
      const text = /blueprint/i.test(q) ? 'Sure! Here it is:\n\nAWSTemplateFormatVersion: 2010-09-09\nResources:\n  Web:\n    Type: AWS::EC2::Instance\n' : toolResult ? `Here is what the platform says: ${toolResult.content.slice(0, 60)}` : 'From the docs: this is **how HomeCloud does it** [1].';
      for (const w of text.split(/(?<= )/)) res.write(`${JSON.stringify({ message: { role: 'assistant', content: w }, done: false })}\n`);
      res.write(`${JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, eval_count: 12 })}\n`);
      return res.end();
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, models, calls, loaded, close: () => new Promise<void>((r) => server.close(() => r())) };
}
