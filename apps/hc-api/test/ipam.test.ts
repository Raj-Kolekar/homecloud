import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkSubnet, checkVpc, cidr, containsIp, describe, gateway, ipToInt, intToIp, nextFreeSubnet, overlaps, parseCidr, usable,
} from '@homecloud/shared';

test('ip <-> int round trip, including the top of the range', () => {
  for (const ip of ['0.0.0.0', '10.10.1.25', '192.168.1.7', '255.255.255.255']) assert.equal(intToIp(ipToInt(ip)!), ip);
  assert.equal(ipToInt('256.1.1.1'), null);
  assert.equal(ipToInt('10.10.1'), null);
});

test('parseCidr: valid, normalised, and the misaligned hint', () => {
  const ok = parseCidr(' 10.10.0.0/16 ');
  assert.ok(ok.ok && ok.cidr.text === '10.10.0.0/16');
  const bad = parseCidr('10.10.1.5/24');
  assert.ok(!bad.ok && bad.hint === '10.10.1.0/24');
  assert.ok(!parseCidr('10.10.0.0').ok);
  assert.ok(!parseCidr('10.10.0.0/33').ok);
  assert.ok(parseCidr('0.0.0.0/0').ok);
  assert.ok(parseCidr('10.10.1.25/32').ok);
});

test('describe: sizes, gateway, usable (the networking PDF table)', () => {
  assert.deepEqual(describe(cidr('10.10.1.0/24')), {
    cidr: '10.10.1.0/24', firstIp: '10.10.1.0', lastIp: '10.10.1.255', size: 256, usable: 253, gateway: '10.10.1.1',
  });
  assert.equal(describe(cidr('10.10.0.0/16')).size, 65536);
  assert.equal(describe(cidr('10.10.8.0/22')).lastIp, '10.10.11.255');
  assert.equal(usable(cidr('10.10.1.0/28')), 13);
  assert.equal(gateway(cidr('10.10.1.1/32')), null);
});

test('overlaps and containsIp (practice questions 2 and 3)', () => {
  assert.ok(!overlaps(cidr('10.10.1.0/24'), cidr('10.10.2.0/24')));
  assert.ok(overlaps(cidr('10.10.0.0/16'), cidr('10.10.5.0/24')));
  assert.ok(overlaps(cidr('10.10.1.0/24'), cidr('10.10.1.128/25')));
  assert.ok(!overlaps(cidr('10.10.0.0/16'), cidr('10.20.0.0/16')));
  assert.ok(containsIp(cidr('10.10.2.0/24'), '10.10.2.37'));
  assert.ok(!containsIp(cidr('10.10.3.0/24'), '10.10.2.37'));
});

test('checkVpc: good block, overlaps, reserved ranges, size and private-range rules', () => {
  assert.ok(checkVpc('10.10.0.0/16', []).ok);
  const dup = checkVpc('10.10.0.0/16', [{ name: 'home-vpc', cidr: '10.10.0.0/16' }]);
  assert.ok(!dup.ok && dup.problems.some((p) => p.includes('home-vpc')));
  assert.ok(checkVpc('10.30.0.0/16', [{ name: 'home-vpc', cidr: '10.10.0.0/16' }]).ok);
  assert.ok(!checkVpc('10.20.0.0/16', []).ok, 'AWS VPC is reserved');
  assert.ok(!checkVpc('172.18.0.0/16', []).ok, 'Docker pool is reserved');
  assert.ok(!checkVpc('192.168.1.0/24', []).ok, 'home Wi-Fi is reserved');
  assert.ok(!checkVpc('10.0.0.0/8', []).ok, 'too big');
  assert.ok(!checkVpc('8.8.0.0/16', []).ok, 'public addresses');
  const mis = checkVpc('10.10.4.0/16', []);
  assert.ok(!mis.ok && mis.hint === '10.10.0.0/16');
});

test('checkSubnet: inside the VPC, size limits, sibling overlap', () => {
  const vpc = { name: 'home-vpc', cidr: '10.10.0.0/16' };
  const siblings = [{ name: 'public', cidr: '10.10.1.0/24' }];
  assert.ok(checkSubnet('10.10.2.0/24', vpc, siblings).ok);
  assert.ok(!checkSubnet('10.10.1.0/24', vpc, siblings).ok);
  assert.ok(!checkSubnet('10.11.0.0/24', vpc, siblings).ok);
  assert.ok(!checkSubnet('10.10.2.0/29', vpc, siblings).ok, 'smaller than /28');
  assert.ok(checkSubnet('10.10.2.0/28', vpc, siblings).ok);
});

test('nextFreeSubnet: skips used blocks, null when full', () => {
  assert.equal(nextFreeSubnet('10.10.0.0/16', []), '10.10.0.0/24');
  assert.equal(nextFreeSubnet('10.10.0.0/16', ['10.10.0.0/24', '10.10.1.0/24']), '10.10.2.0/24');
  assert.equal(nextFreeSubnet('10.10.0.0/16', ['10.10.0.0/23']), '10.10.2.0/24');
  assert.equal(nextFreeSubnet('10.10.1.0/24', ['10.10.1.0/24']), null);
  assert.equal(nextFreeSubnet('10.10.1.0/24', [], 26), '10.10.1.0/26');
});
