// Phase 10 (ADR-0012): Auto Scaling groups for services. Target tracking on CPU, like ECS Service Auto Scaling:
//   desired = ceil(copies × average CPU ÷ target), kept within [min, max].
// - Every 30 s it reads the live CPU samples hc-api already collects (no extra Docker calls) and averages the last
//   few readings, so one spike doesn't add copies.
// - Scale out after 60 s, scale in only after 5 min and only when CPU is well under the target (no flapping),
//   one copy at a time.
// - The workload limit still applies: a refused scale-out waits 5 minutes before trying again (no retry loop).
// Every change is in the audit log under the group's id (its Activity tab).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { SCALING, SIZES, scalingProblem, type ScalingGroupView } from '@homecloud/shared';
import type { Db } from '../db.ts';
import { HttpError } from '../net/store.ts';
import type { ComputeStore } from './store.ts';
import type { ContainerSample } from '../monitoring/metrics.ts';
import { randomBytes } from 'node:crypto';

interface Row { id: string; name: string; service_id: string; min_count: number; max_count: number; target_cpu: number; enabled: number; last_scale_at: number | null; last_reason: string | null; created_by: string; created_at: number }
type Audit = (req: FastifyRequest | null, actor: string, action: string, resource: string | null, result: 'OK' | 'FAILED', detail?: string) => void;
export interface ScalerDeps { db: Db; store: ComputeStore; samples: () => ContainerSample[]; audit: Audit; kick: () => void; now?: () => number }

export class AutoScaler {
  private d: ScalerDeps;
  private readings = new Map<string, number[]>();
  private refusedAt = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  constructor(d: ScalerDeps) { this.d = d; }
  private now() { return this.d.now?.() ?? Date.now(); }

  rows(): Row[] { return this.d.db.prepare('SELECT * FROM scaling_groups ORDER BY name').all() as unknown as Row[]; }

  /** Average CPU of a service's copies, as % of what their size allows. null = no copies reporting. */
  cpuNow(serviceId: string): number | null {
    let size: number;
    try { const s = this.d.store.serviceRow(serviceId); size = SIZES[this.d.store.revision(serviceId, s.revision).size].cpus; } catch { return null; }
    const mine = this.d.samples().filter((x) => x.service === serviceId);
    if (!mine.length) return null;
    return (mine.reduce((n, x) => n + x.cpuCores, 0) / mine.length / size) * 100;
  }
  averageCpu(groupId: string): number | null {
    const r = this.readings.get(groupId);
    return r?.length ? r.reduce((a, b) => a + b, 0) / r.length : null;
  }

  /** One decision per group. Returns what changed (for tests). */
  tick(): { group: string; from: number; to: number }[] {
    const changes: { group: string; from: number; to: number }[] = [];
    const now = this.now();
    for (const g of this.rows()) {
      if (!g.enabled) continue;
      let svc;
      try { svc = this.d.store.serviceRow(g.service_id); } catch { continue; }
      if (svc.deleting) continue;
      // A failed service hit its crash guard (CLAUDE.md): scaling it would reset the guard. Wait for Retry.
      if (svc.state === 'failed') { this.readings.delete(g.id); continue; }
      const cpu = this.cpuNow(g.service_id);
      if (cpu !== null) this.readings.set(g.id, [...(this.readings.get(g.id) ?? []), cpu].slice(-SCALING.window));
      const avg = this.averageCpu(g.id);
      const current = svc.desired_count;
      let want = current, reason = '';
      if (current < g.min_count) { want = g.min_count; reason = `below the minimum of ${g.min_count}`; }
      else if (current > g.max_count) { want = g.max_count; reason = `above the maximum of ${g.max_count}`; }
      else if (avg !== null && (this.readings.get(g.id)?.length ?? 0) >= 2) {
        const since = now - (g.last_scale_at ?? 0);
        const target = Math.min(g.max_count, Math.max(g.min_count, Math.ceil((Math.max(current, 1) * avg) / g.target_cpu)));
        if (target > current && since >= SCALING.outCooldownSec * 1000) { want = target; reason = `CPU ${Math.round(avg)} % > target ${g.target_cpu} %`; }
        else if (target < current && avg < g.target_cpu * SCALING.inBelow && since >= SCALING.inCooldownSec * 1000) { want = current - 1; reason = `CPU ${Math.round(avg)} % < target ${g.target_cpu} %`; }
      }
      if (want === current) continue;
      if (want > current && now - (this.refusedAt.get(g.id) ?? 0) < 5 * 60_000) continue; // refused recently: wait
      try {
        this.d.store.scale(g.service_id, want);
      } catch (e) {
        this.refusedAt.set(g.id, now);
        this.d.audit(null, 'autoscaling', 'SetDesiredCapacity', g.id, 'FAILED', `${svc.name}: ${current} → ${want} refused: ${(e as Error).message}`);
        continue;
      }
      const detail = `${svc.name}: ${current} → ${want} copies (${reason})`;
      this.d.db.prepare('UPDATE scaling_groups SET last_scale_at = ?, last_reason = ? WHERE id = ?').run(now, detail, g.id);
      this.d.audit(null, 'autoscaling', 'SetDesiredCapacity', g.id, 'OK', detail);
      this.readings.set(g.id, []); // judge the new size on fresh readings
      changes.push({ group: g.id, from: current, to: want });
    }
    if (changes.length) this.d.kick();
    return changes;
  }

  start(): void { this.timer ??= setInterval(() => { try { this.tick(); } catch { /* next tick */ } }, 30_000); }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  view(g: Row): ScalingGroupView {
    let svc = null;
    try { svc = this.d.store.serviceRow(g.service_id); } catch { /* deleted */ }
    const v = svc ? this.d.store.serviceView(svc) : null;
    return {
      id: g.id, name: g.name, serviceId: g.service_id, serviceName: svc?.name ?? null, min: g.min_count, max: g.max_count, targetCpu: g.target_cpu,
      enabled: !!g.enabled, desired: svc?.desired_count ?? null, healthy: v ? v.copies.filter((c) => c.state === 'healthy').length : null, cpu: this.averageCpu(g.id) ?? this.cpuNow(g.service_id),
      lastScaleAt: g.last_scale_at, lastReason: g.last_reason, createdAt: g.created_at,
    };
  }
}

export function registerScalingRoutes(app: FastifyInstance, scaler: AutoScaler, d: { db: Db; audit: Audit; store: ComputeStore }) {
  const who = (req: FastifyRequest) => req.user!.username;
  const Name = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/, 'Name: 2–40 lowercase letters, digits or dashes, starting with a letter.');
  const Shape = z.object({ min: z.number().int(), max: z.number().int(), targetCpu: z.number().int() });
  const row = (id: string) => {
    const g = scaler.rows().find((x) => x.id === id);
    if (!g) throw new HttpError(404, 'No such Auto Scaling group.');
    return g;
  };
  const check = (b: { min: number; max: number; targetCpu: number }) => { const p = scalingProblem(b); if (p) throw new HttpError(400, p); };

  app.get('/v1/scaling-groups', async () => scaler.rows().map((g) => scaler.view(g)));
  app.get('/v1/scaling-groups/:id/activity', async (req) => {
    const { id } = z.object({ id: z.string().regex(/^asg-[0-9a-f]{8}$/) }).parse(req.params);
    return d.db.prepare('SELECT * FROM audit_log WHERE resource = ? ORDER BY id DESC LIMIT 50').all(row(id).id);
  });
  app.post('/v1/scaling-groups', async (req) => {
    const b = Shape.extend({ name: Name, serviceId: z.string().regex(/^svc-[0-9a-f]{8}$/) }).parse(req.body);
    check(b);
    const svc = d.store.serviceRow(b.serviceId);
    if (scaler.rows().some((g) => g.service_id === b.serviceId)) throw new HttpError(409, `${svc.name} already has an Auto Scaling group.`);
    if (scaler.rows().some((g) => g.name === b.name)) throw new HttpError(409, `There is already a group called ${b.name}.`);
    const id = `asg-${randomBytes(4).toString('hex')}`;
    d.db.prepare('INSERT INTO scaling_groups (id, name, service_id, min_count, max_count, target_cpu, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, b.name, b.serviceId, b.min, b.max, b.targetCpu, who(req), Date.now());
    d.audit(req, who(req), 'CreateAutoScalingGroup', id, 'OK', `${b.name} for ${svc.name}: ${b.min}–${b.max} copies, CPU target ${b.targetCpu} %`);
    scaler.tick(); // bring the service into [min, max] now
    return scaler.view(row(id));
  });
  app.put('/v1/scaling-groups/:id', async (req) => {
    const { id } = z.object({ id: z.string().regex(/^asg-[0-9a-f]{8}$/) }).parse(req.params);
    const g = row(id);
    const b = Shape.extend({ enabled: z.boolean() }).partial().parse(req.body);
    const next = { min: b.min ?? g.min_count, max: b.max ?? g.max_count, targetCpu: b.targetCpu ?? g.target_cpu };
    check(next);
    d.db.prepare('UPDATE scaling_groups SET min_count = ?, max_count = ?, target_cpu = ?, enabled = ? WHERE id = ?').run(next.min, next.max, next.targetCpu, (b.enabled ?? !!g.enabled) ? 1 : 0, id);
    d.audit(req, who(req), 'UpdateAutoScalingGroup', id, 'OK', `${next.min}–${next.max} copies, CPU target ${next.targetCpu} %${b.enabled === false ? ', paused' : b.enabled ? ', resumed' : ''}`);
    scaler.tick();
    return scaler.view(row(id));
  });
  app.delete('/v1/scaling-groups/:id', async (req) => {
    const { id } = z.object({ id: z.string().regex(/^asg-[0-9a-f]{8}$/) }).parse(req.params);
    const g = row(id);
    d.db.prepare('DELETE FROM scaling_groups WHERE id = ?').run(id);
    d.audit(req, who(req), 'DeleteAutoScalingGroup', id, 'OK', `${g.name}: the service keeps its current copies`);
    return { deleted: id };
  });
}
