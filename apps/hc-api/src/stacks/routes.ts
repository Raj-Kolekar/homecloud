// /v1/stacks: validate, preview (change set), deploy, delete, events. Used by the Console and the hc CLI.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { checkStackName, RESOURCE_TYPES } from '@homecloud/shared';
import { HttpError } from '../net/store.ts';
import { checkTemplate } from './template.ts';
import type { StackEngine } from './engine.ts';

const Params = z.record(z.string().max(64), z.union([z.string().max(4096), z.number()]).transform(String)).default({});

export function registerStackRoutes(app: FastifyInstance, engine: StackEngine): void {
  const who = (req: FastifyRequest) => req.user!.username;
  const checked = (template: string, parameters: Record<string, string>) => {
    const c = checkTemplate(template, parameters);
    if (!c.ok) throw Object.assign(new HttpError(400, `The template has ${c.errors.length} problem${c.errors.length === 1 ? '' : 's'}: ${c.errors.join(' ')}`), { errors: c.errors });
    return c;
  };

  app.get('/v1/stacks/types', async () => RESOURCE_TYPES);
  app.get('/v1/stacks', async () => engine.list());
  app.get('/v1/stacks/:id', async (req) => {
    const { id } = z.object({ id: z.string().max(60) }).parse(req.params);
    const r = engine.row(id);
    return { ...engine.view(r), template: r.template, events: engine.events(r.id) };
  });
  app.get('/v1/stacks/:id/events', async (req) => {
    const { id } = z.object({ id: z.string().max(60) }).parse(req.params);
    return engine.events(engine.row(id).id);
  });

  /** Every problem at once, plus the parameters and the order resources would be made in. */
  app.post('/v1/stacks/validate', async (req) => {
    const b = z.object({ template: z.string().max(200_000), parameters: Params }).parse(req.body);
    const { template: _t, ...rest } = checkTemplate(b.template, b.parameters);
    return rest;
  });

  app.post('/v1/stacks/preview', async (req) => {
    const b = z.object({ name: z.string().max(40), template: z.string().max(200_000), parameters: Params }).parse(req.body);
    const n = checkStackName(b.name);
    if (!n.ok) throw new HttpError(400, `Stack name: ${n.error}`);
    const c = checked(b.template, b.parameters);
    return { changes: engine.changeSet(b.name, c.template!, b.parameters), parameters: c.parameters };
  });

  /** Create or update. Returns at once; follow progress with GET /v1/stacks/:id. */
  app.post('/v1/stacks', async (req) => {
    const b = z.object({ name: z.string().max(40), template: z.string().max(200_000), parameters: Params }).parse(req.body);
    const n = checkStackName(b.name);
    if (!n.ok) throw new HttpError(400, `Stack name: ${n.error}`);
    checked(b.template, b.parameters);
    return engine.deploy(who(req), b.name, b.template, b.parameters);
  });

  app.delete('/v1/stacks/:id', async (req) => {
    const { id } = z.object({ id: z.string().max(60) }).parse(req.params);
    return engine.remove(who(req), id);
  });
}
