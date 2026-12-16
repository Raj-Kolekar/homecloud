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
  // The user guide comes first: it answers "how do I…", the rest explains why.
  let guide: string[] = [];
  try { guide = readdirSync(join(dir, 'docs/guide')).filter((f) => f.endsWith('.md')).sort(); } catch { /* no guide folder */ }
  out.unshift(...guide.map((f) => ({ path: `docs/guide/${f}`, label: `Guide: ${f.slice(0, -3).replace(/-/g, ' ')}` })));
  out.push({ path: 'docs/runbooks/backup-and-recovery.md', label: 'Runbook: backup and recovery' }, { path: 'docs/runbooks/health-sweep.md', label: 'Runbook: health sweep' });
  let adrs: string[] = [];
  try { adrs = readdirSync(join(dir, 'docs/adr')).filter((f) => /^\d{4}-.+\.md$/.test(f) && !f.startsWith('0000')).sort(); } catch { /* no ADR folder */ }
  for (const f of adrs) out.push({ path: `docs/adr/${f}`, label: `ADR-${f.slice(0, 4)}` });
  return out;
}

export interface Chunk { source: string; heading: string; text: string }
const MAX = 1500;

/** Cuts a too-long paragraph (a table, a long list, a YAML file) at line breaks, then at spaces: nothing is lost. */
function pieces(para: string): string[] {
  if (para.length <= MAX) return [para];
  const out: string[] = [];
  let cur = '';
  for (const line of para.split('\n')) {
    let rest = line;
    if (cur && cur.length + rest.length + 1 > MAX) { out.push(cur); cur = ''; }
    while (rest.length > MAX) { const at = rest.lastIndexOf(' ', MAX); const end = at > MAX / 2 ? at : MAX; out.push(rest.slice(0, end)); rest = rest.slice(end).trimStart(); }
    cur += (cur ? '\n' : '') + rest;
  }
  if (cur) out.push(cur);
  return out;
}

/** Splits markdown along headings; long sections are cut at paragraph or line breaks. Tiny sections are dropped. */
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
    for (const para of body.split(/\n\s*\n/).flatMap(pieces)) {
      if (piece && piece.length + para.length + 2 > MAX) { out.push({ source, heading, text: piece.trim() }); piece = ''; }
      piece += (piece ? '\n\n' : '') + para;
    }
    if (piece.trim()) out.push({ source, heading, text: piece.trim() });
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
/** score = meaning (cosine, what the docs/general cut-off uses); keyword = BM25 share of the best keyword match (0–1). */
export interface Hit { source: string; heading: string; text: string; score: number; keyword: number }

// ------------------------------------------------------------ keywords (hybrid search)
// Meaning search blurs exact terms ("5 crashes in 5 minutes" vs "keeps crashing"); BM25 finds them. The two rankings are
// merged with Reciprocal Rank Fusion (k = 60), the usual way to combine rankings whose scores aren't comparable.
const STOP = new Set('a an and are as at be but by can do does for from how i if in into is it its me my of on or so than that the then there these this to was what when where which who why will with you your homecloud'.split(' '));
export function terms(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 1 && !STOP.has(w))
    .map(stem);
}
/** A tiny English stemmer: crashing/crashes/crashed → crash, instances → instance, limits → limit. */
function stem(w: string): string {
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && /(ss|x|z|ch|sh)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  return w;
}
class Bm25 {
  private docs: Map<string, number>[] = [];
  private len: number[] = [];
  private df = new Map<string, number>();
  private avg = 1;
  constructor(texts: string[]) {
    for (const t of texts) {
      const tf = new Map<string, number>();
      const ws = terms(t);
      for (const w of ws) tf.set(w, (tf.get(w) ?? 0) + 1);
      for (const w of tf.keys()) this.df.set(w, (this.df.get(w) ?? 0) + 1);
      this.docs.push(tf); this.len.push(ws.length);
    }
    this.avg = this.len.reduce((a, b) => a + b, 0) / Math.max(1, this.len.length) || 1;
  }
  scores(query: string): number[] {
    const q = [...new Set(terms(query))], n = this.docs.length, k1 = 1.2, b = 0.75;
    return this.docs.map((tf, i) => q.reduce((s, w) => {
      const f = tf.get(w); if (!f) return s;
      const idf = Math.log(1 + (n - (this.df.get(w) ?? 0) + 0.5) / ((this.df.get(w) ?? 0) + 0.5));
      return s + idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * this.len[i]!) / this.avg)));
    }, 0));
  }
}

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
    this.bm25 = new Bm25(this.rows.map((r) => `${r.heading} ${r.text}`));
  }
  private bm25 = new Bm25([]);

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
    // Hybrid: rank by meaning and by keywords, merge with Reciprocal Rank Fusion.
    const kw = this.bm25.scores(question);
    const top = Math.max(0, ...kw);
    const rank = (vals: number[]) => { const r = new Map<number, number>(); vals.map((v, i) => [v, i] as const).filter(([v]) => v > 0).sort((a, b) => b[0] - a[0]).forEach(([, i], n) => r.set(i, n + 1)); return r; };
    const byMeaning = rank(scored.map((x) => x.s + 1)), byWords = rank(kw);
    const fused = scored.map((x, i) => ({ ...x, i, f: 1 / (60 + byMeaning.get(i)!) + (byWords.has(i) ? 1 / (60 + byWords.get(i)!) : 0) }));
    fused.sort((a, b) => b.f - a.f);
    return fused.slice(0, k).map(({ r, s, i }) => ({ source: r.source, heading: r.heading, text: r.text, score: Math.round(s * 1000) / 1000, keyword: top ? Math.round((kw[i]! / top) * 100) / 100 : 0 }));
  }
}
