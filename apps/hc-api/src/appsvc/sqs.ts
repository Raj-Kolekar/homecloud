// SQS (Phase 6): ElasticMQ native implements the real SQS API, so `aws sqs` and SDKs work against 127.0.0.1:9324.
// hc-api uses the JSON protocol (AmazonSQS.*) for the Console. Honest limit: ElasticMQ keeps queue definitions on disk
// but messages in memory, so messages waiting in a queue are lost if hc-sqs restarts.
import type { MessageView, QueueView } from '@homecloud/shared';
import { HttpError } from '../net/store.ts';

export class Sqs {
  private base: string;
  constructor(base: string) { this.base = base.replace(/\/$/, ''); }

  private async call<T>(action: string, body: object): Promise<T> {
    let r: Response;
    try {
      r = await fetch(this.base, {
        method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(25_000),
        headers: { 'content-type': 'application/x-amz-json-1.0', 'x-amz-target': `AmazonSQS.${action}`, authorization: 'AWS4-HMAC-SHA256 Credential=homecloud/20260101/home-1/sqs/aws4_request, SignedHeaders=host, Signature=x' },
      });
    } catch (e) { throw new HttpError(503, `The queue service (hc-sqs) isn't answering: ${(e as Error).message.slice(0, 100)}`); }
    const t = await r.text();
    if (!r.ok) {
      let msg = t.slice(0, 200);
      try { const j = JSON.parse(t) as { message?: string; __type?: string }; msg = j.message ?? j.__type ?? msg; } catch { /* plain */ }
      if (/NonExistentQueue|QueueDoesNotExist|does not exist/i.test(msg)) throw new HttpError(404, 'That queue does not exist.');
      if (/QueueAlreadyExists|already exists/i.test(msg)) throw new HttpError(409, 'A queue with that name already exists with other settings.');
      throw new HttpError(400, `SQS said: ${msg}`);
    }
    return (t ? JSON.parse(t) : {}) as T;
  }

  /** Pass a workload's own SQS request through unchanged (VPC endpoint). */
  async raw(method: string, path: string, headers: Record<string, string>, body: string | undefined): Promise<{ status: number; type: string; text: string }> {
    let r: Response;
    try { r = await fetch(`${this.base}${path}`, { method, headers, body, signal: AbortSignal.timeout(25_000) }); }
    catch (e) { throw new HttpError(503, `hc-sqs isn't answering: ${(e as Error).message.slice(0, 100)}`); }
    return { status: r.status, type: r.headers.get('content-type') ?? 'text/xml', text: await r.text() };
  }

  async ok(): Promise<boolean> { try { await this.call('ListQueues', {}); return true; } catch { return false; } }

  url(name: string): Promise<string> { return this.call<{ QueueUrl: string }>('GetQueueUrl', { QueueName: name }).then((r) => r.QueueUrl); }

  async list(): Promise<QueueView[]> {
    const r = await this.call<{ QueueUrls?: string[] }>('ListQueues', {});
    const out: QueueView[] = [];
    for (const url of r.QueueUrls ?? []) {
      const a = (await this.call<{ Attributes: Record<string, string> }>('GetQueueAttributes', { QueueUrl: url, AttributeNames: ['All'] })).Attributes ?? {};
      const name = url.split('/').pop()!;
      let dl: QueueView['deadLetter'] = null;
      if (a.RedrivePolicy) {
        try { const p = JSON.parse(a.RedrivePolicy) as { deadLetterTargetArn: string; maxReceiveCount: number | string }; dl = { target: p.deadLetterTargetArn.split(':').pop()!, maxReceives: Number(p.maxReceiveCount) }; } catch { /* ignore */ }
      }
      out.push({
        name, url, fifo: name.endsWith('.fifo'), visible: Number(a.ApproximateNumberOfMessages ?? 0), inFlight: Number(a.ApproximateNumberOfMessagesNotVisible ?? 0),
        delayed: Number(a.ApproximateNumberOfMessagesDelayed ?? 0), visibilityTimeout: Number(a.VisibilityTimeout ?? 30), retentionSec: Number(a.MessageRetentionPeriod ?? 345600),
        deadLetter: dl, createdAt: a.CreatedTimestamp ? Number(a.CreatedTimestamp) * 1000 : null,
      });
    }
    return out.sort((x, y) => x.name.localeCompare(y.name));
  }

  async create(b: { name: string; fifo: boolean; visibilityTimeout: number; retentionSec: number; deadLetter?: { target: string; maxReceives: number } | null }): Promise<string> {
    const attrs: Record<string, string> = { VisibilityTimeout: String(b.visibilityTimeout), MessageRetentionPeriod: String(b.retentionSec) };
    if (b.fifo) { attrs.FifoQueue = 'true'; attrs.ContentBasedDeduplication = 'true'; }
    if (b.deadLetter) attrs.RedrivePolicy = JSON.stringify({ deadLetterTargetArn: `arn:aws:sqs:home-1:000000000000:${b.deadLetter.target}`, maxReceiveCount: String(b.deadLetter.maxReceives) });
    return (await this.call<{ QueueUrl: string }>('CreateQueue', { QueueName: b.name, Attributes: attrs })).QueueUrl;
  }

  async remove(name: string): Promise<void> { await this.call('DeleteQueue', { QueueUrl: await this.url(name) }); }
  async purge(name: string): Promise<void> { await this.call('PurgeQueue', { QueueUrl: await this.url(name) }); }

  async send(name: string, body: string, groupId?: string): Promise<string> {
    const q: Record<string, unknown> = { QueueUrl: await this.url(name), MessageBody: body };
    if (name.endsWith('.fifo')) q.MessageGroupId = groupId || 'default';
    return (await this.call<{ MessageId: string }>('SendMessage', q)).MessageId;
  }

  async receive(name: string, max: number, visibility: number): Promise<MessageView[]> {
    const r = await this.call<{ Messages?: { MessageId: string; Body: string; ReceiptHandle: string; Attributes?: Record<string, string> }[] }>('ReceiveMessage', {
      QueueUrl: await this.url(name), MaxNumberOfMessages: Math.min(10, Math.max(1, max)), VisibilityTimeout: visibility, WaitTimeSeconds: 1, AttributeNames: ['All'],
    });
    return (r.Messages ?? []).map((m) => ({
      id: m.MessageId, body: m.Body, receiptHandle: m.ReceiptHandle, receives: Number(m.Attributes?.ApproximateReceiveCount ?? 1),
      sentAt: m.Attributes?.SentTimestamp ? Number(m.Attributes.SentTimestamp) : null, attributes: m.Attributes ?? {},
    }));
  }

  async deleteMessage(name: string, receiptHandle: string): Promise<void> {
    await this.call('DeleteMessage', { QueueUrl: await this.url(name), ReceiptHandle: receiptHandle });
  }
}
