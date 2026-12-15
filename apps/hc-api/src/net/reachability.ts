// Reachability check: our small version of the AWS Reachability Analyzer.
// It doesn't simulate anything: it starts tiny throwaway busybox containers in the real Docker networks and
// tries a real TCP connection, so the answer reflects the firewall rules hc-netd actually applied.
import { randomBytes } from 'node:crypto';
import { cidr, contains, type ReachabilityResult } from '@homecloud/shared';
import { DockerError, type Docker } from '../docker.ts';
import { networkOf, type NetStore } from './store.ts';

const IMAGE = 'busybox:1.37';
const INTERNET = { host: '1.1.1.1', port: 80 };

export interface ReachOpts {
  /** Waits until hc-netd has applied the current rules: 'ok' at once, 'waited', or 'late' when it didn't in time. */
  firewallReady?: () => Promise<'ok' | 'waited' | 'late'>;
  /** The real error, for the log; the user gets plain words. */
  onError?: (e: unknown) => void;
}

/** Why the check itself couldn't run, in plain words (the raw error goes to the log). */
export function plainReason(e: unknown): string {
  if (e instanceof DockerError && e.message.startsWith('docker pull')) return `Couldn't download the small test image (${IMAGE}). Check the laptop's internet connection, then run the check again.`;
  if ((e as Error)?.name === 'TimeoutError') return 'Docker took too long to answer, usually because the laptop is short of memory for a moment. Run the check again.';
  return "The test containers couldn't be started. Run the check again; if it keeps happening, look in Logs for hc-api.";
}

/**
 * Dials up to 5 times while the answer is an instant "refused" (the listener may still be starting). A firewall DROP gives
 * no answer at all: nc then waits its full 3 s, and one such wait is enough to call it blocked.
 */
const dial = (host: string, port: number) =>
  `n=0; while [ $n -lt 5 ]; do s=$(date +%s); if nc -w 3 ${host} ${port} </dev/null >/dev/null 2>&1; then echo REACHABLE; exit 0; fi; `
  + `[ $(( $(date +%s) - s )) -ge 2 ] && break; n=$((n+1)); sleep 0.5; done; echo BLOCKED`;

export async function checkReachability(
  docker: Docker, store: NetStore, fromSubnetId: string, to: 'internet' | string, port: number | null, opts: ReachOpts = {},
): Promise<ReachabilityResult> {
  const started = Date.now();
  const from = store.subnetRow(fromSubnetId);
  const steps: string[] = [];
  const cleanup: string[] = [];
  const tag = randomBytes(3).toString('hex');
  const labels = { 'hc.probe': '1' };
  const toLabel = to === 'internet' ? 'the internet' : store.subnetRow(to).name;
  const result = (reachable: boolean, reason: string): ReachabilityResult => ({
    ok: true, from: from.name, to: toLabel, port, reachable, reason, durationMs: Date.now() - started, steps,
  });

  try {
    if (from.state !== 'available') return { ...result(false, `Subnet ${from.name} isn't ready (${from.state}).`), ok: false };
    await docker.ensureImage(IMAGE);
    steps.push(`probe image ${IMAGE} ready`);
    // A rule added a second ago may not be in the firewall yet; checking before it is would say "blocked" wrongly.
    const fw = await opts.firewallReady?.() ?? 'ok';
    if (fw !== 'ok') steps.push(fw === 'waited' ? 'waited for the firewall to apply your latest change' : 'firewall has not confirmed your latest change yet');

    let host = INTERNET.host;
    let p = INTERNET.port;
    if (to !== 'internet') {
      const target = store.subnetRow(to);
      if (target.state !== 'available') return { ...result(false, `Subnet ${target.name} isn't ready (${target.state}).`), ok: false };
      p = port ?? 80;
      const listener = await docker.runProbe({
        name: `hc-probe-${tag}-listen`, image: IMAGE, network: networkOf(target.id), labels,
        cmd: ['sh', '-c', `timeout 20 nc -l -p ${p} >/dev/null 2>&1; true`],
      });
      cleanup.push(listener.id);
      if (!listener.ip) throw new Error('listener got no IP address');
      host = listener.ip;
      steps.push(`listener on ${target.name} at ${host}:${p}`);
    } else {
      steps.push(`target ${host}:${p} (Cloudflare, on the internet)`);
    }

    const probe = await docker.runProbe({
      name: `hc-probe-${tag}-dial`, image: IMAGE, network: networkOf(from.id), labels,
      cmd: ['sh', '-c', dial(host, p)],
    });
    cleanup.push(probe.id);
    steps.push(`probe in ${from.name}${probe.ip ? ` at ${probe.ip}` : ''} dials ${host}:${p}`);
    const { logs } = await docker.waitAndLogs(probe.id, 20_000);
    const reachable = logs.includes('REACHABLE');

    if (reachable) return result(true, `Connected from ${from.name} to ${toLabel}${to === 'internet' ? '' : ` on port ${p}`}.`);
    if (to === 'internet' && from.type === 'data') return result(false, 'Blocked: data subnets have no route out of the VPC (by design).');
    if (to !== 'internet') {
      const target = store.subnetRow(to);
      if (target.vpc_id !== from.vpc_id) return result(false, 'Blocked: different VPCs are isolated from each other.');
      const sgIds = store.subnetView(target).securityGroupIds;
      if (sgIds.length > 0) {
        // Does any rule cover this source and port? Then the SG isn't what blocked it.
        const allowed = sgIds.flatMap((id) => store.sgView(store.sgRow(id)).rules).some((r) => {
          const portOk = r.protocol === 'all' || (r.protocol === 'tcp' && r.portFrom !== null && r.portTo !== null && p >= r.portFrom && p <= r.portTo);
          const srcs = r.source.startsWith('sg-') ? store.sgView(store.sgRow(r.source)).subnetIds.map((sid) => store.subnetRow(sid).cidr) : [r.source];
          return portOk && srcs.some((src) => contains(cidr(src), cidr(from.cidr)));
        });
        if (!allowed) return result(false, `Blocked by the security group(s) on ${target.name}: no rule allows ${from.cidr} on port ${p}.`);
        return result(false, `A security group rule allows ${from.cidr} on port ${p}, but nothing answered within 3 seconds.${fw === 'late' ? " The firewall hasn't confirmed your latest change yet; try again in a moment." : ''}`);
      }
    }
    return result(false, 'No connection within 3 seconds (blocked, or nothing answered).');
  } catch (e) {
    opts.onError?.(e);
    return { ...result(false, plainReason(e)), ok: false };
  } finally {
    for (const id of cleanup) await docker.removeContainer(id);
  }
}
