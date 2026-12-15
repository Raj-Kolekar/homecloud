// hc-netd's loops with a pretend hc-api and a pretend firewall (no iptables here).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Netd, RETRY_MS, WAIT_SEC } from '../src/netd.ts';
import type { NetdRuleset } from '@homecloud/shared';

const rules = (hash: string): NetdRuleset => ({ hash, filter: `*filter ${hash}`, nat: '*nat', chains: ['HC-VPC'] });

function setup(answers: (NetdRuleset | null | Error)[]) {
  const asked: (string | null)[] = [], reports: [string | null, boolean, string][] = [], did: string[] = [];
  const fw = { fail: null as Error | null, moved: false, busy: 0 };
  const netd = new Netd({
    rules: async (have, wait) => { asked.push(have); assert.equal(wait, WAIT_SEC); const a = answers.shift()!; if (a instanceof Error) throw a; return a; },
    report: async (h, ok, m) => { reports.push([h, ok, m]); },
  }, {
    apply: async (rs) => { assert.equal(fw.busy++, 0, 'never two iptables jobs at once'); await new Promise((r) => setTimeout(r, 20)); fw.busy--; if (fw.fail) throw fw.fail; did.push(`apply ${rs.hash}`); },
    fixJumps: async () => { assert.equal(fw.busy++, 0, 'never two iptables jobs at once'); await new Promise((r) => setTimeout(r, 5)); fw.busy--; did.push('jumps'); const m = fw.moved; fw.moved = false; return m; },
  }, () => {});
  return { netd, asked, reports, did, fw };
}

test('applies the first rules at once, then only when they change', async () => {
  const t = setup([rules('a1'), null, rules('b2')]);
  const slow = () => { let n = 0; return () => (n++ ? 25_000 : 0); }; // the request was really held open
  assert.equal(await t.netd.rulesOnce(), 0);
  assert.equal(await t.netd.rulesOnce(slow()), 0, 'nothing changed: ask again right away (the next request waits too)');
  assert.equal(await t.netd.rulesOnce(), 0);
  assert.deepEqual(t.asked, [null, 'a1', 'a1']);
  assert.deepEqual(t.did, ['apply a1', 'apply b2']);
  assert.deepEqual(t.reports, [['a1', true, 'applied 1 chain(s)'], ['b2', true, 'applied 1 chain(s)']], 'quiet while in sync');
});

test('an hc-api that answers the same rules without waiting does not cause a busy loop', async () => {
  const t = setup([rules('a1'), rules('a1'), null]);
  await t.netd.rulesOnce();
  assert.equal(await t.netd.rulesOnce(), RETRY_MS);
  assert.equal(await t.netd.rulesOnce(), RETRY_MS);
  assert.deepEqual(t.did, ['apply a1']);
});

test('after any failure it fetches and applies the whole rule set again', async () => {
  const t = setup([rules('a1'), rules('b2'), rules('b2'), new Error('fetch failed'), rules('b2')]);
  await t.netd.rulesOnce();
  t.fw.fail = new Error('iptables-restore (filter) exit 2');
  assert.equal(await t.netd.rulesOnce(), RETRY_MS);
  assert.deepEqual(t.reports.at(-1), ['a1', false, 'Error: iptables-restore (filter) exit 2']);
  t.fw.fail = null;
  await t.netd.rulesOnce();
  await t.netd.rulesOnce(); // hc-api restarted
  await t.netd.rulesOnce();
  assert.deepEqual(t.asked, [null, 'a1', null, 'b2', null], 'says nothing about what it runs after a failure');
  assert.deepEqual(t.did, ['apply a1', 'apply b2', 'apply b2']);
});

test('jumps removed by Docker are put back, never in the middle of an apply', async () => {
  const t = setup([rules('a1'), rules('b2')]);
  await t.netd.jumpsOnce();
  assert.deepEqual(t.did, [], 'nothing to guard before the first apply');
  await t.netd.rulesOnce();
  t.fw.moved = true;
  await Promise.all([t.netd.rulesOnce(), t.netd.jumpsOnce(), t.netd.jumpsOnce()]);
  assert.ok(t.reports.some(([, ok, m]) => ok && m === 'jumps restored'));
});
