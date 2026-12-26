import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alarmQuery } from '@homecloud/shared';
import { openDb } from '../src/db.ts';
import { AlarmEvaluator, AlarmStore, step } from '../src/monitoring/alarms.ts';
import { renderMetrics } from '../src/monitoring/metrics.ts';

const base = { state: 'OK' as const, breach_since: null, comparison: '>' as const, threshold: 0, for_minutes: 1 };

test('alarm step: PENDING until the breach lasts "for N minutes", then ALARM once; back to OK notifies', () => {
  const t0 = 1_000_000;
  let s = step(base, 1, t0);
  assert.deepEqual(s, { state: 'PENDING', breachSince: t0, notify: false });
  s = step({ ...base, state: 'PENDING', breach_since: t0 }, 1, t0 + 30_000);
  assert.equal(s.state, 'PENDING');
  s = step({ ...base, state: 'PENDING', breach_since: t0 }, 1, t0 + 60_000);
  assert.deepEqual(s, { state: 'ALARM', breachSince: t0, notify: true });
  assert.equal(step({ ...base, state: 'ALARM', breach_since: t0 }, 2, t0 + 90_000).notify, false, 'no repeat push while still in ALARM');
  assert.deepEqual(step({ ...base, state: 'ALARM', breach_since: t0 }, 0, t0 + 120_000), { state: 'OK', breachSince: null, notify: true });
  assert.equal(step(base, null, t0).state, 'NO DATA');
  assert.equal(step({ ...base, for_minutes: 0 }, 5, t0).state, 'ALARM', '"for 0 minutes" fires at once');
});

test('alarm queries for presets', () => {
  assert.equal(alarmQuery('service-unhealthy', 'svc-12345678'), 'max(hc_service_desired_copies{service_id="svc-12345678"}) - max(hc_service_healthy_copies{service_id="svc-12345678"})');
  assert.equal(alarmQuery('instance-down', 'i-1"x'), 'max(hc_instance_up{instance_id="i-1x"})', 'quotes are stripped');
  assert.equal(alarmQuery('custom', null, 'max(up)'), 'max(up)');
  assert.equal(alarmQuery('on-battery', null), 'max(hc_host_on_battery)');
});

test('evaluator: history, audit and exactly one push per ALARM and per recovery', async () => {
  const db = openDb(':memory:');
  const store = new AlarmStore(db);
  const a = store.create({ name: 'web copies', kind: 'service-unhealthy', target: 'svc-12345678', comparison: '>', threshold: 0, forMinutes: 0 });
  let value: number | null = 0;
  const pushes: string[] = [];
  const audits: string[] = [];
  const ev = new AlarmEvaluator(store, async () => value, async (_r, to) => { pushes.push(to); }, (_a, action) => audits.push(action), { warn() {}, info() {} });
  await ev.run();
  assert.equal(store.row(a.id).state, 'OK');
  value = 2; await ev.run(); await ev.run();
  assert.equal(store.row(a.id).state, 'ALARM');
  value = 0; await ev.run();
  assert.equal(store.row(a.id).state, 'OK');
  assert.deepEqual(pushes, ['ALARM', 'OK']);
  assert.deepEqual(audits, ['AlarmFired', 'AlarmResolved']);
  assert.deepEqual(store.history(a.id).map((h) => `${h.from}→${h.to}`), ['ALARM→OK', 'OK→ALARM', 'NO DATA→OK']);
  assert.throws(() => store.create({ name: 'x', kind: 'instance-down', target: null, comparison: '<', threshold: 1, forMinutes: 1 }), /Pick the instance/);
});

test('metrics text: host gauges only when hc-agent is fresh; labels escaped', () => {
  const snap = {
    ts: Date.now(), agentVersion: 'x', host: { name: 'h', os: 'w', uptimeSec: 1 },
    cpu: { model: 'c', cores: 6, perCore: [1], total: 25, speedMhz: 1, tempC: null },
    memory: { totalBytes: 8e9, usedBytes: 4e9, wslVmBytes: null },
    disk: { mount: 'C:', totalBytes: 100, freeBytes: 25, wslVhdxBytes: null, ssdModel: null, ssdHealth: null },
    battery: { present: true, percent: 80, charging: true, onBattery: false, minutesLeft: null },
    network: { rxBps: 1, txBps: 2, tailscaleIp: null }, gpu: null, power: { profile: 'balanced', scheme: 'b' },
  };
  const t = renderMetrics({
    snapshot: snap as never, snapshotAgeSec: 2, wsl: { totalBytes: 4e9, availableBytes: 3e9 },
    containers: [{ name: 'hc-"x', kind: 'instance', resource: 'i-1', service: '', cpuCores: 0.12, memBytes: 1000 }],
    instances: [{ id: 'i-1', name: 'web-1', running: true }], services: [{ id: 'svc-1', name: 'web', desired: 3, healthy: 2 }],
    volumes: [{ id: 'vol-1', name: 'data', usedBytes: null, quotaBytes: 10 }], buckets: [{ name: 'photos', bytes: 5, objects: 1, quotaBytes: null }],
  });
  assert.match(t, /^hc_host_memory_used_ratio 0\.5$/m);
  assert.match(t, /^hc_host_disk_used_ratio 0\.75$/m);
  assert.match(t, /^hc_container_cpu_cores\{name="hc-\\"x",kind="instance",resource="i-1"\} 0\.12$/m);
  assert.match(t, /^hc_service_healthy_copies\{service_id="svc-1",service="web"\} 2$/m);
  assert.doesNotMatch(t, /hc_volume_used_bytes/, 'unknown values are left out, not 0');
  assert.doesNotMatch(t, /hc_bucket_quota_bytes/);
  const stale = renderMetrics({ snapshot: snap as never, snapshotAgeSec: 300, wsl: { totalBytes: 1, availableBytes: 1 }, containers: [], instances: [], services: [], volumes: [], buckets: [] });
  assert.doesNotMatch(stale, /hc_host_cpu_percent/);
  assert.match(stale, /^hc_agent_snapshot_age_seconds 300$/m);
});
