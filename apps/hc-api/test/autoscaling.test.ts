// Phase 10 Auto Scaling (ADR-0012): the target-tracking decisions, with a fake service, fake CPU samples and a clock.
process.env.LOG_LEVEL = 'silent';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { HttpError } from '../src/net/store.ts';
import { AutoScaler } from '../src/compute/autoscaling.ts';
import type { ComputeStore } from '../src/compute/store.ts';
import type { ContainerSample } from '../src/monitoring/metrics.ts';
import { SIZES } from '@homecloud/shared';

test('target tracking: scale out on CPU, cooldowns, gentle scale-in, min/max, quota back-off', () => {
  const db = openDb(':memory:');
  let copies = 1, roomFor = 10, clock = 1_000_000, state = 'steady';
  const store = {
    serviceRow: () => ({ id: 'svc-00000001', name: 'web', desired_count: copies, revision: 1, deleting: 0, state }),
    revision: () => ({ size: 't.small' }),
    scale: (_id: string, n: number) => { if (n > roomFor) throw new HttpError(409, 'Not enough room'); copies = n; },
    serviceView: () => ({ copies: [] }),
  } as unknown as ComputeStore;
  const share = SIZES['t.small'].cpus;
  let cpuPerCopy = share * 0.8; // 80 % of the size's CPU
  const samples = (): ContainerSample[] => Array.from({ length: copies }, (_, i) => ({ name: `t${i}`, kind: 'task', resource: 'svc-00000001', service: 'svc-00000001', cpuCores: cpuPerCopy, memBytes: 1 }));
  const audits: string[] = [];
  const s = new AutoScaler({ db, store, samples, audit: (_r, _a, action, _res, result, detail) => audits.push(`${action} ${result} ${detail}`), kick: () => {}, now: () => clock });
  db.prepare('INSERT INTO scaling_groups (id, name, service_id, min_count, max_count, target_cpu, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('asg-00000001', 'web-asg', 'svc-00000001', 1, 4, 40, 't', 0);
  const step = (sec = 30) => { clock += sec * 1000; return s.tick(); };

  assert.deepEqual(step(), [], 'one reading is not enough');
  assert.deepEqual(step(), [{ group: 'asg-00000001', from: 1, to: 2 }], '80 % vs 40 %: ceil(1 × 80 / 40) = 2');
  assert.match(audits.at(-1)!, /SetDesiredCapacity OK web: 1 → 2 copies \(CPU 80 % > target 40 %\)/);
  step(); assert.equal(copies, 2, 'cooldown: no change 30 s later');
  step(); assert.equal(copies, 4, 'still 80 % after 60 s: ceil(2 × 80 / 40) = 4');
  step(); step(); step(); assert.equal(copies, 4, 'the maximum holds');

  cpuPerCopy = share * 0.1; // 10 %
  for (let i = 0; i < 6; i++) step(); // 90 s + 180 s = 270 s since the last change: inside the 5-minute scale-in cooldown
  assert.equal(copies, 4);
  step(60); assert.equal(copies, 3, 'one copy at a time after 5 min');
  for (let i = 0; i < 30; i++) step(60);
  assert.equal(copies, 1, 'never under the minimum');

  // A refused scale-out (workload limit) is logged and not retried for 5 minutes.
  cpuPerCopy = share; roomFor = 1;
  step(60); step(60);
  const refused = audits.filter((a) => a.includes('FAILED')).length;
  assert.equal(refused, 1);
  step(60); step(60); assert.equal(audits.filter((a) => a.includes('FAILED')).length, 1, 'backing off');
  roomFor = 10; step(300); assert.ok(copies > 1, 'tries again after 5 minutes');

  // A service that hit its crash guard (failed) is left alone: scaling would reset the guard (final review 2026-12-12).
  state = 'failed'; const stuck = copies; cpuPerCopy = share; step(600); step(600); step(600);
  assert.equal(copies, stuck);
  state = 'steady';

  // Paused groups don't act.
  db.prepare('UPDATE scaling_groups SET enabled = 0').run();
  const before = copies; cpuPerCopy = share; step(600); step(600);
  assert.equal(copies, before);
});
