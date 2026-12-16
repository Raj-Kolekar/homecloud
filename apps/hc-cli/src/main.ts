#!/usr/bin/env node
// hc: the HomeCloud command line. Every request is signed with an API key (AWS Signature V4), the same way
// the aws CLI signs. Create a key in the Console (Settings → API keys), then:  hc configure
import { mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { signFor } from '@homecloud/shared/sigv4';

interface Conf { endpoint: string; keyId: string; secret: string }
const CONF_DIR = join(homedir(), '.homecloud');
const CONF = join(CONF_DIR, 'config.json');

const HELP = `hc: the HomeCloud command line

Setup
  hc configure --endpoint http://127.0.0.1:3001 --key-id HCAK... --secret ...
                (or set HC_ENDPOINT, HC_ACCESS_KEY_ID, HC_SECRET_ACCESS_KEY)
Stacks (key scope: stacks)
  hc stack validate -f template.yaml [--param K=V ...]
  hc stack preview  NAME -f template.yaml [--param K=V ...]
  hc stack deploy   NAME -f template.yaml [--param K=V ...] [--yes]
  hc stack list
  hc stack events   NAME
  hc stack delete   NAME [--yes]
Lists (key scope: read or stacks)
  hc instance ls | hc service ls | hc vpc ls | hc bucket ls | hc queue ls
Parameters and secrets (key scope: ssm / secretsmanager / read)
  hc ssm get NAME [--decrypt]      hc ssm put NAME VALUE [--secure] [--overwrite]
  hc secret get NAME
`;

// ------------------------------------------------------------------ args and config
const TAKES_VALUE = new Set(['endpoint', 'key-id', 'secret', 'file']);
function args(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  const params: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--param' || a === '-p') { const kv = argv[++i] ?? ''; const eq = kv.indexOf('='); if (eq < 1) die(`--param needs KEY=VALUE, got "${kv}"`); params[kv.slice(0, eq)] = kv.slice(eq + 1); }
    else if (a === '-f') flags.file = argv[++i] ?? '';
    else if (a.startsWith('--')) {
      const [n, inline] = a.slice(2).split(/=(.*)/s) as [string, string | undefined];
      if (!TAKES_VALUE.has(n)) { flags[n] = true; continue; }
      // The value may start with "-" (one generated secret in 64 does), so only another option counts as "missing".
      const v = inline ?? argv[++i];
      if (v === undefined || (inline === undefined && v.startsWith('--') && TAKES_VALUE.has(v.slice(2)))) die(`--${n} needs a value`);
      flags[n] = v;
    }
    else pos.push(a);
  }
  return { pos, flags, params };
}

function die(msg: string, code = 1): never { process.stderr.write(`hc: ${msg}\n`); process.exit(code); }

function conf(): Conf {
  let file: Partial<Conf> = {};
  try { file = JSON.parse(readFileSync(CONF, 'utf8')) as Partial<Conf>; } catch { /* none yet */ }
  const c = {
    endpoint: (process.env.HC_ENDPOINT ?? file.endpoint ?? 'http://127.0.0.1:3001').replace(/\/$/, ''),
    keyId: process.env.HC_ACCESS_KEY_ID ?? file.keyId ?? '', secret: process.env.HC_SECRET_ACCESS_KEY ?? file.secret ?? '',
  };
  if (!c.keyId || !c.secret) die('no API key yet. Create one in the Console (Settings → API keys), then run: hc configure --key-id ... --secret ...');
  return c;
}

// ------------------------------------------------------------------ HTTP
class ApiError extends Error { status: number; constructor(status: number, m: string) { super(m); this.status = status; } }

async function call<T>(method: string, path: string, body?: unknown, service = 'hc', extra: Record<string, string> = {}): Promise<T> {
  const c = conf();
  const u = new URL(c.endpoint);
  const prefix = u.pathname.replace(/\/$/, '');
  const [p, q] = path.split('?');
  const full = service === 'hc' ? `${prefix}${p}` : p!; // /aws lives at the origin root
  const query = Object.fromEntries(new URLSearchParams(q ?? ''));
  const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const headers: Record<string, string> = { host: u.host, ...(text ? { 'content-type': extra['content-type'] ?? 'application/json' } : {}), ...extra };
  const signed = signFor(service, { method, path: full, query, headers, body: text, creds: { accessKeyId: c.keyId, secretAccessKey: c.secret, region: 'home-1' } });
  let r: Response;
  try { r = await fetch(`${u.origin}${full}${q ? `?${q}` : ''}`, { method, headers: { ...headers, ...signed }, body: text || undefined, signal: AbortSignal.timeout(30_000) }); }
  catch (e) { die(`can't reach ${u.origin}: ${(e as Error).message}`); }
  const t = await r.text();
  let j: unknown = null;
  try { j = t ? JSON.parse(t) : null; } catch { /* not JSON */ }
  if (!r.ok) throw new ApiError(r.status, (j as { error?: string; message?: string } | null)?.error ?? (j as { message?: string } | null)?.message ?? (t.slice(0, 300) || `HTTP ${r.status}`));
  return j as T;
}
const aws = <T>(svc: 'ssm' | 'secretsmanager', target: string, body: object) =>
  call<T>('POST', '/aws', body, svc, { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': target });

// ------------------------------------------------------------------ output
const tty = process.stdout.isTTY;
const color = (n: number) => (s: string) => (tty ? `\x1b[${n}m${s}\x1b[0m` : s);
const green = color(32), red = color(31), yellow = color(33), dim = color(2), bold = color(1);
const tone = (s: string) => (s.endsWith('_IN_PROGRESS') ? yellow(s) : /FAILED|ROLLBACK/.test(s) ? red(s) : green(s));
function table(rows: Record<string, unknown>[], cols: string[]): void {
  if (rows.length === 0) { console.log(dim('(none)')); return; }
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)));
  console.log(bold(cols.map((c, i) => c.toUpperCase().padEnd(w[i]!)).join('  ')));
  for (const r of rows) console.log(cols.map((c, i) => String(r[c] ?? '').padEnd(w[i]!)).join('  '));
}
const time = (ts: number) => new Date(ts).toLocaleTimeString();

interface Change { logicalId: string; type: string; action: string; changed: string[]; note: string }
function showChanges(changes: Change[]): boolean {
  const real = changes.filter((c) => c.action !== 'None');
  if (real.length === 0) { console.log('No changes.'); return false; }
  const mark: Record<string, (s: string) => string> = { Add: green, Modify: yellow, Replace: red, Remove: red };
  for (const c of real) console.log(`  ${mark[c.action]!(c.action.padEnd(8))} ${c.logicalId.padEnd(18)} ${dim(c.type)}${c.changed.length ? `  (${c.changed.join(', ')})` : ''}${c.note ? dim(`  ${c.note}`) : ''}`);
  return true;
}

async function confirm(q: string, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) die('add --yes to go ahead without a prompt');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`${q} [y/N] `)).trim().toLowerCase();
  rl.close();
  return a === 'y' || a === 'yes';
}

interface StackEvent { ts: number; logicalId: string; type: string; status: string; reason: string }
interface Stack { id: string; name: string; status: string; statusReason: string | null; outputs: Record<string, string>; resources: { logicalId: string; type: string; physicalId: string | null; status: string; reason: string }[] }

/** Prints events as they happen until the stack settles. Exit code 0 only for a clean *_COMPLETE. */
async function follow(name: string, since: number, expectGone = false): Promise<never> {
  const seen = new Set<string>();
  for (;;) {
    let s: Stack & { events: StackEvent[] };
    try { s = await call('GET', `/v1/stacks/${encodeURIComponent(name)}`); }
    catch (e) { if (expectGone && e instanceof ApiError && e.status === 404) { console.log(green(`${name}: deleted`)); process.exit(0); } throw e; }
    for (const e of [...s.events].reverse()) {
      const k = `${e.ts}|${e.logicalId}|${e.status}`;
      if (e.ts < since || seen.has(k)) continue;
      seen.add(k);
      console.log(`${dim(time(e.ts))}  ${e.logicalId.padEnd(18)} ${tone(e.status.padEnd(28))} ${e.reason}`);
    }
    if (!s.status.endsWith('_IN_PROGRESS')) {
      for (const [k, v] of Object.entries(s.outputs)) console.log(`  ${bold(k)} = ${v}`);
      process.exit(/FAILED|ROLLBACK/.test(s.status) ? 1 : 0);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

// ------------------------------------------------------------------ commands
async function main(): Promise<void> {
  const { pos, flags, params } = args(process.argv.slice(2));
  const [group, cmd, name] = pos;
  const file = () => { if (typeof flags.file !== 'string' || !flags.file) die('-f <template file> is required'); try { return readFileSync(flags.file, 'utf8'); } catch (e) { die(`can't read ${flags.file}: ${(e as Error).message}`); } };
  const need = (v: string | undefined, what: string) => v || die(`missing ${what}. Run "hc help".`);

  if (!group || group === 'help' || flags.help) { process.stdout.write(HELP); return; }

  if (group === 'configure') {
    let old: Partial<Conf> = {};
    try { old = JSON.parse(readFileSync(CONF, 'utf8')) as Partial<Conf>; } catch { /* first time */ }
    const c: Conf = {
      endpoint: String(flags.endpoint ?? old.endpoint ?? 'http://127.0.0.1:3001'),
      keyId: String(flags['key-id'] ?? old.keyId ?? ''), secret: String(flags.secret ?? old.secret ?? ''),
    };
    if (!c.keyId || !c.secret) die('give --key-id and --secret (from the Console: Settings → API keys)');
    mkdirSync(CONF_DIR, { recursive: true });
    writeFileSync(CONF, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
    try { chmodSync(CONF, 0o600); } catch { /* Windows */ }
    console.log(`Saved ${CONF} (endpoint ${c.endpoint}, key ${c.keyId}).`);
    return;
  }

  if (group === 'stack') {
    if (cmd === 'list' || cmd === 'ls') {
      const l = await call<Stack[]>('GET', '/v1/stacks');
      table(l.map((s) => ({ name: s.name, status: s.status, resources: s.resources.length, reason: s.statusReason ?? '' })), ['name', 'status', 'resources', 'reason']);
      return;
    }
    if (cmd === 'validate') {
      const r = await call<{ ok: boolean; errors: string[]; resources: { logicalId: string; type: string; dependsOn: string[] }[] }>('POST', '/v1/stacks/validate', { template: file(), parameters: params });
      if (!r.ok) { for (const e of r.errors) console.log(red(`  ✗ ${e}`)); process.exit(1); }
      console.log(green('Template is valid.') + ' Creation order:');
      for (const x of r.resources) console.log(`  ${x.logicalId.padEnd(18)} ${dim(x.type)}${x.dependsOn.length ? dim(`  after ${x.dependsOn.join(', ')}`) : ''}`);
      return;
    }
    if (cmd === 'preview') {
      const r = await call<{ changes: Change[] }>('POST', '/v1/stacks/preview', { name: need(name, 'stack name'), template: file(), parameters: params });
      showChanges(r.changes);
      return;
    }
    if (cmd === 'deploy') {
      const n = need(name, 'stack name');
      const template = file();
      const pv = await call<{ changes: Change[] }>('POST', '/v1/stacks/preview', { name: n, template, parameters: params });
      console.log(`Change set for ${bold(n)}:`);
      if (!showChanges(pv.changes) && Object.keys(params).length === 0) return;
      if (!(await confirm('Deploy these changes?', flags.yes === true))) die('cancelled', 2);
      const since = Date.now() - 1000;
      await call('POST', '/v1/stacks', { name: n, template, parameters: params });
      return follow(n, since);
    }
    if (cmd === 'events') {
      const ev = await call<StackEvent[]>('GET', `/v1/stacks/${encodeURIComponent(need(name, 'stack name'))}/events`);
      for (const e of [...ev].reverse()) console.log(`${dim(new Date(e.ts).toLocaleString())}  ${e.logicalId.padEnd(18)} ${tone(e.status.padEnd(28))} ${e.reason}`);
      return;
    }
    if (cmd === 'delete') {
      const n = need(name, 'stack name');
      const s = await call<Stack>('GET', `/v1/stacks/${encodeURIComponent(n)}`);
      console.log(`Deleting ${bold(n)} removes ${s.resources.length} resource(s): ${s.resources.map((r) => r.logicalId).join(', ') || '(none)'}`);
      if (!(await confirm('Delete?', flags.yes === true))) die('cancelled', 2);
      const since = Date.now() - 1000;
      await call('DELETE', `/v1/stacks/${encodeURIComponent(n)}`);
      return follow(n, since, true);
    }
    die(`unknown stack command "${cmd ?? ''}". Run "hc help".`);
  }

  const lists: Record<string, [string, string[]]> = {
    instance: ['/v1/instances', ['name', 'state', 'size', 'image', 'ip']],
    service: ['/v1/services', ['name', 'state', 'desiredCount', 'image', 'size']],
    vpc: ['/v1/vpcs', ['name', 'id', 'cidr', 'subnets']],
    bucket: ['/v1/buckets', ['name', 'objects', 'bytes']],
    queue: ['/v1/queues', ['name', 'visible', 'inFlight', 'fifo']],
  };
  if (group in lists && (cmd === 'ls' || cmd === 'list')) {
    const [path, cols] = lists[group]!;
    table(await call<Record<string, unknown>[]>('GET', path), cols);
    return;
  }

  if (group === 'ssm') {
    if (cmd === 'get') {
      const r = await aws<{ Parameter: { Value: string; Type: string; Version: number } }>('ssm', 'AmazonSSM.GetParameter', { Name: need(name, 'parameter name'), WithDecryption: flags.decrypt === true });
      console.log(r.Parameter.Type === 'SecureString' && flags.decrypt !== true ? dim('(SecureString: add --decrypt to see it)') : r.Parameter.Value);
      return;
    }
    if (cmd === 'put') {
      const value = need(pos[3], 'value');
      const r = await aws<{ Version: number }>('ssm', 'AmazonSSM.PutParameter', { Name: need(name, 'parameter name'), Value: value, Type: flags.secure === true ? 'SecureString' : 'String', Overwrite: flags.overwrite === true });
      console.log(`${name}: version ${r.Version}`);
      return;
    }
  }
  if (group === 'secret' && cmd === 'get') {
    const r = await aws<{ SecretString: string }>('secretsmanager', 'secretsmanager.GetSecretValue', { SecretId: need(name, 'secret name') });
    console.log(r.SecretString);
    return;
  }
  die(`unknown command "${pos.join(' ')}". Run "hc help".`);
}

main().catch((e) => die(e instanceof ApiError ? `${e.message}${e.status === 403 ? ' (check the key’s scopes)' : ''}` : (e as Error).stack ?? String(e)));
