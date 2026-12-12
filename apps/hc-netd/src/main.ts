// hc-netd: the only HomeCloud part allowed to change the firewall (NET_ADMIN, host network namespace).
// Like hc-agent it PULLS: every 5 s it fetches the desired rule set from hc-api, and when the hash changes it
// replaces HomeCloud's own chains atomically with iptables-restore. It never touches Docker's chains, apart from
// keeping one jump at the top of DOCKER-USER (filter) and POSTROUTING (nat).
import { execFile, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import type { NetdRuleset } from '@homecloud/shared';

const run = promisify(execFile);
const API = (process.env.HC_API_URL ?? 'http://127.0.0.1:3001').replace(/\/$/, '');
const TOKEN = process.env.HC_AGENT_TOKEN ?? '';
const INTERVAL_MS = 5000;
if (TOKEN.length < 32) throw new Error('HC_AGENT_TOKEN missing (secrets/hc.env)');
const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

const log = (level: string, msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }));

function restore(table: 'filter' | 'nat', text: string): Promise<void> {
  // --noflush: only the chains declared in the text (ours) are replaced; Docker's rules are left alone.
  return new Promise((resolve, reject) => {
    const p = spawn('iptables-restore', ['--noflush', '--wait'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`iptables-restore (${table}) exit ${code}: ${err.trim()}`))));
    p.stdin.end(text);
  });
}

async function iptables(...args: string[]): Promise<string> {
  const { stdout } = await run('iptables', ['--wait', ...args]);
  return stdout;
}

/** Keeps `-j <chain>` as the FIRST rule of a built-in/Docker chain. Returns true when it had to fix something. */
async function ensureJumpFirst(table: string, parent: string, chain: string): Promise<boolean> {
  const rules = (await iptables('-t', table, '-S', parent)).split('\n').filter((l) => l.startsWith('-A '));
  if (rules[0] === `-A ${parent} -j ${chain}`) return false;
  for (const r of rules) if (r === `-A ${parent} -j ${chain}`) await iptables('-t', table, '-D', parent, '-j', chain);
  await iptables('-t', table, '-I', parent, '1', '-j', chain);
  return true;
}

async function removeStaleChains(desired: string[]): Promise<void> {
  const chains = (await iptables('-t', 'filter', '-S')).split('\n').filter((l) => l.startsWith('-N HC-SG-')).map((l) => l.slice(3));
  for (const c of chains) {
    if (desired.includes(c)) continue;
    await iptables('-t', 'filter', '-F', c);
    await iptables('-t', 'filter', '-X', c);
  }
}

async function report(hash: string | null, ok: boolean, message: string): Promise<void> {
  await fetch(`${API}/v1/netd/status`, { method: 'POST', headers, body: JSON.stringify({ hash, ok, message }), signal: AbortSignal.timeout(5000) }).catch(() => {});
}

let applied: string | null = null;
let lastReported = '';

async function tick(): Promise<void> {
  const res = await fetch(`${API}/v1/netd/ruleset`, { headers, signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`hc-api HTTP ${res.status}`);
  const rs = (await res.json()) as NetdRuleset;

  let changed = false;
  if (rs.hash !== applied) {
    // Declaring a chain in the restore text flushes it, so our chains are replaced as a whole (atomic per table).
    await restore('filter', rs.filter);
    await restore('nat', rs.nat);
    changed = true;
  }
  // Docker can re-create DOCKER-USER or add rules on restart: keep our jumps on top every time.
  const fixedFilter = await ensureJumpFirst('filter', 'DOCKER-USER', 'HC-VPC');
  const fixedNat = await ensureJumpFirst('nat', 'POSTROUTING', 'HC-NAT');
  if (changed) await removeStaleChains(rs.chains);
  applied = rs.hash;

  const msg = changed ? `applied ${rs.chains.length} chain(s)` : fixedFilter || fixedNat ? 'jumps restored' : 'in sync';
  const key = `${rs.hash}:${changed || fixedFilter || fixedNat}`;
  if (changed || fixedFilter || fixedNat || key !== lastReported) {
    log('info', msg, { hash: rs.hash });
    await report(rs.hash, true, msg);
    lastReported = key;
  } else {
    await report(rs.hash, true, 'in sync');
  }
}

const { stdout: version } = await run('iptables', ['--version']);
log('info', 'hc-netd starting', { api: API, iptables: version.trim() });
let failing = false;
for (;;) {
  try {
    await tick();
    writeFileSync('/tmp/hc-netd.ok', String(Date.now())); // the container healthcheck reads this (fresh = working)
    if (failing) log('info', 'recovered');
    failing = false;
  } catch (e) {
    if (!failing) log('error', 'apply failed', { error: String(e) });
    failing = true;
    await report(applied, false, String(e).slice(0, 400));
  }
  await new Promise((r) => setTimeout(r, INTERVAL_MS));
}
