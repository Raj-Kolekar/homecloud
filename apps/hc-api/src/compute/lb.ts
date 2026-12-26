// The load balancer (hc-lb, Traefik v3). hc-api writes Traefik's config as a file into a shared volume; Traefik
// watches it, so Traefik needs no Docker access at all. hc-api reads which copies Traefik sees UP/DOWN from Traefik's
// API, which only answers HomeCloud's own Docker pool (not workloads in your subnets).
import { mkdirSync, renameSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export interface LbService { name: string; port: number; healthPath: string; servers: string[] }

/** HomeCloud's platform pool (Docker's address pool, 172.18.0.0/15). A VPC can't use it, so no workload gets Traefik's API
 *  (routes, backends). The whole 172.16.0.0/12 was allowed before, and a VPC may be 172.20.0.0/16 (review 2026-12-27, L4). */
const PLATFORM_POOL = ['172.18.0.0/15', '127.0.0.1/32'];

/** Traefik dynamic configuration. Written as JSON, which is valid YAML, so Traefik's YAML loader reads it. */
/** VPC endpoints: Traefik's `vpce` entrypoint (:80 on the subnets that have them) forwards to hc-api with a
 *  shared header, so hc-api knows the request really came through hc-lb and from which address. */
export function renderLb(services: LbService[], vpce: { token: string; hosts: readonly string[] } | null = null): string {
  const routers: Record<string, unknown> = {
    'hc-api-internal': { rule: 'PathPrefix(`/api`)', service: 'api@internal', entryPoints: ['internal'], middlewares: ['platform-only'] },
  };
  const middlewares: Record<string, unknown> = { 'platform-only': { ipAllowList: { sourceRange: PLATFORM_POOL } } };
  const lbServices: Record<string, unknown> = {};
  for (const s of [...services].sort((a, b) => a.name.localeCompare(b.name))) {
    if (s.servers.length === 0) continue; // no copies yet: Traefik answers 404 instead of erroring
    const id = `svc-${s.name}`;
    routers[id] = {
      rule: `Host(\`${s.name}.home.internal\`) || PathPrefix(\`/svc/${s.name}\`)`,
      service: id, entryPoints: ['web'], middlewares: [`${id}-strip`],
    };
    middlewares[`${id}-strip`] = { stripPrefix: { prefixes: [`/svc/${s.name}`] } };
    lbServices[id] = {
      loadBalancer: {
        servers: [...s.servers].sort().map((ip) => ({ url: `http://${ip}:${s.port}` })),
        healthCheck: { path: s.healthPath, interval: '3s', timeout: '2s' },
      },
    };
  }
  if (vpce) {
    routers['vpce'] = { rule: vpce.hosts.map((h) => `Host(\`${h}\`)`).join(' || '), service: 'vpce-api', entryPoints: ['vpce'], middlewares: ['vpce-mark', 'vpce-prefix'] };
    middlewares['vpce-mark'] = { headers: { customRequestHeaders: { 'X-HC-VPCE': vpce.token } } };
    middlewares['vpce-prefix'] = { addPrefix: { prefix: '/vpce' } };
    lbServices['vpce-api'] = { loadBalancer: { servers: [{ url: 'http://hc-api:3001' }], passHostHeader: true } };
  }
  // Traefik refuses an empty "services:" section, so only include what has entries.
  const http: Record<string, unknown> = { routers, middlewares };
  if (Object.keys(lbServices).length) http.services = lbServices;
  return JSON.stringify({ http }, null, 2) + '\n';
}

export class LbWriter {
  private dir: string | null;
  private lastHash: string | null = null;

  constructor(dir: string | null) {
    this.dir = dir;
    if (dir) {
      try { mkdirSync(dir, { recursive: true }); } catch { /* reported on first write */ }
      try { this.lastHash = hash(readFileSync(join(dir, 'dynamic.yml'), 'utf8')); } catch { /* first run */ }
    }
  }

  get enabled(): boolean { return this.dir !== null; }

  /** Atomic write (tmp + rename), only when the content changed. Returns true if it wrote. */
  write(text: string): boolean {
    if (!this.dir) return false;
    const h = hash(text);
    if (h === this.lastHash) return false;
    const tmp = join(this.dir, '.dynamic.yml.tmp');
    writeFileSync(tmp, text, { mode: 0o644 });
    renameSync(tmp, join(this.dir, 'dynamic.yml'));
    this.lastHash = h;
    return true;
  }
}

const hash = (t: string) => createHash('sha256').update(t).digest('hex');

/** server URL → 'UP' | 'DOWN', as Traefik's health checks see it. Empty map if Traefik can't be asked. */
export async function lbHealth(apiUrl: string | null): Promise<Map<string, 'UP' | 'DOWN'>> {
  const out = new Map<string, 'UP' | 'DOWN'>();
  if (!apiUrl) return out;
  try {
    const r = await fetch(`${apiUrl}/api/http/services`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return out;
    const list = (await r.json()) as { name: string; serverStatus?: Record<string, string> }[];
    for (const s of list) {
      for (const [url, st] of Object.entries(s.serverStatus ?? {})) out.set(url, st === 'UP' ? 'UP' : 'DOWN');
    }
  } catch { /* LB down or starting: health unknown, nothing gets replaced for it */ }
  return out;
}
