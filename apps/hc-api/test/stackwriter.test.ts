// The Assistant's template builder: whatever form the model fills in, the result passes the Stacks page's own check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESOURCE_TYPE_LIST } from '@homecloud/shared';
import { checkTemplate } from '../src/stacks/template.ts';
import { ROLES, buildTemplate, fixTypos, freeVpcCidr, readForm, templateAnswer, templateRequests, type StackForm } from '../src/assistant/stackwriter.ts';

const chat = (...users: string[]) => users.flatMap((content, i) => (i < users.length - 1 ? [{ role: 'user', content }, { role: 'assistant', content: 'ok' }] : [{ role: 'user', content }]));
const FIRST = 'can you build a template stack for HC launching a instnace for running a simple light website db to store data.';
const form = (f: Partial<StackForm>): StackForm => ({ name: 'shop', apps: [], buckets: [], queues: [], parameters: [], secrets: [], featureFlags: [], alerts: false, ...f });
const app = (role: StackForm['apps'][number]['role'], o: Partial<StackForm['apps'][number]> = {}) => ({ name: '', role, image: '', port: 0, copies: 1, size: 'auto' as const, ...o });

test('template requests: the owner\'s real conversation stays one request; questions about stacks go to the docs', () => {
  assert.deepEqual(templateRequests(chat(FIRST)), [FIRST]);
  assert.deepEqual(templateRequests(chat(FIRST, 'yes')), [FIRST, 'yes']);
  assert.equal(templateRequests(chat(FIRST, 'yes', 'I wanted stack for homecloud not for AWS'))![0], FIRST);
  const errors = 'Fix these first\nResource Web (HC::EC2::Instance): Name is required.';
  assert.deepEqual(templateRequests(chat(FIRST, 'yes', 'I wanted stack for homecloud not for AWS', 'yes, please give me code', errors))!.at(0), FIRST);
  assert.ok(!templateRequests(chat(FIRST, errors))!.includes(errors), 'old errors are not something to run');
  assert.deepEqual(templateRequests(chat(FIRST, 'make it 3 copies')), [FIRST, 'make it 3 copies']);
  assert.deepEqual(templateRequests(chat('Build a stack for a blog website', 'Create another template for a redis cache')), ['Create another template for a redis cache'], 'a new complete request starts over');
  for (const q of ['How do stacks work?', 'What is a template?', 'List all buckets', 'hi', 'yes', 'add a user', 'How do I fix a template error?', 'Build a CloudFormation template for real AWS']) assert.equal(templateRequests(chat(q)), null, q);
  assert.equal(templateRequests(chat(FIRST, 'thanks', 'yes')), null, 'another subject in between ends it');
});

test('typos: the owner\'s real "demo HC stck templeate" and friends reach the builder; ordinary words don\'t', () => {
  for (const q of ['can you give me a demo HC stck templeate', 'give me a satck tempalte', 'creat a yml templet', 'wriet a stak for a webiste wit databse', 'gimme a template pls, give stack', 'I need homeclud stack', 'can you write the HC code to launch a website and a mysql database', 'cloudfarmation for ec2 and rds in homecloud pls', 'demo stack']) assert.ok(templateRequests(chat(q)), q);
  for (const q of ['send a slack message', 'give me the stock price', 'I need to start my instance', 'show me the temple', 'create a bucket', 'what is a stck', 'my stack failed to create the database', 'the demo stack is stuck', 'give me the code for python hello world']) assert.equal(templateRequests(chat(q)), null, q);
  assert.equal(fixTypos('run ghcr.io/me/stck:1.2 with DB_HOST and WebSubnet'), 'run ghcr.io/me/stck:1.2 with DB_HOST and WebSubnet', 'names are left alone');
  // Right after a template, naming a part is enough; after anything else it isn't.
  const after = (answer: string, q: string) => templateRequests([{ role: 'user', content: 'demo stack' }, { role: 'assistant', content: answer }, { role: 'user', content: q }]);
  assert.deepEqual(after('```yaml\n    Type: HC::EC2::VPC', 'ad a databse and a bucket for photos'), ['demo stack', 'ad a databse and a bucket for photos']);
  for (const q of ['thanks', 'how do I open the website?', 'the website is not working']) assert.equal(after('Type: HC::EC2::VPC', q), null, q);
  // A demo starts over, even right after another template, and shows something that runs.
  assert.deepEqual(templateRequests(chat(FIRST, 'can you give me a demo HC stck templeate'))!.length, 1);
  const demo = readForm(JSON.stringify(form({ apps: [app('postgres'), app('website')] })), ['can you give me a demo HC stck templeate']);
  assert.deepEqual([demo.name, demo.apps.map((a) => `${a.role} x${a.copies}`)], ['demo', ['demo-app x2']]);
});

test('the form: nothing that was not asked for, no invented images or ports; unusable JSON still works', () => {
  const f = readForm(JSON.stringify(form({ apps: [app('website', { image: 'mysite:9.9', port: 8443 }), app('postgres'), app('redis')], buckets: ['x'], queues: ['y'], secrets: ['z'], alerts: true })), ['a stack for a website with a database']);
  assert.deepEqual(f.apps.map((a) => a.role), ['website', 'postgres']);
  assert.deepEqual([f.apps[0]!.image, f.apps[0]!.port, f.buckets, f.queues, f.secrets, f.alerts], ['', 0, [], [], [], false]);
  const own = readForm(JSON.stringify(form({ apps: [app('website', { image: 'ghcr.io/me/shop:1.4.2', port: 3000 })] })), ['run ghcr.io/me/shop:1.4.2 on port 3000']);
  assert.deepEqual([own.apps[0]!.image, own.apps[0]!.port], ['ghcr.io/me/shop:1.4.2', 3000]);
  assert.ok(readForm(JSON.stringify(form({ apps: [app('website')] })), ['website and db']).apps.some((a) => a.role === 'postgres'), 'a database that was asked for is never lost');
  assert.ok(!readForm(JSON.stringify(form({ apps: [app('website')] })), ['website and db', 'remove the database']).apps.some((a) => a.role === 'postgres'));
  // What the real model answered on 2026-12-16, and what was meant.
  const roles = (apps: StackForm['apps'], ...said: string[]) => readForm(JSON.stringify(form({ apps })), said).apps.map((a) => a.role);
  assert.deepEqual(roles([app('api'), app('postgres')], FIRST), ['website', 'postgres'], 'a website must be reachable, not a private API');
  assert.deepEqual(roles([app('website'), app('postgres')], 'a website with a database', 'remove the database'), ['website']);
  assert.deepEqual(roles([app('website'), app('postgres')], 'a website, no database'), ['website']);
  assert.deepEqual(roles([app('website')], 'a website with a database', 'remove the database', 'add the database again'), ['website', 'postgres']);
  assert.deepEqual(roles([app('api')], 'creat me yaml templete stack for nodejs app wit databse'), ['website', 'postgres']);
  assert.deepEqual(roles([app('api'), app('redis'), app('worker'), app('toolbox')], 'an api, a redis cache, a worker and a jobs queue'), ['api', 'redis', 'worker']);
  const only = readForm(JSON.stringify(form({ name: 'backup-bucket', apps: [app('toolbox')], buckets: ['backups'] })), ['give me a stack with just an S3 bucket for backups']);
  assert.deepEqual([only.apps, only.buckets], [[], ['backups']]);
  assert.equal(readForm(JSON.stringify(form({ name: 'template-stack', apps: [app('website')] })), [FIRST]).name, 'my-website');
  assert.equal(readForm(JSON.stringify(form({ name: 'web-api-postgres-stack' })), ['web, api and postgres']).name, 'web-api-postgres');
  const copies = (...said: string[]) => readForm(JSON.stringify(form({ apps: [app('website'), app('postgres')] })), said).apps.map((a) => a.copies);
  assert.deepEqual(copies('a website with a database', 'make it 3 copies'), [3, 1]);
  assert.deepEqual(copies('a website with a database and three copies', 'use two copies instead'), [2, 1]);
  assert.deepEqual(copies('a website with a database on port 80'), [1, 1]);
  for (const junk of ['', 'not json', '[]', 'null', '{"apps":"x"}', '{"apps":[{"role":"spaceship"}]}']) assert.ok(checkTemplate(buildTemplate(readForm(junk, ['a stack'])).yaml).ok, junk);
});

test('every combination of apps, copies, sizes and extras gives a valid template', () => {
  let n = 0;
  const extras = [{}, { buckets: ['Photos!', 'a'], queues: ['jobs'], parameters: [{ name: '/app/Log Level', value: 'x: "y" #z' }], secrets: ['api key', 'db-password'], featureFlags: ['New Checkout'], alerts: true }];
  for (const a of ROLES) for (const b of [null, ...ROLES]) for (const copies of [1, 99]) for (const size of ['auto', 'g.small'] as const) for (const x of extras) {
    const apps = [app(a, { name: 'Web', copies, size }), ...(b ? [app(b, { name: 'Web', copies: 2 })] : []), ...(b && a !== b ? [app('postgres', { name: 'shop-db' })] : [])];
    const built = buildTemplate(form({ name: 'My Shop 2', apps, ...x }));
    const c = checkTemplate(built.yaml);
    assert.ok(c.ok, `${a}+${b} x${copies} ${size}: ${c.errors.join(' ')}\n${built.yaml}`);
    for (const r of Object.values(c.template!.Resources)) if (/Instance|Service|VPC/.test(r.Type)) assert.match((r.Properties!.Name as { 'Fn::Sub': string })['Fn::Sub'].replace('${HC::StackName}', 'eighteen-long-name'), /^[a-z][a-z0-9-]{1,30}$/, "fits HomeCloud's name rule");
    n++;
  }
  assert.ok(n > 800);
});

test('website + database: least privilege, private address across subnets, generated password, data on a volume', () => {
  const b = buildTemplate(form({ apps: [app('website', { name: 'web' }), app('postgres', { name: 'db' })] }), { cidr: '10.77.0.0/16', said: FIRST });
  const t = checkTemplate(b.yaml).template!;
  const r = t.Resources as Record<string, { Type: string; Properties: Record<string, unknown> }>;
  assert.equal(r.Web!.Type, 'HC::ECS::Service');
  assert.deepEqual((r.Web!.Properties.Environment as Record<string, unknown>).DB_HOST, { 'Fn::GetAtt': ['Db', 'PrivateIp'] });
  assert.deepEqual(r.DataAccess!.Properties.Ingress, [{ Protocol: 'tcp', Port: 5432, Source: '10.77.1.0/24' }]);
  assert.deepEqual(r.Db!.Properties.SubnetId, { Ref: 'DataSubnet' });
  assert.ok(!/AWS::/.test(b.yaml));
  const text = templateAnswer(b, 100 * 1024 ** 2);
  assert.match(text, /```yaml\n[\s\S]+\n```/);
  assert.match(text, /only 100 MB of your workload limit is free/);
  assert.match(text, /\*\*service\*\*, not an instance/);
  // Three tiers: the database accepts only the API's subnet; an API with several copies is reached by name.
  const three = buildTemplate(form({ apps: [app('website'), app('api'), app('postgres')] })).yaml;
  assert.match(three, /API_URL: !Sub "http:\/\/\$\{Api\.PrivateIp\}:80"/);
  assert.match(three, /Port: 5432, Source: 10\.50\.2\.0\/24/);
  assert.doesNotMatch(three, /Port: 5432, Source: 10\.50\.1\.0\/24/);
  assert.match(buildTemplate(form({ apps: [app('website'), app('api', { copies: 3 }), app('postgres')] })).yaml, /API_URL: !Sub "http:\/\/\$\{Api\.DnsName\}:80"/);
});

test('a stack name that exists is never suggested: deploying under it would change that stack', () => {
  const f = form({ name: 'demo', apps: [app('demo-app')] });
  const b = buildTemplate(f, { taken: ['demo', 'demo-2'] });
  assert.equal(b.name, 'demo-3');
  assert.match(templateAnswer(b, null), /already have a stack called `demo`/);
  assert.equal(buildTemplate(f, { taken: ['shop'] }).name, 'demo');
  assert.equal(buildTemplate(form({ name: 'bucket-management' })).name, 'bucket');
});

test('a VPC range that nothing uses yet', () => {
  assert.equal(freeVpcCidr([]), '10.50.0.0/16');
  assert.equal(freeVpcCidr([{ name: 'a', cidr: '10.50.0.0/16' }, { name: 'b', cidr: '10.51.4.0/24' }]), '10.52.0.0/16');
});

test('the template guide names every type, property and attribute, and its examples are right', () => {
  const md = readFileSync(join(import.meta.dirname, '../../../docs/guide/templates.md'), 'utf8');
  for (const t of RESOURCE_TYPE_LIST) for (const w of [t.type, ...t.required, ...t.optional, ...t.attrs]) assert.ok(new RegExp(`\\b${w}\\b`).test(md), `${t.type}: ${w} is missing from docs/guide/templates.md`);
  const whole = [...md.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((y) => /^Resources:/m.test(y));
  assert.ok(whole.length >= 1);
  for (const y of whole) assert.deepEqual(checkTemplate(y).errors, []);
});
