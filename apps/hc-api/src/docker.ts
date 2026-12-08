// Minimal Docker Engine API client. hc-api never touches /var/run/docker.sock directly: it talks to
// docker-socket-proxy, which only allows the endpoint groups listed in stacks/console.yml (ADR-0004).
export interface ContainerSummary { id: string; name: string; image: string; state: string; status: string; service: string | null }
export interface DiskUsage { images: number; containers: number; buildCache: number; volumes: number }

export class Docker {
  private base: string;

  constructor(base: string) {
    this.base = base;
  }

  private async req<T>(method: string, path: string, timeoutMs = 10_000): Promise<T> {
    const res = await fetch(`${this.base}${path}`, { method, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`docker ${method} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  async ping(): Promise<number> {
    const t = performance.now();
    const res = await fetch(`${this.base}/_ping`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return Math.round(performance.now() - t);
  }

  async version(): Promise<string> {
    return (await this.req<{ Version: string }>('GET', '/version')).Version;
  }

  async containers(labelFilter?: string): Promise<ContainerSummary[]> {
    const filters = labelFilter ? `&filters=${encodeURIComponent(JSON.stringify({ label: [labelFilter] }))}` : '';
    const list = await this.req<{ Id: string; Names: string[]; Image: string; State: string; Status: string; Labels: Record<string, string> }[]>(
      'GET', `/containers/json?all=1${filters}`,
    );
    return list.map((c) => ({
      id: c.Id.slice(0, 12),
      name: (c.Names[0] ?? '').replace(/^\//, ''),
      image: c.Image,
      state: c.State,
      status: c.Status,
      service: c.Labels['hc.platform'] ?? null,
    }));
  }

  async restart(name: string): Promise<void> {
    await this.req('POST', `/containers/${encodeURIComponent(name)}/restart?t=10`, 30_000);
  }

  async diskUsage(): Promise<DiskUsage> {
    const df = await this.req<{
      Images: { Containers: number; Size: number; SharedSize: number }[] | null;
      Containers: { State: string; SizeRw?: number }[] | null;
      BuildCache: { InUse: boolean; Size: number }[] | null;
      Volumes: { UsageData?: { RefCount: number; Size: number } }[] | null;
    }>('GET', '/system/df', 30_000);
    return {
      // Only what a prune would actually free: unused images, stopped containers, idle build cache.
      images: (df.Images ?? []).filter((i) => i.Containers === 0).reduce((a, i) => a + Math.max(0, i.Size - Math.max(0, i.SharedSize)), 0),
      containers: (df.Containers ?? []).filter((c) => c.State !== 'running').reduce((a, c) => a + (c.SizeRw ?? 0), 0),
      buildCache: (df.BuildCache ?? []).filter((b) => !b.InUse).reduce((a, b) => a + b.Size, 0),
      volumes: 0, // never pruned: volumes hold user data
    };
  }

  async prune(): Promise<number> {
    let freed = 0;
    // Never remove containers HomeCloud manages (label hc.id): a stopped instance is still the user's.
    const keep = encodeURIComponent(JSON.stringify({ 'label!': ['hc.id'] }));
    const c = await this.req<{ SpaceReclaimed?: number }>('POST', `/containers/prune?filters=${keep}`, 60_000);
    freed += c?.SpaceReclaimed ?? 0;
    const i = await this.req<{ SpaceReclaimed?: number }>('POST', `/images/prune?filters=${encodeURIComponent(JSON.stringify({ dangling: ['false'] }))}`, 120_000);
    freed += i?.SpaceReclaimed ?? 0;
    const b = await this.req<{ SpaceReclaimed?: number }>('POST', '/build/prune', 120_000);
    freed += b?.SpaceReclaimed ?? 0;
    return freed;
  }
}
