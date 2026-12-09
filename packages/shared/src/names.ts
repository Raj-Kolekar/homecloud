// Resource names (VPCs, subnets, security groups). Shared so the Console explains a problem while you type, in exactly
// the words the server would use. Rule: 2–31 characters, lowercase letters, digits and dashes, starting with a letter
// (subnet names end up in Docker labels and DNS names in Phase 3, which is why the rule is strict).
export const NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
export const NAME_RULE = '2–31 lowercase letters, digits or dashes, starting with a letter';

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
