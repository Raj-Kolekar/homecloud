import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cached } from '../src/cache.ts';

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('cached: callers share one call while it runs', async () => {
  let calls = 0;
  const get = cached(async () => { calls++; await tick(20); return calls; }, 1000);
  const all = await Promise.all([get(), get(), get()]);
  assert.deepEqual(all, [1, 1, 1]);
  assert.equal(calls, 1);
  assert.equal(await get(), 1, 'fresh value comes from the cache');
});

test('cached: stale mode answers at once and refreshes in the background', async () => {
  let n = 0;
  const get = cached(async () => { await tick(30); return ++n; }, 10, { stale: true });
  assert.equal(await get(), 1);
  await tick(15); // now stale
  const t = performance.now();
  assert.equal(await get(), 1, 'old value, immediately');
  assert.ok(performance.now() - t < 10);
  await tick(40);
  assert.equal(await get(), 2, 'background refresh landed');
});
