// Phase 6 Part A routes. Three doors into the same stores:
//   1. /v1/*   the Console (session + TOTP, like every other page)
//   2. /aws    AWS JSON/query protocol for the `aws` CLI and SDKs, signed with an API key (SigV4)
//   3. /vpce/* the same protocol from workloads inside a VPC with endpoints on (hc-lb adds a shared header; the
//              caller's address tells us which VPC it is in, like an instance role)
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { cidr, containsIp, ENDPOINT_HOSTS, parseEnvValue, checkQueueName, type ParamType, type QueueView, type SecretView } from '@homecloud/shared';
import { getSetting, type Db } from '../db.ts';
import type { Docker } from '../docker.ts';
import { HttpError, type NetStore } from '../net/store.ts';
import type { ComputeStore } from '../compute/store.ts';
import { accessOf } from '../auth/access.ts';
import type { ComputeReconciler } from '../compute/reconciler.ts';
import { safeEqual } from '../auth/crypto.ts';
import { cached } from '../cache.ts';
import { parseAuth, verify } from '../storage/sigv4.ts';
import type { Ntfy } from '../monitoring/clients.ts';
import { DEFAULT_ALIAS, type Kms } from './kms.ts';
import type { Sqs } from './sqs.ts';
import { ApiKeyStore, AppConfigStore, ParamStore, SecretStore, TopicStore } from './store.ts';

type Audit = (req: FastifyRequest | null, actor: string, action: string, resource: string | null, result: 'OK' | 'FAILED', detail?: string) => void;
type Log = { warn: (o: object, m?: string) => void; info: (o: object, m?: string) => void };

export interface AppSvcDeps {
  db: Db; audit: Audit; log: Log; docker: Docker;
  kms: Kms | null; sqs: Sqs | null; ntfy: Ntfy | null; vpceToken: string | null;
  net: NetStore; compute: ComputeStore; computeReconciler: ComputeReconciler;
}

/** Who is calling the AWS-protocol door. */
export type Caller = { kind: 'key'; id: string; owner: string; scopes: string[] } | { kind: 'vpc'; vpcId: string; vpcName: string; ip: string };

const ACCOUNT = '000000000000';
const REGION = 'home-1';
const arn = (svc: string, res: string) => `arn:aws:${svc}:${REGION}:${ACCOUNT}:${res}`;

export interface AppSvc {
  params: ParamStore; secrets: SecretStore; topics: TopicStore; appconfig: AppConfigStore; keys: ApiKeyStore;
  resolveEnv: (env: Record<string, string>) => Promise<string[]>;
  /** Throws (400) when an env value points at a parameter or secret that doesn't exist. */
  checkRefs: (env: Record<string, string>) => void;
  publish: (topicId: string, subject: string, message: string) => Promise<void>;
  /** Docker networks of subnets whose VPC has endpoints on. */
  endpointNetworks: () => Set<string>;
  start: () => void; stop: () => void;
}

export function registerAppSvcRoutes(app: FastifyInstance, d: AppSvcDeps): AppSvc {
  const { db, audit, net, compute } = d;
  const who = (req: FastifyRequest) => req.user!.username;
  const kms = (): Kms => { if (!d.kms) throw new HttpError(503, 'KMS (hc-kms) is not configured on this host, so secure values can\'t be stored.'); return d.kms; };
  const sqs = (): Sqs => { if (!d.sqs) throw new HttpError(503, 'The queue service (hc-sqs) is not configured on this host.'); return d.sqs; };
  const params = new ParamStore(db, kms);
  const secrets = new SecretStore(db, kms);
  const topics = new TopicStore(db);
  const appconfig = new AppConfigStore(db);
  const keys = new ApiKeyStore(db, kms);
  let ready = false; // default KMS key exists
  const ensureKms = async () => { if (!ready && d.kms) { await d.kms.ensureDefault(); ready = true; } };
  /** A chosen key (id or alias) must exist and be enabled; returns how it's stored (the alias when it has one). */
  const usableKey = async (ref: string | null | undefined): Promise<string | null> => {
    if (!ref) return null;
    const k = (await kms().list()).find((x) => x.id === ref || x.alias === ref);
    if (!k) throw new HttpError(400, `KMS key ${ref} doesn't exist. Pick one from KMS keys.`);
    if (k.state !== 'Enabled') throw new HttpError(400, `KMS key ${k.alias ?? k.id} is ${k.state === 'PendingDeletion' ? 'scheduled for deletion' : k.state.toLowerCase()}; pick an enabled key.`);
    return k.alias ?? k.id;
  };

  // ------------------------------------------------------------ env references (instances, services)
  const resolveEnv = async (env: Record<string, string>): Promise<string[]> => {
    await ensureKms().catch(() => {});
    const out: string[] = [];
    for (const [k, v] of Object.entries(env)) {
      const r = parseEnvValue(v);
      if (r.kind === 'plain') out.push(`${k}=${r.value}`);
      else if (r.kind === 'ssm') {
        if (!params.exists(r.name)) throw new HttpError(404, `${k} points at parameter ${r.name}, which does not exist.`);
        out.push(`${k}=${(await params.get(r.name, true)).value ?? ''}`);
      } else {
        if (!secrets.exists(r.name)) throw new HttpError(404, `${k} points at secret ${r.name}, which does not exist.`);
        out.push(`${k}=${await secrets.field(r.name, r.key)}`);
      }
    }
    return out;
  };

  const checkRefs = (env: Record<string, string>): void => {
    for (const [k, v] of Object.entries(env)) {
      const r = parseEnvValue(v);
      if (r.kind === 'ssm' && !params.exists(r.name)) throw new HttpError(400, `Environment ${k}: parameter ${r.name} does not exist. Create it in Parameter Store first.`);
      if (r.kind === 'secret' && !secrets.exists(r.name)) throw new HttpError(400, `Environment ${k}: secret ${r.name} does not exist. Create it in Secrets Manager first.`);
    }
  };

  /** Instances and services whose environment uses this secret (shown before delete/rotate). */
  const usedBy = (name: string): string[] => {
    const uses = (json: string) => Object.values(JSON.parse(json || '{}') as Record<string, string>).some((v) => { const r = parseEnvValue(v); return r.kind === 'secret' && r.name === name; });
    return [
      ...compute.instanceRows().filter((i) => i.desired !== 'terminated' && uses(i.env)).map((i) => i.name),
      ...compute.serviceRows().filter((s) => !s.deleting && uses(compute.revision(s.id, s.revision).env)).map((s) => s.name),
    ];
  };
  const secretView = (name: string): SecretView => secrets.view(secrets.get(name), usedBy(name));

  // ------------------------------------------------------------ SNS fan-out
  /**
   * http endpoints must be on the public internet: not HomeCloud's own containers or the host (a message could reach
   * Docker), not the home network or the tailnet. Returns the checked IPv4 address; delivery connects to exactly that
   * address, so a DNS answer that changes in between can't redirect it (security review 2026-12-12, M3).
   */
  const PRIVATE: [number, number, number][] = [[0, 0, 8], [10, 0, 8], [100, 64, 10], [127, 0, 8], [169, 254, 16], [172, 16, 12], [192, 168, 16], [198, 18, 15], [224, 0, 3]];
  const checkHttp = async (url: string): Promise<{ ip: string } | { bad: string }> => {
    let u: URL;
    try { u = new URL(url); } catch { return { bad: 'not a URL' }; }
    if (!/^https?:$/.test(u.protocol)) return { bad: 'only http(s)' };
    const host = u.hostname;
    if (host.includes(':') || host.startsWith('[')) return { bad: 'use a name or an IPv4 address' };
    if (!host.includes('.')) return { bad: 'use a full name or an address (HomeCloud\'s own containers are off limits)' };
    let ip = host;
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) { try { ip = (await lookup(host, { family: 4 })).address; } catch { return { bad: `can't resolve ${host}` }; } }
    const [a = 0, b = 0, c = 0, d = 0] = ip.split('.').map(Number);
    const n = ((a << 24) >>> 0) + (b << 16) + (c << 8) + d;
    for (const [x, y, bits] of PRIVATE) {
      const base = ((x << 24) >>> 0) + (y << 16), mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      if (((n & mask) >>> 0) === ((base & mask) >>> 0)) return { bad: 'that address is private (HomeCloud itself, your home network or the tailnet)' };
    }
    return { ip };
  };
  const safeHttp = async (url: string): Promise<string | null> => { const r = await checkHttp(url); return 'bad' in r ? r.bad : null; };
  /** POST to an http(s) endpoint, connecting to the already-checked address (TLS still verifies the name). */
  const postPinned = (url: string, ip: string, body: string, headers: Record<string, string>): Promise<number> => new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) }, timeout: 5000,
      lookup: ((_h: string, _o: unknown, cb: (e: Error | null, a: string, f: number) => void) => cb(null, ip, 4)) as never }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('timeout', () => req.destroy(new Error('timed out after 5 s')));
    req.on('error', reject);
    req.end(body);
  });
  const publish = async (topicId: string, subject: string, message: string): Promise<void> => {
    const t = topics.get(topicId);
    const envelope = JSON.stringify({ Type: 'Notification', MessageId: randomUUID(), TopicArn: arn('sns', t.name), Subject: subject, Message: message, Timestamp: new Date().toISOString() });
    await Promise.all(t.subscriptions.map(async (s) => {
      try {
        if (s.protocol === 'phone') {
          const topic = getSetting<string | null>(db, 'ntfyTopic', null);
          if (!d.ntfy || !topic) throw new Error('phone push is not set up (Settings → Alerts)');
          await d.ntfy.push(topic, { title: subject || t.name, message: message.slice(0, 3000), priority: 'default', tags: ['loudspeaker'] });
        } else if (s.protocol === 'sqs') {
          await sqs().send(s.endpoint, envelope);
        } else {
          const c = await checkHttp(s.endpoint);
          if ('bad' in c) throw new Error(c.bad);
          const status = await postPinned(s.endpoint, c.ip, envelope, { 'content-type': 'application/json', 'x-amz-sns-message-type': 'Notification' });
          if (status < 200 || status >= 300) throw new Error(`HTTP ${status}`);
        }
        topics.logDelivery(t.id, `${s.protocol}:${s.endpoint}`, true, 'delivered');
      } catch (e) {
        topics.logDelivery(t.id, `${s.protocol}:${s.endpoint}`, false, (e as Error).message);
      }
    }));
  };

  // ------------------------------------------------------------ VPC endpoints
  const endpointNetworks = (): Set<string> => {
    const on = new Set(net.vpcRows().filter((v) => v.endpoints).map((v) => v.id));
    return new Set(net.subnetRows().filter((s) => on.has(s.vpc_id) && s.docker_network_id && (s.state === 'available' || s.state === 'drifted')).map((s) => `hc-subnet-${s.id}`));
  };
  /** The caller's address → its VPC (VPC ranges never overlap). */
  const vpcOf = (ip: string): { id: string; name: string; endpoints: boolean } | null => {
    for (const s of net.subnetRows()) {
      if (containsIp(cidr(s.cidr), ip)) { const v = net.vpcRows().find((x) => x.id === s.vpc_id); return v ? { id: v.id, name: v.name, endpoints: !!v.endpoints } : null; }
    }
    return null;
  };

  app.put('/v1/vpcs/:id/endpoints', async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    const v = net.vpcRows().find((x) => x.id === id);
    if (!v) throw new HttpError(404, 'That VPC does not exist.');
    if (enabled && !d.vpceToken) throw new HttpError(503, 'VPC endpoints need HC_VPCE_TOKEN in secrets/hc.env (run scripts/phase1-secrets.sh) and a restart of hc-api.');
    db.prepare('UPDATE vpcs SET endpoints = ? WHERE id = ?').run(enabled ? 1 : 0, id);
    audit(req, who(req), enabled ? 'EnableVpcEndpoints' : 'DisableVpcEndpoints', id, 'OK', v.name);
    d.computeReconciler.kick();
    return { ok: true, endpoints: enabled };
  });

  // ------------------------------------------------------------ status
  let gpu = false;
  const status = cached(async () => {
    const [k, q, g] = await Promise.all([d.kms?.ok(), d.sqs?.ok(), d.docker.gpuRuntime()]);
    gpu = g;
    const s = (x: boolean | undefined, on: unknown) => (!on ? 'off' : x ? 'ok' : 'down') as 'ok' | 'down' | 'off';
    return { kms: s(k, d.kms), sqs: s(q, d.sqs), gpu: g, endpoints: !!d.vpceToken, endpointHosts: ENDPOINT_HOSTS, sqsEndpoint: 'http://127.0.0.1:9324' };
  }, 10_000);
  app.get('/v1/appsvc/status', () => status());
  compute.gpuReady = () => gpu;

  // ------------------------------------------------------------ KMS keys
  app.get('/v1/kms/keys', async () => { await ensureKms(); return kms().list(); });
  app.post('/v1/kms/keys', async (req) => {
    const b = z.object({ alias: z.string().max(60), description: z.string().max(200).default('') }).parse(req.body);
    const alias = b.alias.startsWith('alias/') ? b.alias : `alias/${b.alias}`;
    if (!/^alias\/[A-Za-z0-9/_-]{1,50}$/.test(alias) || alias.startsWith('alias/aws/')) throw new HttpError(400, 'Alias: letters, digits, "/", "_" and "-", e.g. web-app (not starting with aws/).');
    if ((await kms().list()).some((k) => k.alias === alias)) throw new HttpError(409, `A key called ${alias} already exists.`);
    const id = await kms().create(alias, b.description);
    audit(req, who(req), 'CreateKey', id, 'OK', alias);
    return { id };
  });
  app.post('/v1/kms/keys/:id/:action', async (req) => {
    const { id, action } = z.object({ id: z.string().max(80), action: z.enum(['enable', 'disable', 'schedule-deletion', 'cancel-deletion']) }).parse(req.params);
    const k = (await kms().list()).find((x) => x.id === id);
    if (!k) throw new HttpError(404, 'That key does not exist.');
    if (k.isDefault && (action === 'disable' || action === 'schedule-deletion')) throw new HttpError(409, `${DEFAULT_ALIAS} protects HomeCloud's own API keys; it can't be disabled or deleted.`);
    if (action === 'schedule-deletion') {
      const inUse = (db.prepare("SELECT COUNT(*) AS n FROM parameters WHERE kms_key IN (?, ?)").get(id, k.alias ?? '') as { n: number }).n
        + (db.prepare('SELECT COUNT(*) AS n FROM secrets WHERE kms_key IN (?, ?)').get(id, k.alias ?? '') as { n: number }).n;
      if (inUse) throw new HttpError(409, `${inUse} parameter(s)/secret(s) are encrypted with this key; after deletion they could never be read again. Move or delete them first.`);
      await kms().scheduleDeletion(id);
    } else if (action === 'cancel-deletion') await kms().cancelDeletion(id);
    else await kms().setEnabled(id, action === 'enable');
    audit(req, who(req), { enable: 'EnableKey', disable: 'DisableKey', 'schedule-deletion': 'ScheduleKeyDeletion', 'cancel-deletion': 'CancelKeyDeletion' }[action], id, 'OK', k.alias ?? '');
    return { ok: true };
  });

  // ------------------------------------------------------------ Parameter Store (names are paths: use ?name=)
  const PType = z.enum(['String', 'StringList', 'SecureString']);
  app.get('/v1/parameters', async (req) => {
    const { prefix } = z.object({ prefix: z.string().max(200).default('/') }).parse(req.query);
    return Promise.all(params.list(prefix).map((r) => params.view(r, false)));
  });
  app.get('/v1/parameters/item', async (req) => {
    const { name, decrypt } = z.object({ name: z.string().max(200), decrypt: z.enum(['0', '1']).default('0') }).parse(req.query);
    const p = await params.get(name, decrypt === '1');
    if (decrypt === '1' && p.type === 'SecureString') audit(req, who(req), 'GetParameter', name, 'OK', 'decrypted in the Console');
    return { ...p, history: params.history(name) };
  });
  app.put('/v1/parameters/item', async (req) => {
    const b = z.object({ name: z.string().max(200), type: PType, value: z.string().max(4096), description: z.string().max(200).optional(), kmsKey: z.string().max(80).nullable().optional(), overwrite: z.boolean().default(false) }).parse(req.body);
    if (b.type === 'SecureString') { await ensureKms(); b.kmsKey = await usableKey(b.kmsKey); }
    const p = await params.put(b, who(req));
    audit(req, who(req), 'PutParameter', b.name, 'OK', `${b.type} v${p.version}${p.kmsKey ? ` · ${p.kmsKey}` : ''}`);
    return p;
  });
  app.delete('/v1/parameters/item', async (req) => {
    const { name } = z.object({ name: z.string().max(200) }).parse(req.query);
    params.remove(name);
    audit(req, who(req), 'DeleteParameter', name, 'OK');
    return { ok: true };
  });

  // ------------------------------------------------------------ Secrets Manager
  app.get('/v1/secrets', async () => secrets.list().map((r) => secrets.view(r, usedBy(r.name))));
  app.post('/v1/secrets', async (req) => {
    const b = z.object({ name: z.string().max(128), value: z.string().max(16384).optional(), generate: z.number().int().min(12).max(64).optional(), description: z.string().max(200).optional(), kmsKey: z.string().max(80).nullable().optional() }).parse(req.body);
    await ensureKms();
    b.kmsKey = await usableKey(b.kmsKey);
    await secrets.create(b);
    audit(req, who(req), 'CreateSecret', b.name, 'OK', `${b.value === undefined ? 'generated password' : 'value given'} · ${b.kmsKey ?? 'alias/homecloud-default'}`);
    return secretView(b.name);
  });
  app.get('/v1/secrets/item', async (req) => secretView(z.object({ name: z.string().max(128) }).parse(req.query).name));
  app.post('/v1/secrets/reveal', async (req) => {
    const { name } = z.object({ name: z.string().max(128) }).parse(req.body);
    const value = await secrets.value(name);
    audit(req, who(req), 'GetSecretValue', name, 'OK', 'shown in the Console');
    return { value };
  });
  app.post('/v1/secrets/put', async (req) => {
    const b = z.object({ name: z.string().max(128), value: z.string().min(1).max(16384) }).parse(req.body);
    const id = await secrets.putValue(b.name, b.value, false);
    audit(req, who(req), 'PutSecretValue', b.name, 'OK', `version ${id.slice(0, 8)}`);
    return secretView(b.name);
  });
  app.post('/v1/secrets/rotate', async (req) => {
    const { name } = z.object({ name: z.string().max(128) }).parse(req.body);
    const id = await secrets.rotate(name);
    const users = usedBy(name);
    audit(req, who(req), 'RotateSecret', name, 'OK', `new version ${id.slice(0, 8)}${users.length ? `; restart ${users.join(', ')} to pick it up` : ''}`);
    return secretView(name);
  });
  app.delete('/v1/secrets/item', async (req) => {
    const { name } = z.object({ name: z.string().max(128) }).parse(req.query);
    const users = usedBy(name);
    if (users.length) throw new HttpError(409, `${users.join(', ')} use${users.length === 1 ? 's' : ''} this secret in their environment. Remove it there first.`);
    secrets.remove(name);
    audit(req, who(req), 'DeleteSecret', name, 'OK');
    return { ok: true };
  });

  // ------------------------------------------------------------ SQS
  const queues = cached(() => sqs().list(), 3000);
  app.get('/v1/queues', async (): Promise<QueueView[]> => queues());
  app.post('/v1/queues', async (req) => {
    const b = z.object({
      name: z.string().max(80), fifo: z.boolean().default(false), visibilityTimeout: z.number().int().min(0).max(43200).default(30),
      retentionSec: z.number().int().min(60).max(1209600).default(345600), deadLetter: z.object({ target: z.string().max(80), maxReceives: z.number().int().min(1).max(1000) }).nullable().optional(),
    }).parse(req.body);
    const c = checkQueueName(b.name, b.fifo);
    if (!c.ok) throw new HttpError(400, `Name: ${c.error}`);
    const all = await sqs().list();
    if (all.some((q) => q.name === b.name)) throw new HttpError(409, `Queue ${b.name} already exists.`);
    if (b.deadLetter && !all.some((q) => q.name === b.deadLetter!.target)) throw new HttpError(400, `Dead-letter queue: ${b.deadLetter.target} does not exist. Create it first.`);
    await sqs().create(b);
    queues.refresh();
    audit(req, who(req), 'CreateQueue', b.name, 'OK', b.fifo ? 'FIFO' : 'standard');
    return { ok: true };
  });
  const QName = z.object({ name: z.string().max(80) });
  app.delete('/v1/queues/:name', async (req) => {
    const { name } = QName.parse(req.params);
    const usedAsDlq = (await sqs().list()).filter((q) => q.deadLetter?.target === name).map((q) => q.name);
    if (usedAsDlq.length) throw new HttpError(409, `${usedAsDlq.join(', ')} send failed messages here. Change or delete them first.`);
    const subs = topics.list().filter((t) => t.subscriptions.some((s) => s.protocol === 'sqs' && s.endpoint === name)).map((t) => t.name);
    if (subs.length) throw new HttpError(409, `Topic(s) ${subs.join(', ')} deliver to this queue. Remove those subscriptions first.`);
    await sqs().remove(name);
    queues.refresh();
    audit(req, who(req), 'DeleteQueue', name, 'OK');
    return { ok: true };
  });
  app.post('/v1/queues/:name/purge', async (req) => {
    const { name } = QName.parse(req.params);
    await sqs().purge(name);
    queues.refresh();
    audit(req, who(req), 'PurgeQueue', name, 'OK');
    return { ok: true };
  });
  app.post('/v1/queues/:name/send', async (req) => {
    const { name } = QName.parse(req.params);
    const b = z.object({ body: z.string().min(1).max(262144), groupId: z.string().max(128).optional() }).parse(req.body);
    const id = await sqs().send(name, b.body, b.groupId);
    queues.refresh();
    return { id };
  });
  /** "Poll" in the Console: messages become invisible for a short while (default 10 s), like a real consumer. */
  app.post('/v1/queues/:name/receive', async (req) => {
    const { name } = QName.parse(req.params);
    const b = z.object({ max: z.number().int().min(1).max(10).default(10), visibility: z.number().int().min(0).max(300).default(10) }).parse(req.body ?? {});
    const m = await sqs().receive(name, b.max, b.visibility);
    queues.refresh();
    return m;
  });
  app.post('/v1/queues/:name/delete-message', async (req) => {
    const { name } = QName.parse(req.params);
    const { receiptHandle } = z.object({ receiptHandle: z.string().max(2048) }).parse(req.body);
    await sqs().deleteMessage(name, receiptHandle);
    queues.refresh();
    return { ok: true };
  });

  // ------------------------------------------------------------ SNS topics
  app.get('/v1/topics', async () => topics.list());
  app.post('/v1/topics', async (req) => {
    const { name } = z.object({ name: z.string().max(80) }).parse(req.body);
    const t = topics.create(name);
    audit(req, who(req), 'CreateTopic', t.id, 'OK', name);
    return t;
  });
  app.delete('/v1/topics/:id', async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    const t = topics.get(id);
    db.prepare('UPDATE alarms SET topic_id = NULL WHERE topic_id = ?').run(t.id);
    topics.remove(t.id);
    audit(req, who(req), 'DeleteTopic', t.id, 'OK', t.name);
    return { ok: true };
  });
  app.post('/v1/topics/:id/subscriptions', async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    const b = z.object({ protocol: z.enum(['phone', 'sqs', 'http']), endpoint: z.string().max(300).default('') }).parse(req.body);
    if (b.protocol === 'sqs' && !(await sqs().list()).some((q) => q.name === b.endpoint)) throw new HttpError(400, `Queue: ${b.endpoint || '(none)'} does not exist.`);
    if (b.protocol === 'http') { const bad = await safeHttp(b.endpoint); if (bad) throw new HttpError(400, `Endpoint: ${bad}.`); }
    const t = topics.subscribe(id, b.protocol, b.endpoint);
    audit(req, who(req), 'Subscribe', t.id, 'OK', `${b.protocol}:${b.endpoint}`);
    return t;
  });
  app.delete('/v1/subscriptions/:id', async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    topics.unsubscribe(id);
    audit(req, who(req), 'Unsubscribe', id, 'OK');
    return { ok: true };
  });
  app.post('/v1/topics/:id/publish', async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    const b = z.object({ subject: z.string().max(100).default(''), message: z.string().min(1).max(262144) }).parse(req.body);
    await publish(id, b.subject, b.message);
    queues.refresh(); // a subscription may have just added a message
    audit(req, who(req), 'Publish', id, 'OK', b.subject);
    return topics.get(id);
  });

  // ------------------------------------------------------------ AppConfig
  app.get('/v1/appconfig', async () => appconfig.list());
  app.post('/v1/appconfig', async (req) => {
    const b = z.object({ name: z.string().max(63), environments: z.array(z.string().max(63)).max(5).default([]) }).parse(req.body);
    const a = appconfig.createApp(b.name, b.environments);
    audit(req, who(req), 'CreateApplication', a.id, 'OK', b.name);
    return a;
  });
  app.delete('/v1/appconfig/:id', async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    appconfig.removeApp(id);
    audit(req, who(req), 'DeleteApplication', id, 'OK');
    return { ok: true };
  });
  app.post('/v1/appconfig/:id/environments', async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    const { name } = z.object({ name: z.string().max(63) }).parse(req.body);
    appconfig.view(id);
    try { appconfig.addEnv(id, name); } catch (e) { if (/UNIQUE/.test(String(e))) throw new HttpError(409, `Environment ${name} already exists.`); throw e; }
    audit(req, who(req), 'CreateEnvironment', id, 'OK', name);
    return appconfig.view(id);
  });
  app.post('/v1/appconfig/:id/profiles', async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    const b = z.object({ name: z.string().max(63), type: z.enum(['json', 'flags']), content: z.string().max(65536) }).parse(req.body);
    appconfig.view(id);
    try { appconfig.addProfile(id, b.name, b.type, b.content); } catch (e) { if (/UNIQUE/.test(String(e))) throw new HttpError(409, `Profile ${b.name} already exists.`); throw e; }
    audit(req, who(req), 'CreateConfigurationProfile', id, 'OK', b.name);
    return appconfig.view(id);
  });
  app.get('/v1/appconfig/profiles/:id/versions/:n', async (req) => {
    const { id, n } = z.object({ id: z.string().max(40), n: z.coerce.number().int().min(1) }).parse(req.params);
    const r = db.prepare('SELECT content, created_at FROM appconfig_versions WHERE profile_id = ? AND number = ?').get(id, n) as { content: string; created_at: number } | undefined;
    if (!r) throw new HttpError(404, 'That version does not exist.');
    return { number: n, content: r.content, createdAt: r.created_at };
  });
  app.post('/v1/appconfig/profiles/:id/versions', async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    const { content } = z.object({ content: z.string().max(65536) }).parse(req.body);
    const n = appconfig.newVersion(id, content);
    audit(req, who(req), 'CreateHostedConfigurationVersion', id, 'OK', `v${n}`);
    return { number: n };
  });
  app.post('/v1/appconfig/environments/:id/deploy', async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    const b = z.object({ profileId: z.string().max(40), version: z.number().int().min(1), strategy: z.enum(['all-at-once', 'linear-25']) }).parse(req.body);
    const dep = appconfig.deploy(id, b.profileId, b.version, b.strategy);
    audit(req, who(req), 'StartDeployment', id, 'OK', `v${b.version} ${b.strategy}`);
    return dep;
  });
  app.post('/v1/appconfig/environments/:id/rollback', async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    const dep = appconfig.rollback(id);
    audit(req, who(req), 'StopDeployment', id, 'OK', `rolled back to v${dep.previous ?? '—'}`);
    return dep;
  });

  // ------------------------------------------------------------ API keys
  app.get('/v1/api-keys', async (req) => keys.list(who(req)));
  app.post('/v1/api-keys', async (req) => {
    const b = z.object({ label: z.string().max(40), scopes: z.array(z.string().max(20)).max(4) }).parse(req.body);
    await ensureKms();
    const k = await keys.create(who(req), b.label, b.scopes);
    audit(req, who(req), 'CreateAccessKey', k.id, 'OK', `${b.label}: ${b.scopes.join(', ')}`);
    return k; // the secret is shown once
  });
  app.delete('/v1/api-keys/:id', async (req) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    keys.remove(who(req), id);
    audit(req, who(req), 'DeleteAccessKey', id, 'OK');
    return { ok: true };
  });

  // ================================================================ AWS protocol (aws CLI / SDKs / workloads)
  const awsError = (reply: FastifyReply, status: number, type: string, message: string) =>
    reply.code(status).header('content-type', 'application/x-amz-json-1.1').send({ __type: type, message });
  const typeFor = (svc: 'ssm' | 'secretsmanager', e: HttpError) =>
    e.statusCode === 404 ? (svc === 'ssm' ? 'ParameterNotFound' : 'ResourceNotFoundException')
      : e.statusCode === 409 ? (svc === 'ssm' ? 'ParameterAlreadyExists' : 'ResourceExistsException')
        : e.statusCode === 403 ? 'AccessDeniedException' : e.statusCode >= 500 ? 'InternalFailure' : 'ValidationException';

  const can = (c: Caller, svc: 'ssm' | 'secretsmanager', write: boolean): boolean => {
    if (c.kind === 'vpc') return !write; // workloads in an endpoint VPC can read, like an instance role
    return c.scopes.includes(svc) || (!write && c.scopes.includes('read'));
  };
  const actor = (c: Caller) => (c.kind === 'key' ? `${c.owner} (key ${c.id})` : `vpc:${c.vpcName} ${c.ip}`);

  const paramOut = (p: { name: string; type: ParamType; value: string | null; version: number; updatedAt: number }) =>
    ({ Name: p.name, Type: p.type, Value: p.value ?? '', Version: p.version, LastModifiedDate: p.updatedAt / 1000, ARN: arn('ssm', `parameter${p.name}`), DataType: 'text' });

  async function ssmCall(c: Caller, action: string, b: Record<string, unknown>): Promise<unknown> {
    const write = ['PutParameter', 'DeleteParameter'].includes(action);
    if (!can(c, 'ssm', write)) throw new HttpError(403, `This ${c.kind === 'vpc' ? 'VPC endpoint' : 'API key'} may not call ssm:${action}.`);
    const decrypt = b.WithDecryption === true;
    switch (action) {
      case 'GetParameter': return { Parameter: paramOut(await params.get(String(b.Name ?? ''), decrypt)) };
      case 'GetParameters': {
        const names = (b.Names as string[] | undefined) ?? [];
        const ok = names.filter((n) => params.exists(n));
        return { Parameters: await Promise.all(ok.map(async (n) => paramOut(await params.get(n, decrypt)))), InvalidParameters: names.filter((n) => !ok.includes(n)) };
      }
      case 'GetParametersByPath': {
        const path = String(b.Path ?? '/');
        const depth = path.replace(/\/$/, '').split('/').length;
        const rows = params.list(path).filter((r) => r.name !== path && (b.Recursive === true || r.name.split('/').length === depth + 1));
        return { Parameters: await Promise.all(rows.map(async (r) => paramOut(await params.view(r, decrypt)))) };
      }
      case 'DescribeParameters': return { Parameters: params.list('/').map((r) => ({ Name: r.name, Type: r.type, Version: r.version, LastModifiedDate: r.updated_at / 1000, Description: r.description, KeyId: r.kms_key ?? undefined })) };
      case 'PutParameter': {
        const type = (b.Type as ParamType | undefined) ?? (params.exists(String(b.Name)) ? (await params.get(String(b.Name), false)).type : 'String');
        if (type === 'SecureString') await ensureKms();
        const p = await params.put({ name: String(b.Name ?? ''), type, value: String(b.Value ?? ''), description: b.Description as string | undefined, kmsKey: type === 'SecureString' ? await usableKey(b.KeyId as string | undefined) : null, overwrite: b.Overwrite === true }, actor(c));
        audit(null, actor(c), 'PutParameter', p.name, 'OK', `${type} v${p.version} via API`);
        return { Version: p.version, Tier: 'Standard' };
      }
      case 'DeleteParameter': { params.remove(String(b.Name ?? '')); audit(null, actor(c), 'DeleteParameter', String(b.Name), 'OK', 'via API'); return {}; }
      default: throw new HttpError(400, `ssm:${action} is not supported by HomeCloud.`);
    }
  }

  async function smCall(c: Caller, action: string, b: Record<string, unknown>): Promise<unknown> {
    const write = ['PutSecretValue', 'CreateSecret', 'RotateSecret'].includes(action);
    if (!can(c, 'secretsmanager', write)) throw new HttpError(403, `This ${c.kind === 'vpc' ? 'VPC endpoint' : 'API key'} may not call secretsmanager:${action}.`);
    const name = String(b.SecretId ?? b.Name ?? '').replace(/^arn:aws:secretsmanager:[^:]*:[^:]*:secret:/, '');
    switch (action) {
      case 'GetSecretValue': {
        const stage = (b.VersionStage as 'AWSCURRENT' | 'AWSPREVIOUS' | undefined) ?? 'AWSCURRENT';
        const value = await secrets.value(name, stage);
        const v = secretView(name).versions.find((x) => x.stages.includes(stage))!;
        if (c.kind === 'key') { audit(null, actor(c), 'GetSecretValue', name, 'OK', 'via API'); keys.touch(c.id); }
        return { ARN: arn('secretsmanager', `secret:${name}`), Name: name, VersionId: v.id, SecretString: value, VersionStages: v.stages, CreatedDate: v.createdAt / 1000 };
      }
      case 'ListSecrets': return { SecretList: secrets.list().map((r) => ({ ARN: arn('secretsmanager', `secret:${r.name}`), Name: r.name, Description: r.description, LastChangedDate: r.updated_at / 1000, LastRotatedDate: r.last_rotated_at ? r.last_rotated_at / 1000 : undefined })) };
      case 'DescribeSecret': { const s = secretView(name); return { ARN: arn('secretsmanager', `secret:${name}`), Name: name, Description: s.description, KmsKeyId: s.kmsKey, LastChangedDate: s.updatedAt / 1000, VersionIdsToStages: Object.fromEntries(s.versions.map((v) => [v.id, v.stages])) }; }
      case 'CreateSecret': {
        await ensureKms();
        await secrets.create({ name, value: b.SecretString as string | undefined, description: b.Description as string | undefined, kmsKey: await usableKey(b.KmsKeyId as string | undefined) });
        audit(null, actor(c), 'CreateSecret', name, 'OK', 'via API');
        return { ARN: arn('secretsmanager', `secret:${name}`), Name: name, VersionId: secrets.currentId(name) };
      }
      case 'PutSecretValue': {
        const id = await secrets.putValue(name, String(b.SecretString ?? ''), false);
        audit(null, actor(c), 'PutSecretValue', name, 'OK', 'via API');
        return { ARN: arn('secretsmanager', `secret:${name}`), Name: name, VersionId: id, VersionStages: ['AWSCURRENT'] };
      }
      case 'RotateSecret': {
        const id = await secrets.rotate(name);
        audit(null, actor(c), 'RotateSecret', name, 'OK', 'via API');
        return { ARN: arn('secretsmanager', `secret:${name}`), Name: name, VersionId: id };
      }
      default: throw new HttpError(400, `secretsmanager:${action} is not supported by HomeCloud.`);
    }
  }

  /** AWS JSON 1.1 (ssm, secretsmanager). */
  async function jsonProtocol(c: Caller, req: FastifyRequest, reply: FastifyReply) {
    const target = String(req.headers['x-amz-target'] ?? '');
    const [prefix, action] = target.split('.');
    const svc = prefix === 'AmazonSSM' ? 'ssm' : prefix === 'secretsmanager' ? 'secretsmanager' : null;
    if (!svc || !action) return awsError(reply, 400, 'UnknownOperationException', `HomeCloud speaks ssm and secretsmanager here; got "${target || 'no X-Amz-Target'}".`);
    let body: Record<string, unknown>;
    try { body = JSON.parse(typeof req.body === 'string' && req.body ? req.body : '{}') as Record<string, unknown>; } catch { return awsError(reply, 400, 'SerializationException', 'Body is not JSON.'); }
    try {
      const out = await (svc === 'ssm' ? ssmCall(c, action, body) : smCall(c, action, body));
      return reply.header('content-type', 'application/x-amz-json-1.1').send(out);
    } catch (e) {
      if (e instanceof HttpError) return awsError(reply, e.statusCode >= 500 ? e.statusCode : 400, typeFor(svc, e), e.message);
      throw e;
    }
  }

  /** SNS Publish (AWS query protocol, form-encoded). */
  async function snsQuery(c: Caller, req: FastifyRequest, reply: FastifyReply) {
    const f = new URLSearchParams(typeof req.body === 'string' ? req.body : '');
    const xml = (s: string) => s.replace(/[<>&'"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
    const fail = (code: number, type: string, msg: string) => reply.code(code).header('content-type', 'text/xml').send(`<ErrorResponse><Error><Type>Sender</Type><Code>${type}</Code><Message>${xml(msg)}</Message></Error></ErrorResponse>`);
    if (c.kind === 'key' && !c.scopes.includes('stacks') && !c.scopes.includes('ssm')) return fail(403, 'AuthorizationError', 'This API key may not publish.');
    if (f.get('Action') === 'ListTopics') {
      return reply.header('content-type', 'text/xml').send(`<ListTopicsResponse><ListTopicsResult><Topics>${topics.list().map((t) => `<member><TopicArn>${arn('sns', t.name)}</TopicArn></member>`).join('')}</Topics></ListTopicsResult></ListTopicsResponse>`);
    }
    if (f.get('Action') !== 'Publish') return fail(400, 'InvalidAction', 'HomeCloud SNS supports Publish and ListTopics.');
    const name = (f.get('TopicArn') ?? '').split(':').pop() ?? '';
    let t;
    try { t = topics.get(name); } catch { return fail(404, 'NotFound', `Topic ${name} does not exist.`); }
    const message = f.get('Message') ?? '';
    if (!message) return fail(400, 'InvalidParameter', 'Message is empty.');
    await publish(t.id, f.get('Subject') ?? '', message);
    return reply.header('content-type', 'text/xml').send(`<PublishResponse><PublishResult><MessageId>${randomUUID()}</MessageId></PublishResult></PublishResponse>`);
  }

  // Raw bodies for these content types (needed for signatures, and Fastify would refuse them otherwise).
  for (const t of ['application/x-amz-json-1.1', 'application/x-amz-json-1.0', 'application/x-www-form-urlencoded']) {
    app.addContentTypeParser(t, { parseAs: 'string', bodyLimit: 300 * 1024 }, (_r, body, done) => done(null, body));
  }

  /** Door 2: SigV4 with an API key. */
  const keyCaller = async (req: FastifyRequest): Promise<Caller | string> => {
    const parts = parseAuth(req.headers.authorization);
    if (!parts) return 'Sign the request with an HomeCloud API key (AWS Signature V4).';
    if (req.headers['x-amz-content-sha256'] === 'UNSIGNED-PAYLOAD') return 'Sign the request body (x-amz-content-sha256 must be its SHA-256).';
    const k = await keys.lookup(parts.keyId).catch(() => null);
    if (!k) return `Unknown access key ${parts.keyId}.`;
    const why = verify({ method: req.method, path: `${String(req.headers['x-forwarded-prefix'] ?? '')}${req.url.split('?')[0]}`, query: req.query as Record<string, string>, headers: req.headers, body: typeof req.body === 'string' ? req.body : (req as { rawBody?: string }).rawBody ?? '' }, parts, k.secret);
    if (why) return `Signature check failed: ${why}.`;
    // A key can't do more than its owner can now (ADR-0011; final review 2026-12-12: /aws skipped this check).
    const owner = db.prepare('SELECT id FROM users WHERE username = ?').get(k.owner) as { id: number } | undefined;
    if (!owner) return 'The owner of this key no longer exists.';
    const a = accessOf(db, owner.id);
    if (a.disabled) return 'The owner of this key is disabled.';
    if (a.role === 'viewer') return 'The owner of this key is Read-only, and /aws serves secret values and changes.';
    keys.touch(parts.keyId);
    return { kind: 'key', id: parts.keyId, owner: k.owner, scopes: k.scopes };
  };
  const awsDoor = async (req: FastifyRequest, reply: FastifyReply) => {
    const c = await keyCaller(req);
    if (typeof c === 'string') return awsError(reply, 403, 'UnrecognizedClientException', c);
    if (String(req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) return snsQuery(c, req, reply);
    return jsonProtocol(c, req, reply);
  };
  app.post('/aws', awsDoor);
  app.post('/aws/', awsDoor);

  /** Door 3: from a workload, through hc-lb's vpce entrypoint. */
  app.all('/vpce/*', async (req, reply) => {
    if (!d.vpceToken || !safeEqual(String(req.headers['x-hc-vpce'] ?? ''), d.vpceToken)) return reply.code(403).send({ error: 'VPC endpoint requests only come through hc-lb.' });
    const ip = String(req.headers['x-real-ip'] ?? '');
    const v = vpcOf(ip);
    if (!v || !v.endpoints) return awsError(reply, 403, 'AccessDeniedException', `${ip} is not in a VPC with endpoints turned on.`);
    const c: Caller = { kind: 'vpc', vpcId: v.id, vpcName: v.name, ip };
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(':')[0]!;
    const path = req.url.replace(/^\/vpce/, '') || '/';
    if (host.startsWith('sqs.')) {
      // Straight through to ElasticMQ (it speaks both the query and the JSON protocol).
      const r = await sqs().raw(req.method, path,
        Object.fromEntries(['content-type', 'x-amz-target', 'authorization', 'x-amz-date'].filter((h) => req.headers[h]).map((h) => [h, String(req.headers[h])])),
        req.method === 'GET' ? undefined : typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
      return reply.code(r.status).header('content-type', r.type).send(r.text);
    }
    if (host.startsWith('sns.')) return snsQuery(c, req, reply);
    if (host.startsWith('appconfig.')) {
      const m = /^\/applications\/([^/]+)\/environments\/([^/]+)\/configurations\/([^/?]+)/.exec(path);
      if (!m) return reply.code(404).send({ message: 'Use GET /applications/<app>/environments/<env>/configurations/<profile>?client_id=<id>' });
      const clientId = (req.query as Record<string, string>).client_id || ip;
      try {
        const r = appconfig.resolve(decodeURIComponent(m[1]!), decodeURIComponent(m[2]!), decodeURIComponent(m[3]!), clientId);
        return reply.header('content-type', 'application/json').header('configuration-version', String(r.version)).send(r.content);
      } catch (e) { if (e instanceof HttpError) return reply.code(e.statusCode).send({ message: e.message }); throw e; }
    }
    return jsonProtocol(c, req, reply);
  });

  // AppConfig gradual deployments move every 10 s.
  let timer: NodeJS.Timeout | null = null;
  let probe: NodeJS.Timeout | null = null;
  return {
    params, secrets, topics, appconfig, keys, resolveEnv, checkRefs, publish, endpointNetworks,
    start: () => {
      timer = setInterval(() => { try { appconfig.advance(); } catch (e) { d.log.warn({ err: String(e) }, 'appconfig advance'); } }, 5000);
      void status().catch(() => {});
      probe = setInterval(() => { void status().catch(() => {}); }, 60_000); // keeps "GPU ready" current
      void ensureKms().catch((e) => d.log.warn({ err: String(e) }, 'kms default key'));
    },
    stop: () => { if (timer) clearInterval(timer); if (probe) clearInterval(probe); },
  };
}
