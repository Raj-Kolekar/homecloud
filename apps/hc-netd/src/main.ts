// hc-netd: the only HomeCloud part allowed to change the firewall (NET_ADMIN, host network namespace).
// Like hc-agent it PULLS from hc-api and listens on nothing; see netd.ts for how it learns about changes at once.
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import type { NetdRuleset } from '@homecloud/shared';
import { hostFirewall, iptablesVersion } from './firewall.ts';
import { JUMPS_MS, Netd } from './netd.ts';

const API = (process.env.HC_API_URL ?? 'http://127.0.0.1:3001').replace(/\/$/, '');
const TOKEN = process.env.HC_AGENT_TOKEN ?? '';
if (TOKEN.length < 32) throw new Error('HC_AGENT_TOKEN missing (secrets/hc.env)');
const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

const log = (level: string, msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }));

const netd = new Netd({
  async rules(have, waitSec) {
    const res = await fetch(`${API}/v1/netd/ruleset${have ? `?have=${have}&wait=${waitSec}` : ''}`, { headers, signal: AbortSignal.timeout((have ? waitSec * 1000 : 0) + 10_000) });
    if (res.status === 204) return null;
    if (!res.ok) throw new Error(`hc-api HTTP ${res.status}`);
    return (await res.json()) as NetdRuleset;
  },
  async report(hash, ok, message) {
    await fetch(`${API}/v1/netd/status`, { method: 'POST', headers, body: JSON.stringify({ hash, ok, message }), signal: AbortSignal.timeout(5000) }).catch(() => {});
  },
}, hostFirewall, log);

log('info', 'hc-netd starting', { api: API, iptables: await iptablesVersion() });
void (async () => { for (;;) { await sleep(JUMPS_MS); await netd.jumpsOnce(); } })();
for (;;) {
  const pause = await netd.rulesOnce();
  if (netd.applied) writeFileSync('/tmp/hc-netd.ok', String(Date.now())); // the container healthcheck reads this (fresh = working)
  if (pause > 0) await sleep(pause);
}
