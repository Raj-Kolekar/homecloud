// Reachability checks: the Docker calls behind them (against a small HTTP stand-in that answers like the Docker API), the
// plain words a failed check gives, and waiting for the firewall after a rule change.
process.env.LOG_LEVEL = 'silent';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Docker, DockerError } from '../src/docker.ts';
import { plainReason, checkReachability } from '../src/net/reachability.ts';
import { NetStore } from '../src/net/store.ts';
import { openDb } from '../src/db.ts';
import { netRuleset, registerNetRoutes } from '../src/net/routes.ts';
import Fastify from 'fastify';
import type { NetReconciler } from '../src/net/reconciler.ts';

/** What Docker really sends for a download: HTTP 200, then one JSON object per line. */
const PROGRESS = ['{"status":"Pulling from library/busybox","id":"1.37"}', '{"status":"Pulling fs layer","progressDetail":{},"id":"5b0d"}', '{"status":"Status: Downloaded newer image for busybox:1.37"}', ''].join('\r\n');

async function fakeDockerApi(o: { hasImage?: boolean; pull?: string; pullStatus?: number; imageStatus?: number; startStatus?: number; dial?: string } = {}) {
  const calls: string[] = [];
  let hasImage = o.hasImage ?? false, n = 0;
  const alive = new Set<string>();
  const server = createServer((req, res) => {
    const u = new URL(req.url!, 'http://x'), p = u.pathname, m = req.method!;
    calls.push(`${m} ${p}`);
    const json = (r: ServerResponse, code: number, b: unknown) => { r.writeHead(code, { 'content-type': 'application/json' }); r.end(JSON.stringify(b)); };
    if (p.startsWith('/images/') && m === 'GET') return json(res, o.imageStatus ?? (hasImage ? 200 : 404), o.imageStatus ? { message: 'boom' } : hasImage ? { Id: 'sha256:5b0d' } : { message: 'No such image' });
    if (p === '/images/create') { hasImage = true; res.writeHead(o.pullStatus ?? 200, { 'content-type': 'application/json' }); return res.end(o.pull ?? PROGRESS); }
    if (p === '/containers/create') { const id = `c${++n}`; alive.add(id); return json(res, 201, { Id: id }); }
    if (p.endsWith('/start')) { if (o.startStatus) return json(res, o.startStatus, { message: 'cannot start' }); res.writeHead(204); return res.end(); }
    if (p.endsWith('/wait')) return json(res, 200, { StatusCode: 0 });
    if (p.endsWith('/logs')) { const t = Buffer.from(`${o.dial ?? 'REACHABLE'}\n`), h = Buffer.alloc(8); h[0] = 1; h.writeUInt32BE(t.length, 4); return res.end(Buffer.concat([h, t])); }
    if (p.endsWith('/json')) return json(res, 200, { NetworkSettings: { Networks: { n: { IPAddress: '10.10.5.2' } } } });
    if (m === 'DELETE') { alive.delete(p.split('/').at(-1)!); res.writeHead(204); return res.end(); }
    return json(res, 404, { message: 'not found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { docker: new Docker(`http://127.0.0.1:${(server.address() as AddressInfo).port}`), calls, alive, close: () => new Promise((r) => server.close(r)) };
}

function network() {
  const store = new NetStore(openDb(':memory:'));
  const vpc = store.createVpc('home-vpc', '10.10.0.0/16');
  const a = store.createSubnet(vpc.id, 'private', '10.10.0.0/24', 'private'), b = store.createSubnet(vpc.id, 'private-first', '10.10.5.0/24', 'private');
  for (const s of [a, b]) store.setSubnetState(s.id, 'available');
  return { store, vpc, a, b };
}

test('image download: progress lines are not one JSON document; a failure inside them is an error', async () => {
  const ok = await fakeDockerApi();
  await ok.docker.pullImage('busybox:1.37'); // used to throw: "Unexpected non-whitespace character after JSON"
  await ok.close();
  const bad = await fakeDockerApi({ pull: '{"status":"Pulling"}\r\n{"errorDetail":{"message":"no space"},"error":"write /layer: no space left on device"}\r\n' });
  await assert.rejects(bad.docker.pullImage('postgres:17'), (e: unknown) => e instanceof DockerError && /docker pull postgres:17: write .*no space left/.test(e.message));
  await bad.close();
  const gone = await fakeDockerApi({ pullStatus: 404, pull: '{"message":"manifest unknown"}' });
  await assert.rejects(gone.docker.pullImage('nope:1'), /HTTP 404 .*manifest unknown/);
  await gone.close();
});

test('the first check on a laptop without the test image downloads it and then answers', async () => {
  const d = await fakeDockerApi({ hasImage: false });
  const { store, a, b } = network();
  const errors: unknown[] = [];
  const r = await checkReachability(d.docker, store, a.id, b.id, 5432, { onError: (e) => errors.push(e) });
  assert.deepEqual(errors, []);
  assert.deepEqual([r.ok, r.reachable, r.reason], [true, true, 'Connected from private to private-first on port 5432.']);
  assert.ok(d.calls.includes('POST /images/create'));
  assert.equal(d.alive.size, 0, 'both test containers are removed');
  await d.close();
});

test('a check that cannot run says so in plain words, logs the real error and leaves nothing behind', async () => {
  const { store, a, b } = network();
  const cases: [Parameters<typeof fakeDockerApi>[0], RegExp][] = [
    [{ pullStatus: 500, pull: '{"message":"dial tcp: lookup registry-1.docker.io: no such host"}' }, /Couldn't download the small test image.*internet/],
    [{ hasImage: true, startStatus: 500 }, /couldn't be started/],
    [{ imageStatus: 500 }, /couldn't be started/],
  ];
  for (const [o, words] of cases) {
    const d = await fakeDockerApi(o);
    const errors: unknown[] = [];
    const r = await checkReachability(d.docker, store, a.id, b.id, 5432, { onError: (e) => errors.push(e) });
    assert.equal(r.ok, false);
    assert.match(r.reason, words);
    assert.doesNotMatch(r.reason, /Error:|HTTP \d|JSON|docker (GET|POST)/, 'no exception text for the user');
    assert.equal(errors.length, 1);
    assert.equal(d.alive.size, 0, 'a container that failed to start is removed too');
    if (o?.imageStatus) assert.ok(!d.calls.includes('POST /images/create'), 'Docker in trouble: no pointless download');
    await d.close();
  }
  assert.match(plainReason(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), /short of memory/);
});

test('after a rule change the check waits until hc-netd has applied it', async () => {
  const d = await fakeDockerApi({ hasImage: true });
  const { store, vpc, a, b } = network();
  const app = Fastify();
  app.addHook('onRequest', async (req) => { (req as unknown as { user: { username: string } }).user = { username: 'tester' }; });
  const audits: string[] = [];
  registerNetRoutes(app, { store, docker: d.docker, reconciler: { kick() {} } as unknown as NetReconciler, audit: (_r, _w, action, _res, result, detail) => { audits.push(`${action} ${result} ${detail ?? ''}`); } });
  const status = (hash: string) => app.inject({ method: 'POST', url: '/v1/netd/status', payload: { hash, ok: true, message: 'in sync' } });
  const check = async () => (await app.inject({ method: 'POST', url: '/v1/reachability', payload: { fromSubnetId: a.id, to: b.id, port: 5432 } })).json();

  assert.ok(!(await check()).steps.some((s: string) => s.includes('firewall')), 'no hc-netd: no waiting');
  await status(netRuleset(store).hash);
  assert.ok(!(await check()).steps.some((s: string) => s.includes('firewall')), 'in sync: no waiting');

  const sg = store.createSg(vpc.id, 'test-security', '');
  store.attach(sg.id, b.id);
  store.addRule(sg.id, { protocol: 'tcp', portFrom: 5432, portTo: 5432, source: '10.10.0.0/24' });
  const pending = check();
  await new Promise((r) => setTimeout(r, 400));
  const before = d.calls.filter((c) => c === 'POST /containers/create').length;
  assert.equal(before, 4, 'only the two earlier checks started containers: this one is still waiting');
  await status(netRuleset(store).hash);
  const r = await pending;
  assert.ok(r.reachable && r.steps.includes('waited for the firewall to apply your latest change'));
  assert.match(audits.at(-1)!, /CheckReachability OK private → private-first:5432: reachable/);
  await app.close(); await d.close();
});
