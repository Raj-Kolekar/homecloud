// Resource names (VPCs, subnets, security groups). Shared so the Console explains a problem while you type, in exactly
// the words the server would use. Rule: 2–31 characters, lowercase letters, digits and dashes, starting with a letter
// (subnet names end up in Docker labels and DNS names, which is why the rule is strict).
export const NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;

/** Closest valid name, e.g. "Test overlap" → "test-overlap". Empty string if nothing usable is left. */
export function suggestName(name: string): string {
  let s = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^[-0-9]+/, '').replace(/-+$/, '');
  s = s.slice(0, 31).replace(/-+$/, '');
  return s.length >= 2 ? s : '';
}

export interface NameCheck { ok: boolean; error: string | null; fix: string | null }

/** `taken`: names already used next to this one (same VPC, or other VPCs for a VPC name). */
export function checkName(name: string, taken: readonly string[] = []): NameCheck {
  const bad = (error: string): NameCheck => {
    const fix = suggestName(name);
    return { ok: false, error, fix: fix && fix !== name && !taken.includes(fix) ? fix : null };
  };
  if (!name) return { ok: false, error: 'Enter a name.', fix: null };
  if (/[A-Z]/.test(name) && NAME_RE.test(name.toLowerCase())) return bad('Use lowercase letters only.');
  if (/[^a-zA-Z0-9-]/.test(name)) return bad(/\s/.test(name) ? 'Use dashes instead of spaces.' : 'Only letters, digits and dashes are allowed.');
  if (!/^[a-zA-Z]/.test(name)) return bad('Start with a letter.');
  if (/[A-Z]/.test(name)) return bad('Use lowercase letters only.');
  if (name.length < 2) return bad('Use at least 2 characters.');
  if (name.length > 31) return bad('Keep it to 31 characters or fewer.');
  if (taken.includes(name)) return { ok: false, error: `"${name}" is already used here.`, fix: null };
  return { ok: true, error: null, fix: null };
}

// ------------------------------------------------------------------ passwords (Settings → Change password)
export const PASSWORD_MIN = 12;

/** Plain-word problems with a new password, or ok. Same words in the Console and in hc-api. */
export function checkPassword(next: string, ctx: { username?: string; current?: string } = {}): { ok: boolean; error: string | null } {
  if (!next) return { ok: false, error: 'Enter a new password.' };
  if (next.length < PASSWORD_MIN) return { ok: false, error: `Use at least ${PASSWORD_MIN} characters (now ${next.length}). A short sentence works well.` };
  if (next.length > 256) return { ok: false, error: 'Keep it under 256 characters.' };
  if (ctx.current && next === ctx.current) return { ok: false, error: 'Pick a password different from your current one.' };
  if (ctx.username && next.toLowerCase().includes(ctx.username.toLowerCase())) return { ok: false, error: 'Don\'t put your username in your password.' };
  if (/^(.)\1+$/.test(next)) return { ok: false, error: 'One character repeated is too easy to guess.' };
  return { ok: true, error: null };
}

/** A browser you signed in with. `known` is false for a sign-in from before devices were recorded. */
export interface AccountDevice {
  id: string; label: string; name: string | null; current: boolean; known: boolean;
  signedIn: boolean; signedInAt: number | null; firstSeen: number; lastSeen: number;
}
/** A signed-out device drops off the list after this many days without a sign-in. */
export const DEVICE_KEEP_DAYS = 30;
export const DEVICE_NAME_MAX = 40;
/** The problem with a device name, or null. Empty is fine: the browser's own description is shown again. */
export function deviceNameProblem(name: string): string | null {
  if (name.length > DEVICE_NAME_MAX) return `Keep it to ${DEVICE_NAME_MAX} characters or fewer.`;
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'Use letters, digits and normal punctuation.';
  return null;
}
export interface AccountView { username: string; totpEnrolled: boolean; createdAt: number; idleMinutes: number; devices: AccountDevice[] }

// ------------------------------------------------------------------ the Console's address in pushes, emails and links
/** True for an address that means "this same device": on a phone, 127.0.0.1 is the phone, not the laptop. */
export function isLoopbackUrl(url: string): boolean {
  try { const h = new URL(url).hostname; return h === 'localhost' || h.endsWith('.localhost') || /^127\./.test(h) || h === '[::1]' || h === '0.0.0.0'; } catch { return false; }
}
/** The problem with an address other devices should open, or null. Same words in the Console and in hc-api. */
export function consoleUrlProblem(url: string): string | null {
  if (!/^https?:\/\/[^\s/]+/.test(url)) return 'Start with https://, for example https://<laptop>.<tailnet>.ts.net';
  try { new URL(url); } catch { return 'That is not a web address.'; }
  if (isLoopbackUrl(url)) return 'This address only works on the laptop itself: on your phone it means the phone. Use your Tailscale address (https://….ts.net).';
  return null;
}
