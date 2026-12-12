// In-memory stand-ins for local-kms and ElasticMQ, speaking the same JSON protocols (TrentService.* / AmazonSQS.*).
// Used by the unit tests and by the Playwright test stack (tests/e2e/server.ts). Never used by the real stack.
import { createServer, type Server } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

type Handler = (action: string, b: Record<string, unknown>) => [number, object];

async function serve(target: string, handle: Handler): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const action = String(req.headers['x-amz-target'] ?? '').replace(`${target}.`, '');
      let b: Record<string, unknown> = {};
      try { b = JSON.parse(body || '{}') as Record<string, unknown>; } catch { /* empty */ }
      const [code, out] = handle(action, b);
      res.writeHead(code, { 'content-type': 'application/x-amz-json-1.1' });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

/** "Encryption" is bookkeeping: a blob maps back to its key and data key, which is enough to test the flows. */
export async function fakeKms() {
  const keys = new Map<string, { state: string; alias: string | null; desc?: string; created: number }>();
  const blobs = new Map<string, { keyId: string; plain: string }>();
  const resolve = (ref: string) => (ref.startsWith('alias/') ? [...keys].find(([, k]) => k.alias === ref)?.[0] : keys.has(ref) ? ref : undefined);
  const err = (type: string): [number, object] => [400, { __type: type, message: type }];
  const s = await serve('TrentService', (action, b) => {
    const str = (k: string) => String(b[k] ?? '');
    switch (action) {
      case 'ListKeys': return [200, { Keys: [...keys.keys()].map((KeyId) => ({ KeyId })) }];
      case 'ListAliases': return [200, { Aliases: [...keys].filter(([, k]) => k.alias).map(([id, k]) => ({ AliasName: k.alias, TargetKeyId: id })) }];
      case 'CreateKey': { const id = randomUUID(); keys.set(id, { state: 'Enabled', alias: null, desc: str('Description'), created: Math.floor(Date.now() / 1000) }); return [200, { KeyMetadata: { KeyId: id } }]; }
      case 'CreateAlias': { const k = keys.get(str('TargetKeyId')); if (!k) return err('NotFoundException'); k.alias = str('AliasName'); return [200, {}]; }
      case 'DescribeKey': { const k = keys.get(str('KeyId')); return k ? [200, { KeyMetadata: { KeyId: str('KeyId'), KeyState: k.state, CreationDate: k.created, Description: k.desc } }] : err('NotFoundException'); }
      case 'DisableKey': case 'EnableKey': case 'CancelKeyDeletion': { const k = keys.get(str('KeyId')); if (!k) return err('NotFoundException'); k.state = action === 'DisableKey' ? 'Disabled' : 'Enabled'; return [200, {}]; }
      case 'ScheduleKeyDeletion': { const k = keys.get(str('KeyId')); if (!k) return err('NotFoundException'); k.state = 'PendingDeletion'; return [200, { DeletionDate: Math.floor(Date.now() / 1000) + 7 * 86400 }]; }
      case 'GenerateDataKey': {
        const id = resolve(str('KeyId'));
        if (!id) return err('NotFoundException');
        if (keys.get(id)!.state !== 'Enabled') return err('DisabledException');
        const plain = randomBytes(32).toString('base64');
        const blob = randomBytes(16).toString('base64');
        blobs.set(blob, { keyId: id, plain });
        return [200, { Plaintext: plain, CiphertextBlob: blob, KeyId: id }];
      }
      case 'Decrypt': {
        const x = blobs.get(str('CiphertextBlob'));
        if (!x) return err('InvalidCiphertextException');
        if (keys.get(x.keyId)!.state !== 'Enabled') return err('DisabledException');
        return [200, { Plaintext: x.plain, KeyId: x.keyId }];
      }
      default: return err('UnsupportedOperationException');
    }
  });
  return { ...s, keys };
}

/** Just enough of SQS for the Console: queues, attributes, send / receive / delete / purge, a redrive policy. */
export async function fakeSqs() {
  interface Msg { id: string; body: string; receipt: string; invisibleUntil: number; receives: number; sent: number }
  const queues = new Map<string, { attrs: Record<string, string>; msgs: Msg[]; created: number }>();
  const nameOf = (url: unknown) => String(url ?? '').split('/').pop() ?? '';
  const err = (type: string): [number, object] => [400, { __type: `com.amazonaws.sqs#${type}`, message: type }];
  const s = await serve('AmazonSQS', (action, b) => {
    const q = queues.get(nameOf(b.QueueUrl ?? b.QueueName));
    const now = Date.now();
    switch (action) {
      case 'ListQueues': return [200, { QueueUrls: [...queues.keys()].map((n) => `http://sqs.home.internal/000000000000/${n}`) }];
      case 'CreateQueue': {
        const n = String(b.QueueName);
        if (!queues.has(n)) queues.set(n, { attrs: (b.Attributes ?? {}) as Record<string, string>, msgs: [], created: Math.floor(now / 1000) });
        return [200, { QueueUrl: `http://sqs.home.internal/000000000000/${n}` }];
      }
      case 'GetQueueUrl': return q ? [200, { QueueUrl: `http://sqs.home.internal/000000000000/${String(b.QueueName)}` }] : err('QueueDoesNotExist');
      case 'GetQueueAttributes': {
        if (!q) return err('QueueDoesNotExist');
        const visible = q.msgs.filter((m) => m.invisibleUntil <= now).length;
        return [200, { Attributes: { ...q.attrs, ApproximateNumberOfMessages: String(visible), ApproximateNumberOfMessagesNotVisible: String(q.msgs.length - visible), ApproximateNumberOfMessagesDelayed: '0', CreatedTimestamp: String(q.created) } }];
      }
      case 'DeleteQueue': { if (!q) return err('QueueDoesNotExist'); queues.delete(nameOf(b.QueueUrl)); return [200, {}]; }
      case 'PurgeQueue': { if (!q) return err('QueueDoesNotExist'); q.msgs = []; return [200, {}]; }
      case 'SendMessage': { if (!q) return err('QueueDoesNotExist'); const id = randomUUID(); q.msgs.push({ id, body: String(b.MessageBody), receipt: '', invisibleUntil: 0, receives: 0, sent: now }); return [200, { MessageId: id }]; }
      case 'ReceiveMessage': {
        if (!q) return err('QueueDoesNotExist');
        const out = q.msgs.filter((m) => m.invisibleUntil <= now).slice(0, Number(b.MaxNumberOfMessages ?? 1));
        for (const m of out) { m.receives++; m.receipt = randomUUID(); m.invisibleUntil = now + Number(b.VisibilityTimeout ?? 30) * 1000; }
        return [200, { Messages: out.map((m) => ({ MessageId: m.id, Body: m.body, ReceiptHandle: m.receipt, Attributes: { ApproximateReceiveCount: String(m.receives), SentTimestamp: String(m.sent) } })) }];
      }
      case 'DeleteMessage': { if (!q) return err('QueueDoesNotExist'); q.msgs = q.msgs.filter((m) => m.receipt !== b.ReceiptHandle); return [200, {}]; }
      default: return err('UnsupportedOperation');
    }
  });
  return { ...s, queues };
}

// ---------------------------------------------------------------------------------------------------------------------
// Phase 7: an in-memory "AWS account" behind the AwsApi interface (src/aws/client.ts). Stacks take ~1 s to create or
// delete, the burst instance starts/stops instantly, Cost Explorer calls are counted (they cost money for real).
import type { AwsApi, StackInfo } from '../src/aws/client.ts';
import { Readable } from 'node:stream';

export function fakeAwsCloud(opts: { account?: string; opMs?: number } = {}) {
  const account = opts.account ?? '123456789012';
  const opMs = opts.opMs ?? 800;
  interface S extends StackInfo { body: string; until: number; next: string | null }
  const stacks = new Map<string, S>();
  const sets = new Map<string, { stack: string; body: string; params: Record<string, string>; create: boolean; status: string; reason: string | null; changes: ReturnType<typeof changesOf> }>();
  const instances = new Map<string, { state: string; type: string }>();
  const params = new Map<string, { value: string; at: number }>();
  const s3 = new Map<string, Buffer>();
  const calls = { puts: 0, costs: 0, forecast: 0, budget: 0, start: 0, stop: 0, executes: [] as string[], deletes: [] as string[] };
  let seq = 0;
  const resources = (body: string) => [...body.slice(Math.max(0, body.indexOf('\nResources:'))).split(/\nOutputs:/)[0]!.matchAll(/^ {2}([A-Za-z0-9]+):\n {4}Type: (\S+)/gm)].map((m) => ({ id: m[1]!, type: m[2]! }));
  const changesOf = (body: string, action: string) => resources(body).map((r) => ({ action, logicalId: r.id, type: r.type, replacement: action === 'Add' ? null : 'False', details: [] as string[] }));
  const settle = () => {
    const now = Date.now();
    for (const s of stacks.values()) {
      if (s.next && now >= s.until) {
        if (s.next === 'GONE') { stacks.delete(s.name); continue; }
        s.status = s.next; s.next = null; s.updatedAt = now;
        if (s.name === 'hc-burst' && /COMPLETE$/.test(s.status) && !s.outputs.InstanceId) {
          const id = `i-0${(++seq).toString(16).padStart(16, 'a')}`;
          instances.set(id, { state: 'running', type: s.parameters.InstanceType ?? 't3.small' });
          s.outputs = { InstanceId: id, TailnetName: s.parameters.BurstName ?? 'burst-1', PrivateIp: '10.20.1.25' };
        }
        if (s.name === 'hc-backup') s.outputs = { BucketName: `hc-backup-${s.parameters.BucketSuffix ?? 'test'}`, BucketArn: `arn:aws:s3:::hc-backup-${s.parameters.BucketSuffix ?? 'test'}` };
        if (s.name === 'hc-network') s.outputs = { VpcId: 'vpc-0fake', VpcCidr: '10.20.0.0/16', PublicSubnetId: 'subnet-0pub', PrivateSubnetId: 'subnet-0priv' };
      }
    }
  };
  const classes = new Map<string, string>(); // Phase 10: storage class per object
  const emails: { from: string; to: string; subject: string; text: string }[] = []; // Phase 10: SES
  const api: AwsApi = {
    whoami: async () => ({ account, arn: `arn:aws:iam::${account}:user/homecloud` }),
    stacks: async () => { settle(); return [...stacks.values()].map(({ body: _b, until: _u, next: _n, ...s }) => ({ ...s })); },
    createChangeSet: async (p) => {
      settle();
      const cur = stacks.get(p.stack);
      if (!p.create && !cur) throw new Error(`Stack [${p.stack}] does not exist`);
      if (p.roleArn !== `arn:aws:iam::${account}:role/hc-cfn-exec`) throw new Error('AccessDenied: wrong role');
      const id = `arn:aws:cloudformation:ap-south-1:${account}:changeSet/${p.name}/${++seq}`;
      const same = cur && cur.body === p.template && JSON.stringify(cur.parameters) === JSON.stringify(p.parameters);
      sets.set(id, {
        stack: p.stack, body: p.template, params: p.parameters, create: p.create,
        status: same ? 'FAILED' : 'CREATE_COMPLETE', reason: same ? "The submitted information didn't contain changes." : null,
        changes: same ? [] : changesOf(p.template, p.create ? 'Add' : 'Modify'),
      });
      if (p.create && !cur) stacks.set(p.stack, { name: p.stack, status: 'REVIEW_IN_PROGRESS', reason: null, updatedAt: Date.now(), outputs: {}, parameters: {}, body: '', until: 0, next: null });
      return id;
    },
    describeChangeSet: async (_s, id) => { const c = sets.get(id); if (!c) throw new Error('ChangeSet does not exist'); return { status: c.status, reason: c.reason, changes: c.changes }; },
    executeChangeSet: async (stack, id) => {
      const c = sets.get(id)!;
      const s = stacks.get(stack)!;
      calls.executes.push(stack);
      Object.assign(s, { body: c.body, parameters: { ...c.params }, status: c.create ? 'CREATE_IN_PROGRESS' : 'UPDATE_IN_PROGRESS', next: c.create ? 'CREATE_COMPLETE' : 'UPDATE_COMPLETE', until: Date.now() + opMs });
      sets.delete(id);
    },
    deleteChangeSet: async (_s, id) => { sets.delete(id); },
    deleteStack: async (stack) => {
      const s = stacks.get(stack);
      if (!s) return;
      calls.deletes.push(stack);
      if (s.outputs.InstanceId) instances.delete(s.outputs.InstanceId);
      Object.assign(s, { status: 'DELETE_IN_PROGRESS', next: 'GONE', until: Date.now() + opMs });
    },
    events: async (stack) => { settle(); const s = stacks.get(stack); return s ? [{ ts: s.updatedAt, logicalId: stack, type: 'AWS::CloudFormation::Stack', status: s.status, reason: '' }] : []; },
    instance: async (id) => { const i = instances.get(id); return i ? { id, state: i.state, type: i.type, publicIp: i.state === 'running' ? '13.200.1.2' : null, privateIp: '10.20.1.25', launchedAt: Date.now() - 60_000, spot: true } : null; },
    startInstance: async (id) => { calls.start++; const i = instances.get(id); if (i) i.state = 'running'; },
    stopInstance: async (id) => { calls.stop++; const i = instances.get(id); if (i) i.state = 'stopped'; },
    putSecureParameter: async (name, value) => { params.set(name, { value, at: Date.now() }); },
    parameterSet: async (name) => { const p = params.get(name); return { set: !!p, modifiedAt: p?.at ?? null }; },
    budget: async () => { calls.budget++; return { limit: 10, actual: 1.84, forecast: 4.2 }; },
    costs: async (start, end) => {
      calls.costs++;
      const days: { day: string; amount: number }[] = [];
      for (let t = Date.parse(start); t < Date.parse(end); t += 86_400_000) days.push({ day: new Date(t).toISOString().slice(0, 10), amount: 0.06 });
      return { currency: 'USD', byService: [{ service: 'Amazon Elastic Compute Cloud - Compute', amount: 1.21 }, { service: 'Amazon Virtual Private Cloud', amount: 0.48 }, { service: 'Amazon Simple Storage Service', amount: 0.15 }], daily: days };
    },
    forecast: async () => { calls.forecast++; return 2.4; },
    s3Put: async (bucket, key, body, opts) => {
      const buf = Buffer.isBuffer(body) ? body : Buffer.concat(await body.toArray() as Buffer[]);
      s3.set(`${bucket}/${key}`, buf); calls.puts++;
      if (opts?.storageClass) classes.set(`${bucket}/${key}`, opts.storageClass);
    },
    sendEmail: async (m) => { if (m.to.endsWith('@unverified.test')) throw new Error("SES: an address isn't verified yet."); emails.push(m); },
    s3Get: async (bucket, key) => { const b = s3.get(`${bucket}/${key}`); return b ? Readable.from([b]) : null; },
    s3List: async (bucket, prefix) => [...s3].filter(([k]) => k.startsWith(`${bucket}/${prefix}`)).map(([k, v]) => ({ key: k.slice(bucket.length + 1), size: v.length })),
    s3Delete: async (bucket, keys) => { for (const k of keys) s3.delete(`${bucket}/${k}`); },
  };
  return { api, account, stacks, instances, params, calls, s3, classes, emails };
}
