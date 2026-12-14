// The health report email (plain text, SES). One per sweep slot: the Claude follow-up's text when it reported, the
// sweep's own facts always, and the fix log of the last 7 days so repeats are visible.
import { ESCALATE, type FixEntry } from './fixlog.ts';
import type { SweepResult } from './sweep.ts';

const pad = (s: string, n: number) => (s.length >= n ? `${s.slice(0, n - 1)} ` : s + ' '.repeat(n - s.length));

export function fmtTime(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(ms);
}

export interface ReportInput {
  sweep: SweepResult | null;
  log7d: FixEntry[];
  claudeText: string | null;
  /** Fallback emails say why there is no Claude section. */
  fallbackNote?: string;
  timeZone: string;
  consoleUrl?: string | null;
}

export function headline(sweep: SweepResult | null, log7d: FixEntry[]): { label: string; escalated: FixEntry[]; failed: FixEntry[]; fixed: FixEntry[] } {
  const f = sweep?.findings ?? [];
  const escalated = log7d.filter((e) => e.escalated);
  const failed = f.filter((e) => !e.escalated && (e.validation === 'failed' || e.action === 'report-only'));
  const fixed = f.filter((e) => e.validation === 'passed');
  if (!sweep) return { label: 'no sweep result', escalated, failed, fixed };
  const parts: string[] = [];
  if (escalated.some((e) => f.some((x) => x.id === e.id))) parts.push(`${escalated.filter((e) => f.some((x) => x.id === e.id)).length} needs you`);
  if (failed.length) parts.push(`${failed.length} open`);
  if (fixed.length) parts.push(`${fixed.length} fixed`);
  const crashed = f.filter((e) => e.action === 'none').length;
  if (crashed) parts.push(`${crashed} recovered`);
  return { label: parts.length ? parts.join(', ') : sweep.ok ? 'all OK' : 'check the details', escalated, failed, fixed };
}

export function renderReport(r: ReportInput): { subject: string; text: string } {
  const s = r.sweep;
  const h = headline(s, r.log7d);
  const when = s ? fmtTime(s.startedAt, r.timeZone) : fmtTime(Date.now(), r.timeZone);
  const subject = `[HomeCloud] Health ${when}: ${h.label}`;
  const out: string[] = [];
  out.push(`HomeCloud health report · ${s?.slot ?? '?'} (${r.timeZone}) · ${s?.trigger ?? ''} sweep`);
  out.push(`Result: ${h.label}`);
  out.push('');

  const thisRun = s?.findings.filter((e) => e.escalated) ?? [];
  if (thisRun.length) {
    out.push(`== NEEDS YOU (same failure ${ESCALATE.count}+ times in ${ESCALATE.days} days; no more automatic fixes) ==`);
    for (const e of thisRun) out.push(`- ${e.signature}: ${e.summary} (${e.count}× in ${ESCALATE.days} days)`);
    out.push(`  When you have dealt with one: docker exec hc-api node src/cli.ts ops-clear --signature <signature>`);
    out.push('');
  }

  out.push('== Claude follow-up (logs, fixes, deploy) ==');
  out.push(r.claudeText?.trim() || r.fallbackNote || '(no follow-up report)');
  out.push('');

  if (s) {
    out.push(`== Sweep findings (hc-api, ${fmtTime(s.startedAt, r.timeZone)}, ${Math.round((s.finishedAt - s.startedAt) / 1000)} s) ==`);
    if (!s.findings.length) out.push('- nothing found');
    for (const e of s.findings) {
      out.push(`- [${e.action}${e.validation !== 'n/a' ? ` · ${e.validation}` : ''}] ${e.signature} (${e.count}× in ${ESCALATE.days} d)`);
      out.push(`    ${e.summary}`);
      if (e.fix) out.push(`    did: ${e.fix}`);
      if (e.validationDetail) out.push(`    check: ${e.validationDetail}`);
    }
    out.push('');
    out.push('== Components ==');
    for (const c of s.components) out.push(`${pad(c.name, 22)}${pad(c.state, 10)}${c.detail}`);
    if (s.workloads.failedInstances.length || s.workloads.failedServices.length) {
      out.push('');
      out.push('Parked by the crash-loop guard (press Start / redeploy in the Console when ready):');
      for (const n of s.workloads.failedInstances) out.push(`- instance ${n}`);
      for (const n of s.workloads.failedServices) out.push(`- service ${n}`);
    }
    if (s.errorLines) {
      const top = Object.entries(s.errorLines).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 8);
      out.push('');
      out.push(`Error-like log lines, last 12 h: ${top.length ? top.map(([k, n]) => `${k} ${n}`).join(' · ') : 'none'}`);
    }
    out.push('');
  }

  out.push(`== Fix log, last ${ESCALATE.days} days (${r.log7d.length}) ==`);
  if (!r.log7d.length) out.push('- empty');
  for (const e of r.log7d.slice(0, 40)) {
    out.push(`${pad(fmtTime(e.at, r.timeZone), 14)}${pad(e.signature, 30)}${pad(e.by, 7)}${pad(e.action, 12)}${pad(e.validation, 8)}${e.count}×${e.commit ? ` ${e.commit.slice(0, 7)}` : ''}`);
  }
  out.push('');
  if (r.consoleUrl) out.push(`Console: ${r.consoleUrl}`);
  out.push('Full detail: docker exec hc-api node src/cli.ts ops-status');
  out.push('— HomeCloud (sent through Amazon SES)');
  return { subject, text: out.join('\n') };
}
