// HomeCloud's HTML email look (owner request 2026-12-14: "easily readable"). Every email also carries a plain-text
// part. Gmail strips <style> blocks in many places, so everything is inline styles on tables (the email-safe way),
// in the Console's palette (slate + indigo). Nothing here loads remote images or scripts.

export interface OutboundEmail { from: string; to: string; subject: string; text: string; html?: string }

export const C = {
  page: '#f1f5f9', card: '#ffffff', border: '#e2e8f0', text: '#0f172a', muted: '#64748b', faint: '#94a3b8',
  brand: '#4f46e5', brandSoft: '#eef2ff',
  ok: '#15803d', okBg: '#dcfce7', warn: '#b45309', warnBg: '#fef3c7', bad: '#b91c1c', badBg: '#fee2e2', info: '#475569', infoBg: '#f1f5f9',
} as const;
export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'brand';
const toneColors = (t: Tone) => (t === 'ok' ? [C.ok, C.okBg] : t === 'warn' ? [C.warn, C.warnBg] : t === 'bad' ? [C.bad, C.badBg] : t === 'brand' ? [C.brand, C.brandSoft] : [C.info, C.infoBg]);

const FONT = `-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif`;
const MONO = `ui-monospace,SFMono-Regular,Menlo,Consolas,monospace`;

export function esc(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export const pill = (label: string, tone: Tone) => {
  const [fg, bg] = toneColors(tone);
  return `<span style="display:inline-block;padding:2px 8px;border-radius:999px;background:${bg};color:${fg};font-size:12px;font-weight:600;line-height:18px;white-space:nowrap">${esc(label)}</span>`;
};
export const code = (s: string) => `<code style="font-family:${MONO};font-size:12px;background:${C.infoBg};color:${C.text};padding:1px 5px;border-radius:4px">${esc(s)}</code>`;
export const muted = (s: string) => `<span style="color:${C.muted}">${esc(s)}</span>`;

/** A white card with an optional small uppercase title. `body` is HTML. */
export function card(title: string | null, body: string, accent?: Tone): string {
  const bar = accent ? `border-left:4px solid ${toneColors(accent)[0]};` : '';
  return `<tr><td style="padding:0 0 14px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.card};border:1px solid ${C.border};${bar}border-radius:10px">
<tr><td style="padding:16px 18px">${title ? `<div style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:${C.muted};font-weight:700;margin:0 0 10px 0">${esc(title)}</div>` : ''}${body}</td></tr></table></td></tr>`;
}

/** A simple data table: header row + rows of HTML cells. */
export function table(head: string[], rows: string[][], widths?: string[]): string {
  const th = head.map((h, i) => `<th align="left" style="padding:6px 8px;border-bottom:1px solid ${C.border};font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:${C.muted};font-weight:700${widths?.[i] ? `;width:${widths[i]}` : ''}">${esc(h)}</th>`).join('');
  const tr = rows.map((r, n) => `<tr style="background:${n % 2 ? '#f8fafc' : C.card}">${r.map((c) => `<td valign="top" style="padding:7px 8px;border-bottom:1px solid ${C.border};font-size:13px;color:${C.text}">${c}</td>`).join('')}</tr>`).join('');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">${head.length ? `<tr>${th}</tr>` : ''}${tr}</table>`;
}

/**
 * Light formatting for free text written by a person or the Claude run: ALL-CAPS lines (or "== x ==") become small
 * headings, "- " lines become bullets (indented ones nested), `code` becomes code, the rest paragraphs. Escaped first.
 */
export function prose(text: string): string {
  const out: string[] = [];
  let list: { depth: number; items: string[] }[] = [];
  const inline = (s: string) => esc(s).replace(/`([^`]{1,120})`/g, (_m, c: string) => `<code style="font-family:${MONO};font-size:12px;background:${C.infoBg};padding:1px 4px;border-radius:4px">${c}</code>`);
  const flush = () => {
    while (list.length) {
      const l = list.pop()!;
      const html = `<ul style="margin:4px 0 8px 0;padding-left:${l.depth ? 18 : 20}px">${l.items.join('')}</ul>`;
      if (list.length) list[list.length - 1]!.items.push(html); else out.push(html);
    }
  };
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) { flush(); continue; }
    // Headings: "== X ==", or a line that starts with an ALL-CAPS word (e.g. "NEEDS YOU", "OBSERVATIONS (not …)").
    const caps = /^([A-Z][A-Z0-9&/'-]{2,}(?: [A-Z0-9&/'-]+)*):?(\s*\(.{1,80}\))?:?$/.exec(line.trim());
    const h = /^==\s*(.+?)\s*==$/.exec(line.trim()) ?? (caps ? [line, caps[1]!, caps[2]?.trim() ?? ''] : null);
    if (h) {
      flush();
      out.push(`<div style="font-size:12px;font-weight:700;color:${C.brand};letter-spacing:.04em;margin:14px 0 4px 0">${esc(h[1])}${h[2] ? ` <span style="font-weight:400;color:${C.muted};letter-spacing:0">${esc(h[2])}</span>` : ''}</div>`);
      continue;
    }
    // "1. Something" = a numbered point: bold, so the bullets under it read as its details.
    const num = /^(\d{1,2})[.)]\s+(.*)$/.exec(line.trim());
    if (num && !/^\s/.test(line)) { flush(); out.push(`<p style="margin:8px 0 2px 0;font-weight:600;color:${C.text}">${esc(num[1])}. ${inline(num[2]!)}</p>`); continue; }
    const b = /^(\s*)[-*•]\s+(.*)$/.exec(line);
    if (b) {
      const depth = Math.min(3, Math.floor(b[1]!.length / 2));
      while (list.length && list[list.length - 1]!.depth > depth) {
        const l = list.pop()!;
        list[list.length - 1]?.items.push(`<ul style="margin:2px 0;padding-left:18px">${l.items.join('')}</ul>`);
      }
      if (!list.length || list[list.length - 1]!.depth < depth) list.push({ depth, items: [] });
      list[list.length - 1]!.items.push(`<li style="margin:2px 0;color:${C.text}">${inline(b[2]!)}</li>`);
      continue;
    }
    // A continuation line of a bullet (indented, no dash) joins the last item.
    if (/^\s{2,}\S/.test(line) && list.length) {
      const items = list[list.length - 1]!.items;
      items[items.length - 1] = items[items.length - 1]!.replace(/<\/li>$/, ` ${inline(line.trim())}</li>`);
      continue;
    }
    flush();
    out.push(`<p style="margin:4px 0;color:${C.text}">${inline(line.trim())}</p>`);
  }
  flush();
  return `<div style="font-size:14px;line-height:1.5">${out.join('')}</div>`;
}

/** The whole email: brand header, a status banner, cards, footer. */
export function layout(o: { preheader: string; title: string; subtitle: string; banner?: { tone: Tone; headline: string; detail: string }; cards: string[]; footer: string }): string {
  const banner = o.banner ? (() => {
    const [fg, bg] = toneColors(o.banner.tone);
    return `<tr><td style="padding:0 0 14px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${bg};border:1px solid ${fg}33;border-radius:10px">
<tr><td style="padding:16px 18px"><div style="font-size:20px;font-weight:800;color:${fg};line-height:1.3">${esc(o.banner.headline)}</div><div style="font-size:13px;color:${C.text};margin-top:4px">${o.banner.detail}</div></td></tr></table></td></tr>`;
  })() : '';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(o.title)}</title></head>
<body style="margin:0;padding:0;background:${C.page}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(o.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page};font-family:${FONT};color:${C.text}"><tr><td align="center" style="padding:20px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:680px">
<tr><td style="padding:0 0 14px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.brand};border-radius:10px"><tr>
<td style="padding:14px 18px"><span style="display:inline-block;width:26px;height:26px;line-height:26px;text-align:center;border-radius:6px;background:#ffffff;color:${C.brand};font-weight:800;font-size:12px;vertical-align:middle">hc</span>
<span style="color:#ffffff;font-size:16px;font-weight:700;vertical-align:middle;margin-left:8px">HomeCloud</span></td>
<td align="right" style="padding:14px 18px;color:#e0e7ff;font-size:13px">${esc(o.subtitle)}</td></tr></table></td></tr>
${banner}${o.cards.join('\n')}
<tr><td style="padding:6px 4px 0 4px;font-size:12px;color:${C.faint};line-height:1.5">${o.footer}</td></tr>
</table></td></tr></table></body></html>`;
}

export function button(href: string, label: string): string {
  return `<a href="${esc(href)}" style="display:inline-block;background:${C.brand};color:#ffffff;text-decoration:none;font-weight:600;font-size:13px;padding:8px 14px;border-radius:8px">${esc(label)}</a>`;
}
