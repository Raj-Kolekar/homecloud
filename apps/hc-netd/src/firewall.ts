// The iptables side of hc-netd. It only replaces HomeCloud's own chains and keeps one jump to them at the top of
// DOCKER-USER (filter) and POSTROUTING (nat); Docker's own rules are never touched.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { NetdRuleset } from '@homecloud/shared';

const run = promisify(execFile);

export interface Firewall {
  /** Replaces HomeCloud's chains with this rule set. */
  apply(rs: NetdRuleset): Promise<void>;
  /** Puts our jumps back on top if something moved or removed them. True when it had to. */
  fixJumps(): Promise<boolean>;
}

function restore(table: 'filter' | 'nat', text: string): Promise<void> {
  // --noflush: only the chains declared in the text (ours) are replaced; Docker's rules are left alone.
  return new Promise((resolve, reject) => {
    const p = spawn('iptables-restore', ['--noflush', '--wait'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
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

async function fixJumps(): Promise<boolean> {
  const filter = await ensureJumpFirst('filter', 'DOCKER-USER', 'HC-VPC');
  const nat = await ensureJumpFirst('nat', 'POSTROUTING', 'HC-NAT');
  return filter || nat;
}

export const hostFirewall: Firewall = {
  async apply(rs) {
    // Declaring a chain in the restore text flushes it, so our chains are replaced as a whole (atomic per table).
    await restore('filter', rs.filter);
    await restore('nat', rs.nat);
    await fixJumps();
    await removeStaleChains(rs.chains);
  },
  fixJumps,
};

export async function iptablesVersion(): Promise<string> {
  return (await run('iptables', ['--version'])).stdout.trim();
}
