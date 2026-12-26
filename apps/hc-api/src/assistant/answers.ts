// Two checks around what the model reads and writes (ADR-0010, update 2026-12-16). Pure, no I/O.
//  - Secrets in a question are hidden before the model, the search or the audit log sees them.
//  - Every `hc` command in an answer is checked against the real CLI: a 3B model invents ones that look right
//    ("hc platform status"). Wrong ones are taken out of code blocks and named at the end.

/** Every command of apps/hc-cli (a test compares this with its help text). */
export const HC_COMMANDS = ['configure', 'help', 'stack validate', 'stack preview', 'stack deploy', 'stack list', 'stack events', 'stack delete', 'instance ls', 'service ls', 'vpc ls', 'bucket ls', 'queue ls', 'ssm get', 'ssm put', 'secret get'] as const;
const HC_FLAGS = new Set(['endpoint', 'key-id', 'secret', 'param', 'yes', 'decrypt', 'secure', 'overwrite', 'help']);

// ------------------------------------------------------------------ secrets in questions
export const HIDDEN = '<secret hidden>';
// Whitespace runs are bounded: with `\s*` a message of spaces took seconds to scan (review 2026-12-27, L1).
/** A value after a word like "secret_access_key" or "--secret", or a bare 64-digit hex key (not an image digest). */
const AFTER_WORD = /((?:secret[_ -]?(?:access[_ -]?)?key|secret[_ -]?string|--secret|password|passwd|api[_ -]?key|token)["']?\s{0,8}(?:[:=]\s{0,8}|\s{1,8})["']?)([A-Za-z0-9+/_=.-]{16,})/gi;
const BARE_KEY = /(?<!sha256:)(?<![0-9a-zA-Z])[0-9a-f]{64}(?![0-9a-zA-Z])/g;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
export const hideSecrets = (text: string): string => text.replace(PRIVATE_KEY, HIDDEN).replace(AFTER_WORD, (m, before: string, v: string) => (/\d/.test(v) ? `${before}${HIDDEN}` : m)).replace(BARE_KEY, HIDDEN);

export const SECRET_WARNING = `**Your message had a secret key in it.** I hid it before reading the message, but it's safer to replace it: delete that key where you made it (for a bucket: **Buckets → the bucket → Access keys**) and create a new one.`;

// ------------------------------------------------------------------ hc commands in answers
/** `hc …` as it should be: the line (without options that don't exist), or null when there is no such command. */
export function checkHc(line: string): string | null {
  const m = /^(\s*(?:\$\s+|>\s+)?(?:npx\s+)?hc)\s+(.*)$/.exec(line);
  if (!m) return line;
  const words = m[2]!.replace(/\s+#.*$/, '').trim().split(/\s+/);
  const [a = '', b = ''] = words;
  if (!(HC_COMMANDS as readonly string[]).includes(a) && !(HC_COMMANDS as readonly string[]).includes(`${a} ${b}`)) return null;
  // `hc … --profile homecloud` is an aws habit: hc has no profiles.
  return `${m[1]} ${m[2]!.replace(/\s--([a-z-]+)(?:[ =](?!-)[^\s#]+)?/g, (f, name: string) => (HC_FLAGS.has(name) ? f : ''))}`;
}
const nameOf = (line: string) => `hc ${/\bhc\s+(.*)$/.exec(line.trim())![1]!.split(/\s+/).filter((w) => !/^[-#<`]/.test(w)).slice(0, 2).join(' ')}`.replace(/[`.,;:)]+$/, '');

/** Passes an answer through as it streams. Text goes straight on; a code block waits until it's complete and checked. */
export class AnswerCheck {
  private line = '';
  private sent = 0; // how much of the current line has been passed on
  private block: string[] | null = null;
  private wrong = new Set<string>();

  push(chunk: string): string {
    let out = '';
    for (const part of chunk.split(/(?<=\n)/)) {
      this.line += part;
      if (part.endsWith('\n')) out += this.endLine();
      // Not yet clear whether this line opens a code block: wait for a few more letters.
      else if (!this.block && !/^\s*(?:`{0,3}|~{0,3})$/.test(this.line) && !/^\s*(```|~~~)/.test(this.line)) { out += this.line.slice(this.sent); this.sent = this.line.length; }
    }
    return out;
  }

  private endLine(): string {
    const l = this.line, rest = l.slice(this.sent);
    this.line = ''; this.sent = 0;
    const fence = /^\s*(```|~~~)/.test(l);
    if (this.block) {
      this.block.push(l);
      if (!fence) return '';
      const b = this.block; this.block = null;
      return this.checkBlock(b);
    }
    if (fence) { this.block = [l]; return ''; }
    for (const m of l.matchAll(/`((?:npx )?hc [^`]+)`/g)) if (checkHc(m[1]!) === null) this.wrong.add(nameOf(m[1]!));
    return rest;
  }

  private checkBlock(b: string[]): string {
    const out: string[] = [];
    for (const l of b) {
      const ok = checkHc(l.replace(/\n$/, ''));
      if (ok !== null) { out.push(l.endsWith('\n') ? `${ok}\n` : ok); continue; }
      this.wrong.add(nameOf(l));
      while (out.length > 1 && /^\s*#/.test(out.at(-1)!)) out.pop(); // the comment that explained it
    }
    // Nothing but fences, comments and blank lines left: leave the whole block out.
    return out.length < b.length && out.slice(1, -1).every((l) => !l.trim() || /^\s*#/.test(l)) ? '' : out.join('');
  }

  /** The rest of the answer, plus a note about commands that were wrong. */
  end(): string {
    let out = this.line ? this.endLine() : '';
    if (this.block) { const b = this.block; this.block = null; out += this.checkBlock(b); }
    if (this.wrong.size) {
      const names = [...this.wrong].slice(0, 6).map((w) => `\`${w}\``);
      out += `\n\n**Note:** HomeCloud has no ${names.join(', ').replace(/, ([^,]*)$/, ' or $1')} command. \`hc help\` lists the real ones.`;
    }
    return out;
  }
}
