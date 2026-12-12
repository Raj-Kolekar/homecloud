// The long-lived PowerShell session must survive its process dying at a bad moment (2026-12-11: a write into a
// PowerShell that was just killed was an uncaught 'error' event and stopped the whole agent). Windows only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PowerShellSession } from '../src/powershell.ts';

test('powershell session: a killed process costs one query, never the agent', { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
  const ps = new PowerShellSession();
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => uncaught.push(e);
  process.on('uncaughtException', onUncaught);
  try {
    assert.equal(await ps.json<number>('1 + 1'), 2);

    // Kill it and send the next query straight away, before the exit event has arrived.
    (ps as unknown as { proc: { kill: () => void } }).proc.kill();
    await ps.json<number>('2 + 2').catch(() => null);

    // A timed-out query kills the session too; the next one must start a fresh process.
    await assert.rejects(ps.json('Start-Sleep -Seconds 20; 1', 1500), /timed out/);
    assert.equal(await ps.json<number>('3 + 3'), 6);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(uncaught, []);
  } finally {
    process.off('uncaughtException', onUncaught);
    ps.close();
  }
});

test('powershell session: a failed start (e.g. out of memory) rejects the query instead of crashing', { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
  const ps = new PowerShellSession();
  const saved = { Path: process.env.Path, PATH: process.env.PATH };
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => uncaught.push(e);
  process.on('uncaughtException', onUncaught);
  try {
    process.env.Path = ''; process.env.PATH = ''; // powershell.exe can't be found -> spawn emits 'error'
    await assert.rejects(ps.json('1'), /powershell/);
    Object.assign(process.env, saved);
    assert.equal(await ps.json<number>('1 + 1'), 2);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(uncaught, []);
  } finally {
    Object.assign(process.env, saved);
    process.off('uncaughtException', onUncaught);
    ps.close();
  }
});
