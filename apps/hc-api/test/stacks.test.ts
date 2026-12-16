// Templates, change sets, create / update / rollback / delete against the fake Docker.
process.env.LOG_LEVEL = 'silent';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { HostStore } from '../src/hoststore.ts';
import { hashPassword, totp } from '../src/auth/crypto.ts';
import { GUARD } from '../src/compute/reconciler.ts';
import { checkTemplate, order, parseTemplate, resolve } from '../src/stacks/template.ts';
import type { Config } from '../src/config.ts';
import { asDocker, fakeDocker } from './fake-docker.ts';
import { signFor } from '@homecloud/shared/sigv4';

GUARD.drainMs = 0;

const WEB = `
Description: VPC, subnet, a web service and a parameter
Parameters:
  Copies: { Type: Number, Default: 1 }
Resources:
  Vpc:
    Type: HC::EC2::VPC
    Properties: { Name: !Sub "\${HC::StackName}-vpc", CidrBlock: 10.40.0.0/16 }
  Private:
    Type: HC::EC2::Subnet
    Properties: { VpcId: !Ref Vpc, Name: app, CidrBlock: 10.40.1.0/24, Type: private }
  Web:
    Type: HC::ECS::Service
    Properties:
      Name: shop-web
      Image: nginx:1.27-alpine
      Size: t.nano
      SubnetId: !Ref Private
      DesiredCount: !Ref Copies
      Environment: { MODE: demo }
  Url:
    Type: HC::SSM::Parameter
    Properties: { Name: /shop/web-dns, Value: !GetAtt Web.DnsName }
Outputs:
  SubnetCidr: { Value: !GetAtt Private.CidrBlock }
`;

test('templates: tags, order by references, every problem reported at once', () => {
  const t = parseTemplate(WEB);
  assert.deepEqual(t.Resources.Private!.Properties!.VpcId, { Ref: 'Vpc' });
  assert.deepEqual(order(t), ['Vpc', 'Private', 'Web', 'Url']);
  const ctx = { stackName: 'shop', params: { Copies: '2' }, resources: new Map([['Vpc', { ref: 'vpc-1', attrs: {} }]]) };
  assert.equal(resolve(t.Resources.Vpc!.Properties!.Name, ctx), 'shop-vpc');
  assert.equal(resolve({ Ref: 'Copies' }, ctx), '2');

  const bad = checkTemplate(`
Resources:
  A: { Type: HC::EC2::Nope }
  B: { Type: HC::SQS::Queue, Properties: { QueueName: x, Colour: red } }
  C: { Type: HC::SSM::Parameter, Properties: { Name: /x, Value: !GetAtt B.Missing } }
  D: { Type: HC::SSM::Parameter, Properties: { Value: !Ref Ghost } }
`);
  assert.equal(bad.ok, false);
  const all = bad.errors.join('\n');
  assert.match(all, /unknown Type "HC::EC2::Nope"/);
  assert.match(all, /unknown property Colour/);
  assert.match(all, /has no attribute Missing; it has QueueName, QueueUrl, Arn/);
  assert.match(all, /D \(HC::SSM::Parameter\): Name is required/);
  assert.match(all, /refers to Ghost/);
  const loop = checkTemplate(`
Resources:
  A: { Type: HC::SSM::Parameter, Properties: { Name: /a, Value: !Ref B } }
  B: { Type: HC::SSM::Parameter, Properties: { Name: /b, Value: !Ref A } }
`);
  assert.match(loop.errors.join(' '), /in a circle: A → B → A/);
  assert.match(checkTemplate('Resources: [').errors[0]!, /Not valid YAML/);
});

async function stack() {
  const config: Config = {
    port: 0, host: '127.0.0.1', dataDir: ':memory:', agentToken: 'd'.repeat(40), dockerUrl: 'http://x', consoleHealthUrl: null,
    sessionIdleMin: 30, cookieSecure: false, defaultWorkloadRamGiB: 2.5, reservedCidrs: [], lbDir: null, lbApiUrl: null, lbContainer: null, garage: null,
    s3PublicEndpoint: 'http://127.0.0.1:3900', vmUrl: null, vlUrl: null, ntfyUrl: null, kmsUrl: null, sqsUrl: null, vpceToken: null, updater: null, aws: { enabled: false, region: 'ap-south-1', accountId: null, templateDir: 'aws/cfn', stopAt: '23:00', timeZone: 'Asia/Kolkata' },
  };
  const db = openDb(':memory:');
  // Test-only account in an in-memory database.
  db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('tester', hashPassword('test-password-123'), Date.now());
  const docker = fakeDocker();
  const app = buildApp({ config, db, store: new HostStore(), docker: asDocker(docker) });
  await app.ready();
  (app.stacks as unknown as { pollMs: number }).pollMs = 20;
  const csrf = { 'x-hc-csrf': '1' };
  const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
  await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: totp(secret) } });
  const h = { cookie, ...csrf };
  // Real reconcilers, fast, so subnets get networks and services get healthy copies.
  app.netReconciler.start(30);
  app.computeReconciler.start(30);
  const done = async () => { await app.stacks.idle(); };
  const close = async () => { app.netReconciler.stop(); app.computeReconciler.stop(); await app.close(); };
  return { app, db, docker, h, done, close };
}

test('stacks: preview → create → update in place → failed update rolls back → delete removes everything', async () => {
  const { app, db, h, done, close } = await stack();
  try {
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: h, payload });
    const get = (url: string) => app.inject({ url, headers: h }).then((r) => r.json());

    const pv = (await post('/v1/stacks/preview', { name: 'shop', template: WEB })).json();
    assert.deepEqual(pv.changes.map((c: { logicalId: string; action: string }) => `${c.logicalId}:${c.action}`), ['Vpc:Add', 'Private:Add', 'Web:Add', 'Url:Add']);

    const c = await post('/v1/stacks', { name: 'shop', template: WEB });
    assert.equal(c.statusCode, 200, c.body);
    await done();
    let s = await get('/v1/stacks/shop');
    assert.equal(s.status, 'CREATE_COMPLETE', s.statusReason);
    assert.equal(s.outputs.SubnetCidr, '10.40.1.0/24');
    const vpc = (await get('/v1/vpcs')).find((v: { name: string }) => v.name === 'shop-vpc');
    assert.ok(vpc, 'VPC made from !Sub');
    assert.equal((await get('/v1/parameters/item?name=/shop/web-dns')).value, 'shop-web.home.internal');
    const svcId = s.resources.find((r: { logicalId: string }) => r.logicalId === 'Web').physicalId;

    // Same template again: nothing to do.
    assert.match((await post('/v1/stacks', { name: 'shop', template: WEB })).json().error, /Nothing to change/);

    // Scale through a parameter: Modify in place, same service id.
    const pv2 = (await post('/v1/stacks/preview', { name: 'shop', template: WEB, parameters: { Copies: 2 } })).json();
    assert.deepEqual(pv2.changes.filter((x: { action: string }) => x.action !== 'None').map((x: { logicalId: string; action: string; changed: string[] }) => `${x.logicalId}:${x.action}:${x.changed}`), ['Web:Modify:DesiredCount']);
    await post('/v1/stacks', { name: 'shop', template: WEB, parameters: { Copies: 2 } });
    await done();
    s = await get('/v1/stacks/shop');
    assert.equal(s.status, 'UPDATE_COMPLETE', s.statusReason);
    const svc = await get(`/v1/services/${svcId}`);
    assert.equal(svc.desiredCount, 2);

    // A bad addition (an image that can't be downloaded) fails, and the stack goes back to how it was.
    const broken = WEB.replace(/Outputs:[\s\S]*$/, '') + `
  Good:
    Type: HC::EC2::Instance
    Properties: { Name: extra-ok, Image: nginx:1.27-alpine, Size: t.nano, SubnetId: !Ref Private }
  Bad:
    Type: HC::EC2::Instance
    Properties: { Name: extra-bad, Image: broken/app:1.0, Size: t.nano, SubnetId: !Ref Private }
    DependsOn: Good
`;
    await post('/v1/stacks', { name: 'shop', template: broken, parameters: { Copies: 2 } });
    await done();
    s = await get('/v1/stacks/shop');
    assert.equal(s.status, 'UPDATE_ROLLBACK_COMPLETE', `${s.status}: ${s.statusReason}`);
    assert.match(s.statusReason, /Bad: .*manifest unknown/);
    assert.deepEqual(s.resources.map((r: { logicalId: string }) => r.logicalId).sort(), ['Private', 'Url', 'Vpc', 'Web']);
    assert.equal((await get('/v1/instances')).filter((i: { name: string; state: string }) => i.name.startsWith('extra-') && i.state !== 'terminated').length, 0);
    const ev = (await get('/v1/stacks/shop/events')).map((e: { logicalId: string; status: string }) => `${e.logicalId}:${e.status}`);
    for (const e of ['Good:CREATE_COMPLETE', 'Bad:CREATE_FAILED', 'Good:DELETE_COMPLETE', 'shop:UPDATE_ROLLBACK_COMPLETE']) assert.ok(ev.includes(e), `${e} in ${ev.join(', ')}`);
    assert.equal(s.outputs.SubnetCidr, '10.40.1.0/24', 'outputs come back with the old template');

    // Delete: reverse order, the VPC last.
    await app.inject({ method: 'DELETE', url: '/v1/stacks/shop', headers: h });
    await done();
    assert.equal((await app.inject({ url: '/v1/stacks/shop', headers: h })).statusCode, 404);
    assert.equal((await get('/v1/vpcs')).some((v: { name: string }) => v.name === 'shop-vpc'), false);
    assert.equal((await app.inject({ url: `/v1/services/${svcId}`, headers: h })).statusCode, 404);
    const audit = (db.prepare("SELECT action, result FROM audit_log WHERE action LIKE '%Stack'").all() as { action: string; result: string }[]).map((r) => `${r.action}:${r.result}`);
    assert.deepEqual(audit, ['CreateStack:OK', 'UpdateStack:OK', 'UpdateStack:FAILED', 'DeleteStack:OK']);
  } finally { await close(); }
});

test('stacks: a create that fails rolls back everything it made; the hc CLI signs with an API key', async () => {
  const { app, h, done, close } = await stack();
  try {
    const tpl = `
Resources:
  Vpc: { Type: HC::EC2::VPC, Properties: { Name: lab-vpc, CidrBlock: 10.41.0.0/16 } }
  Sub: { Type: HC::EC2::Subnet, Properties: { VpcId: !Ref Vpc, Name: lab, CidrBlock: 10.41.1.0/24 } }
  Clash: { Type: HC::EC2::Subnet, Properties: { VpcId: !Ref Vpc, Name: lab2, CidrBlock: 10.41.1.0/25 }, DependsOn: Sub }
`;
    await app.inject({ method: 'POST', url: '/v1/stacks', headers: h, payload: { name: 'lab', template: tpl } });
    await done();
    const s = (await app.inject({ url: '/v1/stacks/lab', headers: h })).json();
    assert.equal(s.status, 'ROLLBACK_COMPLETE', s.statusReason);
    assert.match(s.statusReason, /Clash/);
    assert.equal(s.resources.length, 0);
    assert.equal((await app.inject({ url: '/v1/vpcs', headers: h })).json().some((v: { name: string }) => v.name === 'lab-vpc'), false);

    // Signed requests reach /v1/stacks, but not the rest of the API. (KMS is off here, so the key is made by hand.)
    const keys = app.appsvc.keys as unknown as { cache: Map<string, unknown> };
    keys.cache.set('HCAKTESTKEY', { secret: 'test-secret-not-real', scopes: ['stacks'], owner: 'tester', at: Date.now() });
    const signed = (method: string, path: string, body = '') => {
      const headers: Record<string, string> = { host: 'localhost:80', ...(body ? { 'content-type': 'application/json' } : {}) };
      return { ...headers, ...signFor('hc', { method, path, headers, body, creds: { accessKeyId: 'HCAKTESTKEY', secretAccessKey: 'test-secret-not-real', region: 'home-1' } }) };
    };
    const list = await app.inject({ url: '/v1/stacks', headers: signed('GET', '/v1/stacks') });
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json()[0].name, 'lab');
    const body = JSON.stringify({ template: tpl });
    const v = await app.inject({ method: 'POST', url: '/v1/stacks/validate', headers: signed('POST', '/v1/stacks/validate', body), payload: body });
    assert.equal(v.statusCode, 200, v.body);
    assert.equal(v.json().ok, true);
    const tampered = await app.inject({ method: 'POST', url: '/v1/stacks/validate', headers: signed('POST', '/v1/stacks/validate', body), payload: body.replace('lab-vpc', 'evil') });
    assert.equal(tampered.statusCode, 401);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/vpcs', headers: signed('POST', '/v1/vpcs', '{}'), payload: '{}' })).statusCode, 403);
    assert.equal((await app.inject({ url: '/v1/host', headers: signed('GET', '/v1/host') })).statusCode, 403);
  } finally { await close(); }
});

test('stacks: deleting a stack with a database and its volume works in one go (found live 2026-12-16)', async () => {
  const { app, h, done, close } = await stack();
  try {
    const template = `
Resources:
  Vpc: { Type: HC::EC2::VPC, Properties: { Name: data-vpc, CidrBlock: 10.61.0.0/16 } }
  Net: { Type: HC::EC2::Subnet, Properties: { VpcId: !Ref Vpc, Name: data, CidrBlock: 10.61.3.0/24, Type: data } }
  Disk: { Type: HC::EBS::Volume, Properties: { Name: cache-data, SizeGiB: 1 } }
  Cache:
    Type: HC::EC2::Instance
    Properties: { Name: data-cache, Image: redis:7.4-alpine, Size: t.micro, SubnetId: !Ref Net, Port: 6379, Volumes: [{ VolumeId: !Ref Disk, Path: /data }] }
`;
    const c = await app.inject({ method: 'POST', url: '/v1/stacks', headers: h, payload: { name: 'data', template } });
    assert.equal(c.statusCode, 200, c.body);
    await done();
    const s = (await app.inject({ url: '/v1/stacks/data', headers: h })).json();
    assert.equal(s.status, 'CREATE_COMPLETE', s.statusReason);
    assert.equal((await app.inject({ url: '/v1/volumes', headers: h })).json()[0].state, 'in-use');
    await app.inject({ method: 'DELETE', url: '/v1/stacks/data', headers: h });
    await done();
    const gone = await app.inject({ url: '/v1/stacks/data', headers: h });
    assert.equal(gone.statusCode, 404, gone.json().statusReason);
    assert.deepEqual((await app.inject({ url: '/v1/volumes', headers: h })).json(), []);
  } finally { await close(); }
});

test('security review 2026-12-12 (L7): a template nested very deep is refused before the recursive checks', () => {
  const deep = `Resources:\n  A:\n    Type: HC::SSM::Parameter\n    Properties:\n      Value: ${'['.repeat(60)}1${']'.repeat(60)}\n`;
  assert.throws(() => parseTemplate(deep), /nested more than 40 levels/);
});

test('interview template: validates, previews in dependency order (VPC → subnets → groups → secret → db → api → web → alarms)', async () => {
  const { readFileSync } = await import('node:fs');
  const { app, h, close } = await stack();
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: h, payload });
  try {
    const template = readFileSync(new URL('../../../templates/interview-demo.yaml', import.meta.url), 'utf8');
    const v = await post('/v1/stacks/validate', { template });
    assert.equal(v.statusCode, 200, v.body);
    const pv = await post('/v1/stacks/preview', { name: 'shop', template });
    assert.equal(pv.statusCode, 200, pv.body);
    const order = (pv.json().changes as { logicalId: string }[]).map((c) => c.logicalId);
    const before = (a: string, b: string) => assert.ok(order.indexOf(a) < order.indexOf(b), `${a} before ${b}: ${order.join(' → ')}`);
    before('Vpc', 'DataSubnet'); before('DataSubnet', 'DbFromApi'); before('DbPassword', 'Db'); before('DbData', 'Db');
    before('Db', 'Api'); before('Api', 'Web'); before('Web', 'WebDown'); before('Alerts', 'DbDown');
    assert.equal(order.length, 14);
  } finally { await close(); }
});
