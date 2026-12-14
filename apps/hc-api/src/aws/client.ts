// The few AWS calls HomeCloud makes, behind one small interface (Phase 7, ADR-0006). The real implementation uses the
// AWS SDK v3; tests and the e2e stack use an in-memory fake (test/fake-aws.ts). Credentials come from the standard
// AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY variables (secrets/aws.env), for the scoped "homecloud" IAM user.
import type { OutboundEmail } from '../email.ts';
import {
  CloudFormationClient, CreateChangeSetCommand, DeleteChangeSetCommand, DeleteStackCommand, DescribeChangeSetCommand,
  DescribeStackEventsCommand, DescribeStacksCommand, ExecuteChangeSetCommand, type Parameter,
} from '@aws-sdk/client-cloudformation';
import { DescribeInstancesCommand, EC2Client, StartInstancesCommand, StopInstancesCommand } from '@aws-sdk/client-ec2';
import { BudgetsClient, DescribeBudgetCommand } from '@aws-sdk/client-budgets';
import { CostExplorerClient, GetCostAndUsageCommand, GetCostForecastCommand } from '@aws-sdk/client-cost-explorer';
import { DescribeParametersCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { Readable } from 'node:stream';
import type { AwsChange, AwsEventView } from '@homecloud/shared';
import { signFor } from '@homecloud/shared/sigv4';

export interface StackInfo { name: string; status: string; reason: string | null; updatedAt: number; outputs: Record<string, string>; parameters: Record<string, string> }
export interface ChangeSetInfo { status: string; reason: string | null; changes: AwsChange[] }
export interface InstanceInfo { id: string; state: string; type: string; publicIp: string | null; privateIp: string | null; launchedAt: number | null; spot: boolean }

export interface AwsApi {
  whoami(): Promise<{ account: string; arn: string }>;
  stacks(): Promise<StackInfo[]>;
  createChangeSet(p: { stack: string; name: string; template: string; parameters: Record<string, string>; create: boolean; roleArn: string; tags: Record<string, string> }): Promise<string>;
  describeChangeSet(stack: string, id: string): Promise<ChangeSetInfo>;
  executeChangeSet(stack: string, id: string): Promise<void>;
  deleteChangeSet(stack: string, id: string): Promise<void>;
  deleteStack(stack: string, roleArn: string): Promise<void>;
  events(stack: string): Promise<AwsEventView[]>;
  instance(id: string): Promise<InstanceInfo | null>;
  startInstance(id: string): Promise<void>;
  stopInstance(id: string): Promise<void>;
  putSecureParameter(name: string, value: string): Promise<void>;
  parameterSet(name: string): Promise<{ set: boolean; modifiedAt: number | null }>;
  budget(name: string): Promise<{ limit: number; actual: number; forecast: number | null } | null>;
  costs(start: string, end: string): Promise<{ currency: string; byService: { service: string; amount: number }[]; daily: { day: string; amount: number }[] }>;
  forecast(start: string, end: string): Promise<number | null>;
  // Phase 8.1 backups (only under the homecloud/ prefix of hc-backup-*)
  /** storageClass: Phase 10 log archive goes straight to Glacier Deep Archive (~$0.001/GB-month, 180-day minimum). */
  s3Put(bucket: string, key: string, body: Readable | Buffer, opts?: { storageClass?: 'DEEP_ARCHIVE' }): Promise<void>;
  s3Get(bucket: string, key: string): Promise<Readable | null>;
  s3List(bucket: string, prefix: string): Promise<{ key: string; size: number }[]>;
  s3Delete(bucket: string, keys: string[]): Promise<void>;
  /** Phase 10 alarm email (SES v2 SendEmail). In the SES sandbox both addresses must be verified identities. */
  sendEmail(p: OutboundEmail): Promise<void>;
}

const t = (d: Date | undefined) => (d ? d.getTime() : 0);

export class SdkAws implements AwsApi {
  private region: string;
  private cfn: CloudFormationClient;
  private ec2: EC2Client;
  private ssm: SSMClient;
  private sts: STSClient;
  private budgets: BudgetsClient;
  private ce: CostExplorerClient;
  private account: string | null = null;
  private s3: S3Client;

  constructor(region: string) {
    this.region = region;
    const common = { region, maxAttempts: 3 };
    this.cfn = new CloudFormationClient(common);
    this.ec2 = new EC2Client(common);
    this.ssm = new SSMClient(common);
    this.sts = new STSClient(common);
    this.budgets = new BudgetsClient({ ...common, region: 'us-east-1' }); // Budgets and Cost Explorer are global (us-east-1)
    this.ce = new CostExplorerClient({ ...common, region: 'us-east-1' });
    this.s3 = new S3Client(common);
  }

  async whoami() {
    const r = await this.sts.send(new GetCallerIdentityCommand({}));
    this.account = r.Account ?? null;
    return { account: r.Account ?? '', arn: r.Arn ?? '' };
  }

  async stacks(): Promise<StackInfo[]> {
    const out: StackInfo[] = [];
    let next: string | undefined;
    do {
      const r = await this.cfn.send(new DescribeStacksCommand({ NextToken: next }));
      for (const s of r.Stacks ?? []) {
        if (!s.StackName?.startsWith('hc-')) continue;
        out.push({
          name: s.StackName, status: s.StackStatus ?? 'UNKNOWN', reason: s.StackStatusReason ?? null, updatedAt: t(s.LastUpdatedTime ?? s.CreationTime),
          outputs: Object.fromEntries((s.Outputs ?? []).map((o) => [o.OutputKey ?? '', o.OutputValue ?? ''])),
          parameters: Object.fromEntries((s.Parameters ?? []).map((p) => [p.ParameterKey ?? '', p.ResolvedValue ?? p.ParameterValue ?? ''])),
        });
      }
      next = r.NextToken;
    } while (next);
    return out;
  }

  async createChangeSet(p: Parameters<AwsApi['createChangeSet']>[0]) {
    const params: Parameter[] = Object.entries(p.parameters).map(([k, v]) => ({ ParameterKey: k, ParameterValue: v }));
    const r = await this.cfn.send(new CreateChangeSetCommand({
      StackName: p.stack, ChangeSetName: p.name, TemplateBody: p.template, Parameters: params, ChangeSetType: p.create ? 'CREATE' : 'UPDATE',
      RoleARN: p.roleArn, Capabilities: ['CAPABILITY_IAM'], Tags: Object.entries(p.tags).map(([Key, Value]) => ({ Key, Value })),
    }));
    return r.Id ?? p.name;
  }

  async describeChangeSet(stack: string, id: string): Promise<ChangeSetInfo> {
    const r = await this.cfn.send(new DescribeChangeSetCommand({ StackName: stack, ChangeSetName: id }));
    return {
      status: r.Status ?? 'UNKNOWN', reason: r.StatusReason ?? null,
      changes: (r.Changes ?? []).map((c) => ({
        action: c.ResourceChange?.Action ?? '?', logicalId: c.ResourceChange?.LogicalResourceId ?? '?', type: c.ResourceChange?.ResourceType ?? '?',
        replacement: c.ResourceChange?.Replacement ?? null,
        details: (c.ResourceChange?.Details ?? []).map((d) => d.Target?.Name ?? d.Target?.Attribute ?? '').filter(Boolean),
      })),
    };
  }

  async executeChangeSet(stack: string, id: string) { await this.cfn.send(new ExecuteChangeSetCommand({ StackName: stack, ChangeSetName: id })); }
  async deleteChangeSet(stack: string, id: string) { await this.cfn.send(new DeleteChangeSetCommand({ StackName: stack, ChangeSetName: id })); }
  async deleteStack(stack: string, roleArn: string) { await this.cfn.send(new DeleteStackCommand({ StackName: stack, RoleARN: roleArn })); }

  async events(stack: string): Promise<AwsEventView[]> {
    const r = await this.cfn.send(new DescribeStackEventsCommand({ StackName: stack }));
    return (r.StackEvents ?? []).slice(0, 100).map((e) => ({
      ts: t(e.Timestamp), logicalId: e.LogicalResourceId ?? '', type: e.ResourceType ?? '', status: e.ResourceStatus ?? '', reason: e.ResourceStatusReason ?? '',
    }));
  }

  async instance(id: string): Promise<InstanceInfo | null> {
    const r = await this.ec2.send(new DescribeInstancesCommand({ InstanceIds: [id] }));
    const i = r.Reservations?.[0]?.Instances?.[0];
    if (!i) return null;
    return {
      id, state: i.State?.Name ?? 'unknown', type: i.InstanceType ?? '?', publicIp: i.PublicIpAddress ?? null, privateIp: i.PrivateIpAddress ?? null,
      launchedAt: i.LaunchTime ? i.LaunchTime.getTime() : null, spot: i.InstanceLifecycle === 'spot',
    };
  }
  async startInstance(id: string) { await this.ec2.send(new StartInstancesCommand({ InstanceIds: [id] })); }
  async stopInstance(id: string) { await this.ec2.send(new StopInstancesCommand({ InstanceIds: [id] })); }

  async putSecureParameter(name: string, value: string) {
    await this.ssm.send(new PutParameterCommand({ Name: name, Value: value, Type: 'SecureString', Overwrite: true, Description: 'Set from the HomeCloud Console' }));
  }
  async parameterSet(name: string) {
    const r = await this.ssm.send(new DescribeParametersCommand({ ParameterFilters: [{ Key: 'Name', Values: [name] }] }));
    const p = r.Parameters?.[0];
    return { set: !!p, modifiedAt: p?.LastModifiedDate ? p.LastModifiedDate.getTime() : null };
  }

  async budget(name: string) {
    if (!this.account) await this.whoami();
    try {
      const r = await this.budgets.send(new DescribeBudgetCommand({ AccountId: this.account!, BudgetName: name }));
      const b = r.Budget;
      if (!b) return null;
      return {
        limit: Number(b.BudgetLimit?.Amount ?? 0), actual: Number(b.CalculatedSpend?.ActualSpend?.Amount ?? 0),
        forecast: b.CalculatedSpend?.ForecastedSpend ? Number(b.CalculatedSpend.ForecastedSpend.Amount) : null,
      };
    } catch (e) { if ((e as { name?: string }).name === 'NotFoundException') return null; throw e; }
  }

  async costs(start: string, end: string) {
    const [bySvc, daily] = await Promise.all([
      this.ce.send(new GetCostAndUsageCommand({ TimePeriod: { Start: start, End: end }, Granularity: 'MONTHLY', Metrics: ['UnblendedCost'], GroupBy: [{ Type: 'DIMENSION', Key: 'SERVICE' }] })),
      this.ce.send(new GetCostAndUsageCommand({ TimePeriod: { Start: start, End: end }, Granularity: 'DAILY', Metrics: ['UnblendedCost'] })),
    ]);
    const svc = new Map<string, number>();
    let currency = 'USD';
    for (const p of bySvc.ResultsByTime ?? []) for (const g of p.Groups ?? []) {
      const m = g.Metrics?.UnblendedCost;
      currency = m?.Unit ?? currency;
      svc.set(g.Keys?.[0] ?? '?', (svc.get(g.Keys?.[0] ?? '?') ?? 0) + Number(m?.Amount ?? 0));
    }
    return {
      currency,
      byService: [...svc].map(([service, amount]) => ({ service, amount: +amount.toFixed(4) })).filter((x) => x.amount > 0).sort((a, b) => b.amount - a.amount),
      daily: (daily.ResultsByTime ?? []).map((p) => ({ day: p.TimePeriod?.Start ?? '', amount: +Number(p.Total?.UnblendedCost?.Amount ?? 0).toFixed(4) })),
    };
  }

  async forecast(start: string, end: string) {
    try {
      const r = await this.ce.send(new GetCostForecastCommand({ TimePeriod: { Start: start, End: end }, Granularity: 'MONTHLY', Metric: 'UNBLENDED_COST' }));
      return r.Total?.Amount ? +Number(r.Total.Amount).toFixed(2) : null;
    } catch { return null; } // new accounts have no history to forecast from
  }

  async s3Put(bucket: string, key: string, body: Readable | Buffer, opts?: { storageClass?: 'DEEP_ARCHIVE' }) {
    // Multipart for big streams (volumes); one request for small buffers.
    await new Upload({ client: this.s3, params: { Bucket: bucket, Key: key, Body: body, ServerSideEncryption: 'AES256', ...(opts?.storageClass ? { StorageClass: opts.storageClass } : {}) }, queueSize: 2, partSize: 8 * 1024 * 1024 }).done();
  }
  /** SES v2 over HTTPS, signed with HomeCloud's own SigV4 signer (no extra SDK package). */
  async sendEmail(p: OutboundEmail) {
    const c = await this.sts.config.credentials();
    const host = `email.${this.region}.amazonaws.com`, path = '/v2/email/outbound-emails';
    const body = JSON.stringify({ FromEmailAddress: p.from, Destination: { ToAddresses: [p.to] }, Content: { Simple: { Subject: { Data: p.subject, Charset: 'UTF-8' }, Body: { Text: { Data: p.text, Charset: 'UTF-8' }, ...(p.html ? { Html: { Data: p.html, Charset: 'UTF-8' } } : {}) } } } });
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(c.sessionToken ? { 'x-amz-security-token': c.sessionToken } : {}) };
    const signed = signFor('ses', { method: 'POST', path, headers: { ...headers, host }, body, creds: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, region: this.region } });
    const r = await fetch(`https://${host}${path}`, { method: 'POST', headers: { ...headers, ...signed }, body, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) {
      const t = await r.text();
      throw new Error(r.status === 400 && /not verified/i.test(t) ? `SES: an address isn't verified yet (${(/identities failed the check[^"]*|Email address is not verified[^"]*/i.exec(t) ?? [t.slice(0, 160)])[0]}).` : `SES: HTTP ${r.status} ${t.slice(0, 200)}`);
    }
  }
  async s3Get(bucket: string, key: string) {
    try {
      const r = await this.s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      return r.Body as Readable;
    } catch (e) { if ((e as { name?: string }).name === 'NoSuchKey') return null; throw e; }
  }
  async s3List(bucket: string, prefix: string) {
    const out: { key: string; size: number }[] = [];
    let token: string | undefined;
    do {
      const r = await this.s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
      for (const o of r.Contents ?? []) out.push({ key: o.Key ?? '', size: Number(o.Size ?? 0) });
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token);
    return out;
  }
  async s3Delete(bucket: string, keys: string[]) {
    for (let i = 0; i < keys.length; i += 1000) {
      await this.s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true } }));
    }
  }

  get regionName() { return this.region; }
}
