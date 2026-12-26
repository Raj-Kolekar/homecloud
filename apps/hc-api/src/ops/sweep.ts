// The 12-hourly health sweep (owner request 2026-12-14). Checks every platform container and the checks hc-api already
// runs for /v1/platform/health (hc-agent freshness, hc-netd, hc-lb, Console), finds crashes since the last sweep
// (Docker restart count / OOM), takes only SAFE actions (restart one platform container), validates once, and writes
// everything to the fix log. Code fixes are not done here: the Claude scheduled run reads the result and the logs.
//
// Guards: no restart for hc-api itself or hc-ai (its GPU watchdog owns restarts, ADR-0010); no restart for a container
// Docker is already restarting (a crash loop: restarting it again only hides the cause); at most RESTARTS_PER_DAY sweep
// restarts per container; and nothing at all for a signature that reached the recurring-failure limit (escalated).
// User workloads in `failed` are listed only: the crash-loop guard parks them for the owner.
import type { PlatformHealthItem } from '@homecloud/shared';
import type { ContainerInspect, ContainerSummary } from '../docker.ts';
import { ESCALATE, type FixAction, type FixEntry, type FixLog } from './fixlog.ts';

export const RESTARTS_PER_DAY = 3;
const VALIDATE_MS = 120_000;
const VALIDATE_STEP_MS = 5_000;

export interface ComponentCheck { name: string; state: 'ok' | 'degraded' | 'down' | 'missing'; detail: string }
export interface Baseline { id: string; restartCount: number }

export interface SweepResult {
  slot: string;
  trigger: 'scheduled' | 'manual';
  startedAt: number;
  finishedAt: number;
  ok: boolean;
  components: ComponentCheck[];
  /** Fix-log entries written by this sweep. */
  findings: FixEntry[];
  /** Restart counts per container, to spot crashes before the next sweep. */
  baseline: Record<string, Baseline>;
  /** Lines mentioning an error/panic/fatal/exception per container in the 12 h before the sweep (VictoriaLogs). */
  errorLines: Record<string, number> | null;
  workloads: { failedInstances: string[]; failedServices: string[] };
}

export interface SweepDeps {
  containers: () => Promise<ContainerSummary[]>;
  inspect: (name: string) => Promise<ContainerInspect | null>;
  restart: (name: string) => Promise<void>;
  /** The /v1/platform/health items, fresh (not cached). */
  health: () => Promise<PlatformHealthItem[]>;
  workloads: () => { failedInstances: string[]; failedServices: string[] };
  errorLines?: (sinceMs: number) => Promise<Record<string, number>>;
  /** Platform containers that must exist (PLATFORM_SERVICES, plus hc-updater / hc-ai when configured). */
  expected: string[];
  /** Containers the sweep never restarts, with the reason. */
  noRestart: Record<string, string>;
  fixLog: FixLog;
  prev: SweepResult | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  validateMs?: number;
}

/** Health items that map onto a container the sweep may restart. hc-agent lives on Windows (the Claude run restarts it). */
const CHECK_CONTAINER: Record<string, string> = { console: 'hc-console', 'hc-lb': 'hc-lb', 'hc-netd': 'hc-netd' };

const checkLabel = (name: string) => (name === 'console' ? 'console (HTTP)' : `${name}${CHECK_CONTAINER[name] ? ' (check)' : ''}`);

/** recovered = already running again (a crash Docker restarted): recorded as action `none`. */
interface Problem { signature: string; component: string; summary: string; restart: boolean; why?: string; check?: string; recovered?: boolean }

export async function runSweep(d: SweepDeps, slot: string, trigger: SweepResult['trigger']): Promise<SweepResult> {
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const startedAt = now();
  const components: ComponentCheck[] = [];
  const problems: Problem[] = [];
  const baseline: Record<string, Baseline> = {};

  // ---- hc-api's own checks (Docker, hc-agent, hc-netd, hc-lb, Console)
  let health: PlatformHealthItem[] = [];
  try { health = await d.health(); } catch (e) { health = [{ name: 'hc-api checks', state: 'down', latencyMs: null, detail: String(e) }]; }
  for (const h of health) {
    if (h.name === 'hc-api') continue; // listed with the containers
    components.push({ name: checkLabel(h.name), state: h.state === 'ok' ? 'ok' : h.state === 'down' ? 'down' : 'degraded', detail: h.detail ?? (h.latencyMs !== null ? `${h.latencyMs} ms` : '') });
    if (h.state === 'ok') continue;
    if (h.name === 'hc-agent') {
      problems.push({ signature: `${h.state === 'down' ? 'down' : 'stale'}:hc-agent`, component: 'hc-agent', summary: `hc-agent (Windows) ${h.state}: ${h.detail ?? ''}`.trim(), restart: false, why: 'hc-agent runs on Windows; the Claude run restarts the HomeCloud-Agent task' });
    } else if (CHECK_CONTAINER[h.name]) {
      problems.push({ signature: `${h.state}:${h.name === 'console' ? 'console' : h.name}`, component: CHECK_CONTAINER[h.name]!, summary: `${h.name} check ${h.state}: ${h.detail ?? ''}`.trim(), restart: true, check: h.name });
    } else {
      problems.push({ signature: `${h.state}:${h.name.replace(/\s+/g, '-')}`, component: h.name, summary: `${h.name} ${h.state}: ${h.detail ?? ''}`.trim(), restart: false, why: 'not a container hc-api can restart' });
    }
  }

  // ---- every platform container
  let list: ContainerSummary[] = [];
  try { list = await d.containers(); } catch (e) { components.push({ name: 'docker (list)', state: 'down', detail: String(e).slice(0, 200) }); }
  // Only HomeCloud's own containers by name. A label is not proof: an image can carry `hc.platform` itself, and the sweep
  // would then restart a user's workload and copy its health-check text into the fix log (review 2026-12-27, M3).
  const names = [...new Set(d.expected)].sort();
  for (const name of list.length ? names : []) {
    let i: ContainerInspect | null = null;
    try { i = await d.inspect(name); } catch (e) { components.push({ name, state: 'degraded', detail: `inspect failed: ${String(e).slice(0, 120)}` }); continue; }
    if (!i) {
      components.push({ name, state: 'missing', detail: 'no such container' });
      problems.push({ signature: `missing:${name}`, component: name, summary: `${name} does not exist`, restart: false, why: 'hc-api cannot create platform containers; needs `docker compose up -d`' });
      continue;
    }
    baseline[name] = { id: i.id, restartCount: i.restartCount };
    const exit = `exit ${i.exitCode}${i.oomKilled ? ', out of memory' : ''}${i.error ? `, ${i.error}` : ''}`;
    if (i.status === 'restarting') {
      components.push({ name, state: 'down', detail: `crash loop (Docker restart #${i.restartCount}, last ${exit})` });
      problems.push({ signature: `crashloop:${name}`, component: name, summary: `${name} is in a crash loop (${exit}, ${i.restartCount} restarts)`, restart: false, why: 'Docker is already restarting it; another restart only hides the cause' });
      continue;
    }
    if (i.status !== 'running') {
      components.push({ name, state: 'down', detail: `${i.status} (${exit})` });
      problems.push({ signature: `down:${name}`, component: name, summary: `${name} is ${i.status} (${exit})`, restart: true });
      continue;
    }
    if (i.health === 'unhealthy') {
      components.push({ name, state: 'degraded', detail: `unhealthy${i.healthOutput ? `: ${i.healthOutput}` : ''}` });
      problems.push({ signature: `unhealthy:${name}`, component: name, summary: `${name} healthcheck failing${i.healthOutput ? `: ${i.healthOutput.slice(0, 160)}` : ''}`, restart: true });
      continue;
    }
    // Crashed and brought back by Docker since the last sweep (same container, higher restart count).
    const before = d.prev?.baseline[name];
    if (before && before.id === i.id && i.restartCount > before.restartCount) {
      const n = i.restartCount - before.restartCount;
      components.push({ name, state: 'ok', detail: `recovered; crashed ${n}× since last sweep (last ${exit})` });
      problems.push({ signature: `${i.oomKilled ? 'oom' : 'crashed'}:${name}`, component: name, summary: `${name} crashed ${n}× since the last sweep and Docker restarted it (last ${exit})`, restart: false, recovered: true, why: 'already running again; the Claude run reads its logs for the cause' });
      continue;
    }
    components.push({ name, state: 'ok', detail: `${i.health ?? 'running'}${i.restartCount ? ` · ${i.restartCount} Docker restarts in total` : ''}` });
  }
  // A container whose own check failed is restarted once, even if both its check and its healthcheck flagged it.
  const seenComponent = new Set<string>();

  // ---- act (safe actions only) and record
  const findings: FixEntry[] = [];
  const restarted: { entry: FixEntry; problem: Problem }[] = [];
  const dayAgo = now() - 86_400_000;
  for (const p of problems) {
    const st = d.fixLog.status(p.signature, now());
    const willEscalate = st.count + 1 >= ESCALATE.count;
    let action: FixAction = p.recovered ? 'none' : 'report-only';
    let fix = p.why ?? '';
    if (willEscalate) {
      fix = `seen ${st.count + 1}× in ${ESCALATE.days} days: not fixed again automatically, needs the owner`;
    } else if (p.restart) {
      const reason = d.noRestart[p.component];
      const recent = d.fixLog.recent(dayAgo).filter((e) => e.by === 'sweep' && e.action === 'restart' && e.component === p.component).length;
      if (reason) fix = reason;
      else if (recent >= RESTARTS_PER_DAY) fix = `restart limit: ${recent} sweep restarts of ${p.component} in 24 h`;
      else if (seenComponent.has(p.component)) fix = `${p.component} already restarted in this sweep`;
      else {
        try { await d.restart(p.component); action = 'restart'; fix = `restarted ${p.component}`; seenComponent.add(p.component); }
        catch (e) { fix = `restart failed: ${String(e).slice(0, 160)}`; }
      }
    }
    const entry = d.fixLog.record({ at: now(), slot, signature: p.signature, component: p.component, summary: p.summary, by: 'sweep', action, fix, validation: action === 'restart' ? 'pending' : 'n/a', validationDetail: '', commit: null });
    findings.push(entry);
    if (action === 'restart') restarted.push({ entry, problem: p });
  }

  // ---- validate once
  if (restarted.length) {
    const deadline = now() + (d.validateMs ?? VALIDATE_MS);
    const pending = new Map(restarted.map((r) => [r.entry.id, r]));
    const lastSeen = new Map<string, string>();
    while (pending.size) {
      await sleep(VALIDATE_STEP_MS);
      const fresh = [...pending.values()].some((r) => r.problem.check) ? await d.health().catch(() => [] as PlatformHealthItem[]) : [];
      for (const [id, r] of pending) {
        const i = await d.inspect(r.problem.component).catch(() => null);
        const containerOk = !!i && i.status === 'running' && (i.health === null || i.health === 'healthy');
        const checkOk = !r.problem.check || fresh.find((h) => h.name === r.problem.check)?.state === 'ok';
        lastSeen.set(id, !i ? 'container gone' : `${i.status}${i.health ? `/${i.health}` : ''}${r.problem.check ? `, check ${fresh.find((h) => h.name === r.problem.check)?.state ?? '?'}` : ''}`);
        if (containerOk && checkOk) {
          const e = d.fixLog.update(id, { validation: 'passed', validationDetail: `healthy ${Math.round((now() - startedAt) / 1000)} s into the sweep` });
          findings[findings.findIndex((f) => f.id === id)] = e;
          pending.delete(id);
        }
      }
      if (now() >= deadline) break;
    }
    for (const [id] of pending) {
      const e = d.fixLog.update(id, { validation: 'failed', validationDetail: `still ${lastSeen.get(id) ?? 'not healthy'} after ${Math.round((d.validateMs ?? VALIDATE_MS) / 1000)} s` });
      findings[findings.findIndex((f) => f.id === id)] = e;
    }
    // Refresh the component table for what was restarted.
    for (const r of restarted) {
      const e = findings.find((f) => f.id === r.entry.id)!;
      for (const c of components.filter((x) => x.name === r.problem.component || (r.problem.check && x.name === checkLabel(r.problem.check)))) {
        if (e.validation === 'passed' && c.state !== 'ok') { c.state = 'ok'; c.detail = `restarted by the sweep, healthy again (was: ${c.detail})`; }
      }
      const i = await d.inspect(r.problem.component).catch(() => null);
      if (i) baseline[r.problem.component] = { id: i.id, restartCount: i.restartCount };
    }
  }

  let errorLines: Record<string, number> | null = null;
  if (d.errorLines) errorLines = await d.errorLines(startedAt - 12 * 3_600_000).catch(() => null);
  const workloads = d.workloads();
  // ok = nothing happened at all. A restart that worked is still reported (something failed).
  const ok = findings.length === 0 && components.every((c) => c.state === 'ok');
  return { slot, trigger, startedAt, finishedAt: now(), ok, components, findings, baseline, errorLines, workloads };
}
