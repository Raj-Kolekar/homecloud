// What the Assistant knows (ADR-0010): HomeCloud's own docs, split along headings into chunks, embedded once and kept
// in SQLite (assistant_chunks). Search is brute-force cosine similarity over a few hundred vectors held in memory.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db.ts';
import type { Ollama } from './ollama.ts';

/** The docs, by path relative to the knowledge folder (the repo root, or /app/knowledge in the image). */
export function knowledgeFiles(dir: string): { path: string; label: string }[] {
  const out = [
    { path: 'README.md', label: 'README' },
    { path: 'CLAUDE.md', label: 'Project rules (CLAUDE.md)' },
    { path: 'docs/v2/00-v2-plan.md', label: 'v2 plan' },
    { path: 'docs/v2/02-phase-plans.md', label: 'Phase plans' },
    { path: 'docs/02-tasks.md', label: 'Tasks and status' },
  ];
  let adrs: string[] = [];
  try { adrs = readdirSync(join(dir, 'docs/adr')).filter((f) => /^\d{4}-.+\.md$/.test(f) && !f.startsWith('0000')).sort(); } catch { /* no ADR folder */ }
  for (const f of adrs) out.push({ path: `docs/adr/${f}`, label: `ADR-${f.slice(0, 4)}` });
  return out;
}

export interface Chunk { source: string; heading: string; text: string }
const MAX = 1500;

/** Splits markdown along headings; long sections are cut at paragraph breaks. Tiny pieces are dropped. */
export function chunkMarkdown(md: string, source: string): Chunk[] {
  const out: Chunk[] = [];
  const path: string[] = [];
  let buf: string[] = [];
  const flush = () => {
    const body = buf.join('\n').replace(/<!--[\s\S]*?-->/g, '').trim();
    buf = [];
    if (body.length < 80) return;
    const heading = path.filter(Boolean).join(' › ') || source;
    let piece = '';
    for (const para of body.split(/\n\s*\n/)) {
      if (piece && piece.length + para.length + 2 > MAX) { out.push({ source, heading, text: piece.trim() }); piece = ''; }
      piece += (piece ? '\n\n' : '') + (para.length > MAX ? para.slice(0, MAX) : para);
    }
    if (piece.trim().length >= 80) out.push({ source, heading, text: piece.trim() });
  };
  let fenced = false;
  for (const line of md.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced; // a "# comment" inside a code block is not a heading
    const h = fenced ? null : /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      const level = h[1]!.length;
      path.length = level - 1;
      path[level - 1] = h[2]!.replace(/[*`]/g, '').trim();
      continue;
    }
    buf.push(line);
  }
  flush();
  return out;
}

interface Row { id: number; source: string; heading: string; text: string; vec: Float32Array }
export interface Hit { source: string; heading: string; text: string; score: number }

const norm = (v: number[]): Float32Array => {
  const f = Float32Array.from(v);
  let s = 0;
  for (const x of f) s += x * x;
  const k = s ? 1 / Math.sqrt(s) : 0;
  for (let i = 0; i < f.length; i++) f[i]! *= k;
  return f;
};

export class Knowledge {
  private rows: Row[] = [];
  indexing = false;
  lastError: string | null = null;
  builtAt: number | null = null;
  private db: Db; private ollama: Ollama; private model: string; private dir: string;

  constructor(db: Db, ollama: Ollama, model: string, dir: string) {
    this.db = db; this.ollama = ollama; this.model = model; this.dir = dir;
    this.load();
  }

  get size(): { chunks: number; sources: number } { return { chunks: this.rows.length, sources: new Set(this.rows.map((r) => r.source)).size }; }

  private load(): void {
    const rows = this.db.prepare('SELECT id, source, heading, text, embedding FROM assistant_chunks WHERE model = ?').all(this.model) as { id: number; source: string; heading: string; text: string; embedding: Uint8Array }[];
    this.rows = rows.map((r) => ({ ...r, vec: new Float32Array(r.embedding.buffer.slice(r.embedding.byteOffset, r.embedding.byteOffset + r.embedding.byteLength)) }));
  }

  /** Brings the index in line with the docs: embeds new or changed chunks only, drops the rest. */
  async sync(): Promise<{ added: number; removed: number }> {
    if (this.indexing) return { added: 0, removed: 0 };
    this.indexing = true;
    try {
      const want: (Chunk & { hash: string })[] = [];
      for (const f of knowledgeFiles(this.dir)) {
        let md = '';
        try { md = readFileSync(join(this.dir, f.path), 'utf8'); } catch { continue; }
        for (const c of chunkMarkdown(md, f.label)) want.push({ ...c, hash: createHash('sha256').update(`${this.model}\n${c.source}\n${c.heading}\n${c.text}`).digest('hex') });
      }
      const have = new Map((this.db.prepare('SELECT id, hash FROM assistant_chunks').all() as { id: number; hash: string }[]).map((r) => [r.hash, r.id]));
      const keep = new Set(want.map((w) => w.hash));
      const todo = [...new Map(want.filter((w) => !have.has(w.hash)).map((w) => [w.hash, w])).values()];
      const insert = this.db.prepare('INSERT OR IGNORE INTO assistant_chunks (source, heading, text, hash, model, embedding) VALUES (?, ?, ?, ?, ?, ?)');
      for (let i = 0; i < todo.length; i += 16) {
        const batch = todo.slice(i, i + 16);
        // nomic-embed-text expects these task prefixes; other models just see a little extra text.
        const vecs = await this.ollama.embed(this.model, batch.map((c) => `search_document: ${c.source} › ${c.heading}\n${c.text}`));
        for (const [j, c] of batch.entries()) {
          const v = norm(vecs[j]!);
          insert.run(c.source, c.heading, c.text, c.hash, this.model, new Uint8Array(v.buffer));
        }
      }
      let removed = 0;
      for (const [hash, id] of have) if (!keep.has(hash)) { this.db.prepare('DELETE FROM assistant_chunks WHERE id = ?').run(id); removed++; }
      this.load();
      this.builtAt = Date.now();
      this.lastError = null;
      return { added: todo.length, removed };
    } catch (e) {
      this.lastError = (e as Error).message.slice(0, 300);
      throw e;
    } finally { this.indexing = false; }
  }

  /** The k chunks closest to the question, best first. */
  async search(question: string, k = 5): Promise<Hit[]> {
    if (!this.rows.length) return [];
    const q = norm((await this.ollama.embed(this.model, [`search_query: ${question}`]))[0]!);
    const scored = this.rows.map((r) => {
      let s = 0;
      for (let i = 0; i < q.length; i++) s += q[i]! * r.vec[i]!;
      return { r, s };
    });
    scored.sort((a, b) => b.s - a.s);
    return scored.slice(0, k).map(({ r, s }) => ({ source: r.source, heading: r.heading, text: r.text, score: Math.round(s * 1000) / 1000 }));
  }
}
