// hc-netd's two loops. Rules: one request to hc-api stays open and is answered the moment the rules change, so a change is
// in the firewall well under a second later (it used to ask every 5 s). Jumps: every 10 s it checks, locally, that our
// jumps are still on top, because a Docker restart can remove them and no hc-api event would tell us.
import type { NetdRuleset } from '@homecloud/shared';
import type { Firewall } from './firewall.ts';

export interface NetdApi {
  /** The rules, or null when they're still `have` after `waitSec`. Without `have` it answers at once. */
  rules(have: string | null, waitSec: number): Promise<NetdRuleset | null>;
  report(hash: string | null, ok: boolean, message: string): Promise<void>;
}
type Log = (level: string, msg: string, extra?: Record<string, unknown>) => void;

export const WAIT_SEC = 25;
export const RETRY_MS = 3000;
export const JUMPS_MS = 10_000;

export class Netd {
  private api: NetdApi;
  private fw: Firewall;
  private log: Log;
  /** Hash of the rules known to be in the firewall; null = not sure, so fetch and apply everything again. */
  applied: string | null = null;
  private failing = false;
  private last: Promise<unknown> = Promise.resolve();

  constructor(api: NetdApi, fw: Firewall, log: Log) {
    this.api = api;
    this.fw = fw;
    this.log = log;
  }

  /** One iptables job at a time: the two loops must not interleave. */
  private exclusive<T>(job: () => Promise<T>): Promise<T> {
    const p = this.last.then(job, job);
    this.last = p.catch(() => {});
    return p;
  }

  /** Waits for rules that differ from the applied ones and applies them. Returns how long to pause before the next call. */
  async rulesOnce(now: () => number = Date.now): Promise<number> {
    const asked = now(), have = this.applied;
    try {
      const rs = await this.api.rules(have, WAIT_SEC);
      if (rs && rs.hash !== this.applied) {
        await this.exclusive(() => this.fw.apply(rs));
        this.applied = rs.hash;
        const msg = `applied ${rs.chains.length} chain(s)`;
        this.log('info', msg, { hash: rs.hash, ms: now() - asked });
        await this.api.report(rs.hash, true, msg);
        this.recovered();
        return 0;
      }
      this.recovered();
      // An older hc-api doesn't wait and answers the same rules at once: don't turn that into a busy loop.
      return now() - asked < 1000 ? RETRY_MS : 0;
    } catch (e) {
      await this.failed(e);
      return RETRY_MS;
    }
  }

  async jumpsOnce(): Promise<void> {
    if (!this.applied) return; // nothing applied yet, or a failure the rules loop is already redoing
    try {
      if (!await this.exclusive(() => this.fw.fixJumps())) return;
      this.log('warn', 'jumps restored', { hash: this.applied });
      await this.api.report(this.applied, true, 'jumps restored');
    } catch (e) { await this.failed(e); }
  }

  private recovered(): void {
    if (this.failing) this.log('info', 'recovered');
    this.failing = false;
  }

  private async failed(e: unknown): Promise<void> {
    if (!this.failing) this.log('error', 'apply failed', { error: String(e) });
    this.failing = true;
    const was = this.applied;
    this.applied = null; // the firewall may be half-way: next time fetch and apply it whole
    await this.api.report(was, false, String(e).slice(0, 400));
  }
}
