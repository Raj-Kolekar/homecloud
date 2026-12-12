// How each template type is created, changed and removed. Providers call hc-api's own routes (in-process), exactly
// like the Console does, so every check, audit entry and reconciler kick is the same. (CloudFormation calls the
// service APIs with your credentials in the same way.)
import { HttpError } from '../net/store.ts';

export type Api = <T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown) => Promise<T>;
type P = Record<string, unknown>;
export interface Made { ref: string; attrs: Record<string, string> }
/** 'ready' | 'wait: <detail>' | 'fail: <reason>' */
export type Readiness = string;

export interface Provider {
  create(p: P, stack: string): Promise<string>;
  /** Polled after create/update until ready (or fail). Omit when create is immediate. */
  ready?(id: string): Promise<Readiness>;
  attrs(id: string, p: P): Promise<Made>;
  /** In-place change of the listed properties. */
  update?(id: string, oldP: P, newP: P, changed: string[]): Promise<void>;
  remove(id: string): Promise<void>;
  /** Polled after remove until the resource is really gone. */
  gone?(id: string): Promise<boolean>;
  /** Seconds to wait for ready/gone. */
  timeoutSec?: number;
}

const str = (v: unknown) => (v === undefined || v === null ? undefined : String(v));
const num = (v: unknown) => (v === undefined || v === null || v === '' ? undefined : Number(v));
const env = (v: unknown): Record<string, string> | undefined => (v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as P).map(([k, x]) => [k, String(x)])) : undefined);
const notFound = (e: unknown) => e instanceof HttpError && e.statusCode === 404;

export function providers(api: Api): Record<string, Provider> {
  const find = async <T extends { id: string }>(url: string, id: string) => (await api<T[]>('GET', url)).find((x) => x.id === id) ?? null;

  return {
    'HC::EC2::VPC': {
      async create(p, stack) {
        const v = await api<{ id: string }>('POST', '/v1/vpcs', { name: str(p.Name), cidr: str(p.CidrBlock), tags: { 'hc:stack': stack } });
        if (p.EnableEndpoints === true) await api('PUT', `/v1/vpcs/${v.id}/endpoints`, { enabled: true });
        return v.id;
      },
      async attrs(id) { const v = await find<{ id: string; cidr: string }>('/v1/vpcs', id); return { ref: id, attrs: { VpcId: id, CidrBlock: v?.cidr ?? '' } }; },
      async update(id, _o, n) { await api('PUT', `/v1/vpcs/${id}/endpoints`, { enabled: n.EnableEndpoints === true }); },
      async remove(id) { await api('DELETE', `/v1/vpcs/${id}`).catch((e) => { if (!notFound(e)) throw e; }); },
    },

    'HC::EC2::Subnet': {
      async create(p) { return (await api<{ id: string }>('POST', '/v1/subnets', { vpcId: str(p.VpcId), name: str(p.Name), cidr: str(p.CidrBlock), type: str(p.Type) ?? 'private' })).id; },
      async ready(id) {
        const s = await find<{ id: string; state: string; stateDetail: string | null }>('/v1/subnets', id);
        if (!s) return 'fail: the subnet disappeared';
        return s.state === 'available' || s.state === 'drifted' ? 'ready' : s.state === 'failed' ? `fail: ${s.stateDetail ?? 'its Docker network could not be made'}` : `wait: ${s.stateDetail ?? s.state}`;
      },
      async attrs(id) { const s = await find<{ id: string; cidr: string; vpcId: string }>('/v1/subnets', id); return { ref: id, attrs: { SubnetId: id, CidrBlock: s?.cidr ?? '', VpcId: s?.vpcId ?? '' } }; },
      async remove(id) { await api('DELETE', `/v1/subnets/${id}`).catch((e) => { if (!notFound(e)) throw e; }); },
      async gone(id) { return !(await find('/v1/subnets', id)); },
      timeoutSec: 90,
    },

    'HC::EC2::SecurityGroup': {
      async create(p) {
        const g = await api<{ id: string }>('POST', '/v1/security-groups', { vpcId: str(p.VpcId), name: str(p.GroupName), description: str(p.Description) ?? '' });
        try {
          for (const r of (Array.isArray(p.Ingress) ? p.Ingress : []) as P[]) {
            await api('POST', `/v1/security-groups/${g.id}/rules`, { protocol: String(r.Protocol ?? 'tcp').toLowerCase(), portFrom: num(r.FromPort ?? r.Port) ?? null, portTo: num(r.ToPort ?? r.Port) ?? null, source: str(r.Source) ?? '', description: str(r.Description) });
          }
          for (const s of (Array.isArray(p.SubnetIds) ? p.SubnetIds : []) as string[]) await api('POST', `/v1/security-groups/${g.id}/attach`, { subnetId: s });
        } catch (e) { await this.remove(g.id).catch(() => {}); throw e; }
        return g.id;
      },
      async attrs(id) { return { ref: id, attrs: { GroupId: id } }; },
      async remove(id) {
        const g = await find<{ id: string; subnetIds: string[] }>('/v1/security-groups', id);
        if (!g) return;
        for (const s of g.subnetIds) await api('POST', `/v1/security-groups/${id}/detach`, { subnetId: s });
        await api('DELETE', `/v1/security-groups/${id}`);
      },
    },

    'HC::EC2::Instance': {
      async create(p) {
        const vols = (Array.isArray(p.Volumes) ? p.Volumes : []) as P[];
        return (await api<{ id: string }>('POST', '/v1/instances', {
          name: str(p.Name), image: str(p.Image), size: str(p.Size), subnetId: str(p.SubnetId), port: num(p.Port) ?? null, env: env(p.Environment),
          volumes: vols.length ? vols.map((v) => ({ volumeId: str(v.VolumeId), path: str(v.Path) })) : undefined,
        })).id;
      },
      async ready(id) {
        const i = await api<{ state: string; stateDetail: string | null }>('GET', `/v1/instances/${id}`);
        return i.state === 'running' ? 'ready' : i.state === 'failed' ? `fail: ${i.stateDetail ?? 'it keeps crashing'}` : `wait: ${i.stateDetail ?? i.state}`;
      },
      async attrs(id) { const i = await api<{ ip: string | null; dnsName: string }>('GET', `/v1/instances/${id}`); return { ref: id, attrs: { InstanceId: id, PrivateIp: i.ip ?? '', DnsName: i.dnsName } }; },
      async remove(id) { await api('DELETE', `/v1/instances/${id}`).catch((e) => { if (!notFound(e) && !/terminated/.test(String((e as Error).message))) throw e; }); },
      async gone(id) {
        try { const i = await api<{ state: string }>('GET', `/v1/instances/${id}`); return i.state === 'terminated'; } catch (e) { if (notFound(e)) return true; throw e; }
      },
      timeoutSec: 600, // the first start may download the image
    },

    'HC::ECS::Service': {
      async create(p) {
        return (await api<{ id: string }>('POST', '/v1/services', {
          name: str(p.Name), image: str(p.Image), size: str(p.Size), subnetId: str(p.SubnetId), desiredCount: num(p.DesiredCount) ?? 1,
          port: num(p.Port) ?? null, healthPath: str(p.HealthPath), env: env(p.Environment),
        })).id;
      },
      async ready(id) {
        const s = await api<{ state: string; stateDetail: string | null }>('GET', `/v1/services/${id}`);
        return s.state === 'steady' ? 'ready' : s.state === 'failed' ? `fail: ${s.stateDetail ?? 'copies keep failing'}` : `wait: ${s.stateDetail ?? s.state}`;
      },
      async attrs(id) { const s = await api<{ url: string | null; dnsName: string }>('GET', `/v1/services/${id}`); return { ref: id, attrs: { ServiceId: id, Url: s.url ?? '', DnsName: s.dnsName } }; },
      async update(id, _o, n, changed) {
        if (changed.some((c) => c === 'Image' || c === 'Size' || c === 'Environment')) {
          await api('POST', `/v1/services/${id}/deploy`, { image: str(n.Image), size: str(n.Size), env: changed.includes('Environment') ? env(n.Environment) ?? {} : undefined });
        }
        if (changed.includes('DesiredCount')) await api('POST', `/v1/services/${id}/scale`, { desiredCount: num(n.DesiredCount) ?? 1 });
      },
      async remove(id) { await api('DELETE', `/v1/services/${id}`).catch((e) => { if (!notFound(e)) throw e; }); },
      async gone(id) { try { await api('GET', `/v1/services/${id}`); return false; } catch (e) { if (notFound(e)) return true; throw e; } },
      timeoutSec: 600,
    },

    'HC::S3::Bucket': {
      async create(p) { await api('POST', '/v1/buckets', { name: str(p.BucketName), quotaGiB: num(p.QuotaGiB) ?? null }); return String(p.BucketName); },
      async attrs(id) { return { ref: id, attrs: { BucketName: id, Arn: `arn:aws:s3:::${id}` } }; },
      async update(id, _o, n) { await api('POST', `/v1/buckets/${id}/quota`, { quotaGiB: num(n.QuotaGiB) ?? null }); },
      async remove(id) { await api('DELETE', `/v1/buckets/${id}`).catch((e) => { if (!notFound(e)) throw e; }); },
    },

    'HC::EBS::Volume': {
      async create(p) { return (await api<{ id: string }>('POST', '/v1/volumes', { name: str(p.Name), quotaGiB: num(p.SizeGiB) })).id; },
      async attrs(id) { return { ref: id, attrs: { VolumeId: id } }; },
      async remove(id) { await api('DELETE', `/v1/volumes/${id}`).catch((e) => { if (!notFound(e)) throw e; }); },
    },

    'HC::SSM::Parameter': {
      async create(p) { await api('PUT', '/v1/parameters/item', { name: str(p.Name), type: str(p.Type) ?? 'String', value: str(p.Value), description: str(p.Description), kmsKey: str(p.KeyId) ?? null, overwrite: false }); return String(p.Name); },
      async attrs(id) { const r = await api<{ type: string; version: number }>('GET', `/v1/parameters/item?name=${encodeURIComponent(id)}`); return { ref: id, attrs: { Name: id, Type: r.type, Version: String(r.version) } }; },
      async update(id, _o, n) { await api('PUT', '/v1/parameters/item', { name: id, type: str(n.Type) ?? 'String', value: str(n.Value), description: str(n.Description), kmsKey: str(n.KeyId) ?? null, overwrite: true }); },
      async remove(id) { await api('DELETE', `/v1/parameters/item?name=${encodeURIComponent(id)}`).catch((e) => { if (!notFound(e)) throw e; }); },
    },

    'HC::SecretsManager::Secret': {
      async create(p) {
        const gen = p.GenerateSecretString as P | undefined;
        await api('POST', '/v1/secrets', { name: str(p.Name), description: str(p.Description), value: str(p.SecretString), kmsKey: str(p.KmsKeyId) ?? null, generate: p.SecretString === undefined ? num(gen?.PasswordLength) ?? 24 : undefined });
        return String(p.Name);
      },
      async attrs(id) { return { ref: id, attrs: { Name: id, Arn: `arn:aws:secretsmanager:home-1:000000000000:secret:${id}` } }; },
      async update(id, _o, n) { if (n.SecretString !== undefined) await api('POST', '/v1/secrets/put', { name: id, value: str(n.SecretString) }); },
      async remove(id) { await api('DELETE', `/v1/secrets/item?name=${encodeURIComponent(id)}`).catch((e) => { if (!notFound(e)) throw e; }); },
    },

    'HC::SQS::Queue': {
      async create(p) {
        await api('POST', '/v1/queues', {
          name: str(p.QueueName), fifo: p.FifoQueue === true, visibilityTimeout: num(p.VisibilityTimeout), retentionSec: num(p.MessageRetentionPeriod),
          deadLetter: p.DeadLetterQueue ? { target: str(p.DeadLetterQueue), maxReceives: num(p.MaxReceiveCount) ?? 5 } : null,
        });
        return String(p.QueueName);
      },
      async attrs(id) { return { ref: id, attrs: { QueueName: id, QueueUrl: `http://sqs.home.internal/000000000000/${id}`, Arn: `arn:aws:sqs:home-1:000000000000:${id}` } }; },
      async remove(id) { await api('DELETE', `/v1/queues/${encodeURIComponent(id)}`).catch((e) => { if (!notFound(e)) throw e; }); },
    },

    'HC::SNS::Topic': {
      async create(p) {
        const t = await api<{ id: string }>('POST', '/v1/topics', { name: str(p.TopicName) });
        try { for (const s of subs(p)) await api('POST', `/v1/topics/${t.id}/subscriptions`, s); }
        catch (e) { await api('DELETE', `/v1/topics/${t.id}`).catch(() => {}); throw e; }
        return t.id;
      },
      async attrs(id) { const t = await api<{ name: string }[]>('GET', '/v1/topics').then((l) => l.find((x) => (x as unknown as { id: string }).id === id)); return { ref: id, attrs: { TopicId: id, TopicName: t?.name ?? '', TopicArn: `arn:aws:sns:home-1:000000000000:${t?.name ?? ''}` } }; },
      async update(id, _o, n) {
        const t = (await api<{ id: string; subscriptions: { id: string; protocol: string; endpoint: string }[] }[]>('GET', '/v1/topics')).find((x) => x.id === id);
        if (!t) throw new HttpError(404, 'The topic disappeared.');
        const want = subs(n).map((s) => ({ ...s, endpoint: s.protocol === 'phone' ? 'your ntfy topic' : s.endpoint }));
        for (const s of t.subscriptions) if (!want.some((w) => w.protocol === s.protocol && w.endpoint === s.endpoint)) await api('DELETE', `/v1/subscriptions/${s.id}`);
        for (const w of want) if (!t.subscriptions.some((s) => w.protocol === s.protocol && w.endpoint === s.endpoint)) await api('POST', `/v1/topics/${id}/subscriptions`, w);
      },
      async remove(id) { await api('DELETE', `/v1/topics/${id}`).catch((e) => { if (!notFound(e)) throw e; }); },
    },

    'HC::CloudWatch::Alarm': {
      async create(p) {
        return (await api<{ id: string }>('POST', '/v1/alarms', {
          name: str(p.AlarmName), kind: str(p.Kind), target: str(p.Target) ?? null, query: str(p.Query), comparison: str(p.Comparison),
          threshold: num(p.Threshold), forMinutes: num(p.ForMinutes) ?? 5, topicId: str(p.TopicId) ?? null,
        })).id;
      },
      async attrs(id) { return { ref: id, attrs: { AlarmId: id } }; },
      async update(id, _o, n) { await api('POST', `/v1/alarms/${id}`, { threshold: num(n.Threshold), comparison: str(n.Comparison), forMinutes: num(n.ForMinutes) ?? 5, topicId: str(n.TopicId) ?? null }); },
      async remove(id) { await api('DELETE', `/v1/alarms/${id}`).catch((e) => { if (!notFound(e)) throw e; }); },
    },

    'HC::AppConfig::Application': {
      async create(p) {
        const envs = ((Array.isArray(p.Environments) ? p.Environments : ['production']) as unknown[]).map(String);
        const a = await api<{ id: string; environments: { id: string }[]; profiles: { id: string; name: string }[] }>('POST', '/v1/appconfig', { name: str(p.Name), environments: envs });
        try {
          for (const pr of (Array.isArray(p.Profiles) ? p.Profiles : []) as P[]) {
            const content = typeof pr.Content === 'string' ? pr.Content : JSON.stringify(pr.Content ?? {});
            const v = await api<{ environments: { id: string }[]; profiles: { id: string; name: string }[] }>('POST', `/v1/appconfig/${a.id}/profiles`, { name: str(pr.Name), type: str(pr.Type) ?? 'json', content });
            if (pr.Deploy === true) {
              const prof = v.profiles.find((x) => x.name === str(pr.Name))!;
              for (const e of v.environments) await api('POST', `/v1/appconfig/environments/${e.id}/deploy`, { profileId: prof.id, version: 1, strategy: 'all-at-once' });
            }
          }
        } catch (e) { await api('DELETE', `/v1/appconfig/${a.id}`).catch(() => {}); throw e; }
        return a.id;
      },
      async attrs(id) { return { ref: id, attrs: { ApplicationId: id } }; },
      async remove(id) { await api('DELETE', `/v1/appconfig/${id}`).catch((e) => { if (!notFound(e)) throw e; }); },
    },
  };
}

function subs(p: P): { protocol: string; endpoint: string }[] {
  return ((Array.isArray(p.Subscriptions) ? p.Subscriptions : []) as P[]).map((s) => ({ protocol: String(s.Protocol ?? '').toLowerCase(), endpoint: String(s.Endpoint ?? '') }));
}
