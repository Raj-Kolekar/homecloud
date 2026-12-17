// Clean up (Hardware page) must never delete a container: a stopped one is still somebody's (hc-ai, 2026-12-17).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Docker } from '../src/docker.ts';

test('clean up removes unused images and build cache only; the preview counts the same', async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url!.split('?')[0]}`);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url!.startsWith('/system/df') ? {
      Images: [{ Containers: 0, Size: 500, SharedSize: 100 }, { Containers: 1, Size: 9000, SharedSize: 0 }], Containers: [{ State: 'exited', SizeRw: 70 }], BuildCache: [{ InUse: false, Size: 30 }],
    } : { SpaceReclaimed: 5 }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const d = new Docker(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    assert.deepEqual(await d.diskUsage(), { images: 400, buildCache: 30, volumes: 0 });
    seen.length = 0;
    assert.equal(await d.prune(), 10);
    assert.deepEqual(seen, ['POST /images/prune', 'POST /build/prune']);
  } finally { server.close(); }
});
