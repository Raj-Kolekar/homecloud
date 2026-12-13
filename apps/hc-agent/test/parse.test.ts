import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CpuInfo } from 'node:os';
import { cpuPercents, nextInterval, overlayToProfile, parseBattery, parseNvidiaSmi, rate } from '../src/parse.ts';

test('nextInterval: follows hc-api, within 1–30 s; an older hc-api without nextMs keeps 2 s', () => {
  assert.equal(nextInterval({ ok: true, nextMs: 10_000 }), 10_000);
  assert.equal(nextInterval({ ok: true, nextMs: 2000 }), 2000);
  assert.equal(nextInterval({ ok: true }), 2000);
  assert.equal(nextInterval(null), 2000);
  assert.equal(nextInterval({ nextMs: 5 }), 1000);
  assert.equal(nextInterval({ nextMs: 3_600_000 }), 30_000);
  assert.equal(nextInterval({ nextMs: 'soon' }), 2000);
});

const cpu = (user: number, idle: number): CpuInfo => ({ model: 'x', speed: 3000, times: { user, nice: 0, sys: 0, idle, irq: 0 } });

test('cpuPercents: per core and total', () => {
  const r = cpuPercents([cpu(0, 0), cpu(0, 0)], [cpu(50, 50), cpu(0, 100)]);
  assert.deepEqual(r.perCore, [50, 0]);
  assert.equal(r.total, 25);
});

test('cpuPercents: missing previous sample gives 0', () => {
  assert.deepEqual(cpuPercents([], [cpu(10, 10)]).perCore, [0]);
});

test('parseNvidiaSmi: real output line', () => {
  assert.deepEqual(parseNvidiaSmi('NVIDIA GeForce GTX 1650 Ti, 3, 412, 4096, 46\r\n'), {
    name: 'NVIDIA GeForce GTX 1650 Ti', utilPct: 3, memUsedMB: 412, memTotalMB: 4096, tempC: 46,
  });
});

test('parseNvidiaSmi: garbage or temperature N/A', () => {
  assert.equal(parseNvidiaSmi(''), null);
  assert.equal(parseNvidiaSmi('No devices were found'), null);
  assert.equal(parseNvidiaSmi('GPU, 1, 2, 3, [N/A]')?.tempC, null);
});

test('parseBattery: on AC, full', () => {
  const b = parseBattery({ EstimatedChargeRemaining: 100, BatteryStatus: 2, EstimatedRunTime: 71582788 });
  assert.deepEqual(b, { present: true, percent: 100, charging: false, onBattery: false, minutesLeft: null });
});

test('parseBattery: discharging with an estimate', () => {
  const b = parseBattery({ EstimatedChargeRemaining: 64, BatteryStatus: 1, EstimatedRunTime: 130 });
  assert.equal(b.onBattery, true);
  assert.equal(b.minutesLeft, 130);
});

test('parseBattery: no battery', () => {
  assert.equal(parseBattery(null).present, false);
});

test('overlayToProfile', () => {
  assert.equal(overlayToProfile('00000000-0000-0000-0000-000000000000'), 'balanced');
  assert.equal(overlayToProfile('DED574B5-45A0-4F42-8737-46345C09C238'), 'performance');
  assert.equal(overlayToProfile('something-else'), 'unknown');
});

test('rate: bytes per second, never negative', () => {
  assert.equal(rate(1000, 3000, 2000), 1000);
  assert.equal(rate(5000, 10, 1000), 0);
});
