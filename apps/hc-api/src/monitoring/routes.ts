// /v1/agent/metrics (scraped by VictoriaMetrics, agent token), /v1/monitoring/* (charts), /v1/logs (search),
// /v1/alarms, /v1/notifications. The Console never talks to VictoriaMetrics/Logs/ntfy directly. Phase 5.
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ALARM_PRESETS, type AlarmState, type AlarmView, type LogResult, type MonitoringStatus } from '@homecloud/shared';
import { getSetting, setSetting, type Db } from '../db.ts';
import { button, card, code, esc, layout, table, type OutboundEmail } from '../email.ts';
import { HttpError } from '../net/store.ts';
import { cached } from '../cache.ts';
import { AlarmEvaluator, AlarmStore, type AlarmRow } from './alarms.ts';
import type { Ntfy, Vl, Vm } from './clients.ts';

type Audit = (req: FastifyRequest | null, actor: string, action: string, resource: string | null, result: 'OK' | 'FAILED', detail?: string) => void;
type Log = { warn: (o: object, m?: string) => void; info: (o: object, m?: string) => void };

export interface MonitoringDeps {
  db: Db; audit: Audit; log: Log; vm: Vm | null; vl: Vl | null; ntfy: Ntfy | null;
  metricsText: () => Promise<string>;
  /** Display name + Console page for an alarm target (instance, service, volume or bucket id). */
  resolve: (target: string | null) => { name: string | null; page: string | null };
  /** Phase 6: publish an alarm to its SNS topic; checks a topic id exists. */
  publish?: (topicId: string, subject: string, message: string) => Promise<void>;
  topicExists?: (topicId: string) => boolean;
  /** Phase 10: alarm email through SES (AWS account guard applies); absent when AWS isn't enabled on this host. */
  sendEmail?: (m: OutboundEmail) => Promise<void>;
}
interface AlertEmail { enabled: boolean; from: string; to: string }
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,24}$/i;
const EMAILS_PER_HOUR = 20;

const Comparison = z.enum(['>', '>=', '<', '<=']);

export function registerMonitoringRoutes(app: FastifyInstance, d: MonitoringDeps): { start: () => void; stop: () => void } {
  const { db, audit } = d;
  const who = (req: FastifyRequest) => req.user!.username;
  const alarms = new AlarmStore(db);

  // ------------------------------------------------------------ notification settings
  const topic = () => {
    let t = getSetting<string | null>(db, 'ntfyTopic', null);
    if (!t) { t = `homecloud-${randomBytes(6).toString('hex')}`; setSetting(db, 'ntfyTopic', t); } // unguessable, like a private channel
    return t;
  };
  const consoleUrl = () => getSetting<string | null>(db, 'consoleUrl', null);
  const alertEmail = () => getSetting<AlertEmail>(db, 'alertEmail', { enabled: false, from: '', to: '' });

  // Phase 10 (ADR-0012): alarms can also email you (SES). At most 20 an hour, so a flapping alarm can't flood the inbox.
  let sent: number[] = [];
  const email = async (a: AlarmRow, to: AlarmState, value: number | null) => {
    const cfg = alertEmail();
    if (!cfg.enabled || !d.sendEmail) return;
    const now = Date.now();
    sent = sent.filter((t) => now - t < 3_600_000);
    if (sent.length >= EMAILS_PER_HOUR) { audit(null, 'alarms', 'SendAlarmEmail', a.id, 'FAILED', `skipped: ${EMAILS_PER_HOUR} emails in the last hour`); return; }
    sent.push(now);
    const t = d.resolve(a.target);
    const base = consoleUrl();
    const subject = to === 'ALARM' ? `[HomeCloud] ALARM: ${a.name}` : `[HomeCloud] OK again: ${a.name}`;
    const text = [
      to === 'ALARM' ? `The alarm "${a.name}" went off.` : `The alarm "${a.name}" is back to normal.`, '',
      `Target:     ${t.name ?? a.target ?? 'HomeCloud'}`,
      `Value:      ${value ?? '—'} (rule: ${a.comparison} ${a.threshold} for ${a.for_minutes} min)`,
      `When:       ${new Date(now).toISOString()}`,
      ...(base ? ['', `Open it:    ${base.replace(/\/$/, '')}/#/${t.page ?? 'alarms'}`] : []),
      '', '— HomeCloud (sent through Amazon SES)',
    ].join('\n');
    const link = base ? `${base.replace(/\/$/, '')}/#/${t.page ?? 'alarms'}` : null;
    const html = layout({
      preheader: to === 'ALARM' ? `${a.name} went off` : `${a.name} is back to normal`,
      title: subject, subtitle: `Alarm · ${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC`,
      banner: to === 'ALARM'
        ? { tone: 'bad', headline: `🚨  ${a.name}`, detail: 'This alarm went off.' }
        : { tone: 'ok', headline: `✅  ${a.name}`, detail: 'Back to normal.' },
      cards: [card('Details', table([], [
        ['<b>Target</b>', esc(t.name ?? a.target ?? 'HomeCloud')],
        ['<b>Value</b>', `${esc(value ?? '—')}`],
        ['<b>Rule</b>', code(`${a.comparison} ${a.threshold} for ${a.for_minutes} min`)],
        ['<b>When</b>', esc(new Date(now).toISOString())],
      ], ['110px']) + (link ? `<p style="margin:14px 0 0 0">${button(link, 'Open in the Console')}</p>` : ''))],
      footer: 'Sent by HomeCloud through Amazon SES · at most 20 alarm emails an hour',
    });
    try { await d.sendEmail({ from: cfg.from, to: cfg.to, subject, text, html }); audit(null, 'alarms', 'SendAlarmEmail', a.id, 'OK', `${to} → ${cfg.to}`); }
    catch (e) { audit(null, 'alarms', 'SendAlarmEmail', a.id, 'FAILED', (e as Error).message.slice(0, 200)); }
  };

  const notify = async (a: AlarmRow, to: AlarmState, value: number | null) => {
    if (a.topic_id && d.publish) {
      const t0 = d.resolve(a.target);
      await d.publish(a.topic_id, `${to === 'ALARM' ? 'ALARM' : 'OK'}: ${a.name}`, JSON.stringify({ alarm: a.name, id: a.id, state: to, value, target: t0.name ?? a.target, query: a.query, threshold: a.threshold }))
        .catch((e) => d.log.warn({ err: String(e), alarm: a.id }, 'topic publish failed'));
    }
    await email(a, to, value);
    if (!d.ntfy) return;
    const t = d.resolve(a.target);
    const base = consoleUrl();
    const page = t.page ?? 'alarms';
    await d.ntfy.push(topic(), {
      title: to === 'ALARM' ? `ALARM: ${a.name}` : `OK again: ${a.name}`,
      message: to === 'ALARM'
        ? `${t.name ? `${t.name}: ` : ''}value ${value ?? '—'} ${a.comparison} ${a.threshold} for ${a.for_minutes} min.`
        : `${t.name ? `${t.name}: ` : ''}back to normal (value ${value ?? '—'}).`,
      priority: to === 'ALARM' ? 'high' : 'default', tags: to === 'ALARM' ? ['rotating_light'] : ['white_check_mark'],
      click: base ? `${base.replace(/\/$/, '')}/#/${page}` : undefined,
    });
  };

  const evaluator = new AlarmEvaluator(alarms, async (q) => (d.vm ? d.vm.value(q) : null), notify,
    (actor, action, resource, result, detail) => audit(null, actor, action, resource, result, detail), d.log);

  app.get('/v1/notifications', async () => ({ topic: topic(), consoleUrl: consoleUrl(), enabled: !!d.ntfy }));
  app.get('/v1/notifications/email', async () => ({ ...alertEmail(), available: !!d.sendEmail }));
  app.put('/v1/notifications/email', async (req) => {
    const b = z.object({ enabled: z.boolean(), from: z.string().max(254), to: z.string().max(254) }).parse(req.body);
    if (b.enabled && !d.sendEmail) throw new HttpError(503, 'Email needs the AWS connection (Hybrid AWS) on this host.');
    for (const [k, v] of [['From', b.from], ['To', b.to]] as const) if ((b.enabled || v) && !EMAIL.test(v)) throw new HttpError(400, `${k}: an email address like you@example.com.`);
    setSetting(db, 'alertEmail', b);
    audit(req, who(req), 'SetAlertEmail', null, 'OK', b.enabled ? `${b.from} → ${b.to}` : 'off');
    return { ...b, available: !!d.sendEmail };
  });
  app.post('/v1/notifications/email/test', async (req) => {
    const cfg = alertEmail();
    if (!d.sendEmail) throw new HttpError(503, 'Email needs the AWS connection (Hybrid AWS) on this host.');
    if (!EMAIL.test(cfg.from) || !EMAIL.test(cfg.to)) throw new HttpError(400, 'Save a From and a To address first.');
    const html = layout({
      preheader: 'HomeCloud can email you.', title: '[HomeCloud] Test email', subtitle: 'Test email',
      banner: { tone: 'ok', headline: '✅  Email works', detail: 'If you can read this, HomeCloud alarms and the 12-hourly health reports can reach you.' },
      cards: [], footer: 'Sent by HomeCloud through Amazon SES',
    });
    try { await d.sendEmail({ from: cfg.from, to: cfg.to, subject: '[HomeCloud] Test email', text: 'If you can read this, HomeCloud alarms and health reports can email you.\n\n— HomeCloud (sent through Amazon SES)', html }); }
    catch (e) { throw new HttpError(502, (e as Error).message.slice(0, 300)); }
    audit(req, who(req), 'TestAlertEmail', null, 'OK', cfg.to);
    return { ok: true };
  });
  app.post('/v1/notifications', async (req) => {
    const b = z.object({ consoleUrl: z.string().url().max(200) }).parse(req.body);
    if (!/^https?:\/\//.test(b.consoleUrl)) throw new HttpError(400, 'Console address: start with https:// (or http:// for the laptop).');
    setSetting(db, 'consoleUrl', b.consoleUrl);
    audit(req, who(req), 'SetAlertTarget', null, 'OK', b.consoleUrl);
    return { ok: true };
  });
  app.post('/v1/notifications/test', async (req) => {
    if (!d.ntfy) throw new HttpError(503, 'Phone push (ntfy) is not configured on this host.');
    const base = consoleUrl();
    try {
      await d.ntfy.push(topic(), { title: 'HomeCloud test', message: 'If you can read this on your phone, alarms will reach you.', priority: 'default', tags: ['tada'], click: base ? `${base}/#/alarms` : undefined });
    } catch (e) { throw new HttpError(502, `Couldn't reach ntfy: ${(e as Error).message}`); }
    audit(req, who(req), 'TestPush', null, 'OK');
    return { ok: true };
  });

  // ------------------------------------------------------------ status
  const status = cached(async (): Promise<MonitoringStatus> => {
    const [m, l, n] = await Promise.all([d.vm?.ok(), d.vl?.ok(), d.ntfy?.ok()]);
    const s = (x: boolean | undefined, on: unknown) => (!on ? 'off' : x ? 'ok' : 'down') as 'ok' | 'down' | 'off';
    return { metrics: s(m, d.vm), logs: s(l, d.vl), ntfy: s(n, d.ntfy), ntfyTopic: d.ntfy ? topic() : null, ntfyUrl: null };
  }, 5000);
  app.get('/v1/monitoring/status', () => status());

  // ------------------------------------------------------------ metrics
  app.get('/v1/agent/metrics', { logLevel: 'warn' }, async (_req, reply) => reply.type('text/plain; version=0.0.4').send(await d.metricsText()));

  const needVm = () => { if (!d.vm) throw new HttpError(503, 'The metrics store is not configured on this host.'); return d.vm; };
  app.get('/v1/monitoring/range', async (req) => {
    const q = z.object({ query: z.string().min(1).max(2000), start: z.coerce.number(), end: z.coerce.number(), step: z.coerce.number().int().min(5).max(3600).optional() }).parse(req.query);
    if (q.end <= q.start || q.end - q.start > 31 * 86_400_000) throw new HttpError(400, 'Time range: up to 31 days, end after start.');
    const step = q.step ?? Math.max(15, Math.round((q.end - q.start) / 1000 / 240)); // ~240 points per line
    try { return await needVm().range(q.query, q.start, q.end, step); } catch (e) { throw new HttpError(400, (e as Error).message); }
  });
  app.get('/v1/monitoring/value', async (req) => {
    const { query } = z.object({ query: z.string().min(1).max(2000) }).parse(req.query);
    try { return { value: await needVm().value(query) }; } catch (e) { throw new HttpError(400, (e as Error).message); }
  });

  // ------------------------------------------------------------ logs
  app.get('/v1/logs', async (req): Promise<LogResult> => {
    if (!d.vl) throw new HttpError(503, 'Log storage is not configured on this host.');
    const q = z.object({
      resource: z.string().max(80).optional(), container: z.string().max(80).optional(), q: z.string().max(500).default(''),
      start: z.coerce.number(), end: z.coerce.number(), limit: z.coerce.number().int().min(1).max(1000).default(300),
    }).parse(req.query);
    const parts: string[] = [];
    if (q.resource) parts.push(q.resource.startsWith('svc-') ? `hc_service:=${JSON.stringify(q.resource)}` : `hc_id:=${JSON.stringify(q.resource)}`);
    if (q.container) parts.push(`container_name:=${JSON.stringify(q.container)}`);
    if (q.q.trim()) parts.push(q.q.trim());
    const logsql = parts.length ? parts.join(' ') : '*';
    const span = Math.max(60_000, q.end - q.start);
    const step = Math.max(10, Math.round(span / 1000 / 60)); // ~60 bars
    try {
      const [lines, histogram] = await Promise.all([d.vl.query(logsql, q.start, q.end, q.limit + 1), d.vl.hits(logsql, q.start, q.end, step)]);
      return { lines: lines.slice(0, q.limit), histogram, query: logsql, truncated: lines.length > q.limit };
    } catch (e) { throw new HttpError(400, (e as Error).message); }
  });

  // ------------------------------------------------------------ alarms
  const view = (r: AlarmRow): AlarmView => alarms.view(r, r.kind === 'bucket-full' ? r.target : d.resolve(r.target).name);
  app.get('/v1/alarms', async () => alarms.rows().map(view));
  app.get('/v1/alarms/presets', async () => ALARM_PRESETS);
  app.get('/v1/alarms/:id/history', async (req) => alarms.history(z.object({ id: z.string().max(40) }).parse(req.params).id));
  app.post('/v1/alarms', async (req) => {
    const b = z.object({
      name: z.string().max(60), kind: z.enum(ALARM_PRESETS.map((p) => p.kind) as [string, ...string[]]), target: z.string().max(80).nullable().optional(),
      query: z.string().max(2000).optional(), comparison: Comparison, threshold: z.number(), forMinutes: z.number(), topicId: z.string().max(40).nullable().optional(),
    }).parse(req.body);
    if (b.topicId && d.topicExists && !d.topicExists(b.topicId)) throw new HttpError(400, 'Topic: that topic does not exist.');
    const r = alarms.create({ ...b, kind: b.kind as AlarmRow['kind'], target: b.target ?? null });
    audit(req, who(req), 'CreateAlarm', r.id, 'OK', `${r.name}: ${r.query} ${r.comparison} ${r.threshold} for ${r.for_minutes} min`);
    void evaluator.run();
    return view(r);
  });
  app.post('/v1/alarms/:id', async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    const b = z.object({ enabled: z.boolean().optional(), threshold: z.number().optional(), forMinutes: z.number().min(0).max(120).optional(), comparison: Comparison.optional(), topicId: z.string().max(40).nullable().optional() }).parse(req.body);
    if (b.topicId && d.topicExists && !d.topicExists(b.topicId)) throw new HttpError(400, 'Topic: that topic does not exist.');
    const r = alarms.update(id, b);
    audit(req, who(req), 'UpdateAlarm', id, 'OK', JSON.stringify(b));
    void evaluator.run();
    return view(r);
  });
  app.delete('/v1/alarms/:id', async (req) => {
    const r = alarms.remove(z.object({ id: z.string().max(40) }).parse(req.params).id);
    audit(req, who(req), 'DeleteAlarm', r.id, 'OK', r.name);
    return { ok: true };
  });

  return { start: () => evaluator.start(30_000), stop: () => evaluator.stop() };
}
