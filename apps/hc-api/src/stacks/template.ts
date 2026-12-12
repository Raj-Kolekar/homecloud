// Templates: YAML (or JSON) in CloudFormation's shape, with !Ref, !GetAtt and !Sub. Pure functions: parse, check,
// order by references, resolve values. The engine (engine.ts) does the work.
import { parse } from 'yaml';
import { resourceType, type TemplateCheck } from '@homecloud/shared';

export interface Template {
  Description?: string;
  Parameters?: Record<string, { Type?: 'String' | 'Number'; Default?: string | number; AllowedValues?: (string | number)[]; Description?: string }>;
  Resources: Record<string, { Type: string; Properties?: Record<string, unknown>; DependsOn?: string | string[] }>;
  Outputs?: Record<string, { Value: unknown; Description?: string }>;
}

const TAGS = [
  { tag: '!Ref', resolve: (s: string) => ({ Ref: s }) },
  { tag: '!GetAtt', resolve: (s: string) => ({ 'Fn::GetAtt': s.split('.') }) },
  { tag: '!Sub', resolve: (s: string) => ({ 'Fn::Sub': s }) },
];
export const PSEUDO = ['HC::StackName', 'HC::Region', 'AWS::StackName', 'AWS::Region'];
const LOGICAL = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

export class TemplateError extends Error {
  errors: string[];
  constructor(errors: string[]) { super(errors.join(' ')); this.errors = errors; }
}

/** Parse text to a template object; throws TemplateError with plain-word reasons. */
export function parseTemplate(text: string): Template {
  if (text.length > 200_000) throw new TemplateError(['The template is over 200 KB.']);
  let t: unknown;
  try { t = parse(text, { customTags: TAGS, maxAliasCount: 50 }); } catch (e) { throw new TemplateError([`Not valid YAML: ${(e as Error).message.split('\n')[0]}`]); }
  if (!t || typeof t !== 'object' || Array.isArray(t)) throw new TemplateError(['A template is a mapping with a "Resources" section.']);
  // The checks below walk the template recursively; a 200 KB file nested thousands deep would overflow the stack (L7).
  const depth = (v: unknown, d: number): number => {
    if (d > 40 || !v || typeof v !== 'object') return d;
    let m = d;
    for (const x of Object.values(v)) { m = Math.max(m, depth(x, d + 1)); if (m > 40) break; }
    return m;
  };
  if (depth(t, 0) > 40) throw new TemplateError(['The template is nested more than 40 levels deep.']);
  const tpl = t as Template;
  if (!tpl.Resources || typeof tpl.Resources !== 'object' || Object.keys(tpl.Resources).length === 0) throw new TemplateError(['Add a "Resources" section with at least one resource.']);
  return tpl;
}

// ------------------------------------------------------------------ references
type Found = { resource: string; attr: string | null };
/** Every resource (and attribute) a value points at. Parameters and pseudo parameters are not resources. */
export function refsIn(v: unknown, out: Found[] = []): Found[] {
  if (Array.isArray(v)) { for (const x of v) refsIn(x, out); return out; }
  if (!v || typeof v !== 'object') return out;
  const o = v as Record<string, unknown>;
  if (typeof o.Ref === 'string') { out.push({ resource: o.Ref, attr: null }); return out; }
  if (Array.isArray(o['Fn::GetAtt'])) { const [r, a] = o['Fn::GetAtt'] as string[]; out.push({ resource: String(r), attr: a ? String(a) : '' }); return out; }
  if (typeof o['Fn::Sub'] === 'string') {
    for (const m of (o['Fn::Sub'] as string).matchAll(/\$\{([A-Za-z0-9:]+)(?:\.([A-Za-z0-9]+))?\}/g)) out.push({ resource: m[1]!, attr: m[2] ?? null });
    return out;
  }
  for (const x of Object.values(o)) refsIn(x, out);
  return out;
}

export function dependsOn(tpl: Template, id: string): string[] {
  const r = tpl.Resources[id]!;
  const explicit = r.DependsOn ? (Array.isArray(r.DependsOn) ? r.DependsOn : [r.DependsOn]) : [];
  const implicit = refsIn(r.Properties ?? {}).map((f) => f.resource).filter((x) => x in tpl.Resources);
  return [...new Set([...explicit, ...implicit])];
}

/** Creation order (dependencies first). Throws on a cycle. */
export function order(tpl: Template): string[] {
  const out: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string, path: string[]) => {
    if (state.get(id) === 'done') return;
    if (state.get(id) === 'visiting') throw new TemplateError([`These resources wait on each other in a circle: ${[...path.slice(path.indexOf(id)), id].join(' → ')}.`]);
    state.set(id, 'visiting');
    for (const d of dependsOn(tpl, id)) visit(d, [...path, id]);
    state.set(id, 'done');
    out.push(id);
  };
  for (const id of Object.keys(tpl.Resources).sort()) visit(id, []);
  return out;
}

/** Everything wrong with a template, in one go (so people fix all of it at once). */
export function checkTemplate(text: string, given: Record<string, string> = {}): TemplateCheck & { template: Template | null } {
  let tpl: Template;
  try { tpl = parseTemplate(text); } catch (e) { return { ok: false, errors: (e as TemplateError).errors, parameters: [], resources: [], template: null }; }
  const errors: string[] = [];
  const params = Object.entries(tpl.Parameters ?? {});
  for (const [p, def] of params) {
    if (!LOGICAL.test(p)) errors.push(`Parameter "${p}": use letters and digits, starting with a letter.`);
    if (def.Type && def.Type !== 'String' && def.Type !== 'Number') errors.push(`Parameter ${p}: Type is String or Number.`);
    const v = given[p] ?? (def.Default !== undefined ? String(def.Default) : undefined);
    if (v === undefined) errors.push(`Parameter ${p} has no Default, so give it a value (--param ${p}=...).`);
    else if (def.Type === 'Number' && !Number.isFinite(Number(v))) errors.push(`Parameter ${p}: "${v}" is not a number.`);
    else if (def.AllowedValues && !def.AllowedValues.map(String).includes(v)) errors.push(`Parameter ${p}: "${v}" is not one of ${def.AllowedValues.join(', ')}.`);
  }
  for (const p of Object.keys(given)) if (!(p in (tpl.Parameters ?? {}))) errors.push(`Parameter ${p} is not declared in the template.`);
  const names = new Set([...Object.keys(tpl.Parameters ?? {}), ...PSEUDO]);
  for (const [id, r] of Object.entries(tpl.Resources)) {
    if (!LOGICAL.test(id)) { errors.push(`Resource "${id}": names use letters and digits, starting with a letter.`); continue; }
    if (!r || typeof r !== 'object') { errors.push(`Resource ${id}: needs Type and Properties.`); continue; }
    if (id in (tpl.Parameters ?? {})) errors.push(`${id} is both a parameter and a resource; rename one.`);
    const rt = resourceType(r.Type);
    if (!rt) { errors.push(`Resource ${id}: unknown Type "${r.Type}". HomeCloud has: HC::EC2::VPC, HC::EC2::Subnet, HC::EC2::SecurityGroup, HC::EC2::Instance, HC::ECS::Service, HC::S3::Bucket, HC::EBS::Volume, HC::SSM::Parameter, HC::SecretsManager::Secret, HC::SQS::Queue, HC::SNS::Topic, HC::CloudWatch::Alarm, HC::AppConfig::Application.`); continue; }
    const props = r.Properties ?? {};
    for (const k of rt.required) if (props[k] === undefined || props[k] === null || props[k] === '') errors.push(`Resource ${id} (${r.Type}): ${k} is required.`);
    for (const k of Object.keys(props)) if (!rt.required.includes(k) && !rt.optional.includes(k)) errors.push(`Resource ${id}: unknown property ${k} (allowed: ${[...rt.required, ...rt.optional].join(', ')}).`);
    for (const d of r.DependsOn ? (Array.isArray(r.DependsOn) ? r.DependsOn : [r.DependsOn]) : []) if (!(d in tpl.Resources)) errors.push(`Resource ${id}: DependsOn ${d}, which is not in the template.`);
    for (const f of refsIn(props)) checkRef(f, `Resource ${id}`);
  }
  for (const [o, out] of Object.entries(tpl.Outputs ?? {})) {
    if (out?.Value === undefined) errors.push(`Output ${o}: needs a Value.`);
    for (const f of refsIn(out?.Value)) checkRef(f, `Output ${o}`);
  }
  function checkRef(f: Found, where: string) {
    if (f.attr === null) { if (!(f.resource in tpl.Resources) && !names.has(f.resource)) errors.push(`${where}: refers to ${f.resource}, which is not a resource or parameter here.`); return; }
    const target = tpl.Resources[f.resource];
    if (!target) { errors.push(`${where}: refers to ${f.resource}.${f.attr}, but there is no resource ${f.resource}.`); return; }
    const rt = resourceType(target.Type);
    if (rt && !rt.attrs.includes(f.attr)) errors.push(`${where}: ${f.resource} (${target.Type}) has no attribute ${f.attr || '(empty)'}; it has ${rt.attrs.join(', ')}.`);
  }
  let ordered: string[] = [];
  if (errors.length === 0) { try { ordered = order(tpl); } catch (e) { errors.push(...(e as TemplateError).errors); } }
  if (Object.keys(tpl.Resources).length > 60) errors.push('Up to 60 resources per stack.');
  return {
    ok: errors.length === 0, errors, template: errors.length ? null : tpl,
    parameters: params.map(([name, d]) => ({ name, type: d.Type ?? 'String', default: d.Default !== undefined ? String(d.Default) : null, description: d.Description ?? '' })),
    resources: (ordered.length ? ordered : Object.keys(tpl.Resources)).map((id) => ({ logicalId: id, type: tpl.Resources[id]?.Type ?? '?', dependsOn: errors.length ? [] : dependsOn(tpl, id) })),
  };
}

// ------------------------------------------------------------------ resolving values
export interface Ctx {
  stackName: string;
  params: Record<string, string>;
  /** Physical id (for !Ref) and attributes of resources done so far. */
  resources: Map<string, { ref: string; attrs: Record<string, string> }>;
}
/** Marker for values not known yet (a change set preview of a resource that will be created). */
export const UNKNOWN = '{{unknown}}';

export function resolve(v: unknown, ctx: Ctx): unknown {
  if (Array.isArray(v)) return v.map((x) => resolve(x, ctx));
  if (!v || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  const one = (name: string, attr: string | null): string => {
    if (name === 'HC::StackName' || name === 'AWS::StackName') return ctx.stackName;
    if (name === 'HC::Region' || name === 'AWS::Region') return 'home-1';
    if (attr === null && name in ctx.params) return ctx.params[name]!;
    const r = ctx.resources.get(name);
    if (!r) return UNKNOWN;
    return attr === null ? r.ref : r.attrs[attr] ?? UNKNOWN;
  };
  if (typeof o.Ref === 'string') return one(o.Ref, null);
  if (Array.isArray(o['Fn::GetAtt'])) { const [r, a] = o['Fn::GetAtt'] as string[]; return one(String(r), String(a)); }
  if (typeof o['Fn::Sub'] === 'string') return (o['Fn::Sub'] as string).replace(/\$\{([A-Za-z0-9:]+)(?:\.([A-Za-z0-9]+))?\}/g, (_m, n: string, a?: string) => one(n, a ?? null));
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, resolve(x, ctx)]));
}

export const hasUnknown = (v: unknown): boolean => JSON.stringify(v ?? null).includes(UNKNOWN);

/** Parameter values with defaults filled in. */
export function paramValues(tpl: Template, given: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [p, d] of Object.entries(tpl.Parameters ?? {})) out[p] = given[p] ?? String(d.Default ?? '');
  return out;
}
