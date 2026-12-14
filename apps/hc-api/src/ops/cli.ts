// `ops-*` CLI commands for the health sweep and the Claude follow-up run. They only touch the settings table, so they
// work from `docker exec hc-api node src/cli.ts ops-…` without a session or a new HTTP door; hc-api's minute loop
// picks requests up (sweep now, send the report).
//   ops-status [--json]            last sweep, report/email state, fix log (7 days), escalated signatures
//   ops-sweep [--wait]             ask hc-api for a sweep now (validation after a fix); --wait prints its result
//   ops-check --signature S        count in the window; exit 3 when one more occurrence would be (or is) escalated
//   ops-record  < JSON             new fix-log entry by the Claude run; exit 3 when it is escalated (do not fix)
//   ops-update --id ID < JSON      fill in fix / validation / commit on an entry (the sweep's or your own)
//   ops-claim                      the Claude run started: hold the fallback email for longer
//   ops-report  < text             the Claude run's report; hc-api emails it within a minute
//   ops-clear --signature S        the owner handled an escalated failure: count from zero again
import { z } from 'zod';
import { getSetting, setSetting, type Db } from '../db.ts';
import { ESCALATE, FixLog, SIGNATURE } from './fixlog.ts';
import { renderReport } from './report.ts';
import { currentSlot, KEYS, type ReportState } from './service.ts';
import type { SweepResult } from './sweep.ts';

async function stdin(): Promise<string> {
  let s = '';
  for await (const c of process.stdin) s += String(c);
  return s;
}

const Fields = z.object({
  action: z.enum(['none', 'restart', 'start-agent', 'code-fix', 'config', 'report-only']).optional(),
  fix: z.string().max(2000).optional(),
  validation: z.enum(['passed', 'failed', 'pending', 'n/a']).optional(),
  validationDetail: z.string().max(1000).optional(),
  commit: z.string().regex(/^[0-9a-f]{7,40}$/).nullable().optional(),
  summary: z.string().min(3).max(500).optional(),
});
const NewEntry = Fields.extend({ signature: z.string().regex(SIGNATURE, 'signature like kind:component, e.g. code:hc-api:alarm-loop'), component: z.string().min(2).max(60), summary: z.string().min(3).max(500) });

export const OPS_COMMANDS = ['ops-status', 'ops-sweep', 'ops-check', 'ops-record', 'ops-update', 'ops-claim', 'ops-report', 'ops-clear'];

export async function opsCli(db: Db, cmd: string, arg: (n: string) => string | undefined, flag: (n: string) => boolean, timeZone: string): Promise<number> {
  const log = new FixLog(db);
  const report = () => getSetting<ReportState | null>(db, KEYS.report, null);
  const blank = (slot: string): ReportState => ({ slot, sweepAt: Date.now(), claimedAt: null, claudeText: null, claudeAt: null, sweepEmailedAt: null, claudeEmailedAt: null, tries: 0, lastTryAt: null, lastError: null });
  const print = (o: unknown) => console.log(JSON.stringify(o, null, 2));

  if (cmd === 'ops-status') {
    const last = getSetting<SweepResult | null>(db, KEYS.last, null);
    const log7d = log.recent(Date.now() - ESCALATE.days * 86_400_000);
    const escalated = [...new Set(log7d.filter((e) => e.escalated).map((e) => e.signature))].filter((s) => log.status(s).escalated);
    if (flag('json')) { print({ lastSweep: last, report: report(), fixLog7d: log7d, escalated, rule: ESCALATE, slotNow: currentSlot(new Date(), timeZone).slot }); return 0; }
    console.log(renderReport({ sweep: last, log7d, claudeText: report()?.claudeText ?? null, timeZone }).text);
    const r = report();
    console.log(`\nReport slot ${r?.slot ?? '-'}: claimed ${r?.claimedAt ? 'yes' : 'no'}, Claude report ${r?.claudeText ? 'yes' : 'no'}, emailed sweep ${r?.sweepEmailedAt ? 'yes' : 'no'} / claude ${r?.claudeEmailedAt ? 'yes' : 'no'}${r?.lastError ? `, last error: ${r.lastError}` : ''}`);
    console.log(`Escalated now: ${escalated.join(', ') || 'none'}`);
    return 0;
  }
  if (cmd === 'ops-sweep') {
    const at = Date.now();
    setSetting(db, KEYS.request, at);
    console.error('Sweep requested; hc-api runs it within a minute.');
    if (!flag('wait')) return 0;
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const last = getSetting<SweepResult | null>(db, KEYS.last, null);
      if (last && last.trigger === 'manual' && last.startedAt >= at - 1000 && last.finishedAt) { print({ ok: last.ok, components: last.components, findings: last.findings }); return last.ok ? 0 : 2; }
    }
    console.error('No sweep result after 5 minutes: is hc-api running? (docker logs hc-api --tail 50)');
    return 1;
  }
  if (cmd === 'ops-check') {
    const sig = arg('signature') ?? '';
    if (!SIGNATURE.test(sig)) { console.error('Pass --signature kind:component'); return 1; }
    const st = log.status(sig);
    const nextWouldEscalate = st.count + 1 >= ESCALATE.count;
    print({ signature: sig, count: st.count, escalated: st.escalated, nextWouldEscalate, rule: ESCALATE, last: st.last });
    return st.escalated || nextWouldEscalate ? 3 : 0;
  }
  if (cmd === 'ops-record') {
    const b = NewEntry.parse(JSON.parse(await stdin()));
    const e = log.record({
      slot: report()?.slot ?? 'manual', signature: b.signature, component: b.component, summary: b.summary, by: 'claude',
      action: b.action ?? 'report-only', fix: b.fix ?? '', validation: b.validation ?? 'n/a', validationDetail: b.validationDetail ?? '', commit: b.commit ?? null,
    });
    print(e);
    return e.escalated ? 3 : 0;
  }
  if (cmd === 'ops-update') {
    const id = arg('id') ?? '';
    const b = Fields.parse(JSON.parse(await stdin()));
    const e = log.update(id, Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)));
    print(e);
    return e.escalated ? 3 : 0;
  }
  if (cmd === 'ops-claim') {
    const r = report() ?? blank(currentSlot(new Date(), timeZone).slot);
    setSetting(db, KEYS.report, { ...r, claimedAt: Date.now() });
    console.log(`Claimed report slot ${r.slot}.`);
    return 0;
  }
  if (cmd === 'ops-report') {
    const text = (await stdin()).trim();
    if (text.length < 10) { console.error('Pipe the report text on stdin.'); return 1; }
    const r = report() ?? blank(currentSlot(new Date(), timeZone).slot);
    // A second report for the same slot (or one after the fallback was sent) is mailed as its own email.
    setSetting(db, KEYS.report, { ...r, claudeText: text.slice(0, 20_000), claudeAt: Date.now(), claudeEmailedAt: null, tries: 0, lastError: null, lastTryAt: null, sweepAt: r.sweepAt ?? Date.now() });
    console.log(`Report stored for slot ${r.slot}; hc-api emails it within a minute (check with ops-status).`);
    return 0;
  }
  if (cmd === 'ops-clear') {
    const sig = arg('signature') ?? '';
    if (!SIGNATURE.test(sig)) { console.error('Pass --signature kind:component'); return 1; }
    log.clear(sig);
    console.log(`${sig}: counting from zero again.`);
    return 0;
  }
  return 1;
}
