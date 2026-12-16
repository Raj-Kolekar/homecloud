// "Build me a stack for…" (ADR-0010, update 2026-12-16). A 3B model can't write a correct 80-line template: it mixes in
// AWS types and forgets required properties. So the model only fills in a small form (what to run, how many copies, what
// to store); this file turns the form into a HomeCloud template, which is checked by the same rules as the Stacks page
// before anyone sees it. Pure functions, no I/O.
import { IMAGE_CATALOG, SIZES, SIZE_NAMES, checkBucketName, checkImageRef, checkVpc, suggestName, type NamedCidr, type SizeName } from '@homecloud/shared';
import { z } from 'zod';

// ------------------------------------------------------------------ typos
// Found live 2026-12-16: "can you give me a demo HC stck templeate" wasn't seen as a template request. People type fast, so
// the words that decide are matched with a small spelling tolerance. Only for deciding: the model gets the original text.
const WORDS = 'template templates stack stacks yaml cloudformation build create write generate give need want make deploy launch convert remove delete without website database postgres instance service server bucket queue worker backend redis cache alarm alarms alert alerts parameter secret password copies homecloud ubuntu container'.split(' ');
/** Real words that happen to be close to one of those. */
const REAL_WORDS = new Set('slack stock stick stuck snack shack stark stay staff start temple temples temperate text needs needed wants wanted made male take wake mark gave live five wrote white while bracket basket racket worked working works services serves severe serve sever cash coach copied copier alarmed alert later alter built guild build quite built lunch write wire server never bucket'.split(' '));
function near(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  // Edit distance where swapping two neighbours ("tempalte") counts as one slip.
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    const same = a[i - 1] === b[j - 1] ? 0 : 1;
    d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + same);
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
  }
  return d[a.length]![b.length]! <= max;
}
export function fixTypos(text: string): string {
  const known = new Set(WORDS);
  // Not inside image names, paths or identifiers (ghcr.io/me/shop:1.2, DB_HOST, WebSubnet).
  return text.replace(/(?<![\w./:@-])[A-Za-z]{4,16}(?![\w/:@]|[.-]\w)/g, (w) => {
    const l = w.toLowerCase();
    if (known.has(l) || REAL_WORDS.has(l)) return w;
    return WORDS.find((k) => k[0] === l[0] && near(l, k, k.length >= 7 ? 2 : 1)) ?? w;
  });
}

// ------------------------------------------------------------------ is this a template request?
const THING = /\b(templates?|stacks?|ya?ml|cloud ?formation|cfn|cft|infrastructure as code|iac)\b|\b(hc|home ?cloud)\b.*\bcode\b|\bcode\b.*\b(hc|home ?cloud)\b/i;
const MAKE = /\b(build|creat\w*|mak\w+|writ\w+|generat\w+|giv\w+|need|want\w*|design|draft|prepar\w+|provid\w+|launch\w*|deploy\w*|set ?up|convert\w*|fix\w*|correct\w*|code|show me|send)\b/i;
/** "How do stacks work?" is a question for the docs, not a request to write one. */
const ASKS_ABOUT = /^\s*(how|what|what's|why|when|where|which|who|does|do|did|is|are|was|explain|describe|list|tell me)\b/i;
const CHANGE = /\b(add|chang\w*|updat\w*|remov\w*|delet\w*|drop|replac\w*|instead|without|with|use|more|less|bigger|smaller|rename|also|increase|reduce|again|redo|fix\w*|correct\w*|wrong|errors?|invalid|code|template|yaml|cop(y|ies))\b/i;
const YES = /^\s*(yes|yeah|yep|yup|ok(ay)?|sure|please|go ahead|do it|correct|right|give( it)?( to)?( me)?)\b/i;
/** What the Stacks page prints when a template fails its check. */
const CHECKER = /Fix these first|Not valid YAML|\bis required\.|unknown (property|Type)|which is not a resource or parameter|has no attribute/i;
const PASTED = /^\s*Resources:\s*$/m;
/** "My stack failed to create the database" is a problem to explain, not a template to write. */
const TROUBLE = /\b(fail(s|ed|ing|ure)?|stuck|roll(ed|ing)? ?back|rollback|events?|status|doesn'?t|does not|not working|won'?t|can'?t|cannot)\b/i;
/** Asking for real AWS on purpose is not a HomeCloud template. */
const REAL_AWS = /\b(real aws|for aws|on aws|in aws|aws account)\b/i, NOT_AWS = /\b(home ?cloud|hc)\b|\bnot (for |on |in |an? )*aws\b/i;

/** "Give me a demo template" starts over; it doesn't change the one before. */
const FRESH = /\b(demo|sample|example|another|new|different|simple|basic)\b/i;
/** A whole template in someone's text. */
export const WHOLE_TEMPLATE = /AWSTemplateFormatVersion|^\s*Resources:\s*$/m;

const asksForTemplate = (t: string): boolean => {
  if (REAL_AWS.test(t) && !NOT_AWS.test(t)) return false;
  if (PASTED.test(t)) return true;
  // "demo stack" or "template for a website with a db" needs no verb.
  return THING.test(t) && (MAKE.test(t) || FRESH.test(t) || NAMES_WORK.test(t)) && !ASKS_ABOUT.test(t) && !TROUBLE.test(t);
};

/**
 * The requests that make up the template the user wants now, oldest first, or null when this isn't about writing one.
 * "yes", "I meant HomeCloud, not AWS", "add a bucket" and a pasted error all belong to the request before them.
 */
export function templateRequests(messages: { role: string; content: string }[]): string[] | null {
  // Each request, and whether the answer just before it was a template (then "a database and a bucket" means: add them).
  const users = messages.flatMap((m, i) => (m.role === 'user' ? [{ original: m.content, after: messages[i - 1]?.role === 'assistant' && /Type: HC::/.test(messages[i - 1]!.content) }] : []));
  const thread: string[] = [];
  for (const { original, after } of [...users].reverse()) {
    const u = fixTypos(original);
    const asks = asksForTemplate(u), complete = asks && (u.length >= 80 || PASTED.test(u) || FRESH.test(u) || NAMES_WORK.test(u));
    const refines = asks || CHECKER.test(u) || YES.test(u) || (!ASKS_ABOUT.test(u) && (CHANGE.test(u) || (after && !TROUBLE.test(u) && (NAMES_WORK.test(u) || wanted([u]).size > 0))));
    if (!complete && !refines) break;
    thread.unshift(original);
    if (complete) break;
  }
  if (!thread.some((u) => asksForTemplate(fixTypos(u)))) return null;
  // A pasted error list describes a template this replaces, not something to run.
  const useful = thread.filter((u) => PASTED.test(u) || !CHECKER.test(u));
  return useful.length ? useful : null;
}

// ------------------------------------------------------------------ the form the model fills in
export const ROLES = ['website', 'demo-app', 'api', 'worker', 'postgres', 'mysql', 'redis', 'toolbox', 'ubuntu', 'ai-model'] as const;
type Role = (typeof ROLES)[number];

const App = z.object({
  name: z.string().catch(''), role: z.enum(ROLES), image: z.string().catch(''), port: z.number().int().min(0).max(65535).catch(0),
  copies: z.number().int().catch(1), size: z.enum(['auto', ...SIZE_NAMES]).catch('auto'),
});
const Form = z.object({
  name: z.string().catch('my-stack'), apps: z.array(App.catch({ name: '', role: 'website', image: '', port: 0, copies: 1, size: 'auto' })).max(12).catch([]),
  buckets: z.array(z.string()).max(10).catch([]), queues: z.array(z.string()).max(10).catch([]),
  parameters: z.array(z.object({ name: z.string(), value: z.string() })).max(20).catch([]),
  secrets: z.array(z.string()).max(10).catch([]), featureFlags: z.array(z.string()).max(20).catch([]), alerts: z.boolean().catch(false),
});
export type StackForm = z.infer<typeof Form>;

const strings = { type: 'array', items: { type: 'string' } };
/** JSON schema given to Ollama as `format`: the model can only answer in this shape. */
export const FORM_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    apps: { type: 'array', items: {
      type: 'object', properties: { name: { type: 'string' }, role: { type: 'string', enum: ROLES }, image: { type: 'string' }, port: { type: 'integer' }, copies: { type: 'integer' }, size: { type: 'string', enum: ['auto', ...SIZE_NAMES] } },
      required: ['name', 'role', 'image', 'port', 'copies', 'size'],
    } },
    buckets: strings, queues: strings,
    parameters: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, value: { type: 'string' } }, required: ['name', 'value'] } },
    secrets: strings, featureFlags: strings, alerts: { type: 'boolean' },
  },
  required: ['name', 'apps', 'buckets', 'queues', 'parameters', 'secrets', 'featureFlags', 'alerts'],
} as const;

export const FORM_PROMPT = `You turn a request into a small JSON form that describes what to run. You never write YAML.
Read ALL the numbered requests; later ones change or correct earlier ones. Describe the final result.
- name: a short name for the whole thing, lowercase with dashes.
- apps: one entry per program to run. role is one of:
  website (a web page or site), demo-app (a tiny test app), api (a backend/API), worker (a background job with no port),
  postgres (any database unless MySQL or Redis is named), mysql, redis (a cache), toolbox (shell tools), ubuntu (a blank
  Linux machine), ai-model (Ollama on the GPU).
  image: only if the request names an exact image like myorg/app:1.2, otherwise "".
  port: only if the request names a port, otherwise 0. copies: 1 unless the request says how many.
  size: "auto" unless the request names one of ${SIZE_NAMES.join(', ')}.
- buckets: file storage, only if asked for. queues: job queues, only if asked for. parameters: plain settings with
  values, only if given. secrets: extra passwords or keys, only if asked for (a database gets its own). featureFlags:
  only if asked for. alerts: true only if the request asks for alarms, alerts or notifications.
Add nothing that wasn't asked for.

Example request: 1. a blog with a database  2. make it 3 copies and add a bucket for images
Example form: {"name":"blog","apps":[{"name":"web","role":"website","image":"","port":0,"copies":3,"size":"auto"},{"name":"db","role":"postgres","image":"","port":0,"copies":1,"size":"auto"}],"buckets":["images"],"queues":[],"parameters":[],"secrets":[],"featureFlags":[],"alerts":false}`;

export const formRequest = (requests: string[]): string => `Requests:\n${requests.map((r, i) => `${i + 1}. ${r.trim().slice(0, 4000)}`).join('\n')}`;

// Words that must be in the request for a part to be kept: a small model likes to fill every field. (Measured on the real
// model 2026-12-16: 17 of 17 templates valid, but with machines nobody asked for and a website turned into a private API.)
const SAID = {
  db: /\b(dbs?|dat\w{0,2}b\w{0,4}|postgres\w*|sql|mysql|mariadb|rds|aurora|store (the |my |some |user )?data|save (the |my |some |user )?data|three[- ]tier|3[- ]tier|wordpress)\b/i,
  redis: /\b(redis|cach\w+|valkey|memcached|elasticache|session store)\b/i,
  api: /\b(apis?|back[- ]?end|rest|graphql|micro-?services?|three[- ]tier|3[- ]tier)\b/i,
  worker: /\b(workers?|background|consumers?|cron|jobs?|batch|process(es|or|ing)?)\b/i,
  toolbox: /\b(tool ?box|busybox|shell|tools?)\b/i,
  ubuntu: /\b(ubuntu|linux|blank|vms?|virtual machines?|machines?)\b/i,
  ai: /\b(ai|llms?|ollama|gpu|models?)\b/i,
  bucket: /\b(buckets?|s3|files?|uploads?|images?|photos?|pictures?|videos?|documents?|storage|attachments?|assets?|object store)\b/i,
  queue: /\b(queues?|sqs|jobs?|background|messages?|async\w*)\b/i,
  param: /\b(param\w*|config\w*|settings?|ssm|variables?)\b/i,
  secret: /\b(secrets?|passwords?|api[- ]?keys?|tokens?|credentials?)\b/i,
  flag: /\b(flags?|app ?config|toggles?)\b/i,
  alert: /\b(alarms?|alerts?|notif\w+|monitor\w*|sns|topics?|tell me when|phone)\b/i,
};
type Part = keyof typeof SAID;
const ROLE_PART: Partial<Record<Role, Part>> = { postgres: 'db', mysql: 'db', redis: 'redis', worker: 'worker', toolbox: 'toolbox', ubuntu: 'ubuntu', 'ai-model': 'ai' };
const NAMES_WORK = new RegExp([SAID.db, SAID.redis, SAID.bucket, SAID.queue].map((r) => r.source).concat(['\\b(website|site|web|app|api|server|instance|service)\\b']).join('|'), 'i');
const TAKE_OUT = /\b(remov\w*|delet\w*|drop|without|get rid of|no|don'?t (need|want)|not need)\b/i;

/** Parts the requests ask for, in order: "remove the database" takes back an earlier "with a database". */
function wanted(requests: string[]): Set<Part> {
  const on = new Set<Part>();
  for (const r of requests) {
    for (const clause of r.split(/[,;.\n]|\b(?:and|but|with)\b/i)) {
      const out = TAKE_OUT.test(clause);
      for (const [k, re] of Object.entries(SAID) as [Part, RegExp][]) if (re.test(clause)) { if (out) on.delete(k); else on.add(k); }
    }
  }
  return on;
}

const NUMBERS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
function copiesSaid(requests: string[]): number | null {
  const all = [...requests.join('\n').matchAll(/\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:\w+\s+)?(?:cop(?:y|ies)|replicas?|web ?servers?|servers)\b/gi)];
  const last = all.at(-1)?.[1]?.toLowerCase();
  return last ? (NUMBERS.includes(last) ? NUMBERS.indexOf(last) : Number(last)) : null;
}

/** Reads the model's JSON and keeps only what the requests really mention. Never throws. */
export function readForm(json: string, requests: string[]): StackForm {
  let raw: unknown = {};
  try { raw = JSON.parse(json); } catch { /* an unusable form: the words in the request decide */ }
  const f = Form.parse(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {});
  const said = requests.join('\n'), want = wanted(requests.map(fixTypos));
  f.apps = f.apps.filter((a) => { const p = ROLE_PART[a.role]; return !p || want.has(p); }).map((a) => ({
    ...a,
    // No API was mentioned, so it's the thing people open in the browser.
    role: a.role === 'api' && !want.has('api') ? 'website' : a.role,
    image: a.image && said.includes(a.image) && checkImageRef(a.image).ok ? a.image : '', port: a.port && new RegExp(`\\b${a.port}\\b`).test(said) ? a.port : 0,
  }));
  // "Give me a demo": nothing says what to run, so show what HomeCloud does well: copies behind the load balancer.
  if (!want.size && !NAMES_WORK.test(fixTypos(said)) && !/\w:\d/.test(said)) { f.apps = [{ name: 'web', role: 'demo-app', image: '', port: 0, copies: 2, size: 'auto' }]; f.name = 'demo'; }
  // The database is what people ask for most; don't lose it if the model left it out.
  if (want.has('db') && !f.apps.some((a) => a.role === 'postgres' || a.role === 'mysql')) f.apps.push({ name: 'db', role: 'postgres', image: '', port: 0, copies: 1, size: 'auto' });
  // "make it 3 copies": the last number said wins, on the app people use, unless the model already put it somewhere.
  const copies = copiesSaid(requests.map(fixTypos)), many = f.apps.filter((a) => a.copies > 1);
  if (copies !== null && !f.apps.some((a) => a.copies === copies)) {
    const target = many[0] ?? f.apps.find((a) => a.role === 'website' || a.role === 'demo-app') ?? f.apps.find((a) => a.role === 'api' || a.role === 'worker');
    if (target) target.copies = copies;
  }
  if (!want.has('bucket')) f.buckets = [];
  if (!want.has('queue')) f.queues = [];
  f.parameters = want.has('param') ? f.parameters.filter((p) => !/flag/i.test(p.name)) : [];
  if (!want.has('secret')) f.secrets = [];
  if (!want.has('flag')) f.featureFlags = [];
  if (!want.has('alert')) f.alerts = false;
  if (!f.apps.length && !f.buckets.length && !f.queues.length && !f.parameters.length && !f.secrets.length && !f.featureFlags.length) f.apps = [{ name: 'web', role: 'website', image: '', port: 0, copies: 1, size: 'auto' }];
  // "website-template" and "template-stack" aren't names: every stack is one.
  const words = f.name.split(/[^A-Za-z0-9]+/).filter((w) => w && !/^(templates?|stacks?|yaml|homecloud|hc|aws)$/i.test(w));
  f.name = words.join('-') || (f.apps.some((a) => a.role === 'website') ? 'my-website' : 'my-stack');
  return f;
}

// ------------------------------------------------------------------ form → template
type Tier = 'public' | 'app' | 'data';
interface Preset { image: string; port: number | null; size: SizeName; tier: Tier; what: string }
const image = (kind: string) => IMAGE_CATALOG.find((i) => i.ref.startsWith(kind))!.ref;
const PRESETS: Record<Role, Preset> = {
  website: { image: image('nginx'), port: 80, size: 't.nano', tier: 'public', what: 'the website' },
  'demo-app': { image: image('traefik/whoami'), port: 80, size: 't.nano', tier: 'public', what: 'a demo web app' },
  api: { image: image('traefik/whoami'), port: 80, size: 't.nano', tier: 'app', what: 'the API' },
  worker: { image: image('busybox'), port: null, size: 't.nano', tier: 'app', what: 'a background worker' },
  postgres: { image: image('postgres'), port: 5432, size: 't.small', tier: 'data', what: 'a PostgreSQL database' },
  mysql: { image: image('postgres'), port: 5432, size: 't.small', tier: 'data', what: 'a PostgreSQL database' },
  redis: { image: image('redis'), port: 6379, size: 't.micro', tier: 'data', what: 'a Redis cache' },
  toolbox: { image: image('busybox'), port: null, size: 't.nano', tier: 'app', what: 'a small Linux toolbox' },
  ubuntu: { image: image('ubuntu:24.04'), port: null, size: 't.nano', tier: 'app', what: 'a blank Ubuntu machine' },
  'ai-model': { image: image('ollama'), port: 11434, size: 'g.small', tier: 'app', what: 'Ollama (AI models on the GPU)' },
};
const SUBNET: Record<Tier, { id: string; name: string; type: string; n: number }> = {
  public: { id: 'PublicSubnet', name: 'web', type: 'public', n: 1 }, app: { id: 'AppSubnet', name: 'app', type: 'private', n: 2 }, data: { id: 'DataSubnet', name: 'data', type: 'data', n: 3 },
};

/** A CIDR for the new VPC that nothing here uses yet. */
export function freeVpcCidr(existing: NamedCidr[]): string {
  for (let i = 50; i < 250; i++) { const c = `10.${i}.0.0/16`; if (checkVpc(c, existing).ok) return c; }
  return '10.50.0.0/16';
}

const listed = (a: string[]): string => a.join(', ').replace(/, ([^,]*)$/, ' and $1');
const q = (s: string): string => JSON.stringify(s); // a JSON string is a valid YAML string
const pascal = (s: string): string => s.split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join('').replace(/^\d+/, '').slice(0, 40);

export interface Built { name: string; yaml: string; makes: string[]; notes: string[]; memBytes: number; hasUrl: boolean }

/** `taken`: stacks that exist. Deploying under one of their names would update that stack, so another name is suggested. */
export function buildTemplate(f: StackForm, o: { cidr?: string; said?: string; taken?: string[] } = {}): Built {
  const cidr = o.cidr ?? '10.50.0.0/16', net = cidr.split('.').slice(0, 2).join('.'), said = o.said ?? '';
  let base = suggestName(f.name) || 'my-stack';
  while (base.length > 16 && base.includes('-')) base = base.slice(0, base.lastIndexOf('-')); // whole words only
  base = base.slice(0, 16);
  let name = base;
  for (let i = 2; o.taken?.includes(name); i++) name = `${base.slice(0, 15)}-${i}`;
  const out: string[] = [], makes: string[] = [], notes: string[] = [];
  const ids = new Set<string>(['Vpc', 'PublicSubnet', 'AppSubnet', 'DataSubnet', 'Copies', 'DbPassword', 'DbData', 'Alerts']);
  const unique = (want: string, taken: Set<string>, sep = '') => { let n = want, i = 2; while (taken.has(n)) n = `${want}${sep}${i++}`; taken.add(n); return n; };

  // ---- what to run
  const short = new Set<string>();
  const hasFront = f.apps.some((a) => PRESETS[a.role].tier === 'public');
  const apps = f.apps.slice(0, 12).map((a) => {
    const p = PRESETS[a.role], custom = !!a.image, stateful = p.tier === 'data' || a.role === 'ai-model';
    // Names become DNS names (<stack>-<app>.home.internal), at most 31 characters with the stack name.
    let base = suggestName(a.name.replace(new RegExp(`^${name}-?`), '')).slice(0, 10).replace(/-+$/, '');
    if (!base || base === name) base = { website: 'web', 'demo-app': 'web', postgres: 'db', mysql: 'db', redis: 'cache', 'ai-model': 'ai' }[a.role as string] ?? a.role;
    const part = unique(base, short, '-');
    const floor = custom ? 't.nano' : IMAGE_CATALOG.find((i) => i.ref === p.image)!.minSize;
    const gpuOk = a.size !== 'auto' && !!SIZES[a.size].gpu === !!SIZES[floor].gpu;
    const size: SizeName = a.size !== 'auto' && gpuOk && SIZES[a.size].memBytes >= SIZES[floor].memBytes ? a.size : custom ? 't.micro' : p.size;
    const port = custom ? a.port || p.port : a.role === 'worker' || a.role === 'toolbox' || a.role === 'ubuntu' ? a.port || null : p.port;
    return { ...a, p, custom, stateful, part, id: unique(pascal(part) || 'App', ids), image: a.image || p.image, size, port,
      // A name only works inside its own subnet, and only instances have one fixed address. So an API with several
      // copies sits next to the website, where its name works and reaches every copy.
      tier: (a.role === 'api' && a.copies > 1 && hasFront ? 'public' : p.tier) as Tier, copies: stateful ? 1 : Math.min(10, Math.max(1, a.copies)) };
  });
  const db = apps.find((a) => a.role === 'postgres' || a.role === 'mysql'), cache = apps.find((a) => a.role === 'redis');
  const dbs = apps.filter((a) => a.role === 'postgres' || a.role === 'mysql');
  const apis = apps.filter((a) => a.role === 'api' && a.port !== null);
  const inApp = apps.some((a) => a.tier === 'app');
  const front = apps.filter((a) => a.tier === 'public' && a.role !== 'api'), apiInside = apis.some((a) => a.tier === 'app');
  const isService = (a: (typeof apps)[number]) => a.tier === 'public' || a.copies > 1 || a.role === 'worker' || (a.role === 'api' && !hasFront);
  /** How `from` reaches `to`: by name in the same subnet, by private address across subnets. */
  const host = (from: (typeof apps)[number], to: (typeof apps)[number]) => `${to.id}.${from.tier === to.tier || isService(to) ? 'DnsName' : 'PrivateIp'}`;
  const tiers = (['public', 'app', 'data'] as Tier[]).filter((t) => apps.some((a) => a.tier === t));
  const queues = [...new Set(f.queues.map((x) => suggestName(x)).filter(Boolean))], buckets = [...new Set(f.buckets.map((x) => suggestName(x)).filter(Boolean))];
  const scaled = apps.filter((a) => a.copies > 1), copiesParam = scaled.length === 1;

  out.push(`Description: ${q(`${apps.length ? listed([...new Set(apps.map((a) => a.p.what))]) : 'Storage and settings'} on HomeCloud`.slice(0, 200))}`, '');
  if (copiesParam) out.push('Parameters:', '  Copies:', '    Type: Number', `    Default: ${scaled[0]!.copies}`, `    Description: How many copies of ${scaled[0]!.part} to keep running`, '');
  out.push('Resources:');
  const add = (id: string, type: string, props: string[]) => out.push(`  ${id}:`, `    Type: ${type}`, '    Properties:', ...props.map((x) => `      ${x}`), '');
  const full = (part: string) => `!Sub "\${HC::StackName}-${part}"`;

  // ---- network
  if (tiers.length) {
    const endpoints = queues.length > 0;
    add('Vpc', 'HC::EC2::VPC', [`Name: ${full('vpc')}`, `CidrBlock: ${cidr}`, ...(endpoints ? ['EnableEndpoints: true   # lets the apps reach sqs.home.internal'] : [])]);
    for (const t of tiers) add(SUBNET[t].id, 'HC::EC2::Subnet', ['VpcId: !Ref Vpc', `Name: ${SUBNET[t].name}`, `CidrBlock: ${net}.${SUBNET[t].n}.0/24`, `Type: ${SUBNET[t].type}`]);
    makes.push(`a network (VPC ${cidr}) with ${listed(tiers.map((t) => `a **${SUBNET[t].type}** subnet`))}`);
    // Least privilege: a tier accepts only the tier in front of it.
    const guard = (t: Tier, from: Tier[], list: typeof apps) => {
      const ports = [...new Set(list.map((a) => a.port).filter((x): x is number => x !== null))];
      if (!ports.length || !from.length) return;
      add(t === 'data' ? 'DataAccess' : 'AppAccess', 'HC::EC2::SecurityGroup', ['VpcId: !Ref Vpc', `GroupName: ${SUBNET[t].name}-access`, `Description: Only the ${from.map((x) => SUBNET[x].name).join(' and ')} subnet can connect`, 'Ingress:',
        ...from.flatMap((x) => ports.map((p) => `  - { Protocol: tcp, Port: ${p}, Source: ${net}.${SUBNET[x].n}.0/24 }`)), `SubnetIds: [!Ref ${SUBNET[t].id}]`]);
    };
    guard('app', front.length ? ['public'] : [], apps.filter((a) => a.tier === 'app'));
    // The API talks to the database when there is one; otherwise the website does.
    guard('data', inApp ? (apiInside || !front.length ? ['app'] : ['public', 'app']) : front.length ? ['public'] : [], apps.filter((a) => a.tier === 'data'));
  }

  // ---- settings and storage the apps use
  if (dbs.length) add('DbPassword', 'HC::SecretsManager::Secret', ['Name: !Sub "${HC::StackName}/db-password"', 'Description: Made by HomeCloud; nobody has to type it', 'GenerateSecretString: { PasswordLength: 24 }']);
  for (const b of buckets) {
    const bucket = checkBucketName(b.length < 3 ? `${b}-files` : b).ok ? b : 'files';
    const id = unique(`${pascal(bucket)}Bucket`, ids);
    add(id, 'HC::S3::Bucket', [`BucketName: ${full(bucket)}`, 'QuotaGiB: 1']);
    makes.push(`a **bucket** for ${bucket} (1 GiB limit)`);
  }
  const queueIds: { env: string; id: string }[] = [];
  for (const x of queues) {
    const id = unique(`${pascal(x)}Queue`, ids);
    add(id, 'HC::SQS::Queue', [`QueueName: ${full(x)}`, 'VisibilityTimeout: 30']);
    queueIds.push({ env: `${x.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_QUEUE_URL`, id });
    makes.push(`a **queue** called ${x}`);
  }
  for (const p of f.parameters) {
    const leaf = suggestName(p.name.split('/').at(-1) ?? ''); if (!leaf) continue;
    add(unique(`${pascal(leaf)}Parameter`, ids), 'HC::SSM::Parameter', [`Name: !Sub "/\${HC::StackName}/${leaf}"`, `Value: ${q(p.value.slice(0, 500) || 'change-me')}`]);
    makes.push(`a **parameter** \`/${name}/${leaf}\``);
  }
  for (const s of f.secrets) {
    const leaf = suggestName(s.split('/').at(-1) ?? ''); if (!leaf || (dbs.length && /^(db|database|postgres)/.test(leaf))) continue;
    add(unique(`${pascal(leaf)}Secret`, ids), 'HC::SecretsManager::Secret', [`Name: !Sub "\${HC::StackName}/${leaf}"`, 'GenerateSecretString: { PasswordLength: 24 }']);
    makes.push(`a **secret** \`${name}/${leaf}\` with a generated value`);
  }
  const flags = [...new Set(f.featureFlags.map((x) => suggestName(x)).filter(Boolean))];
  if (flags.length) {
    add(unique('Flags', ids), 'HC::AppConfig::Application', ['Name: !Sub "${HC::StackName}"', 'Environments: [production]', 'Profiles:', '  - Name: flags', '    Type: flags', `    Content: { ${flags.map((x) => `${x}: { enabled: false }`).join(', ')} }`, '    Deploy: true']);
    makes.push(`**feature flags**: ${flags.join(', ')} (off)`);
  }

  // ---- the apps themselves, databases first so the file reads in the order it's built
  for (const a of [...apps.filter((x) => x.stateful), ...apps.filter((x) => !x.stateful)]) {
    const props = [`Name: ${full(a.part)}`, `Image: ${a.image}`, `Size: ${a.size}`, `SubnetId: !Ref ${SUBNET[a.tier].id}`];
    if (a.port !== null) props.push(`Port: ${a.port}`);
    const env: string[] = [];
    if (dbs.includes(a)) env.push('POSTGRES_DB: app', 'POSTGRES_PASSWORD: !Sub "secret:${DbPassword}"', 'PGDATA: /var/lib/postgresql/data/pgdata');
    else if (!a.stateful && a.role !== 'toolbox' && a.role !== 'ubuntu') {
      const reachesData = a.tier === 'app' || a.role === 'api' || !apis.length;
      if (db && reachesData) env.push(`DB_HOST: !GetAtt ${host(a, db)}`, 'DB_NAME: app', 'DB_USER: postgres', 'DB_PASSWORD: !Sub "secret:${DbPassword}"');
      if (cache && reachesData) env.push(`REDIS_HOST: !GetAtt ${host(a, cache)}`);
      if (front.includes(a) && apis[0]) env.push(`API_URL: !Sub "http://\${${host(a, apis[0])}}:${apis[0].port}"`);
      for (const x of queueIds) env.push(`${x.env}: !GetAtt ${x.id}.QueueUrl`);
    }
    if (env.length) props.push('Environment:', ...env.map((e) => `  ${e}`));
    if (a.stateful && a.role !== 'redis') {
      const vol = unique(dbs[0] === a ? 'DbData' : `${a.id}Data`, dbs[0] === a ? new Set() : ids);
      add(vol, 'HC::EBS::Volume', [`Name: ${full(`${a.part}-data`)}`, `SizeGiB: ${a.role === 'ai-model' ? 10 : 2}`]);
      props.push('Volumes:', `  - { VolumeId: !Ref ${vol}, Path: ${a.role === 'ai-model' ? '/root/.ollama' : '/var/lib/postgresql/data'} }`);
    }
    // Only services get a web address and can have several copies; machines and databases are instances.
    const service = isService(a);
    if (service) props.splice(4, 0, `DesiredCount: ${a.copies > 1 && copiesParam ? '!Ref Copies' : a.copies}`);
    add(a.id, service ? 'HC::ECS::Service' : 'HC::EC2::Instance', props);
    makes.push(`**${a.part}**: ${a.p.what} (\`${a.image}\`, ${a.size}${a.copies > 1 ? `, ${a.copies} copies` : ''})${dbs.includes(a) ? ', with its data on a volume and a generated password' : a.tier === 'public' ? ', open in the browser' : ''}`);
  }

  // ---- alerts
  if (f.alerts) {
    add('Alerts', 'HC::SNS::Topic', [`TopicName: ${full('alerts')}`, 'Subscriptions: [{ Protocol: phone, Endpoint: me }]']);
    for (const a of apps) {
      const service = isService(a);
      add(unique(`${a.id}Down`, ids), 'HC::CloudWatch::Alarm', [`AlarmName: !Sub "\${HC::StackName}: ${a.part} is down"`, `Kind: ${service ? 'service-unhealthy' : 'instance-down'}`, `Target: !Ref ${a.id}`, `Comparison: "${service ? '>' : '<'}"`, `Threshold: ${service ? 0 : 1}`, 'ForMinutes: 1', 'TopicId: !Ref Alerts']);
    }
    makes.push(`**alarms** that push to your phone when ${apps.length > 1 ? 'one of them' : 'it'} goes down`);
  }

  // ---- outputs
  const outputs = [...front.map((a) => `  ${a.id}Url: { Value: !GetAtt ${a.id}.Url, Description: "The address path of ${a.part}" }`), ...apps.filter((a) => a.tier === 'data').map((a) => `  ${a.id}Address: { Value: !GetAtt ${a.id}.PrivateIp, Description: "Only works inside this VPC" }`)];
  if (outputs.length) out.push('Outputs:', ...outputs); else out.pop();

  // ---- what the user should know
  if (dbs.length && out.some((l) => /DB_HOST: .*PrivateIp/.test(l))) notes.push("`DB_HOST` is the database's private address. It can change if the database is stopped and started.");
  if (front.some((a) => a.role === 'website' && !a.custom)) notes.push(`\`${PRESETS.website.image}\` only shows a welcome page. Put your own site's image in \`Image\` and its port in \`Port\`.${db && !apis.length ? ' It already gets `DB_HOST`, `DB_NAME`, `DB_USER` and `DB_PASSWORD`.' : ''}`);
  if (front.some((a) => a.role === 'demo-app')) notes.push(`Open it and reload a few times: the page shows which copy answered.${apps.length === 1 ? ' Ask me to add a database, a bucket or alarms to see more.' : ''}`);
  if (apps.some((a) => (a.role === 'api' || a.role === 'worker') && !a.custom)) notes.push(`The ${apps.filter((a) => (a.role === 'api' || a.role === 'worker') && !a.custom).map((a) => a.part).join(' and ')} image is a stand-in. Replace \`Image\` with your own app.`);
  if (apps.some((a) => a.role === 'mysql')) notes.push("HomeCloud's ready-made database is PostgreSQL, so I used that instead of MySQL.");
  if (front.length && /\binst(an|na)\w*/i.test(said)) notes.push('The website is a **service**, not an instance, because only services get an address you can open in the browser.');
  if (name !== base) notes.push(`You already have a stack called \`${base}\`. Keep the name \`${name}\`: deploying under the old name would change that stack.`);
  for (const [re, text] of GAPS) if (re.test(said)) notes.push(text);
  return { name, yaml: out.join('\n').trimEnd(), makes, notes, memBytes: apps.reduce((n, a) => n + SIZES[a.size].memBytes * a.copies, 0), hasUrl: front.length > 0 };
}

/** AWS services people ask for that HomeCloud doesn't have, and what the template used instead. */
const GAPS: [RegExp, string][] = [
  [/\b(rds|aurora)\b/i, 'HomeCloud has no RDS. The database runs as an instance with its data on a volume.'],
  [/\b(lambda|serverless)\b/i, 'HomeCloud has no Lambda. Run that code as a service.'],
  [/\bdynamo ?db\b/i, 'HomeCloud has no DynamoDB. Use PostgreSQL or Redis.'],
  [/\b(eks|kubernetes|k8s)\b/i, 'HomeCloud has no Kubernetes. Services keep the copies running.'],
  [/\b(cloudfront|api gateway)\b/i, 'HomeCloud has no CloudFront or API Gateway. Its load balancer gives each public service an address.'],
  [/\b(auto ?scal\w+)\b/i, 'Auto scaling is not part of templates. Add it on the Auto Scaling groups page after the stack is ready.'],
];

/** The answer in the chat: the checked template, what it makes and how to run it. */
export function templateAnswer(b: Built, free: number | null): string {
  const mb = (n: number) => `${Math.round(n / 1024 ** 2)} MB`;
  return [
    'Here is a HomeCloud template. It passes the same check as the Stacks page.',
    `\`\`\`yaml\n${b.yaml}\n\`\`\``,
    `**It makes**\n${b.makes.map((m) => `- ${m}`).join('\n')}`,
    `**To deploy it**\n1. Open **Templates (Stacks)** and choose **Create stack**.\n2. Name it \`${b.name}\` and paste the template.\n3. Choose **Check and preview**, then **Create stack**.\n\nOr in a terminal, after saving it as \`${b.name}.yaml\`:\n\n\`\`\`bash\nhc stack deploy ${b.name} -f ${b.name}.yaml\n\`\`\``,
    b.memBytes || b.notes.length ? `**Good to know**\n${[
      ...(b.memBytes ? [free !== null && b.memBytes > free ? `It needs ${mb(b.memBytes)} of memory but only ${mb(free)} of your workload limit is free. Stop something first or raise the limit on the Hardware page.` : `It uses ${mb(b.memBytes)} of your workload memory limit.`] : []),
      ...b.notes].map((n) => `- ${n}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n');
}
