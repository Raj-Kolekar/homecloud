// Phase 7 (ADR-0006): the real AWS side, driven from the Console.
//   - account guard: every call first checks the key belongs to HC_AWS_ACCOUNT_ID (a pasted work key does nothing)
//   - stacks from aws/cfn: change set → review → execute; delete; events. hc-guardrails is the owner's, read only
//   - burst: start / stop, 23:00 auto-stop from here too (the template has its own AWS-side schedule)
//   - Tailscale auth key → SSM SecureString (written, never read back)
//   - costs: Cost Explorer at most once a day (each request costs $0.01), "refresh now" at most once an hour
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { parse } from 'yaml';
import { z } from 'zod';
import {
  burstUsdPerHour, GP3_USD_PER_GB_MONTH,
  type AwsParamDef, type AwsPreview, type AwsStackKind, type AwsStackView, type AwsStatus, type BurstView, type CostsView,
} from '@homecloud/shared';
import { getSetting, setSetting, type Db } from '../db.ts';
import { HttpError } from '../net/store.ts';
import type { AwsApi, StackInfo } from './client.ts';

type Audit = (req: FastifyRequest | null, actor: string, action: string, resource: string | null, result: 'OK' | 'FAILED', detail?: string) => void;
type Log = { warn: (o: object, m?: string) => void; info: (o: object, m?: string) => void };

export interface AwsDeps {
  db: Db; audit: Audit; log: Log;
  /** null = no key configured on this host. */
  api: AwsApi | null;
  expectedAccount: string | null; region: string; templateDir: string;
  stopAt: string; timeZone: string;
  now?: () => Date;
}

const TS_PARAM = '/homecloud/tailscale-authkey';
const BUDGET = 'homecloud-monthly';
const DAY = 86_400_000;
/** A stack that exists and works (an update in progress or rolled back still leaves a working stack). */
export const isUp = (status: string) => /^(CREATE_COMPLETE|IMPORT_COMPLETE|UPDATE_(COMPLETE|IN_PROGRESS|COMPLETE_CLEANUP_IN_PROGRESS|ROLLBACK_COMPLETE|ROLLBACK_IN_PROGRESS|ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS))$/.test(status);

// CloudFormation short tags, so templates can be read for their Parameters and Description.
const CFN_TAGS = ['!Ref', '!Sub', '!GetAtt', '!ImportValue', '!If', '!Equals', '!Select', '!GetAZs', '!Base64', '!Join', '!Split', '!FindInMap', '!Not', '!And', '!Or', '!Condition']
  .flatMap((tag) => [{ tag, resolve: (v: unknown) => v }, { tag, collection: 'seq' as const, resolve: (v: unknown) => v }, { tag, collection: 'map' as const, resolve: (v: unknown) => v }]);

const META: Record<string, { title: string; kind: AwsStackKind; cost: string; needs: string[] }> = {
  'hc-guardrails': { title: 'Guardrails', kind: 'guardrails', cost: '$0 (budget alerts, IAM)', needs: [] },
  'hc-network': { title: 'Network', kind: 'always-on', cost: '~$0 (no NAT Gateway)', needs: ['hc-guardrails'] },
  'hc-backup': { title: 'Backup bucket', kind: 'always-on', cost: 'cents per GB-month', needs: ['hc-guardrails'] },
  'hc-burst': { title: 'Burst compute', kind: 'on-demand', cost: 'per hour while running', needs: ['hc-network'] },
  'hc-labs-lambda': { title: 'Lab: Lambda', kind: 'lab', cost: 'free tier', needs: ['hc-guardrails'] },
};

interface Template { name: string; body: string; description: string; params: AwsParamDef[] }

export function loadTemplates(dir: string): Template[] {
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => /^hc-[a-z0-9-]+\.yaml$/.test(f)).sort(); } catch { return []; }
  return files.map((f) => {
    const body = readFileSync(join(dir, f), 'utf8');
    const t = parse(body, { customTags: CFN_TAGS }) as { Description?: string; Parameters?: Record<string, { Type?: string; Default?: unknown; AllowedValues?: unknown[]; Description?: string; AllowedPattern?: string }> };
    return {
      name: f.replace(/\.yaml$/, ''), body, description: String(t.Description ?? '').trim(),
      params: Object.entries(t.Parameters ?? {}).map(([name, p]) => ({
        name, type: p.Type ?? 'String', default: p.Default === undefined ? null : String(p.Default),
        allowed: p.AllowedValues ? p.AllowedValues.map(String) : null, description: p.Description ?? '', pattern: p.AllowedPattern ?? null,
      })),
    };
  });
}

/** Local date/time in the owner's zone (the 23:00 rule is about the owner's evening, not UTC). */
function localParts(d: Date, timeZone: string): { day: string; minutes: number } {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

export function registerAwsRoutes(app: FastifyInstance, d: AwsDeps): { start: () => void; stop: () => void; tick: () => Promise<void>; guardedApi: () => Promise<AwsApi | string>; backupTarget: () => Promise<{ api: AwsApi; bucket: string } | string>; summary: () => Promise<{ connected: boolean; running: number; monthToDate: number | null; currency: string }> } {
  const now = d.now ?? (() => new Date());
  const who = (req: FastifyRequest) => req.user!.username;
  const templates = loadTemplates(d.templateDir);

  // ------------------------------------------------------------ account guard
  let checked: { at: number; status: AwsStatus } | null = null;
  const status = async (force = false): Promise<AwsStatus> => {
    const base = { region: d.region, expectedAccount: d.expectedAccount, account: null, arn: null };
    if (!d.api) return { ...base, state: 'off', message: 'No AWS key on this host yet. See "Connect your account" below.' };
    if (!d.expectedAccount) return { ...base, state: 'off', message: 'HC_AWS_ACCOUNT_ID is not set, so HomeCloud refuses to use the key (it must know which account is yours).' };
    if (!force && checked && Date.now() - checked.at < 5 * 60_000) return checked.status;
    let s: AwsStatus;
    try {
      const w = await d.api.whoami();
      s = w.account === d.expectedAccount
        ? { ...base, account: w.account, arn: w.arn, state: 'ok', message: `Connected to ${w.account} as ${w.arn.split(':').pop()}.` }
        : { ...base, account: w.account, arn: w.arn, state: 'wrong-account', message: `This key belongs to account ${w.account}, not ${d.expectedAccount}. HomeCloud will not use it.` };
    } catch (e) {
      s = { ...base, state: 'error', message: `AWS refused the key: ${(e as Error).message.slice(0, 160)}` };
    }
    // The key works; can it do HomeCloud's job? A user made by hand (not by hc-guardrails) has no policy, and every
    // page would just fail with 403. Say so here, once, instead of "connected".
    if (s.state === 'ok') {
      const who = s.arn?.split(':').pop() ?? 'this key';
      try {
        const all = await d.api.stacks();
        if (!all.some((x) => x.name === 'hc-guardrails' && isUp(x.status))) s = { ...s, message: `${s.message} hc-guardrails isn't deployed in ${d.region} (stacks and budgets need it).` };
      } catch (e) {
        const m = (e as Error).message;
        s = /not authorized|AccessDenied/i.test(m)
          ? { ...s, state: 'error', message: `Signed in as ${who}, but it has no HomeCloud permissions: AWS refused cloudformation:ListStacks. The homecloud-control-plane policy from hc-guardrails is not attached to this user. Deploy hc-guardrails in ${d.region} (if you created the homecloud user by hand, delete it first so the stack can create it), then make a new access key.` }
          : { ...s, message: `${s.message} Couldn't list stacks: ${m.slice(0, 120)}` };
      }
    }
    checked = { at: Date.now(), status: s };
    return s;
  };
  const need = async (): Promise<AwsApi> => {
    const s = await status();
    if (s.state !== 'ok') throw new HttpError(s.state === 'off' ? 503 : 409, s.message);
    return d.api!;
  };
  const roleArn = async () => `arn:aws:iam::${(await status()).account}:role/hc-cfn-exec`;
  const friendly = (e: unknown): never => {
    if (e instanceof HttpError) throw e;
    const m = (e as Error).message ?? String(e);
    if (/AccessDenied|not authorized/i.test(m)) throw new HttpError(403, `AWS said no (the homecloud user may not do that): ${m.slice(0, 200)}`);
    if (/does not exist/i.test(m)) throw new HttpError(404, m.slice(0, 200));
    throw new HttpError(502, `AWS: ${m.slice(0, 240)}`);
  };

  app.get('/v1/aws/status', async (req) => status(z.object({ refresh: z.enum(['0', '1']).default('0') }).parse(req.query).refresh === '1'));

  // ------------------------------------------------------------ stacks
  let live: { at: number; stacks: StackInfo[] } | null = null;
  const stacksLive = async (force = false): Promise<StackInfo[]> => {
    const api = await need();
    // 10 s while nothing changes; 1.5 s while a stack is being created/updated/deleted, so progress shows promptly.
    const ttl = live?.stacks.some((s) => /_IN_PROGRESS$/.test(s.status)) ? 1_500 : 10_000;
    if (!force && live && Date.now() - live.at < ttl) return live.stacks;
    try { live = { at: Date.now(), stacks: await api.stacks() }; } catch (e) { friendly(e); }
    return live!.stacks;
  };
  const view = (t: Template, s: StackInfo | undefined): AwsStackView => {
    const m = META[t.name] ?? { title: t.name, kind: 'lab' as const, cost: '', needs: ['hc-guardrails'] };
    return {
      name: t.name, title: m.title, description: t.description, kind: m.kind, cost: m.cost, managed: m.kind !== 'guardrails', needs: m.needs,
      params: t.params, status: s && s.status !== 'DELETE_COMPLETE' ? s.status : null, statusReason: s?.reason ?? null, updatedAt: s?.updatedAt ?? null,
      outputs: s?.outputs ?? {}, parameters: s?.parameters ?? {},
    };
  };
  const template = (name: string): Template => {
    const t = templates.find((x) => x.name === name);
    if (!t) throw new HttpError(404, `No template ${name} in aws/cfn.`);
    return t;
  };
  const deployed = (all: StackInfo[], name: string) => all.find((s) => s.name === name && isUp(s.status));

  app.get('/v1/aws/stacks', async () => {
    const s = await status();
    const all = s.state === 'ok' ? await stacksLive() : [];
    const order = Object.keys(META);
    const rank = (n: string) => (order.includes(n) ? order.indexOf(n) : order.length);
    return templates.map((t) => view(t, all.find((x) => x.name === t.name))).sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  });

  app.get('/v1/aws/stacks/:name/events', async (req) => {
    const { name } = z.object({ name: z.string().regex(/^hc-[a-z0-9-]+$/) }).parse(req.params);
    try { return await (await need()).events(name); } catch (e) { return friendly(e); }
  });

  const pending = new Map<string, { id: string; stack: string; at: number }>();
  app.post('/v1/aws/stacks/:name/preview', async (req): Promise<AwsPreview> => {
    const { name } = z.object({ name: z.string().regex(/^hc-[a-z0-9-]+$/) }).parse(req.params);
    const { parameters } = z.object({ parameters: z.record(z.string().max(64), z.string().max(512)).default({}) }).parse(req.body ?? {});
    const t = template(name);
    if (META[name]?.kind === 'guardrails') throw new HttpError(403, 'hc-guardrails is yours: deploy or change it in the AWS console (HomeCloud may not touch it, by design).');
    const api = await need();
    const all = await stacksLive(true);
    const cur = all.find((s) => s.name === name);
    if (cur && /_IN_PROGRESS$/.test(cur.status)) throw new HttpError(409, `${name} is busy (${cur.status}). Wait for it to finish.`);
    for (const n of META[name]?.needs ?? []) if (n !== 'hc-guardrails' && !deployed(all, n)) throw new HttpError(409, `Deploy ${n} first: ${name} uses it.`);
    for (const p of t.params) {
      const v = parameters[p.name] ?? p.default;
      if (v === null || v === undefined || v === '') throw new HttpError(400, `${p.name}: enter a value.`);
      if (p.allowed && !p.allowed.includes(v)) throw new HttpError(400, `${p.name}: pick one of ${p.allowed.join(', ')}.`);
      if (p.pattern && !p.type.startsWith('AWS::') && !new RegExp(p.pattern).test(v)) throw new HttpError(400, `${p.name}: "${v}" doesn't have the right form.`);
    }
    const create = !cur || cur.status === 'DELETE_COMPLETE' || cur.status === 'REVIEW_IN_PROGRESS';
    if (cur?.status === 'ROLLBACK_COMPLETE') throw new HttpError(409, `${name} failed to create and was rolled back. Delete it first, then deploy again.`);
    const values = Object.fromEntries(t.params.filter((p) => !p.type.startsWith('AWS::SSM::Parameter::Value') || parameters[p.name]).map((p) => [p.name, parameters[p.name] ?? p.default ?? '']));
    try {
      const id = await api.createChangeSet({ stack: name, name: `hc-${Date.now()}`, template: t.body, parameters: values, create, roleArn: await roleArn(), tags: { project: 'homecloud', stack: name } });
      // Wait until CloudFormation has worked out the changes (usually a few seconds).
      for (let i = 0; i < 40; i++) {
        const c = await api.describeChangeSet(name, id);
        if (c.status === 'CREATE_COMPLETE') { pending.set(name, { id, stack: name, at: Date.now() }); return { changeSetId: id, changes: c.changes, noChanges: false }; }
        if (c.status === 'FAILED') {
          await api.deleteChangeSet(name, id).catch(() => {});
          if (/didn't contain changes|No updates/i.test(c.reason ?? '')) return { changeSetId: '', changes: [], noChanges: true };
          throw new HttpError(400, `CloudFormation can't do that: ${c.reason ?? 'unknown reason'}`);
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      throw new HttpError(504, 'CloudFormation took too long to prepare the change set. Try again.');
    } catch (e) { return friendly(e); }
  });

  app.post('/v1/aws/stacks/:name/deploy', async (req) => {
    const { name } = z.object({ name: z.string().regex(/^hc-[a-z0-9-]+$/) }).parse(req.params);
    const { changeSetId } = z.object({ changeSetId: z.string().min(1).max(400) }).parse(req.body);
    const p = pending.get(name);
    if (!p || p.id !== changeSetId || Date.now() - p.at > 30 * 60_000) throw new HttpError(409, 'That change set is gone or old. Preview again.');
    try { await (await need()).executeChangeSet(name, changeSetId); } catch (e) { audit(req, 'DeployAwsStack', name, 'FAILED', (e as Error).message); return friendly(e); }
    pending.delete(name);
    live = null;
    audit(req, 'DeployAwsStack', name, 'OK', 'change set executed');
    return { ok: true };
  });

  app.delete('/v1/aws/stacks/:name', async (req) => {
    const { name } = z.object({ name: z.string().regex(/^hc-[a-z0-9-]+$/) }).parse(req.params);
    if (META[name]?.kind === 'guardrails') throw new HttpError(403, 'hc-guardrails is yours: delete it in the AWS console if you really mean to.');
    const all = await stacksLive(true);
    if (!all.find((s) => s.name === name && s.status !== 'DELETE_COMPLETE')) throw new HttpError(404, `${name} isn't deployed.`);
    const users = Object.entries(META).filter(([n, m]) => m.needs.includes(name) && deployed(all, n)).map(([n]) => n);
    if (users.length) throw new HttpError(409, `${users.join(', ')} use${users.length === 1 ? 's' : ''} ${name}. Delete ${users.length === 1 ? 'it' : 'them'} first.`);
    try { await (await need()).deleteStack(name, await roleArn()); } catch (e) { audit(req, 'DeleteAwsStack', name, 'FAILED', (e as Error).message); return friendly(e); }
    live = null;
    audit(req, 'DeleteAwsStack', name, 'OK', name === 'hc-backup' ? 'bucket kept (DeletionPolicy: Retain)' : '');
    return { ok: true };
  });

  function audit(req: FastifyRequest | null, action: string, resource: string, result: 'OK' | 'FAILED', detail = '') {
    d.audit(req, req ? who(req) : 'aws', action, resource, result, detail.slice(0, 300));
  }

  // ------------------------------------------------------------ burst
  const burstId = async (): Promise<string | null> => (await stacksLive()).find((s) => s.name === 'hc-burst' && s.status !== 'DELETE_COMPLETE')?.outputs.InstanceId ?? null;
  // Whether the Tailscale key is stored only changes when it is set here: ask SSM once, not on every poll.
  let keyKnown: boolean | null = null;
  const keySet = async (api: AwsApi) => {
    if (keyKnown !== null) return keyKnown;
    try { keyKnown = (await api.parameterSet(TS_PARAM)).set; return keyKnown; } catch { return false; }
  };
  // The burst view costs an SSM and an EC2 call over the internet; two pages poll it. Cached 30 s (3 s while the
  // instance is starting or stopping); any change made through /v1/aws drops it.
  let burstCache: { at: number; ttl: number; v: BurstView } | null = null;
  app.addHook('onResponse', async (req) => { if (req.method !== 'GET' && req.url.startsWith('/v1/aws')) burstCache = null; });

  app.get('/v1/aws/burst', async (): Promise<BurstView> => {
    if (burstCache && Date.now() - burstCache.at < burstCache.ttl) return burstCache.v;
    const v = await burstView();
    burstCache = { at: Date.now(), ttl: v.state === 'pending' || v.state === 'stopping' ? 3000 : 30_000, v };
    return v;
  });
  async function burstView(): Promise<BurstView> {
    const diskUsdPerMonth = +(16 * GP3_USD_PER_GB_MONTH).toFixed(2);
    const s = await status();
    const empty: BurstView = { exists: false, instanceId: null, state: null, type: null, market: null, publicIp: null, privateIp: null, tailnetName: null, launchedAt: null, usdPerHour: null, diskUsdPerMonth, autoStopAt: d.stopAt, tailscaleKeySet: false };
    if (s.state !== 'ok') return empty;
    const api = d.api!;
    const stack = (await stacksLive()).find((x) => x.name === 'hc-burst' && x.status !== 'DELETE_COMPLETE');
    const tailscaleKeySet = await keySet(api);
    const id = stack?.outputs.InstanceId;
    if (!id) return { ...empty, tailscaleKeySet };
    const i = await api.instance(id).catch(() => null);
    const market = i?.spot ? 'spot' : stack.parameters.Market === 'spot' ? 'spot' : 'on-demand';
    return {
      exists: true, instanceId: id, state: i?.state ?? 'unknown', type: i?.type ?? stack.parameters.InstanceType ?? null, market,
      publicIp: i?.publicIp ?? null, privateIp: i?.privateIp ?? null, tailnetName: stack.outputs.TailnetName ?? null, launchedAt: i?.launchedAt ?? null,
      usdPerHour: burstUsdPerHour(i?.type ?? stack.parameters.InstanceType ?? '', market), diskUsdPerMonth, autoStopAt: d.stopAt, tailscaleKeySet,
    };
  }

  for (const action of ['start', 'stop'] as const) {
    app.post(`/v1/aws/burst/${action}`, async (req) => {
      const api = await need();
      const id = await burstId();
      if (!id) throw new HttpError(409, 'Deploy hc-burst first.');
      if (action === 'start' && !(await keySet(api))) throw new HttpError(409, 'Set the Tailscale auth key first, so burst-1 can join your tailnet.');
      try { await (action === 'start' ? api.startInstance(id) : api.stopInstance(id)); } catch (e) { audit(req, action === 'start' ? 'StartBurst' : 'StopBurst', id, 'FAILED', (e as Error).message); return friendly(e); }
      audit(req, action === 'start' ? 'StartBurst' : 'StopBurst', id, 'OK');
      return { ok: true };
    });
  }

  app.put('/v1/aws/tailscale-key', async (req) => {
    const { key } = z.object({ key: z.string().max(200) }).parse(req.body);
    if (!/^tskey-auth-[A-Za-z0-9-]{10,}$/.test(key)) throw new HttpError(400, 'Key: a Tailscale auth key starts with tskey-auth- (Tailscale admin → Settings → Keys → Generate auth key).');
    try { await (await need()).putSecureParameter(TS_PARAM, key); } catch (e) { return friendly(e); }
    keyKnown = true;
    audit(req, 'SetTailscaleKey', TS_PARAM, 'OK', 'stored as an SSM SecureString (value not logged)');
    return { ok: true };
  });

  // ------------------------------------------------------------ 23:00 auto-stop (also done inside AWS by the template)
  const [stopH, stopM] = d.stopAt.split(':').map(Number) as [number, number];
  let lastStopErrorAt = 0;
  const autoStop = async () => {
    if (!d.api || (await status()).state !== 'ok') return;
    const { day, minutes } = localParts(now(), d.timeZone);
    if (minutes < stopH * 60 + stopM || getSetting<string | null>(d.db, 'awsAutoStopDay', null) === day) return;
    try {
      const id = await burstId();
      if (id) {
        const i = await d.api.instance(id);
        if (i && (i.state === 'running' || i.state === 'pending')) {
          await d.api.stopInstance(id);
          audit(null, 'AutoStopBurst', id, 'OK', `${d.stopAt} ${d.timeZone}`);
        }
      }
      setSetting(d.db, 'awsAutoStopDay', day); // once per day, whatever happened
    } catch (e) {
      if (Date.now() - lastStopErrorAt > 30 * 60_000) { d.log.warn({ err: String(e) }, 'aws auto-stop failed (the AWS-side schedule still stops it)'); lastStopErrorAt = Date.now(); }
    }
  };

  // ------------------------------------------------------------ costs (once a day)
  const empty = (): CostsView => ({ takenAt: null, currency: 'USD', monthToDate: null, forecastMonthEnd: null, budget: null, byService: [], daily: [], nextRefreshAllowedAt: null });
  const readCosts = async (): Promise<CostsView> => {
    const api = await need();
    const n = now();
    const first = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1));
    const nextMonth = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1));
    const tomorrow = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1));
    const iso = (x: Date) => x.toISOString().slice(0, 10);
    const thirty = new Date(tomorrow.getTime() - 30 * DAY);
    const start = thirty < first ? thirty : first;
    const [c, f, b] = await Promise.all([
      api.costs(iso(start), iso(tomorrow)),
      tomorrow < nextMonth ? api.forecast(iso(tomorrow), iso(nextMonth)) : Promise.resolve(null),
      api.budget(BUDGET).catch(() => null),
    ]);
    // byService covers the 30-day window; month to date comes from the daily rows of this month.
    const mtd = c.daily.filter((x) => x.day >= iso(first)).reduce((a, x) => a + x.amount, 0);
    const v: CostsView = {
      takenAt: Date.now(), currency: c.currency, monthToDate: +mtd.toFixed(2), forecastMonthEnd: f === null ? null : +(mtd + f).toFixed(2),
      budget: b, byService: c.byService, daily: c.daily, nextRefreshAllowedAt: Date.now() + 3_600_000,
    };
    setSetting(d.db, 'awsCosts', v);
    return v;
  };
  app.get('/v1/aws/costs', async () => getSetting<CostsView | null>(d.db, 'awsCosts', null) ?? empty());
  app.post('/v1/aws/costs/refresh', async (req) => {
    const cur = getSetting<CostsView | null>(d.db, 'awsCosts', null);
    if (cur?.takenAt && Date.now() - cur.takenAt < 3_600_000) throw new HttpError(429, `Read ${Math.round((Date.now() - cur.takenAt) / 60_000)} min ago. Cost Explorer charges per request, so HomeCloud reads it at most once an hour.`);
    try { const v = await readCosts(); audit(req, 'ReadAwsCosts', 'cost-explorer', 'OK', `month to date ${v.monthToDate} ${v.currency}`); return v; } catch (e) { return friendly(e); }
  });
  let lastCostErrorAt = 0;
  const dailyCosts = async () => {
    if (!d.api || (await status()).state !== 'ok') return;
    const cur = getSetting<CostsView | null>(d.db, 'awsCosts', null);
    if (cur?.takenAt && Date.now() - cur.takenAt < DAY) return;
    if (Date.now() - lastCostErrorAt < 6 * 3_600_000) return; // a failing read isn't retried for 6 h
    try { await readCosts(); } catch (e) { lastCostErrorAt = Date.now(); d.log.warn({ err: String(e) }, 'aws costs read failed'); }
  };

  let timer: NodeJS.Timeout | null = null;
  return {
    start: () => {
      const tick = () => { void autoStop().catch(() => {}); void dailyCosts().catch(() => {}); };
      timer = setInterval(tick, 60_000);
      setTimeout(tick, 15_000);
    },
    stop: () => { if (timer) clearInterval(timer); },
    tick: async () => { await autoStop(); await dailyCosts(); },
    /** Phase 8.1: the hc-backup bucket, or why it can't be used yet. */
    /** Phase 10: the AWS client after the account guard (alarm email), or why not. */
    guardedApi: async (): Promise<AwsApi | string> => {
      const s = await status();
      return s.state === 'ok' && d.api ? d.api : s.state === 'off' ? 'Connect your AWS account first (AWS stacks page).' : s.message;
    },
    backupTarget: async () => {
      const s = await status();
      if (s.state !== 'ok') return s.state === 'off' ? 'Connect your AWS account first (AWS stacks page).' : s.message;
      const find = (l: StackInfo[]) => l.find((x) => x.name === 'hc-backup' && isUp(x.status));
      let b = find(await stacksLive().catch(() => [] as StackInfo[]));
      // just deployed? look again rather than wait out the 10 s cache
      if (!b && live && Date.now() - live.at > 2_000) b = find(await stacksLive(true).catch(() => [] as StackInfo[]));
      if (!b?.outputs.BucketName) return 'Deploy hc-backup on the AWS stacks page first.';
      return { api: d.api!, bucket: b.outputs.BucketName };
    },
    summary: async () => {
      const s = await status().catch(() => null);
      const costs = getSetting<CostsView | null>(d.db, 'awsCosts', null);
      if (s?.state !== 'ok') return { connected: false, running: 0, monthToDate: null, currency: 'USD' };
      const all = await stacksLive().catch(() => [] as StackInfo[]);
      return { connected: true, running: all.filter((x) => isUp(x.status)).length, monthToDate: costs?.monthToDate ?? null, currency: costs?.currency ?? 'USD' };
    },
  };
}
