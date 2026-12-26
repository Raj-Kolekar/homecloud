process.env.LOG_LEVEL = 'silent';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { HostStore } from '../src/hoststore.ts';
import { hashPassword, totp } from '../src/auth/crypto.ts';
import { GUARD } from '../src/compute/reconciler.ts';
import { renderLb } from '../src/compute/lb.ts';
import { checkImageRef, checkQuota, ENDPOINT_HOSTS, SIZES } from '@homecloud/shared';
import type { Config } from '../src/config.ts';
import { asDocker, fakeDocker } from './fake-docker.ts';

GUARD.drainMs = 0; // tests step the reconciler by hand

async function stack(opts: { ramGiB?: number; lb?: boolean; vpceToken?: string } = {}) {
  const lbDir = opts.lb ? mkdtempSync(join(tmpdir(), 'hc-lb-test-')) : null;
  const config: Config = {
    port: 0, host: '127.0.0.1', dataDir: ':memory:', agentToken: 'c'.repeat(40), dockerUrl: 'http://x', consoleHealthUrl: null,
    sessionIdleMin: 30, cookieSecure: false, defaultWorkloadRamGiB: opts.ramGiB ?? 2.5, reservedCidrs: ['192.168.1.0/24'],
    lbDir, lbApiUrl: null, lbContainer: opts.lb ? 'hc-lb' : null, garage: null, s3PublicEndpoint: 'http://127.0.0.1:3900', vmUrl: null, vlUrl: null, ntfyUrl: null, kmsUrl: null, sqsUrl: null, vpceToken: opts.vpceToken ?? null, updater: null, aws: { enabled: false, region: 'ap-south-1', accountId: null, templateDir: 'aws/cfn', stopAt: '23:00', timeZone: 'Asia/Kolkata' },
  };
  const db = openDb(':memory:');
  db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('tester', hashPassword('test-password-123'), Date.now());
  const docker = fakeDocker();
  const app = buildApp({ config, db, store: new HostStore(), docker: asDocker(docker) });
  await app.ready();
  const csrf = { 'x-hc-csrf': '1' };
  const login = await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
  await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: totp(secret) } });
  const h = { cookie, ...csrf };
  const post = (url: string, payload?: object) => app.inject({ method: 'POST', url, headers: h, payload: payload ?? {} });
  const get = (url: string) => app.inject({ url, headers: h }).then((r) => r.json());
  const vpc = (await post('/v1/vpcs', { name: 'home-vpc', cidr: '10.10.0.0/16' })).json();
  const pub = (await post('/v1/subnets', { vpcId: vpc.id, name: 'public', cidr: '10.10.1.0/24', type: 'public' })).json();
  const priv = (await post('/v1/subnets', { vpcId: vpc.id, name: 'private', cidr: '10.10.2.0/24', type: 'private' })).json();
  await app.netReconciler.reconcile();
  const tick = () => app.computeReconciler.reconcile();
  return { app, db, docker, h, post, get, pub, priv, tick, lbDir };
}

test('shared: quota and image reference checks speak plain words', () => {
  const limit = { memBytes: 512 * 1024 * 1024, cpus: 2 };
  assert.equal(checkQuota({ memBytes: SIZES['t.micro'].memBytes, cpus: 0.5 }, { memBytes: 384 * 1024 * 1024, cpus: 0.5 }, limit).error,
    'Not enough memory: this needs 256 MB, but only 128 MB of your 512 MB workload limit is free. Stop or remove something, pick a smaller size, or raise the workload limit on the Hardware page.');
  assert.match(checkQuota({ memBytes: 1, cpus: 2 }, { memBytes: 0, cpus: 1 }, limit).error!, /Not enough CPU: this needs 2 CPU, but only 1 CPU/);
  assert.equal(checkImageRef('nginx:latest').ok, false);
  assert.match(checkImageRef('myapp').error!, /exact tag/);
  assert.equal(checkImageRef('ghcr.io/me/app:1.2.3').ok, true);
  assert.equal(checkImageRef('traefik/whoami:v1.10.3').ok, true);
});

test('instances: launch, self-heal after kill and removal, crash-loop guard, audit', async () => {
  const { app, h, docker, db, post, get, priv, tick } = await stack();
  const r = await post('/v1/instances', { name: 'web-1', image: 'nginx:1.27-alpine', size: 't.micro', subnetId: priv.id });
  assert.equal(r.statusCode, 200);
  const id = r.json().id;
  await tick(); await tick();
  let i = await get(`/v1/instances/${id}`);
  assert.equal(i.state, 'running');
  assert.match(i.ip, /^10\.10\.2\./);
  const c = docker.byKind('instance')[0]!;
  assert.equal(c.spec.memBytes, SIZES['t.micro'].memBytes);
  assert.deepEqual(c.spec.aliases, ['web-1', 'web-1.home.internal']);

  docker.kill((x) => x.labels['hc.id'] === id); // like `docker kill`
  await tick(); await tick();
  i = await get(`/v1/instances/${id}`);
  assert.equal(i.state, 'running');
  assert.equal(i.restarts, 1);

  docker.containers_.clear(); // removed behind HomeCloud's back
  await tick(); await tick();
  assert.equal((await get(`/v1/instances/${id}`)).state, 'running');
  const events = (await get(`/v1/instances/${id}/events`)).map((e: { action: string; detail: string }) => `${e.action}: ${e.detail}`);
  assert.ok(events.some((e: string) => /RecoverInstance: web-1: restarted, its container had exited \(code 137\)/.test(e)), events.join('\n'));
  assert.ok(events.some((e: string) => /recreated, its container was removed outside HomeCloud/.test(e)));

  for (let n = 0; n < 6; n++) { docker.kill((x) => x.labels['hc.id'] === id, 1); await tick(); }
  i = await get(`/v1/instances/${id}`);
  assert.equal(i.state, 'failed');
  assert.match(i.stateDetail, /Keeps stopping \(exit code 1/);
  const before = docker.byKind('instance')[0]!.state;
  await tick();
  assert.equal(docker.byKind('instance')[0]!.state, before, 'no more retries while failed');
  assert.equal((await post(`/v1/instances/${id}/start`)).statusCode, 200); // Start clears the guard
  await tick(); await tick();
  assert.equal((await get(`/v1/instances/${id}`)).state, 'running');

  await post(`/v1/instances/${id}/stop`); await tick();
  assert.equal((await get(`/v1/instances/${id}`)).state, 'stopped');
  assert.equal((await post(`/v1/instances/${id}/reboot`)).statusCode, 409);
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/instances/${id}`, headers: h })).statusCode, 200);
  await tick();
  assert.equal((await get(`/v1/instances/${id}`)).state, 'terminated');
  assert.equal(docker.byKind('instance').length, 0);
  const actions = (db.prepare("SELECT action FROM audit_log WHERE resource = ? ORDER BY id").all(id) as { action: string }[]).map((x) => x.action);
  assert.ok(actions.includes('RunInstance') && actions.includes('StopInstance') && actions.includes('InstanceFailed'));
});

test('quota: a launch over the workload limit is refused with numbers; stopped instances free their share', async () => {
  const { post, priv, tick } = await stack({ ramGiB: 0.5 }); // 512 MB
  const a = (await post('/v1/instances', { name: 'app-a', image: 'busybox:1.37', size: 't.small', subnetId: priv.id })).json();
  const over = await post('/v1/instances', { name: 'app-b', image: 'busybox:1.37', size: 't.micro', subnetId: priv.id });
  assert.equal(over.statusCode, 409);
  assert.match(over.json().error, /^Not enough memory: this needs 256 MB, but only 0 MB of your 512 MB workload limit is free\./);
  await post(`/v1/instances/${a.id}/stop`); await tick();
  assert.equal((await post('/v1/instances', { name: 'app-b', image: 'busybox:1.37', size: 't.micro', subnetId: priv.id })).statusCode, 200);
  assert.equal((await post(`/v1/instances/${a.id}/start`)).statusCode, 409, 'starting again re-checks the quota');
});

test('images: missing image is pulled in the background; a broken one fails clearly', async () => {
  const { docker, post, get, priv, tick } = await stack();
  const ok = (await post('/v1/instances', { name: 'cache', image: 'redis:7.2-alpine', size: 't.micro', subnetId: priv.id })).json();
  await tick(); // starts the pull in the background (the fake finishes at once, so the state moves on quickly)
  assert.deepEqual(docker.pulls, ['redis:7.2-alpine']);
  await new Promise((r) => setTimeout(r, 20)); await tick(); await tick();
  assert.equal((await get(`/v1/instances/${ok.id}`)).state, 'running');
  const bad = (await post('/v1/instances', { name: 'bad', image: 'broken/thing:1.0', size: 't.nano', subnetId: priv.id })).json();
  await tick(); await new Promise((r) => setTimeout(r, 20)); await tick();
  const b = await get(`/v1/instances/${bad.id}`);
  assert.equal(b.state, 'failed');
  assert.match(b.stateDetail, /Couldn't download image broken\/thing:1\.0: manifest unknown/);
  assert.ok(docker.pulls.includes('redis:7.2-alpine'));
  const latest = await post('/v1/instances', { name: 'try-latest', image: 'nginx:latest', size: 't.nano', subnetId: priv.id });
  assert.match(latest.json().error, /Image: Pick an exact version/);
});

test('services: scale 1 → 3 behind the load balancer, rolling update never drops below 3, rollback', async () => {
  const { docker, post, get, pub, tick, lbDir } = await stack({ lb: true });
  const svc = (await post('/v1/services', { name: 'web', image: 'traefik/whoami:v1.10.3', size: 't.nano', subnetId: pub.id, desiredCount: 1 })).json();
  await tick(); await tick();
  assert.equal(docker.byKind('task').length, 1);
  await post(`/v1/services/${svc.id}/scale`, { desiredCount: 3 });
  await tick(); await tick();
  let s = await get(`/v1/services/${svc.id}`);
  assert.equal(s.copies.length, 3);
  assert.equal(s.state, 'steady');
  assert.equal(s.url, '/svc/web/');
  const lb = JSON.parse(readFileSync(join(lbDir!, 'dynamic.yml'), 'utf8'));
  assert.equal(lb.http.services['svc-web'].loadBalancer.servers.length, 3);
  assert.match(lb.http.routers['svc-web'].rule, /Host\(`web\.home\.internal`\) \|\| PathPrefix\(`\/svc\/web`\)/);
  assert.ok(docker.lbNets.has(`hc-${pub.id}`), 'hc-lb attached to the public subnet');

  await post(`/v1/services/${svc.id}/deploy`, { image: 'nginx:1.27-alpine' });
  let min = 3;
  for (let n = 0; n < 20; n++) {
    await tick();
    const serving = JSON.parse(readFileSync(join(lbDir!, 'dynamic.yml'), 'utf8')).http.services['svc-web']?.loadBalancer.servers.length ?? 0;
    min = Math.min(min, serving);
    s = await get(`/v1/services/${svc.id}`);
    if (s.state === 'steady') break;
  }
  assert.equal(s.state, 'steady');
  assert.ok(docker.byKind('task').every((c) => c.image === 'nginx:1.27-alpine' && c.labels['hc.rev'] === '2'));
  assert.ok(min >= 3, `the load balancer always had at least 3 copies (min ${min})`);

  await post(`/v1/services/${svc.id}/rollback`);
  for (let n = 0; n < 20 && (await get(`/v1/services/${svc.id}`)).state !== 'steady'; n++) await tick();
  assert.ok(docker.byKind('task').every((c) => c.image === 'traefik/whoami:v1.10.3' && c.labels['hc.rev'] === '3'));

  docker.kill((c) => c.labels['hc.kind'] === 'task'); // all copies crash
  await tick(); await tick();
  assert.equal(docker.byKind('task').filter((c) => c.state === 'running').length, 3, 'replaced');

  await post(`/v1/services/${svc.id}/scale`, { desiredCount: 0 });
  await tick(); await tick();
  assert.equal(docker.byKind('task').length, 0);
  assert.equal(JSON.parse(readFileSync(join(lbDir!, 'dynamic.yml'), 'utf8')).http.services?.['svc-web'], undefined);
  assert.ok(!docker.lbNets.has(`hc-${pub.id}`), 'hc-lb detached when nothing is served there');
});

test('services: copies that keep crashing stop being replaced (guard), Retry resumes', async () => {
  const { docker, post, get, priv, tick } = await stack();
  const svc = (await post('/v1/services', { name: 'flaky', image: 'busybox:1.37', size: 't.nano', subnetId: priv.id, desiredCount: 2 })).json();
  await tick();
  for (let n = 0; n < 8; n++) { docker.kill((c) => c.labels['hc.kind'] === 'task', 1); await tick(); }
  const s = await get(`/v1/services/${svc.id}`);
  assert.equal(s.state, 'failed');
  assert.match(s.stateDetail, /Copies keep failing/);
  assert.equal(s.url, null, 'private subnet: no load balancer');
  await post(`/v1/services/${svc.id}/retry`); await tick(); await tick();
  assert.equal((await get(`/v1/services/${svc.id}`)).state, 'steady');
});

test('subnet with workloads cannot be deleted; delete service removes its copies', async () => {
  const { app, h, docker, post, get, priv, tick } = await stack();
  const svc = (await post('/v1/services', { name: 'api', image: 'busybox:1.37', size: 't.nano', subnetId: priv.id, desiredCount: 1 })).json();
  await tick();
  const del = await app.inject({ method: 'DELETE', url: `/v1/subnets/${priv.id}`, headers: h });
  assert.equal(del.statusCode, 409);
  assert.match(del.json().error, /Can't delete subnet private yet\. It still has service api\./);
  await app.inject({ method: 'DELETE', url: `/v1/services/${svc.id}`, headers: h });
  await tick(); await tick();
  assert.equal(docker.byKind('task').length, 0);
  assert.equal((await get('/v1/services')).length, 0);
  const dup = await post('/v1/instances', { name: 'api', image: 'busybox:1.37', size: 't.nano', subnetId: priv.id });
  assert.equal(dup.statusCode, 200, 'name free again after delete');
  // a terminated instance (kept as history) must not block deleting its subnet
  await app.inject({ method: 'DELETE', url: `/v1/instances/${dup.json().id}`, headers: h });
  await tick();
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/subnets/${priv.id}`, headers: h })).statusCode, 200);
  await app.netReconciler.reconcile();
  assert.equal(((await get('/v1/subnets')) as { id: string }[]).some((s) => s.id === priv.id), false);
});

test('VPC endpoints: hc-lb joins the real subnet networks with the endpoint names, and leaves when turned off', async () => {
  const { app, docker, h, pub, priv, tick } = await stack({ lb: true, vpceToken: 't'.repeat(40) });
  const set = (enabled: boolean) => app.inject({ method: 'PUT', url: `/v1/vpcs/${pub.vpcId}/endpoints`, headers: h, payload: { enabled } });
  assert.equal((await set(true)).statusCode, 200);
  await tick();
  const real = new Set([...docker.nets.values()].map((n) => n.name));
  const joined = [...docker.lbNets].filter((n) => n !== 'hc-platform').sort();
  assert.deepEqual(joined, [`hc-${pub.id}`, `hc-${priv.id}`].sort());
  assert.ok(joined.every((n) => real.has(n)), 'only networks that exist in Docker');
  assert.deepEqual(docker.lbAliases.get(`hc-${pub.id}`), [...ENDPOINT_HOSTS]);
  await set(false); await tick();
  assert.deepEqual([...docker.lbNets], ['hc-platform']);
});

test('renderLb: API router only for the platform pool; empty services are left out', () => {
  const y = JSON.parse(renderLb([{ name: 'web', port: 80, healthPath: '/', servers: ['10.10.1.12', '10.10.1.11'] }, { name: 'idle', port: 80, healthPath: '/', servers: [] }]));
  assert.deepEqual(y.http.middlewares['platform-only'].ipAllowList.sourceRange, ['172.18.0.0/15', '127.0.0.1/32'], 'only the platform pool: a VPC can be 172.20.0.0/16');
  assert.equal(y.http.routers['hc-api-internal'].service, 'api@internal');
  assert.deepEqual(y.http.services['svc-web'].loadBalancer.servers.map((s: { url: string }) => s.url), ['http://10.10.1.11:80', 'http://10.10.1.12:80']);
  assert.equal(y.http.services['svc-idle'], undefined);
  assert.equal(JSON.parse(renderLb([])).http.services, undefined, 'Traefik rejects an empty services section');
});

test('env variables reach the container; references to missing secrets are refused up front', async () => {
  const { docker, post, priv, tick } = await stack();
  const r = await post('/v1/instances', { name: 'env-1', image: 'nginx:1.27-alpine', size: 't.micro', subnetId: priv.id, env: { GREETING: 'hello', MODE: 'test' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().env, { GREETING: 'hello', MODE: 'test' });
  await tick(); await tick();
  assert.deepEqual(docker.byKind('instance')[0]!.spec.env, ['GREETING=hello', 'MODE=test']);
  const bad = await post('/v1/instances', { name: 'env-2', image: 'nginx:1.27-alpine', size: 't.micro', subnetId: priv.id, env: { DB_PASSWORD: 'secret:nope' } });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /secret nope does not exist/);
  assert.match((await post('/v1/instances', { name: 'env-3', image: 'nginx:1.27-alpine', size: 't.micro', subnetId: priv.id, env: { '9X': 'v' } })).json().error, /Environment: Variable "9X"/);
});

test('GPU sizes need the NVIDIA runtime; GPU images need a GPU size; "#gpu" variants run the base image', async () => {
  const { app, h, docker, post, priv, tick } = await stack({ ramGiB: 4 });
  const no = await post('/v1/instances', { name: 'gpu-1', image: 'ubuntu:24.04#gpu', size: 'g.small', subnetId: priv.id });
  assert.equal(no.statusCode, 409);
  assert.match(no.json().error, /ansible-playbook site.yml -K --tags gpu/);
  assert.match((await post('/v1/instances', { name: 'ai-1', image: 'ollama/ollama:0.13.0', size: 't.small', subnetId: priv.id })).json().error, /needs the GPU; pick g.small/);
  docker.gpu = true;
  await app.inject({ url: '/v1/appsvc/status', headers: h }); // refreshes "GPU ready"
  const ok = await post('/v1/instances', { name: 'gpu-1', image: 'ubuntu:24.04#gpu', size: 'g.small', subnetId: priv.id });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().gpu, true);
  await tick(); await tick(); await tick();
  const c = docker.byKind('instance')[0]!;
  assert.equal(c.spec.image, 'ubuntu:24.04');
  assert.equal(c.spec.gpu, true);
});

test('DNS records: Alias/CNAME reach running containers and new ones; A records become hosts lines', async () => {
  const { app, db, docker, h, post, get, priv, tick } = await stack();
  const inst = (await post('/v1/instances', { name: 'web-1', image: 'nginx:1.27-alpine', size: 't.micro', subnetId: priv.id })).json();
  await tick(); await tick();
  const vpcId = (await get('/v1/vpcs'))[0].id;

  // Alias → instance: validated, then the running container reconnects with the new name.
  assert.equal((await post('/v1/dns/records', { name: 'Bad_Name', type: 'ALIAS', target: inst.id })).statusCode, 400);
  assert.equal((await post('/v1/dns/records', { name: 'web-1', type: 'ALIAS', target: inst.id })).statusCode, 409, 'already an instance name');
  const alias = await post('/v1/dns/records', { name: 'www', type: 'ALIAS', target: inst.id });
  assert.equal(alias.statusCode, 200, alias.body);
  assert.deepEqual(docker.reconnects.at(-1)?.aliases, ['web-1', 'web-1.home.internal', 'www', 'www.home.internal']);

  // CNAME → a name that ends at the instance; a dangling one is refused.
  assert.equal((await post('/v1/dns/records', { name: 'shop', type: 'CNAME', target: 'nothing-here' })).statusCode, 400);
  assert.equal((await post('/v1/dns/records', { name: 'shop', type: 'CNAME', target: 'www.home.internal' })).statusCode, 200);
  assert.ok(docker.reconnects.at(-1)?.aliases.includes('shop.home.internal'));

  // A → fixed addresses: new containers in the VPC get hosts lines; bad addresses are explained.
  assert.match((await post('/v1/dns/records', { name: 'printer', type: 'A', target: '192.168.1.300' })).json().error, /IPv4/);
  assert.equal((await post('/v1/dns/records', { name: 'printer', type: 'A', target: '192.168.1.20', vpcId })).statusCode, 200);
  const list = await get('/v1/dns');
  assert.ok(list.some((r: { name: string; custom?: boolean; type: string }) => r.name === 'printer.home.internal' && r.custom && r.type === 'A'));

  // A container created now (here: recreated after removal) gets every name and the hosts line from the start.
  docker.containers_.clear();
  await tick(); await tick();
  const c = docker.byKind('instance').at(-1)!;
  assert.deepEqual(c.spec.aliases, ['web-1', 'web-1.home.internal', 'shop', 'shop.home.internal', 'www', 'www.home.internal']);
  assert.deepEqual(c.spec.extraHosts, ['printer.home.internal:192.168.1.20']);

  // A record others point at can't go first; then both go, and the audit trail says so.
  const idOf = (n: string) => list.find((r: { name: string }) => r.name === `${n}.home.internal`).id as string;
  const del = (n: string) => app.inject({ method: 'DELETE', url: `/v1/dns/records/${idOf(n)}`, headers: h });
  assert.match((await del('www')).json().error, /shop\.home\.internal points at it/);
  assert.equal((await del('shop')).statusCode, 200);
  assert.equal((await del('www')).statusCode, 200);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'ChangeResourceRecordSets'").get() as { n: number }).n, 5);
  await app.close();
});

test('Auto Scaling routes: validation, one group per service, min applied at once, audit', async () => {
  const { app, db, h, post, get, pub, tick } = await stack();
  const svc = (await post('/v1/services', { name: 'api', image: 'traefik/whoami:v1.10.3', size: 't.nano', subnetId: pub.id, port: 80, desiredCount: 1 })).json();
  await tick();
  assert.match((await post('/v1/scaling-groups', { name: 'api-asg', serviceId: svc.id, min: 3, max: 2, targetCpu: 50 })).json().error, /Minimum can't be above maximum/);
  assert.match((await post('/v1/scaling-groups', { name: 'api-asg', serviceId: svc.id, min: 1, max: 3, targetCpu: 95 })).json().error, /CPU target/);
  const g = await post('/v1/scaling-groups', { name: 'api-asg', serviceId: svc.id, min: 2, max: 4, targetCpu: 50 });
  assert.equal(g.statusCode, 200, g.body);
  assert.equal(g.json().desired, 2, 'brought up to the minimum straight away');
  assert.equal((await post('/v1/scaling-groups', { name: 'other', serviceId: svc.id, min: 1, max: 2, targetCpu: 50 })).statusCode, 409);
  const activity = await get(`/v1/scaling-groups/${g.json().id}/activity`);
  assert.ok(activity.some((a: { action: string; detail: string }) => a.action === 'SetDesiredCapacity' && /1 → 2 copies \(below the minimum of 2\)/.test(a.detail)));
  const paused = await app.inject({ method: 'PUT', url: `/v1/scaling-groups/${g.json().id}`, headers: h, payload: { enabled: false } });
  assert.equal(paused.json().enabled, false);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'CreateAutoScalingGroup'").get() as { n: number }).n, 1);
  await app.close();
});
