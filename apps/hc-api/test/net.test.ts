process.env.LOG_LEVEL = 'silent';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { HostStore } from '../src/hoststore.ts';
import { hashPassword, totp } from '../src/auth/crypto.ts';
import { NetStore } from '../src/net/store.ts';
import { renderRuleset } from '../src/net/rules.ts';
import type { Config } from '../src/config.ts';
import type { Docker } from '../src/docker.ts';

const TOKEN = 'b'.repeat(40);
const config: Config = {
  port: 0, host: '127.0.0.1', dataDir: ':memory:', agentToken: TOKEN, dockerUrl: 'http://x', consoleHealthUrl: null,
  sessionIdleMin: 30, cookieSecure: false, defaultWorkloadRamGiB: 2.5, reservedCidrs: ['192.168.1.0/24'], lbDir: null, lbApiUrl: null, lbContainer: null, garage: null, s3PublicEndpoint: 'http://127.0.0.1:3900', vmUrl: null, vlUrl: null, ntfyUrl: null, kmsUrl: null, sqsUrl: null, vpceToken: null, updater: null, aws: { enabled: false, region: 'ap-south-1', accountId: null, templateDir: 'aws/cfn', stopAt: '23:00', timeZone: 'Asia/Kolkata' },
};

// In-memory stand-in for Docker networks, so the reconciler can run in tests.
function fakeDocker() {
  const nets = new Map<string, { id: string; name: string; labels: Record<string, string>; subnet: string; gateway: string; internal: boolean; bridge: string; gatewayMode: string }>();
  let n = 0;
  const d = {
    nets,
    ping: async () => 1, version: async () => '29', containers: async () => [],
    networks: async () => [...nets.values()],
    networkContainers: async () => 0,
    createNetwork: async (s: { name: string; subnet: string; gateway: string; bridge: string; labels: Record<string, string> }) => {
      const id = `net${++n}`;
      nets.set(id, { id, name: s.name, labels: s.labels, subnet: s.subnet, gateway: s.gateway, internal: false, bridge: s.bridge, gatewayMode: 'nat-unprotected' });
      return id;
    },
    removeNetwork: async (id: string) => { nets.delete(id); },
  };
  return d;
}

async function signedIn() {
  const db = openDb(':memory:');
  db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('tester', hashPassword('test-password-123'), Date.now());
  const docker = fakeDocker();
  const app = buildApp({ config, db, store: new HostStore(), docker: docker as unknown as Docker });
  await app.ready();
  const csrf = { 'x-hc-csrf': '1' };
  const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
  await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: totp(secret) } });
  const h = { cookie, ...csrf };
  return { app, db, docker, h };
}

test('VPC: create, plain-word overlap and alignment errors, audit', async () => {
  const { app, db, h } = await signedIn();
  const ok = await app.inject({ method: 'POST', url: '/v1/vpcs', headers: h, payload: { name: 'home-vpc', cidr: '10.10.0.0/16' } });
  assert.equal(ok.statusCode, 200);
  assert.match(ok.json().id, /^vpc-[0-9a-f]{8}$/);

  const dup = await app.inject({ method: 'POST', url: '/v1/vpcs', headers: h, payload: { name: 'second', cidr: '10.10.0.0/16' } });
  assert.equal(dup.statusCode, 400);
  assert.match(dup.json().error, /Overlaps home-vpc/);

  const mis = await app.inject({ method: 'POST', url: '/v1/vpcs', headers: h, payload: { name: 'third', cidr: '10.30.4.0/16' } });
  assert.match(mis.json().error, /Did you mean 10\.30\.0\.0\/16/);

  const wifi = await app.inject({ method: 'POST', url: '/v1/vpcs', headers: h, payload: { name: 'wifi', cidr: '192.168.1.0/24' } });
  assert.match(wifi.json().error, /home Wi-Fi/);

  const actions = (db.prepare("SELECT action || ':' || result AS a FROM audit_log WHERE action = 'CreateVpc'").all() as { a: string }[]).map((r) => r.a);
  assert.deepEqual(actions, ['CreateVpc:OK', 'CreateVpc:FAILED', 'CreateVpc:FAILED', 'CreateVpc:FAILED']);
});

test('Subnets: created, reconciled into Docker networks, next-free suggestion, sibling overlap', async () => {
  const { app, docker, h } = await signedIn();
  const vpc = (await app.inject({ method: 'POST', url: '/v1/vpcs', headers: h, payload: { name: 'home-vpc', cidr: '10.10.0.0/16' } })).json();
  const mk = (name: string, cidr: string, type: string) => app.inject({ method: 'POST', url: '/v1/subnets', headers: h, payload: { vpcId: vpc.id, name, cidr, type } });
  assert.equal((await mk('public', '10.10.1.0/24', 'public')).statusCode, 200);
  assert.equal((await mk('data', '10.10.3.0/24', 'data')).statusCode, 200);
  const clash = await mk('again', '10.10.1.128/25', 'private');
  assert.equal(clash.statusCode, 400);
  assert.match(clash.json().error, /Overlaps subnet public/);
  const outside = await mk('outside', '10.11.0.0/24', 'private');
  assert.match(outside.json().error, /Must be inside home-vpc/);

  const next = (await app.inject({ url: `/v1/vpcs/${vpc.id}/next-subnet`, headers: h })).json();
  assert.equal(next.cidr, '10.10.0.0/24');

  await app.netReconciler.reconcile();
  const detail = (await app.inject({ url: `/v1/vpcs/${vpc.id}`, headers: h })).json();
  assert.ok(detail.subnets.every((s: { state: string }) => s.state === 'available'));
  assert.equal(docker.nets.size, 2);
  const pub = detail.subnets.find((s: { name: string }) => s.name === 'public');
  assert.equal(pub.gateway, '10.10.1.1');
  assert.equal(pub.usable, 253);
  assert.match(pub.bridge, /^hc-[0-9a-f]{8}$/);

  // Drift: someone deletes the network by hand -> repaired on the next run.
  docker.nets.clear();
  await app.netReconciler.reconcile();
  assert.equal(docker.nets.size, 2);

  // Delete: marked deleting, network removed, row gone.
  await app.inject({ method: 'DELETE', url: `/v1/subnets/${pub.id}`, headers: h });
  await app.netReconciler.reconcile();
  assert.equal(docker.nets.size, 1);
  assert.equal((await app.inject({ url: `/v1/vpcs/${vpc.id}`, headers: h })).json().subnets.length, 1);
});

test('Security groups: rule validation and sources', async () => {
  const { app, h } = await signedIn();
  const vpc = (await app.inject({ method: 'POST', url: '/v1/vpcs', headers: h, payload: { name: 'home-vpc', cidr: '10.10.0.0/16' } })).json();
  const sg = (await app.inject({ method: 'POST', url: '/v1/security-groups', headers: h, payload: { vpcId: vpc.id, name: 'db-sg', description: 'database' } })).json();
  const bad = await app.inject({ method: 'POST', url: `/v1/security-groups/${sg.id}/rules`, headers: h, payload: { protocol: 'tcp', portFrom: 70000, source: '10.10.2.0/24' } });
  assert.equal(bad.statusCode, 400);
  const good = await app.inject({ method: 'POST', url: `/v1/security-groups/${sg.id}/rules`, headers: h, payload: { protocol: 'tcp', portFrom: 5432, source: '10.10.2.0/24' } });
  assert.equal(good.statusCode, 200);
  assert.equal(good.json().rules[0].portTo, 5432);
  const host = await app.inject({ method: 'POST', url: `/v1/security-groups/${sg.id}/rules`, headers: h, payload: { protocol: 'all', source: '10.10.9.9' } });
  assert.equal(host.json().rules[1].source, '10.10.9.9/32');
  // Security review 2026-12-12 (M1): a line break in a description would start a new iptables-restore command.
  const inject = await app.inject({ method: 'POST', url: `/v1/security-groups/${sg.id}/rules`, headers: h, payload: { protocol: 'all', source: 'vpc', description: 'x\nCOMMIT\n*filter\n-I INPUT 1 -j ACCEPT' } });
  assert.equal(inject.statusCode, 400);
  assert.match(inject.body, /one line/);
});

test('netd endpoints need the agent token; the Console cannot use them with a session', async () => {
  const { app, h } = await signedIn();
  assert.equal((await app.inject({ url: '/v1/netd/ruleset', headers: { cookie: h.cookie } })).statusCode, 401);
  const r = await app.inject({ url: '/v1/netd/ruleset', headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(r.statusCode, 200);
  assert.match(r.json().filter, /^\*filter/);
});

test('renderRuleset: data egress block, same-VPC routing, security group chain, no masquerade inside VPC', () => {
  const db = openDb(':memory:');
  const s = new NetStore(db);
  const vpc = s.createVpc('home-vpc', '10.10.0.0/16');
  const other = s.createVpc('lab-vpc', '10.30.0.0/16');
  const pub = s.createSubnet(vpc.id, 'public', '10.10.1.0/24', 'public');
  const priv = s.createSubnet(vpc.id, 'private', '10.10.2.0/24', 'private');
  const data = s.createSubnet(vpc.id, 'data', '10.10.3.0/24', 'data');
  const lab = s.createSubnet(other.id, 'lab', '10.30.1.0/24', 'private');
  for (const x of [pub, priv, data, lab]) s.setSubnetState(x.id, 'available');
  const sg = s.createSg(vpc.id, 'db-sg', '');
  s.addRule(sg.id, { protocol: 'tcp', portFrom: 5432, source: '10.10.2.0/24' });
  s.attach(sg.id, data.id);

  const rs = renderRuleset({ vpcs: s.vpcRows(), subnets: s.subnetRows(), rules: s.ruleRows(), attachments: s.attachments() });
  const br = (id: string) => `hc-${id.split('-')[1]}`;
  assert.match(rs.filter, new RegExp(`-A HC-VPC -i ${br(data.id)} ! -d 10\\.10\\.0\\.0/16 .* -j DROP`));
  assert.match(rs.filter, new RegExp(`-A HC-VPC -i ${br(priv.id)} -o ${br(data.id)} .* -j ACCEPT`));
  // guard: anything else opening a connection into a subnet is dropped, and it comes after the same-VPC accepts
  const guard = rs.filter.indexOf(`-A HC-VPC -o ${br(data.id)} ! -i ${br(data.id)} -m comment --comment "subnet data: only its own VPC may connect in" -j DROP`);
  assert.ok(guard > rs.filter.indexOf(`-A HC-VPC -i ${br(priv.id)} -o ${br(data.id)}`), 'guard after same-VPC accept');
  assert.ok(guard < rs.filter.indexOf('-A HC-VPC -j RETURN'), 'guard before RETURN');
  assert.doesNotMatch(rs.filter, new RegExp(`-i ${br(lab.id)} -o ${br(pub.id)}`), 'different VPCs stay isolated');
  const chain = `HC-SG-${data.id.split('-')[1]}`;
  assert.ok(rs.chains.includes(chain));
  assert.match(rs.filter, new RegExp(`-A ${chain} -s 10\\.10\\.2\\.0/24 -p tcp --dport 5432 .* -j ACCEPT`));
  assert.match(rs.filter, new RegExp(`-A ${chain} .* -j DROP`));
  // The SG check comes before same-VPC accept rules (otherwise it would be bypassed).
  assert.ok(rs.filter.indexOf(`-j ${chain}`) < rs.filter.indexOf(`-i ${br(priv.id)} -o ${br(data.id)}`));
  assert.match(rs.nat, /-A HC-NAT -s 10\.10\.0\.0\/16 -d 10\.10\.0\.0\/16 .* -j ACCEPT/);
  // Stable output -> stable hash (hc-netd only re-applies on change).
  assert.equal(renderRuleset({ vpcs: s.vpcRows(), subnets: s.subnetRows(), rules: s.ruleRows(), attachments: s.attachments() }).hash, rs.hash);
});

test('hc-netd hears about a change at once: the request waits, then answers with the new rules', async () => {
  const { app, h } = await signedIn();
  const agent = { authorization: `Bearer ${TOKEN}` };
  const ask = async (q = '') => { const t = Date.now(); const r = await app.inject({ url: `/v1/netd/ruleset${q}`, headers: agent }); return { code: r.statusCode, hash: r.statusCode === 200 ? r.json().hash as string : null, ms: Date.now() - t }; };
  const post = async (url: string, payload: object) => (await app.inject({ method: 'POST', url, headers: h, payload })).json();
  const fw = async () => (await app.inject({ url: '/v1/network/firewall', headers: h })).json();

  const first = await ask();
  assert.equal(first.code, 200, 'no `have`: answered at once (also what an older hc-netd sends)');
  assert.equal((await ask('?have=abc123&wait=5')).hash, first.hash, 'runs something else: answered at once');
  const quiet = await ask(`?have=${first.hash}&wait=1`);
  assert.ok(quiet.code === 204 && quiet.ms >= 950, 'nothing changed: 204 after the wait');
  assert.equal((await fw()).inSync, true, 'asking with the current hash counts as a sign of life');

  const vpc = await post('/v1/vpcs', { name: 'v1', cidr: '10.10.0.0/16' });
  const subnet = await post('/v1/subnets', { vpcId: vpc.id, name: 'data', cidr: '10.10.2.0/24', type: 'data' });
  for (let i = 0; i < 50 && (await app.inject({ url: `/v1/vpcs/${vpc.id}`, headers: h })).json().subnets[0].state !== 'available'; i++) await new Promise((r) => setTimeout(r, 20));
  const sg = await post('/v1/security-groups', { vpcId: vpc.id, name: 'db-sg' });
  let have = (await ask()).hash!;
  const changes: [string, () => Promise<unknown>][] = [
    ['attach', () => post(`/v1/security-groups/${sg.id}/attach`, { subnetId: subnet.id })],
    ['add rule', () => post(`/v1/security-groups/${sg.id}/rules`, { protocol: 'tcp', portFrom: 5432, source: '10.10.0.0/24' })],
    ['remove rule', async () => { const g = (await app.inject({ url: '/v1/security-groups', headers: h })).json()[0]; return app.inject({ method: 'DELETE', url: `/v1/security-groups/${sg.id}/rules/${g.rules[0].id}`, headers: h }); }],
    ['detach', () => post(`/v1/security-groups/${sg.id}/detach`, { subnetId: subnet.id })],
    ['delete subnet', () => app.inject({ method: 'DELETE', url: `/v1/subnets/${subnet.id}`, headers: h })],
  ];
  for (const [what, change] of changes) {
    const waiting = ask(`?have=${have}&wait=10`);
    await new Promise((r) => setTimeout(r, 60));
    const t = Date.now();
    await change();
    const r = await waiting;
    assert.ok(r.code === 200 && r.hash !== have, `${what}: new rules sent`);
    assert.ok(Date.now() - t < 1500, `${what}: within a moment, not after the wait`);
    have = r.hash!;
  }

  // A change that doesn't touch the firewall (an unattached group) keeps it waiting; a restart doesn't wait for it.
  const idle = ask(`?have=${have}&wait=20`);
  await post('/v1/security-groups', { vpcId: vpc.id, name: 'other-sg' });
  const t = Date.now();
  await new Promise((r) => setTimeout(r, 150));
  await app.close();
  assert.equal((await idle).code, 204);
  assert.ok(Date.now() - t < 3000, 'shutdown is not held up by the open request');
});

test('renderRuleset: a rule comment is never empty and never over 250 bytes (security review 2026-12-27, L11)', () => {
  const db = openDb(':memory:');
  const s = new NetStore(db);
  const vpc = s.createVpc('home-vpc', '10.10.0.0/16');
  const sub = s.createSubnet(vpc.id, 'data', '10.10.3.0/24', 'data');
  s.setSubnetState(sub.id, 'available');
  const sg = s.createSg(vpc.id, 'db-sg', '');
  s.addRule(sg.id, { protocol: 'tcp', portFrom: 5432, source: '10.10.2.0/24', description: '"" \\' }); // nothing left after cleaning
  s.addRule(sg.id, { protocol: 'tcp', portFrom: 6379, source: '10.10.2.0/24', description: 'डेटाबेस '.repeat(40) });
  s.attach(sg.id, sub.id);
  const rs = renderRuleset({ vpcs: s.vpcRows(), subnets: s.subnetRows(), rules: s.ruleRows(), attachments: s.attachments() });
  const comments = [...rs.filter.matchAll(/--comment "([^"]*)"/g)].map((m) => m[1]!);
  assert.ok(comments.length >= 2);
  for (const c of comments) assert.ok(c.length > 0 && Buffer.byteLength(c) <= 250, `${Buffer.byteLength(c)} bytes: ${c.slice(0, 30)}`);
  assert.ok(comments.includes('rule'));
});
