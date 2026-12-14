// The health report email (SES): HTML for reading (status banner, cards, tables) plus the same facts as plain text.
// One per sweep slot: the Claude follow-up's text when it reported, the sweep's own facts always, and the fix log of
// the last 7 days so repeats are visible.
import { button, card, code, esc, layout, muted, pill, prose, table, type Tone } from '../email.ts';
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

/** Overall tone of a report: needs you (escalated now) > open > fixed/recovered > all OK. */
function status(s: SweepResult | null, h: ReturnType<typeof headline>): { tone: Tone; icon: string; headline: string } {
  const f = s?.findings ?? [];
  if (!s) return { tone: 'warn', icon: '⚠️', headline: 'No sweep result yet' };
  if (f.some((e) => e.escalated)) return { tone: 'bad', icon: '🚨', headline: 'Needs you: a failure keeps coming back' };
  if (h.failed.length) return { tone: 'warn', icon: '⚠️', headline: `${h.failed.length} problem${h.failed.length > 1 ? 's' : ''} still open` };
  if (f.length) return { tone: 'ok', icon: '🛠️', headline: 'Healthy again after fixes' };
  return { tone: 'ok', icon: '✅', headline: 'All systems healthy' };
}

export function renderReport(r: ReportInput): { subject: string; text: string; html: string } {
  const s = r.sweep;
  const h = headline(s, r.log7d);
  const when = s ? fmtTime(s.startedAt, r.timeZone) : fmtTime(Date.now(), r.timeZone);
  const st = status(s, h);
  const subject = `[HomeCloud] ${st.icon} Health ${when}: ${h.label}`;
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
  return { subject, text: out.join('\n'), html: renderHtml(r, h, st, when) };
}

const STATE_TONE: Record<string, Tone> = { ok: 'ok', degraded: 'warn', down: 'bad', missing: 'info' };
const ACTION_TONE: Record<string, Tone> = { restart: 'brand', 'start-agent': 'brand', 'code-fix': 'brand', config: 'brand', none: 'info', 'report-only': 'warn', escalated: 'bad' };
const CHECK_TONE: Record<string, Tone> = { passed: 'ok', failed: 'bad', pending: 'warn', 'n/a': 'info' };
const actionLabel = (a: string) => ({ none: 'recovered by itself', 'report-only': 'reported', 'start-agent': 'restarted agent', 'code-fix': 'code fix', restart: 'restarted' } as Record<string, string>)[a] ?? a;

function renderHtml(r: ReportInput, h: ReturnType<typeof headline>, st: ReturnType<typeof status>, when: string): string {
  const s = r.sweep;
  const cards: string[] = [];
  const checked = s?.components.length ?? 0;
  const okCount = s?.components.filter((c) => c.state === 'ok').length ?? 0;
  const detail = s
    ? `${okCount} of ${checked} components OK · ${s.findings.length} finding${s.findings.length === 1 ? '' : 's'} this run · fix log: ${r.log7d.length} in ${ESCALATE.days} days`
    : 'hc-api has not finished a sweep for this slot.';

  const escNow = s?.findings.filter((e) => e.escalated) ?? [];
  if (escNow.length) {
    cards.push(card('Needs you', `<p style="margin:0 0 8px 0;font-size:14px">The same failure happened ${ESCALATE.count}+ times in ${ESCALATE.days} days, so HomeCloud stopped fixing it automatically.</p>`
      + table(['Failure', 'Seen', 'What happened'], escNow.map((e) => [code(e.signature), pill(`${e.count}×`, 'bad'), esc(e.summary)]), ['34%', '60px'])
      + `<p style="margin:10px 0 0 0;font-size:12px;color:#64748b">After you fix the cause: ${code('docker exec hc-api node src/cli.ts ops-clear --signature <failure>')}</p>`, 'bad'));
  }

  cards.push(card('Claude follow-up', r.claudeText?.trim() ? prose(r.claudeText.trim()) : `<p style="margin:0;font-size:14px;color:#64748b">${esc(r.fallbackNote ?? 'No follow-up report.')}</p>`, 'brand'));

  if (s?.findings.length) {
    cards.push(card('What the sweep found', table(['Failure', 'Action', 'Check', 'Seen'], s.findings.map((e) => [
      `${code(e.signature)}<div style="color:#64748b;font-size:12px;margin-top:3px">${esc(e.summary)}</div>${e.fix ? `<div style="font-size:12px;margin-top:3px">${esc(e.fix)}</div>` : ''}${e.validationDetail ? `<div style="font-size:12px;color:#64748b;margin-top:2px">${esc(e.validationDetail)}</div>` : ''}`,
      pill(actionLabel(e.action), ACTION_TONE[e.action] ?? 'info'), pill(e.validation, CHECK_TONE[e.validation] ?? 'info'), pill(`${e.count}× / ${ESCALATE.days}d`, e.count >= ESCALATE.count ? 'bad' : e.count > 1 ? 'warn' : 'info'),
    ]), ['', '120px', '80px', '80px'])));
  }

  if (s) {
    // Problems get a row each; healthy components are one compact line of green chips (hover shows the detail).
    const bad = s.components.filter((c) => c.state !== 'ok');
    const good = s.components.filter((c) => c.state === 'ok');
    let extra = bad.length ? table(['Component', 'State', 'Detail'], bad.map((c) => [`<b>${esc(c.name)}</b>`, pill(c.state, STATE_TONE[c.state] ?? 'info'), esc(c.detail)]), ['34%', '90px']) : '';
    if (good.length) {
      extra += `${bad.length ? `<p style="margin:12px 0 6px 0;font-size:13px"><b>Healthy</b></p>` : ''}<div style="line-height:28px">`
        + good.map((c) => `<span title="${esc(c.detail)}" style="display:inline-block;margin:0 4px 4px 0;padding:2px 9px;border-radius:999px;background:#dcfce7;color:#15803d;font-size:12px;font-weight:600;white-space:nowrap">✓ ${esc(c.name)}</span>`).join('') + '</div>';
    }
    if (s.workloads.failedInstances.length || s.workloads.failedServices.length) {
      extra += `<p style="margin:12px 0 4px 0;font-size:13px"><b>Parked by the crash-loop guard</b> ${muted('(press Start / redeploy in the Console when ready)')}</p>`
        + [...s.workloads.failedInstances.map((n) => `instance ${n}`), ...s.workloads.failedServices.map((n) => `service ${n}`)].map((n) => pill(n, 'warn')).join(' ');
    }
    if (s.errorLines) {
      const top = Object.entries(s.errorLines).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 8);
      extra += `<p style="margin:12px 0 4px 0;font-size:13px"><b>Error-like log lines, last 12 h</b> ${muted('(counts words like error/fatal; not every one is a problem)')}</p>`
        + (top.length ? top.map(([k, n]) => pill(`${k} ${n}`, n > 100 ? 'warn' : 'info')).join(' ') : muted('none'));
    }
    cards.push(card(`Components (${okCount}/${checked} OK)`, extra));
  }

  const log = r.log7d.slice(0, 30);
  cards.push(card(`Fix log, last ${ESCALATE.days} days`, log.length
    ? table(['When', 'Failure', 'By', 'Action', 'Check', 'Seen'], log.map((e) => [
      `<span style="white-space:nowrap">${esc(fmtTime(e.at, r.timeZone))}</span>`, `${code(e.signature)}${e.commit ? `<div style="font-size:11px;color:#64748b;margin-top:2px">commit ${esc(e.commit.slice(0, 7))}</div>` : ''}`,
      muted(e.by), pill(actionLabel(e.action), ACTION_TONE[e.action] ?? 'info'), pill(e.validation, CHECK_TONE[e.validation] ?? 'info'), `${e.count}×`,
    ]), ['92px'])
    : `<p style="margin:0;font-size:14px;color:#64748b">Empty: nothing has failed this week.</p>`));

  const footer = [
    r.consoleUrl ? `${button(r.consoleUrl, 'Open the Console')}<br><br>` : '',
    `Details on the laptop: ${code('docker exec hc-api node src/cli.ts ops-status')}<br>`,
    `Health check of ${esc(when)} (${esc(r.timeZone)}) · slot ${esc(s?.slot ?? '?')} · sent by HomeCloud through Amazon SES`,
  ].join('');
  return layout({
    preheader: `${st.headline}. ${detail}`,
    title: `HomeCloud health ${when}`,
    subtitle: `Health check · ${when}`,
    banner: { tone: st.tone, headline: `${st.icon}  ${st.headline}`, detail: esc(detail) },
    cards, footer,
  });
}
