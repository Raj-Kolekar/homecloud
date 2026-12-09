// Minimal Docker Engine API client. hc-api never touches /var/run/docker.sock directly: it talks to
// docker-socket-proxy, which only allows the endpoint groups listed in stacks/console.yml (ADR-0004).
export interface ContainerSummary { id: string; name: string; image: string; state: string; status: string; service: string | null }
export interface DiskUsage { images: number; containers: number; buildCache: number; volumes: number }
export const GATEWAY_MODE = 'nat-unprotected';

export interface DockerNetwork { id: string; name: string; labels: Record<string, string>; subnet: string | null; gateway: string | null; internal: boolean; bridge: string | null; gatewayMode: string | null }

export class DockerError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Docker log streams are framed: 8-byte header (stream, 0, 0, 0, size×4) then the payload. */
function demux(buf: Buffer): string {
  let out = '';
  let i = 0;
  while (i + 8 <= buf.length) {
    const size = buf.readUInt32BE(i + 4);
    out += buf.subarray(i + 8, i + 8 + size).toString('utf8');
    i += 8 + size;
  }
  return out || buf.toString('utf8');
}

export class Docker {
  private base: string;

  constructor(base: string) {
    this.base = base;
  }

  private async req<T>(method: string, path: string, timeoutMs = 10_000, body?: unknown): Promise<T> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      signal: AbortSignal.timeout(timeoutMs),
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new DockerError(res.status, `docker ${method} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    const text = await res.text();
    return (text && text.trimStart().startsWith('{') || text.trimStart().startsWith('[') ? JSON.parse(text) : text) as T;
  }

  // ------------------------------------------------------------ networks (Phase 2)
  async networks(label: string): Promise<DockerNetwork[]> {
    const f = encodeURIComponent(JSON.stringify({ label: [label] }));
    const list = await this.req<{ Id: string; Name: string; Labels: Record<string, string>; IPAM: { Config: { Subnet?: string; Gateway?: string }[] }; Internal: boolean; Options: Record<string, string> }[]>(
      'GET', `/networks?filters=${f}`,
    );
    return list.map((n) => ({
      id: n.Id, name: n.Name, labels: n.Labels ?? {}, subnet: n.IPAM?.Config?.[0]?.Subnet ?? null, gateway: n.IPAM?.Config?.[0]?.Gateway ?? null,
      internal: n.Internal, bridge: n.Options?.['com.docker.network.bridge.name'] ?? null,
      gatewayMode: n.Options?.['com.docker.network.bridge.gateway_mode_ipv4'] ?? null,
    }));
  }

  async networkContainers(id: string): Promise<number> {
    const n = await this.req<{ Containers?: Record<string, unknown> }>('GET', `/networks/${encodeURIComponent(id)}`);
    return Object.keys(n.Containers ?? {}).length;
  }

  async createNetwork(spec: { name: string; subnet: string; gateway: string; bridge: string; labels: Record<string, string> }): Promise<string> {
    const r = await this.req<{ Id: string }>('POST', '/networks/create', 20_000, {
      Name: spec.name,
      Driver: 'bridge',
      CheckDuplicate: true,
      IPAM: { Driver: 'default', Config: [{ Subnet: spec.subnet, Gateway: spec.gateway }] },
      // nat-unprotected: Docker 28+ otherwise adds a raw-table DROP for every container that blocks traffic from
      // other bridges before any filter rule runs, so subnets of one VPC could never talk. hc-netd's HC-VPC chain
      // takes over the guard instead (new connections into a subnet only from its own VPC).
      Options: { 'com.docker.network.bridge.name': spec.bridge, 'com.docker.network.bridge.gateway_mode_ipv4': GATEWAY_MODE },
      Labels: spec.labels,
    });
    return r.Id;
  }

  async removeNetwork(id: string): Promise<void> {
    await this.req('DELETE', `/networks/${encodeURIComponent(id)}`, 20_000);
  }

  // ------------------------------------------------------------ short-lived probe containers (Phase 2 reachability)
  async ensureImage(image: string): Promise<void> {
    try {
      await this.req('GET', `/images/${encodeURIComponent(image)}/json`);
    } catch {
      const [repo, tag] = image.split(':');
      await this.req('POST', `/images/create?fromImage=${encodeURIComponent(repo!)}&tag=${encodeURIComponent(tag ?? 'latest')}`, 120_000);
    }
  }

  async runProbe(spec: { name: string; image: string; cmd: string[]; network: string; labels: Record<string, string>; detach?: boolean; memory?: number }): Promise<{ id: string; ip: string | null }> {
    const c = await this.req<{ Id: string }>('POST', `/containers/create?name=${encodeURIComponent(spec.name)}`, 20_000, {
      Image: spec.image,
      Cmd: spec.cmd,
      Labels: spec.labels,
      HostConfig: { NetworkMode: spec.network, Memory: spec.memory ?? 32 * 1024 * 1024, CapDrop: ['ALL'], ReadonlyRootfs: true, SecurityOpt: ['no-new-privileges'] },
    });
    await this.req('POST', `/containers/${c.Id}/start`, 20_000);
    const info = await this.req<{ NetworkSettings: { Networks: Record<string, { IPAddress: string }> } }>('GET', `/containers/${c.Id}/json`);
    const ip = Object.values(info.NetworkSettings.Networks)[0]?.IPAddress ?? null;
    return { id: c.Id, ip };
  }

  async waitAndLogs(id: string, timeoutMs: number): Promise<{ exitCode: number; logs: string }> {
    const w = await this.req<{ StatusCode: number }>('POST', `/containers/${id}/wait`, timeoutMs);
    const raw = await fetch(`${this.base}/containers/${id}/logs?stdout=1&stderr=1`, { signal: AbortSignal.timeout(10_000) });
    const buf = Buffer.from(await raw.arrayBuffer());
    return { exitCode: w.StatusCode, logs: demux(buf) };
  }

  async removeContainer(id: string): Promise<void> {
    await this.req('DELETE', `/containers/${id}?force=1`, 20_000).catch(() => {});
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
