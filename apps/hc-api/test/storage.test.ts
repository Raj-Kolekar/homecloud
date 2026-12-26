process.env.LOG_LEVEL = 'silent';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { buildApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { HostStore } from '../src/hoststore.ts';
import { hashPassword, totp } from '../src/auth/crypto.ts';
import { checkBucketName, checkFolderName, checkMountPath } from '@homecloud/shared';
import type { Config } from '../src/config.ts';
import { asDocker, fakeDocker } from './fake-docker.ts';
import { createServer } from 'node:http';
import { Garage } from '../src/storage/garage.ts';

async function stack(garage: Config['garage'] = null) {
  const config: Config = {
    port: 0, host: '127.0.0.1', dataDir: ':memory:', agentToken: 'd'.repeat(40), dockerUrl: 'http://x', consoleHealthUrl: null,
    sessionIdleMin: 30, cookieSecure: false, defaultWorkloadRamGiB: 2.5, reservedCidrs: [], lbDir: null, lbApiUrl: null, lbContainer: null,
    garage, s3PublicEndpoint: 'http://127.0.0.1:3900', vmUrl: null, vlUrl: null, ntfyUrl: null, kmsUrl: null, sqsUrl: null, vpceToken: null, updater: null, aws: { enabled: false, region: 'ap-south-1', accountId: null, templateDir: 'aws/cfn', stopAt: '23:00', timeZone: 'Asia/Kolkata' },
  };
  const db = openDb(':memory:');
  db.prepare('INSERT INTO users (username, pass_hash, created_at) VALUES (?, ?, ?)').run('tester', hashPassword('test-password-123'), Date.now());
  const docker = fakeDocker();
  const app = buildApp({ config, db, store: new HostStore(), docker: asDocker(docker) });
  await app.ready();
  const csrf = { 'x-hc-csrf': '1' };
  const cookie = String((await app.inject({ method: 'POST', url: '/v1/auth/login', headers: csrf, payload: { username: 'tester', password: 'test-password-123' } })).headers['set-cookie']).split(';')[0]!;
  const { secret } = (await app.inject({ url: '/v1/auth/totp/setup', headers: { cookie } })).json();
  await app.inject({ method: 'POST', url: '/v1/auth/totp', headers: { cookie, ...csrf }, payload: { code: totp(secret) } });
  const h = { cookie, ...csrf };
  const post = (url: string, payload: object = {}) => app.inject({ method: 'POST', url, headers: h, payload });
  const get = (url: string) => app.inject({ url, headers: h }).then((r) => r.json());
  const vpc = (await post('/v1/vpcs', { name: 'home-vpc', cidr: '10.10.0.0/16' })).json();
  const priv = (await post('/v1/subnets', { vpcId: vpc.id, name: 'private', cidr: '10.10.2.0/24', type: 'private' })).json();
  await app.netReconciler.reconcile();
  return { app, db, docker, h, post, get, priv, tick: () => app.computeReconciler.reconcile() };
}

test('shared: bucket names and mount paths explained in plain words', () => {
  assert.deepEqual(checkBucketName('photos'), { ok: true, error: null, fix: null });
  assert.equal(checkBucketName('My Photos').error, 'Use lowercase letters only.');
  assert.equal(checkBucketName('My Photos').fix, 'my-photos');
  assert.equal(checkBucketName('ab').error, 'Use at least 3 characters.');
  assert.equal(checkBucketName('-photos').error, 'Start and end with a letter or digit.');
  assert.equal(checkBucketName('photos', ['photos']).error, '"photos" already exists.');
  assert.equal(checkMountPath('/data').ok, true);
  assert.equal(checkMountPath('data').error, 'Start with "/", e.g. /data.');
  assert.match(checkMountPath('/etc').error!, /system folder/);
  assert.match(checkMountPath('/data/../etc').error!, /plain folder path/);
});

test('volumes: create, attach only when stopped, mounted on start, kept across terminate + relaunch', async () => {
  const { app, h, docker, post, get, priv, tick } = await stack();
  const vol = (await post('/v1/volumes', { name: 'data', quotaGiB: 1 })).json();
  assert.match(vol.id, /^vol-[0-9a-f]{8}$/);
  assert.ok(docker.volumes.has(`hc-${vol.id}`));

  const inst = (await post('/v1/instances', { name: 'box-1', image: 'busybox:1.37', size: 't.nano', subnetId: priv.id })).json();
  await tick(); await tick();
  const running = await post(`/v1/volumes/${vol.id}/attach`, { instanceId: inst.id, path: '/data' });
  assert.equal(running.statusCode, 409);
  assert.match(running.json().error, /^Stop box-1 first/);

  await post(`/v1/instances/${inst.id}/stop`); await tick();
  assert.equal((await post(`/v1/volumes/${vol.id}/attach`, { instanceId: inst.id, path: '/etc' })).json().error, 'Folder: /etc is a system folder; pick your own, e.g. /data.');
  assert.equal((await post(`/v1/volumes/${vol.id}/attach`, { instanceId: inst.id, path: '/data' })).statusCode, 200);
  assert.equal((await get('/v1/volumes'))[0].state, 'in-use');

  await post(`/v1/instances/${inst.id}/start`);
  await tick(); await tick(); await tick();
  const c = docker.byKind('instance')[0]!;
  assert.deepEqual(c.spec.mounts, [{ volume: `hc-${vol.id}`, target: '/data' }]);
  assert.equal(c.state, 'running');

  // can't delete while attached; terminate releases it once the container is gone
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/volumes/${vol.id}`, headers: h })).statusCode, 409);
  await app.inject({ method: 'DELETE', url: `/v1/instances/${inst.id}`, headers: h });
  await tick(); await tick();
  assert.equal((await get('/v1/volumes'))[0].instanceId, null);

  // relaunch with the volume attached at launch
  const again = (await post('/v1/instances', { name: 'box-2', image: 'busybox:1.37', size: 't.nano', subnetId: priv.id, volumes: [{ volumeId: vol.id, path: '/data' }] })).json();
  await tick(); await tick();
  assert.deepEqual(docker.byKind('instance').find((x) => x.labels['hc.id'] === again.id)!.spec.mounts, [{ volume: `hc-${vol.id}`, target: '/data' }]);
  const taken = await post('/v1/instances', { name: 'box-3', image: 'busybox:1.37', size: 't.nano', subnetId: priv.id, volumes: [{ volumeId: vol.id, path: '/data' }] });
  assert.equal(taken.statusCode, 409);

  // soft quota
  docker.volumes.get(`hc-${vol.id}`)!.bytes = 2 * 1024 ** 3;
  app.storage.stop(); app.storage.start();
  await new Promise((r) => setTimeout(r, 30));
  const v = (await get('/v1/volumes'))[0];
  assert.equal(v.state, 'over-quota');
  app.storage.stop();
});

test('buckets need Garage: a clear 503 when it is not configured', async () => {
  const { get, post } = await stack();
  assert.equal((await get('/v1/storage/status')).garage, 'off');
  const r = await post('/v1/buckets', { name: 'photos' });
  assert.equal(r.statusCode, 503);
  assert.match(r.json().error, /not configured/);
});

test('share links: token works once created, counts downloads, expires and can be revoked', async () => {
  const { app, db } = await stack();
  const { StorageStore } = await import('../src/storage/store.ts');
  const s = new StorageStore(db);
  const link = s.createShare('photos', 'cat.jpg', '1h', 'tester');
  assert.match(link.path!, /^\/share\/[A-Za-z0-9_-]{24}$/);
  const token = link.path!.split('/').pop()!;
  assert.deepEqual(s.useShare(token), { bucket: 'photos', key: 'cat.jpg' });
  assert.equal(s.shares()[0]!.downloads, 1);
  assert.equal(s.useShare('x'.repeat(24)), null);
  db.prepare('UPDATE share_links SET expires_at = ?').run(Date.now() - 1);
  assert.equal(s.useShare(token), null, 'expired');
  const gone = await app.inject({ url: `/share/${token}` });
  assert.equal(gone.statusCode, 410);
  assert.match(gone.body, /expired or was revoked/);
  void Readable;
});

test('garage: a new hc-api key gets access back to buckets made with the old key', async () => {
  const own = 'GKnewkey000000000000000000';
  const buckets = [
    { id: 'b1', globalAliases: ['photos'], keys: [{ accessKeyId: 'GKoldkey', name: 'hc-console (HomeCloud)', permissions: { read: true, write: true, owner: true } }] },
    { id: 'b2', globalAliases: ['docs'], keys: [{ accessKeyId: own, name: 'hc-console (HomeCloud)', permissions: { read: true, write: true, owner: true } }] },
  ];
  const grants: unknown[] = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url!, 'http://x');
      res.setHeader('content-type', 'application/json');
      if (req.headers.authorization !== 'Bearer admintok') { res.statusCode = 403; res.end('{}'); return; }
      if (u.pathname === '/v2/ListBuckets') { res.end(JSON.stringify(buckets.map((b) => ({ id: b.id, globalAliases: b.globalAliases, created: '' })))); return; }
      if (u.pathname === '/v2/GetBucketInfo') { res.end(JSON.stringify({ ...buckets.find((b) => b.id === u.searchParams.get('id')), created: '', objects: 0, bytes: 0, quotas: {} })); return; }
      if (u.pathname === '/v2/AllowBucketKey') {
        const g = JSON.parse(body) as { bucketId: string; accessKeyId: string; permissions: { read: boolean; write: boolean; owner: boolean } };
        grants.push(g);
        buckets.find((b) => b.id === g.bucketId)!.keys.push({ accessKeyId: g.accessKeyId, name: '', permissions: g.permissions });
        res.end('{}'); return;
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const port = (srv.address() as { port: number }).port;
    const g = new Garage({ adminUrl: `http://127.0.0.1:${port}`, s3Url: 'http://127.0.0.1:1', adminToken: 'admintok', keyId: own, secret: 'x' });
    assert.deepEqual(await g.ensureOwnAccess(), ['photos']);
    assert.deepEqual(grants, [{ bucketId: 'b1', accessKeyId: own, permissions: { read: true, write: true, owner: true } }]);
    assert.deepEqual(await g.ensureOwnAccess(), [], 'second run changes nothing');
  } finally { srv.close(); }
});

test('photos: versioning keeps old copies, restores them, lists recently deleted; thumbnails; hidden files stay hidden', async () => {
  const { fakeGarage } = await import('../../../tests/e2e/fake-garage.ts');
  const g = await fakeGarage();
  try {
    const { app, h, post, get } = await stack({ adminUrl: g.adminUrl, s3Url: g.s3Url, adminToken: 'a'.repeat(32), keyId: `GK${'1'.repeat(24)}`, secret: 'b'.repeat(64) });
    const put = (key: string, body: string, type = 'image/jpeg') => app.inject({ method: 'PUT', url: `/v1/buckets/pics/objects?key=${encodeURIComponent(key)}`, headers: { ...h, 'content-type': 'application/octet-stream', 'x-file-type': type, 'content-length': String(body.length) }, payload: body });
    assert.equal((await post('/v1/buckets', { name: 'pics' })).statusCode, 200);
    assert.equal((await get('/v1/buckets'))[0].versioning, false, 'off by default, like S3');

    // Off: replacing keeps nothing.
    await put('cat.jpg', 'v1');
    await put('cat.jpg', 'v2');
    assert.deepEqual(await get('/v1/buckets/pics/versions?key=cat.jpg'), []);

    // On: the old copy is kept on replace and on delete.
    assert.equal((await app.inject({ method: 'PUT', url: '/v1/buckets/pics/versioning', headers: h, payload: { enabled: true } })).json().versioning, true);
    await put('cat.jpg', 'v3');
    const vs = await get('/v1/buckets/pics/versions?key=cat.jpg');
    assert.equal(vs.length, 1);
    assert.equal((await app.inject({ url: `/v1/buckets/pics/object?key=.hc/versions/cat.jpg/${vs[0].id}`, headers: h })).body, 'v2');

    // Restore brings v2 back; the v3 it replaces is kept too.
    await new Promise((r) => setTimeout(r, 5)); // distinct millisecond ids
    assert.equal((await post('/v1/buckets/pics/versions/restore', { key: 'cat.jpg', id: vs[0].id })).statusCode, 200);
    assert.equal((await app.inject({ url: '/v1/buckets/pics/object?key=cat.jpg', headers: h })).body, 'v2');
    assert.equal((await get('/v1/buckets/pics/versions?key=cat.jpg')).length, 2);

    // A full set of 10 versions: restoring the OLDEST must work (it used to be pruned before the copy).
    for (let i = 0; i < 12; i++) { await put('full.jpg', `f${i}`); await new Promise((r) => setTimeout(r, 3)); }
    const full = await get('/v1/buckets/pics/versions?key=full.jpg');
    assert.equal(full.length, 10);
    const oldest = full.at(-1);
    assert.equal((await app.inject({ url: `/v1/buckets/pics/object?key=.hc/versions/full.jpg/${oldest.id}`, headers: h })).body, 'f1');
    const r = await post('/v1/buckets/pics/versions/restore', { key: 'full.jpg', id: oldest.id });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal((await app.inject({ url: '/v1/buckets/pics/object?key=full.jpg', headers: h })).body, 'f1');
    assert.equal((await get('/v1/buckets/pics/versions?key=full.jpg')).length, 10, 'still capped at 10 afterwards');

    // Delete: the file is gone but shows up in Recently deleted.
    await app.inject({ method: 'DELETE', url: '/v1/buckets/pics/object?key=cat.jpg', headers: h });
    const gone = await get('/v1/buckets/pics/deleted');
    assert.equal(gone.length, 1);
    assert.equal(gone[0].key, 'cat.jpg');

    // Thumbnails: only small WebP/JPEG; served inline and cacheable; dropped when the photo changes.
    await put('dog.jpg', 'woof');
    const thumb = (type: string) => app.inject({ method: 'PUT', url: '/v1/buckets/pics/thumb?key=dog.jpg', headers: { ...h, 'content-type': 'application/octet-stream', 'x-file-type': type, 'content-length': '4' }, payload: 'tiny' });
    assert.equal((await thumb('text/html')).statusCode, 400);
    assert.equal((await thumb('image/webp')).statusCode, 200);
    const t = await app.inject({ url: '/v1/buckets/pics/thumb?key=dog.jpg&v=1', headers: h });
    assert.equal(t.statusCode, 200);
    assert.match(String(t.headers['cache-control']), /max-age=604800/);
    assert.match(String(t.headers['content-disposition']), /^inline/);
    // HEIC previews: a bigger JPEG allowed (thumbnails stay small), dropped with the thumbnail when the photo changes.
    const big = 'x'.repeat(400 * 1024);
    const upMade = (kind: string) => app.inject({ method: 'PUT', url: `/v1/buckets/pics/thumb?key=dog.jpg${kind === 'preview' ? '&kind=preview' : ''}`, headers: { ...h, 'content-type': 'application/octet-stream', 'x-file-type': 'image/jpeg', 'content-length': String(big.length) }, payload: big });
    assert.equal((await upMade('thumb')).statusCode, 413);
    assert.equal((await upMade('preview')).statusCode, 200);
    assert.equal((await app.inject({ url: '/v1/buckets/pics/thumb?key=dog.jpg&kind=preview&v=1', headers: h })).statusCode, 200);
    await put('dog.jpg', 'woof2');
    assert.equal((await app.inject({ url: '/v1/buckets/pics/thumb?key=dog.jpg&kind=preview&v=2', headers: h })).statusCode, 404);
    const t2 = await app.inject({ url: '/v1/buckets/pics/thumb?key=dog.jpg&v=2', headers: h });
    assert.equal(t2.statusCode, 404);
    assert.equal(t2.headers['cache-control'], undefined, 'a missing thumbnail is never cached');

    // HomeCloud's own files are hidden and can't be written as normal files.
    const list = await get('/v1/buckets/pics/objects');
    assert.deepEqual(list.folders, []);
    assert.deepEqual(list.objects.map((o: { key: string }) => o.key), ['dog.jpg', 'full.jpg']);
    assert.equal((await put('.hc/versions/x/0000000000001', 'evil')).statusCode, 400);

    // Purge needs the typed bucket name.
    assert.equal((await post('/v1/buckets/pics/versions/purge', { confirm: 'nope' })).statusCode, 400);
    assert.ok((await post('/v1/buckets/pics/versions/purge', { confirm: 'pics' })).json().removed >= 3);
    assert.deepEqual(await get('/v1/buckets/pics/deleted'), []);
  } finally { await g.close(); }
});

test('bucket object count: only the user\'s files, not thumbnails, previews or saved copies (2026-12-16)', async () => {
  const { fakeGarage } = await import('../../../tests/e2e/fake-garage.ts');
  const g = await fakeGarage();
  try {
    const { app, h, post, get } = await stack({ adminUrl: g.adminUrl, s3Url: g.s3Url, adminToken: 'a'.repeat(32), keyId: `GK${'1'.repeat(24)}`, secret: 'b'.repeat(64) });
    const send = (url: string, type: string) => app.inject({ method: 'PUT', url, headers: { ...h, 'content-type': 'application/octet-stream', 'x-file-type': type, 'content-length': '4' }, payload: 'data' });
    const put = (key: string) => send(`/v1/buckets/pics/objects?key=${key}`, 'image/heic');
    const del = (key: string) => app.inject({ method: 'DELETE', url: `/v1/buckets/pics/object?key=${key}`, headers: h });
    const drop = () => app.inject({ method: 'DELETE', url: '/v1/buckets/pics', headers: h });
    const count = async () => { const b = (await get('/v1/buckets'))[0]; return [b.objects, b.versions]; };
    await post('/v1/buckets', { name: 'pics' });

    // Three photos, each with a thumbnail and a preview (9 stored objects); then two are deleted.
    for (const k of ['a.heic', 'b.heic', 'c.heic']) {
      await put(k);
      assert.equal((await send(`/v1/buckets/pics/thumb?key=${k}`, 'image/webp')).statusCode, 200);
      assert.equal((await send(`/v1/buckets/pics/thumb?key=${k}&kind=preview`, 'image/jpeg')).statusCode, 200);
    }
    await del('a.heic');
    assert.deepEqual(await count(), [2, 0]);
    await del('b.heic');
    assert.deepEqual(await count(), [1, 0], 'one photo left, whatever HomeCloud stores next to it');

    // With versioning on, a delete moves the file into .hc/: Garage's totals stay the same, the count must not.
    await app.inject({ method: 'PUT', url: '/v1/buckets/pics/versioning', headers: h, payload: { enabled: true } });
    await put('plain.txt');
    assert.deepEqual(await count(), [2, 0]);
    await del('plain.txt');
    assert.deepEqual(await count(), [1, 1]);

    // Deleting the bucket: refused for files, then for saved copies; left-over thumbnails don't block it.
    assert.match((await drop()).json().error, /still has 1 object/);
    await del('c.heic');
    assert.match((await drop()).json().error, /no files left, but 2 saved copies/);
    await post('/v1/buckets/pics/versions/purge', { confirm: 'pics' });
    await put('d.heic');
    await send('/v1/buckets/pics/thumb?key=d.heic', 'image/webp');
    const s3 = new Garage({ adminUrl: g.adminUrl, s3Url: g.s3Url, adminToken: 'a'.repeat(32), keyId: `GK${'1'.repeat(24)}`, secret: 'b'.repeat(64) });
    await s3.del('pics', 'd.heic'); // like the aws CLI: the thumbnail stays behind
    const gone = await drop();
    assert.equal(gone.statusCode, 200, gone.body);
    assert.deepEqual(await get('/v1/buckets'), []);
  } finally { await g.close(); }
});

test('folders: create (also nested), not counted as files, only empty ones can be deleted', async () => {
  const { fakeGarage } = await import('../../../tests/e2e/fake-garage.ts');
  const g = await fakeGarage();
  try {
    const { app, h, post, get } = await stack({ adminUrl: g.adminUrl, s3Url: g.s3Url, adminToken: 'a'.repeat(32), keyId: `GK${'1'.repeat(24)}`, secret: 'b'.repeat(64) });
    const put = (key: string) => app.inject({ method: 'PUT', url: `/v1/buckets/pics/objects?key=${encodeURIComponent(key)}`, headers: { ...h, 'content-type': 'application/octet-stream', 'content-length': '4' }, payload: 'data' });
    const make = (folder: string, prefix = '') => post('/v1/buckets/pics/folders', { folder, prefix });
    const drop = (prefix: string) => app.inject({ method: 'DELETE', url: `/v1/buckets/pics/folders?prefix=${encodeURIComponent(prefix)}`, headers: h });
    const look = async (prefix = '') => { const r = await get(`/v1/buckets/pics/objects?prefix=${encodeURIComponent(prefix)}`); return [r.folders, r.objects.map((o: { name: string }) => o.name)]; };
    const count = async () => (await get('/v1/buckets'))[0].objects;
    await post('/v1/buckets', { name: 'pics' });

    assert.equal((await make('Goa trip')).json().prefix, 'Goa trip/');
    assert.equal((await make('day 1', 'Goa trip/')).statusCode, 200);
    assert.deepEqual(await look(), [['Goa trip/'], []]);
    assert.deepEqual(await look('Goa trip/'), [['Goa trip/day 1/'], []], 'the folder itself is not listed as a file');
    assert.equal(await count(), 0, 'empty folders are not files');

    await put('notes');
    await put('Goa trip/day 1/a.txt');
    assert.equal(await count(), 2);
    assert.match((await make('Goa trip')).json().error, /already a folder called "Goa trip"/);
    assert.match((await make('notes')).json().error, /already a file called "notes"/);
    for (const bad of ['', ' x', 'a/b', '..', '.hc', 'x'.repeat(101)]) assert.equal((await make(bad)).statusCode, 400, bad);
    for (const bad of ['Goa trip', '/a/', '../', 'a/../', 'a//', '.hc/']) assert.equal((await make('x', bad)).statusCode, 400, bad);

    assert.match((await drop('Goa trip/day 1/')).json().error, /isn't empty/);
    assert.equal((await drop('')).statusCode, 400);
    assert.equal((await drop('.hc/')).statusCode, 400);
    await app.inject({ method: 'DELETE', url: `/v1/buckets/pics/object?key=${encodeURIComponent('Goa trip/day 1/a.txt')}`, headers: h });
    assert.deepEqual(await look('Goa trip/'), [['Goa trip/day 1/'], []], 'the folder stays when its last file goes');
    assert.equal((await drop('Goa trip/day 1/')).statusCode, 200);
    assert.deepEqual(await look('Goa trip/'), [[], []]);

    // An empty folder doesn't keep a bucket from being deleted.
    await app.inject({ method: 'DELETE', url: '/v1/buckets/pics/object?key=notes', headers: h });
    assert.equal((await app.inject({ method: 'DELETE', url: '/v1/buckets/pics', headers: h })).statusCode, 200);

    assert.equal(checkFolderName('2026', '', ['2026']).ok, false);
    assert.equal(checkFolderName('.hc', 'a/').ok, true, 'only reserved at the top');
  } finally { await g.close(); }
});

test('downloads carry no type of their own; only safe types open in the browser (security review 2026-12-27)', async () => {
  const { fakeGarage } = await import('../../../tests/e2e/fake-garage.ts');
  const g = await fakeGarage();
  try {
    const { app, h, post } = await stack({ adminUrl: g.adminUrl, s3Url: g.s3Url, adminToken: 'a'.repeat(32), keyId: `GK${'1'.repeat(24)}`, secret: 'b'.repeat(64) });
    const put = (key: string, type: string) => app.inject({ method: 'PUT', url: `/v1/buckets/pics/objects?key=${key}`, headers: { ...h, 'content-type': 'application/octet-stream', 'x-file-type': type, 'content-length': '4' }, payload: 'data' });
    const get = (key: string, inline = false) => app.inject({ url: `/v1/buckets/pics/object?key=${key}${inline ? '&inline=1' : ''}`, headers: h });
    await post('/v1/buckets', { name: 'pics' });
    await put('page.html', 'text/html');
    await put('cat.jpg', 'image/jpeg');
    for (const r of [await get('page.html'), await get('page.html', true), await get('cat.jpg')]) {
      assert.equal(r.headers['content-type'], 'application/octet-stream');
      assert.match(String(r.headers['content-disposition']), /^attachment/);
    }
    const shown = await get('cat.jpg', true);
    assert.equal(shown.headers['content-type'], 'image/jpeg');
    assert.match(String(shown.headers['content-disposition']), /^inline/);
  } finally { await g.close(); }
});
