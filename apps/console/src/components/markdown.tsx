// Shows the Assistant's Markdown as React elements (never HTML). Code gets its own box with a Copy button.
import { memo, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { parseMarkdown, type Block, type Inline } from '../markdown.ts';

const spans = (parts: Inline[]): ReactNode[] => parts.map((p, i) => (p.t === 'bold' ? <strong key={i} className="font-semibold text-fg">{p.text}</strong>
  : p.t === 'italic' ? <em key={i}>{p.text}</em>
  : p.t === 'code' ? <code key={i} className="font-mono text-[12px] bg-surface2 border border-line rounded px-1 py-px break-words">{p.text}</code>
  : <span key={i}>{p.text}</span>));

export function CodeBlock({ text, lang }: { text: string; lang: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* blocked by the browser: the text can still be selected */ }
  };
  return (
    <div className="rounded-lg border border-line bg-surface2 overflow-hidden min-w-0">
      <div className="h-8 pl-3 pr-1 flex items-center justify-between border-b border-line text-[11.5px] text-muted">
        <span className="font-mono">{lang || 'code'}</span>
        <button type="button" onClick={() => void copy()} className="h-6 px-2 inline-flex items-center gap-1 rounded hover:bg-surface3 hover:text-fg">{copied ? <Check size={12} /> : <Copy size={12} />}{copied ? 'Copied' : 'Copy'}</button>
      </div>
      <pre className="p-3 overflow-x-auto font-mono text-[12px] leading-[1.55] whitespace-pre">{text}</pre>
    </div>
  );
}

function One({ b }: { b: Block }) {
  if (b.t === 'code') return <CodeBlock text={b.text} lang={b.lang} />;
  if (b.t === 'hr') return <hr className="border-line" />;
  if (b.t === 'h') return <div className={`font-semibold text-fg ${b.level <= 2 ? 'text-[15px]' : 'text-[14px]'}`}>{spans(b.text)}</div>;
  if (b.t === 'list') {
    // Numbers count per depth, so a nested list doesn't disturb the outer one.
    const n = [b.start - 1, 0, 0, 0];
    return (
      <div role="list" className="grid gap-1">
        {b.items.map((it, i) => {
          n[it.depth]!++; n.fill(0, it.depth + 1);
          return <div role="listitem" key={i} className="flex gap-2 min-w-0" style={{ paddingLeft: it.depth * 16 }}><span className="shrink-0 text-muted min-w-3">{b.ordered && it.depth === 0 ? `${n[0]}.` : '•'}</span><span className="min-w-0 break-words">{spans(it.text)}</span></div>;
        })}
      </div>
    );
  }
  if (b.t === 'table') {
    return (
      <div className="overflow-x-auto"><table className="text-[12.5px] border-collapse">
        <thead><tr>{b.head.map((c, i) => <th key={i} className="text-left font-semibold border-b border-line2 px-2 py-1">{spans(c)}</th>)}</tr></thead>
        <tbody>{b.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className="border-b border-line px-2 py-1 align-top">{spans(c)}</td>)}</tr>)}</tbody>
      </table></div>
    );
  }
  return <div className="break-words">{b.lines.map((l, i) => <span key={i}>{i > 0 && <br />}{spans(l)}</span>)}</div>;
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <div className="grid gap-2.5 min-w-0">{parseMarkdown(text).map((b, i) => <One key={i} b={b} />)}</div>;
});
