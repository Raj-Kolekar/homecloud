// /v1/dashboards: custom dashboards (AWS: CloudWatch dashboards). Kept as one JSON list in the settings table (no
// migration). Widgets only hold a MetricsQL query; the charts load through /v1/monitoring/range like every other chart.
import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { checkDashboardName, DashboardInput, MAX_DASHBOARDS, type DashboardView } from '@homecloud/shared';
import { getSetting, setSetting, type Db } from '../db.ts';
import { HttpError } from '../net/store.ts';

type Audit = (req: FastifyRequest | null, actor: string, action: string, resource: string | null, result: 'OK' | 'FAILED', detail?: string) => void;

const KEY = 'dashboards';
const Id = z.object({ id: z.string().regex(/^db-[0-9a-f]{8}$/) });

export function registerDashboardRoutes(app: FastifyInstance, d: { db: Db; audit: Audit; now?: () => number }) {
  const now = d.now ?? Date.now;
  const who = (req: FastifyRequest) => req.user!.username;
  const all = (): DashboardView[] => getSetting<DashboardView[]>(d.db, KEY, []);
  const save = (list: DashboardView[]) => setSetting(d.db, KEY, list);
  const find = (id: string) => {
    const x = all().find((b) => b.id === id);
    if (!x) throw new HttpError(404, 'No such dashboard (it may have been deleted).');
    return x;
  };
  const checked = (body: unknown, others: DashboardView[]) => {
    const b = DashboardInput.parse(body);
    const name = b.name.trim();
    const e = checkDashboardName(name, others.map((o) => o.name)).error;
    if (e) throw new HttpError(400, `Name: ${e}`);
    const ids = new Set(b.widgets.map((w) => w.id));
    if (ids.size !== b.widgets.length) throw new HttpError(400, 'Two widgets have the same id.');
    return { name, widgets: b.widgets };
  };

  app.get('/v1/dashboards', async () => all().sort((a, b) => a.name.localeCompare(b.name)));
  app.get('/v1/dashboards/:id', async (req) => find(Id.parse(req.params).id));

  app.post('/v1/dashboards', async (req, reply) => {
    const list = all();
    if (list.length >= MAX_DASHBOARDS) throw new HttpError(400, `You can have up to ${MAX_DASHBOARDS} dashboards; delete one first.`);
    const b = checked(req.body, list);
    const t = now();
    const x: DashboardView = { id: `db-${randomBytes(4).toString('hex')}`, ...b, createdAt: t, updatedAt: t, createdBy: who(req) };
    save([...list, x]);
    d.audit(req, who(req), 'PutDashboard', x.id, 'OK', `created "${x.name}" with ${x.widgets.length} widget(s)`);
    reply.code(201);
    return x;
  });

  app.put('/v1/dashboards/:id', async (req) => {
    const { id } = Id.parse(req.params);
    const cur = find(id);
    const list = all();
    const b = checked(req.body, list.filter((o) => o.id !== id));
    const x: DashboardView = { ...cur, ...b, updatedAt: now() };
    save(list.map((o) => (o.id === id ? x : o)));
    d.audit(req, who(req), 'PutDashboard', id, 'OK', `"${x.name}": ${x.widgets.length} widget(s)`);
    return x;
  });

  app.delete('/v1/dashboards/:id', async (req) => {
    const { id } = Id.parse(req.params);
    const cur = find(id);
    save(all().filter((o) => o.id !== id));
    d.audit(req, who(req), 'DeleteDashboards', id, 'OK', `deleted "${cur.name}"`);
    return { ok: true };
  });
}
