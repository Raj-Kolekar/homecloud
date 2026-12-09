import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkName, suggestName } from '@homecloud/shared';

test('checkName: plain reasons and a one-click fix', () => {
  assert.deepEqual(checkName('home-vpc'), { ok: true, error: null, fix: null });
  assert.equal(checkName('').error, 'Enter a name.');
  assert.deepEqual(checkName('Test'), { ok: false, error: 'Use lowercase letters only.', fix: 'test' });
  assert.deepEqual(checkName('Test overlap'), { ok: false, error: 'Use dashes instead of spaces.', fix: 'test-overlap' });
  assert.equal(checkName('db_sg').error, 'Only letters, digits and dashes are allowed.');
  assert.equal(checkName('db_sg').fix, 'db-sg');
  assert.equal(checkName('1abc').error, 'Start with a letter.');
  assert.equal(checkName('a').error, 'Use at least 2 characters.');
  assert.equal(checkName('a'.repeat(32)).error, 'Keep it to 31 characters or fewer.');
  assert.equal(checkName('private', ['private']).error, '"private" is already used here.');
  assert.equal(checkName('Private', ['private']).fix, null, 'never suggest a name that is taken');
});

test('suggestName', () => {
  assert.equal(suggestName('  My DB!! '), 'my-db');
  assert.equal(suggestName('42'), '');
  assert.equal(suggestName('x'.repeat(40)).length, 31);
});
