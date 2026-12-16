// The small part of Markdown the Assistant writes, parsed to plain data (no HTML, so nothing a model writes can run in
// the page). Works on half-finished text too: an answer is parsed again on every streamed word.
export type Inline = { t: 'text' | 'bold' | 'italic' | 'code'; text: string };
export type Block =
  | { t: 'p'; lines: Inline[][] }
  | { t: 'h'; level: number; text: Inline[] }
  | { t: 'list'; ordered: boolean; start: number; items: { depth: number; text: Inline[] }[] }
  | { t: 'code'; lang: string; text: string }
  | { t: 'table'; head: Inline[][]; rows: Inline[][][] }
  | { t: 'hr' };

/** Source numbers like [1] or [2][3]: the chat doesn't show sources, so they'd point at nothing. */
const CITE = /\s?(?:\[\d{1,2}\])+(?!\()/g;

export function inline(src: string): Inline[] {
  const out: Inline[] = [];
  const push = (t: Inline['t'], text: string) => {
    if (!text) return;
    const last = out.at(-1);
    if (t === 'text' && last?.t === 'text') last.text += text; else out.push({ t, text });
  };
  // `code` first: stars inside it are just stars. Links keep their words; the address only if it says more.
  const re = /(`+)([^`]+?)\1|\*\*([^\s*](?:[^*]*[^\s*])?)\*\*|__([^\s_](?:[^_]*[^\s_])?)__|(?<![\w*])\*([^\s*](?:[^*]*[^\s*])?)\*(?![\w*])|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let at = 0;
  for (const m of src.matchAll(re)) {
    push('text', src.slice(at, m.index).replace(CITE, ''));
    if (m[2] !== undefined) push('code', m[2]);
    else if (m[3] ?? m[4]) push('bold', (m[3] ?? m[4])!.replace(/`/g, ''));
    else if (m[5]) push('italic', m[5]);
    else push('text', m[6] === m[7] ? m[6]! : `${m[6]} (${m[7]})`);
    at = m.index + m[0].length;
  }
  push('text', src.slice(at).replace(CITE, ''));
  return out;
}

const FENCE = /^(\s*)(```+|~~~+)\s*([\w+-]*)/;
const ITEM = /^(\s*)(?:([-*•+])|(\d{1,3})[.)])\s+(.*)$/;
const HEAD = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*$/;
const HR = /^\s*([-*_])(\s*\1){2,}\s*$/;
const ROW = /^\s*\|.*\|\s*$/, RULE = /^\s*\|[\s:|-]+\|\s*$/;
const cells = (l: string) => l.trim().slice(1, -1).split('|').map((c) => inline(c.trim()));

export function parseMarkdown(md: string): Block[] {
  const out: Block[] = [];
  const lines = md.replace(/\r/g, '').split('\n');
  let para: Inline[][] = [];
  const flush = () => { if (para.length) out.push({ t: 'p', lines: para }); para = []; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const f = FENCE.exec(l);
    if (f) {
      flush();
      const body: string[] = [], close = f[2]![0]!.repeat(3), indent = f[1]!.length;
      // No closing fence yet: still streaming, so everything after it is code.
      while (++i < lines.length && !lines[i]!.trim().startsWith(close)) body.push(lines[i]!.slice(0, indent).trim() ? lines[i]! : lines[i]!.slice(indent));
      out.push({ t: 'code', lang: f[3]!.toLowerCase(), text: body.join('\n').replace(/\s+$/, '') });
      continue;
    }
    if (!l.trim()) { flush(); continue; }
    if (HR.test(l)) { flush(); out.push({ t: 'hr' }); continue; }
    const h = HEAD.exec(l);
    if (h) { flush(); out.push({ t: 'h', level: h[1]!.length, text: inline(h[2]!) }); continue; }
    if (ROW.test(l) && RULE.test(lines[i + 1] ?? '')) {
      flush();
      const head = cells(l), rows: Inline[][][] = [];
      for (i++; ROW.test(lines[i + 1] ?? ''); ) rows.push(cells(lines[++i]!));
      out.push({ t: 'table', head, rows });
      continue;
    }
    const it = ITEM.exec(l);
    if (it) {
      flush();
      const depth = Math.min(3, Math.floor(it[1]!.replace(/\t/g, '  ').length / 2)), ordered = it[3] !== undefined;
      const last = out.at(-1), item = { depth, text: inline(it[4]!) };
      // A blank line between items doesn't start a new list.
      if (last?.t === 'list' && (last.ordered === ordered || depth > 0)) last.items.push(item);
      else out.push({ t: 'list', ordered, start: Number(it[3] ?? 1), items: [item] });
      continue;
    }
    const last = out.at(-1);
    if (!para.length && last?.t === 'list' && /^\s{2,}\S/.test(l) && lines[i - 1]?.trim()) { last.items.at(-1)!.text.push({ t: 'text', text: ' ' }, ...inline(l.trim())); continue; }
    para.push(inline(l));
  }
  flush();
  return out;
}
