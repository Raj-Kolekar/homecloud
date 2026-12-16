// Ops scheduler (owner request 2026-12-14): a health sweep at 00:00 and 12:00 local time (6 h catch-up when hc-api
// was down at that moment, like the nightly backup), a sweep on request (the `ops-sweep` CLI writes a request into the
// settings table, this loop picks it up within a minute), and the report email.
//
// Email: the Claude follow-up run posts its report with `ops-report`; hc-api sends it (SES, through the AWS account
// guard). If no follow-up arrives, the sweep's own report goes out FALLBACK_MIN after the sweep (FALLBACK_CLAIMED_MIN
// when the run said it started), so a closed Claude app never means no email. At most EMAIL_TRIES sends per report;
// no endless retries. Escalations also push to the phone (ntfy) at once.
import { savedConsoleUrl } from '../console-url.ts';
import { getSetting, setSetting, type Db } from '../db.ts';
import type { OutboundEmail } from '../email.ts';
import { ESCALATE, FixLog } from './fixlog.ts';
import { renderReport } from './report.ts';
import { runSweep, type SweepDeps, type SweepResult } from './sweep.ts';

export const SLOTS = [0, 12] as const;
const CATCH_UP_MIN = 360;
export const FALLBACK_MIN = 60;
export const FALLBACK_CLAIMED_MIN = 180;
const EMAIL_TRIES = 3;
const EMAIL_RETRY_MIN = 20;

export interface ReportState {
  slot: string;
  sweepAt: number | null;
  claimedAt: number | null;
  claudeText: string | null;
  claudeAt: number | null;
  sweepEmailedAt: number | null;
  claudeEmailedAt: number | null;
  tries: number;
  lastTryAt: number | null;
  lastError: string | null;
}

export interface OpsDeps {
  db: Db;
  log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
  audit: (actor: string, action: string, resource: string | null, result: 'OK' | 'FAILED', detail?: string) => void;
  sweep: Omit<SweepDeps, 'fixLog' | 'prev' | 'now'>;
  timeZone: string;
  now?: () => Date;
  /** Absent when AWS (SES) isn't set up on this host. */
  sendEmail?: (m: OutboundEmail) => Promise<void>;
  push: (title: string, message: string) => Promise<void>;
}

export const KEYS = { last: 'opsLastSweep', report: 'opsReport', request: 'opsSweepRequest', config: 'opsConfig' } as const;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,24}$/i;

export function localParts(d: Date, timeZone: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

/** The latest slot at or before `d` and how many minutes ago it began. */
export function currentSlot(d: Date, timeZone: string): { slot: string; sinceMin: number } {
  const l = localParts(d, timeZone);
  const h = [...SLOTS].reverse().find((x) => l.minutes >= x * 60) ?? 0;
  return { slot: `${l.day} ${String(h).padStart(2, '0')}:00`, sinceMin: l.minutes - h * 60 };
}

export function createOps(d: OpsDeps) {
  const now = d.now ?? (() => new Date());
  const fixLog = new FixLog(d.db);
  let running = false;
  const report = () => getSetting<ReportState | null>(d.db, KEYS.report, null);
  const config = () => getSetting<{ email: boolean }>(d.db, KEYS.config, { email: true });

  const sweep = async (slot: string, trigger: SweepResult['trigger']): Promise<SweepResult> => {
    running = true;
    try {
      const prev = getSetting<SweepResult | null>(d.db, KEYS.last, null);
      const r = await runSweep({ ...d.sweep, fixLog, prev, now: () => now().getTime() }, slot, trigger);
      setSetting(d.db, KEYS.last, r);
      if (trigger === 'scheduled') {
        setSetting(d.db, KEYS.report, { slot, sweepAt: r.finishedAt, claimedAt: null, claudeText: null, claudeAt: null, sweepEmailedAt: null, claudeEmailedAt: null, tries: 0, lastTryAt: null, lastError: null } satisfies ReportState);
      }
      d.audit('ops', 'HealthSweep', slot, r.ok ? 'OK' : 'FAILED', r.findings.length ? r.findings.map((f) => `${f.signature}:${f.action}/${f.validation}`).join(', ').slice(0, 400) : 'all OK');
      const esc = r.findings.filter((f) => f.escalated);
      const open = r.findings.filter((f) => !f.escalated && (f.validation === 'failed' || f.action === 'report-only'));
      if (esc.length) await d.push('HomeCloud: a failure keeps coming back', `${esc.map((f) => f.signature).join(', ')}: seen ${ESCALATE.count}+ times in ${ESCALATE.days} days. Not fixed again automatically; the report email has the details.`).catch(() => {});
      else if (open.length && trigger === 'scheduled') await d.push('HomeCloud health sweep: needs a look', open.map((f) => f.summary).join('; ').slice(0, 300)).catch(() => {});
      d.log.info({ slot, ok: r.ok, findings: r.findings.length }, 'health sweep done');
      return r;
    } finally { running = false; }
  };

  const emailTarget = (): { from: string; to: string } | null => {
    // Same switch and addresses as alarm email (Console → Settings → Alarm email + health reports).
    const cfg = getSetting<{ enabled: boolean; from: string; to: string }>(d.db, 'alertEmail', { enabled: false, from: '', to: '' });
    return d.sendEmail && cfg.enabled && config().email && EMAIL.test(cfg.from) && EMAIL.test(cfg.to) ? { from: cfg.from, to: cfg.to } : null;
  };

  const sendReport = async (st: ReportState, kind: 'claude' | 'fallback'): Promise<void> => {
    const target = emailTarget();
    if (!target) return;
    const t = now().getTime();
    const fallbackNote = kind === 'fallback'
      ? (st.claimedAt ? `The Claude run started at ${new Date(st.claimedAt).toISOString()} but has not reported yet; this is the sweep's own report.`
        : `No Claude follow-up arrived within ${FALLBACK_MIN} minutes (Claude app closed or the laptop asleep?). This is the sweep's own report; a follow-up is mailed separately if it arrives later.`)
      : undefined;
    const { subject, text, html } = renderReport({
      sweep: getSetting<SweepResult | null>(d.db, KEYS.last, null), log7d: fixLog.recent(t - ESCALATE.days * 86_400_000),
      claudeText: kind === 'claude' ? st.claudeText : null, ...(fallbackNote ? { fallbackNote } : {}), timeZone: d.timeZone,
      consoleUrl: savedConsoleUrl(d.db),
    });
    const fresh = report() ?? st;
    try {
      await d.sendEmail!({ ...target, subject, text, html });
      setSetting(d.db, KEYS.report, { ...fresh, ...(kind === 'claude' ? { claudeEmailedAt: t } : { sweepEmailedAt: t }), tries: 0, lastTryAt: t, lastError: null });
      d.audit('ops', 'SendHealthReport', st.slot, 'OK', `${kind} → ${target.to}`);
    } catch (e) {
      const msg = (e as Error).message.slice(0, 200);
      const tries = fresh.tries + 1;
      setSetting(d.db, KEYS.report, { ...fresh, tries, lastTryAt: t, lastError: msg });
      d.audit('ops', 'SendHealthReport', st.slot, 'FAILED', `${kind}: ${msg}`);
      if (tries >= EMAIL_TRIES) await d.push('HomeCloud health report email failed', `${msg} (gave up after ${EMAIL_TRIES} tries). Run: docker exec hc-api node src/cli.ts ops-status`).catch(() => {});
    }
  };

  const tick = async () => {
    if (running) return;
    const n = now();
    const req = getSetting<number | null>(d.db, KEYS.request, null);
    if (req) {
      setSetting(d.db, KEYS.request, null);
      await sweep(`manual ${n.toISOString().slice(0, 16)}Z`, 'manual').catch((e) => d.log.warn({ err: String(e) }, 'manual sweep failed'));
      return;
    }
    const { slot, sinceMin } = currentSlot(n, d.timeZone);
    if (sinceMin < CATCH_UP_MIN && report()?.slot !== slot) {
      await sweep(slot, 'scheduled').catch((e) => {
        d.audit('ops', 'HealthSweep', slot, 'FAILED', String(e).slice(0, 200));
        setSetting(d.db, KEYS.report, { slot, sweepAt: null, claimedAt: null, claudeText: null, claudeAt: null, sweepEmailedAt: null, claudeEmailedAt: null, tries: 0, lastTryAt: null, lastError: `sweep failed: ${String(e).slice(0, 160)}` } satisfies ReportState);
      });
      return;
    }
    const st = report();
    if (!st || !st.sweepAt || st.tries >= EMAIL_TRIES) return;
    if (st.lastTryAt && st.lastError && n.getTime() - st.lastTryAt < EMAIL_RETRY_MIN * 60_000) return;
    if (st.claudeText && !st.claudeEmailedAt) return sendReport(st, 'claude');
    const wait = (st.claimedAt ? FALLBACK_CLAIMED_MIN : FALLBACK_MIN) * 60_000;
    if (!st.claudeText && !st.sweepEmailedAt && n.getTime() >= st.sweepAt + wait) return sendReport(st, 'fallback');
  };

  let timer: NodeJS.Timeout | null = null;
  return {
    fixLog, tick, sweep,
    start: () => { timer = setInterval(() => { void tick().catch((e) => d.log.warn({ err: String(e) }, 'ops tick failed')); }, 60_000); },
    stop: () => { if (timer) clearInterval(timer); },
  };
}
