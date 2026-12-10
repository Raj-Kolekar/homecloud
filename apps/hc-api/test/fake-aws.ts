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
