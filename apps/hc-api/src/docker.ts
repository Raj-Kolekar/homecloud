// Minimal Docker Engine API client. hc-api never touches /var/run/docker.sock directly: it talks to
// docker-socket-proxy, which only allows the endpoint groups listed in stacks/console.yml (ADR-0004).
export interface ContainerSummary { id: string; name: string; image: string; state: string; status: string; service: string | null }
export interface ContainerInspect {
  id: string; status: string; restartCount: number; exitCode: number; oomKilled: boolean;
  startedAt: number | null; finishedAt: number | null; error: string | null;
  /** healthy | unhealthy | starting, or null without a healthcheck; healthOutput = the last failing check's output. */
  health: string | null; healthOutput: string | null;
}
export interface DiskUsage { images: number; containers: number; buildCache: number; volumes: number }
export const GATEWAY_MODE = 'nat-unprotected';

export interface Workload {
  id: string; name: string; image: string; state: string; status: string; exitCode: number | null;
  labels: Record<string, string>; createdAt: number; ip: string | null;
}
export interface WorkloadSpec {
  name: string; hostname: string; image: string; cmd: string[] | null; network: string; aliases: string[];
  labels: Record<string, string>; cpus: number; memBytes: number;
  /** Docker named volumes to mount. */
  mounts?: { volume: string; target: string }[];
  /** KEY=value environment, and the NVIDIA GPU for g.* sizes. */
  env?: string[];
  gpu?: boolean;
  /** A records of the VPC, as /etc/hosts lines ("name:ip"). */
  extraHosts?: string[];
}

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

  // ------------------------------------------------------------ networks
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

  // ------------------------------------------------------------ short-lived probe containers (reachability)
  async ensureImage(image: string): Promise<void> {
    try {
      await this.req('GET', `/images/${encodeURIComponent(image)}/json`);
    } catch (e) {
      if (!(e instanceof DockerError) || e.status !== 404) throw e; // Docker itself is in trouble: a download won't help
      await this.pullImage(image, 120_000);
    }
  }

  async runProbe(spec: { name: string; image: string; cmd: string[]; network: string; labels: Record<string, string>; detach?: boolean; memory?: number }): Promise<{ id: string; ip: string | null }> {
    const c = await this.req<{ Id: string }>('POST', `/containers/create?name=${encodeURIComponent(spec.name)}`, 20_000, {
      Image: spec.image,
      Cmd: spec.cmd,
      Labels: spec.labels,
      HostConfig: { NetworkMode: spec.network, Memory: spec.memory ?? 32 * 1024 * 1024, CapDrop: ['ALL'], ReadonlyRootfs: true, SecurityOpt: ['no-new-privileges'] },
    });
    try {
      await this.req('POST', `/containers/${c.Id}/start`, 20_000);
      const info = await this.req<{ NetworkSettings: { Networks: Record<string, { IPAddress: string }> } }>('GET', `/containers/${c.Id}/json`);
      return { id: c.Id, ip: Object.values(info.NetworkSettings.Networks)[0]?.IPAddress || null };
    } catch (e) {
      await this.removeContainer(c.Id); // the caller never got the id, so nobody else would remove it
      throw e;
    }
  }

  async waitAndLogs(id: string, timeoutMs: number): Promise<{ exitCode: number; logs: string }> {
    const w = await this.req<{ StatusCode: number }>('POST', `/containers/${id}/wait`, timeoutMs);
    const raw = await fetch(`${this.base}/containers/${id}/logs?stdout=1&stderr=1`, { signal: AbortSignal.timeout(10_000) });
    const buf = Buffer.from(await raw.arrayBuffer());
    return { exitCode: w.StatusCode, logs: demux(buf) };
  }

  // ------------------------------------------------------------ workloads
  /** Containers HomeCloud runs for you (instances and service copies), with state, IP and labels. */
  async workloads(): Promise<Workload[]> {
    const f = encodeURIComponent(JSON.stringify({ label: ['hc.kind'] }));
    const list = await this.req<{
      Id: string; Names: string[]; Image: string; State: string; Status: string; Created: number; Labels: Record<string, string>;
      NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> };
    }[]>('GET', `/containers/json?all=1&filters=${f}`);
    return list
      .filter((c) => c.Labels['hc.kind'] === 'instance' || c.Labels['hc.kind'] === 'task')
      .map((c) => {
        const exit = /Exited \((\d+)\)/.exec(c.Status);
        return {
          id: c.Id, name: (c.Names[0] ?? '').replace(/^\//, ''), image: c.Image, state: c.State, status: c.Status,
          exitCode: exit ? Number(exit[1]) : null, labels: c.Labels, createdAt: c.Created * 1000,
          ip: Object.values(c.NetworkSettings?.Networks ?? {}).map((n) => n.IPAddress).find((x) => !!x) ?? null,
        };
      });
  }

  /** Image references present on the host (repo:tag), to start pulls in the background. */
  async imageTags(): Promise<Set<string>> {
    const list = await this.req<{ RepoTags: string[] | null }[]>('GET', '/images/json');
    return new Set(list.flatMap((i) => i.RepoTags ?? []));
  }

  /**
   * Downloads an image. Docker answers 200 at once and then streams one JSON object per line (progress), so the body is
   * not one JSON document, and a download that fails halfway is only visible as an `error` line in it.
   */
  async pullImage(ref: string, timeoutMs = 300_000): Promise<void> {
    const i = ref.lastIndexOf(':');
    const repo = i > 0 ? ref.slice(0, i) : ref;
    const tag = i > 0 ? ref.slice(i + 1) : 'latest';
    const res = await fetch(`${this.base}/images/create?fromImage=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`, { method: 'POST', signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    if (!res.ok) throw new DockerError(res.status, `docker pull ${ref}: HTTP ${res.status} ${text.slice(0, 300)}`);
    for (const line of text.split('\n')) {
      if (!line.includes('"error"')) continue;
      let p: { error?: string };
      try { p = JSON.parse(line) as { error?: string }; } catch { continue; }
      if (p.error) throw new DockerError(502, `docker pull ${ref}: ${p.error.slice(0, 300)}`);
    }
  }

  /** Create + start one workload container. Limits and hardening are applied here, in one place. */
  async runWorkload(spec: WorkloadSpec): Promise<string> {
    const c = await this.req<{ Id: string }>('POST', `/containers/create?name=${encodeURIComponent(spec.name)}`, 30_000, {
      Image: spec.image,
      ...(spec.cmd ? { Cmd: spec.cmd } : {}),
      ...(spec.env?.length ? { Env: spec.env } : {}),
      Hostname: spec.hostname,
      Labels: spec.labels,
      HostConfig: {
        NetworkMode: spec.network,
        NanoCpus: Math.round(spec.cpus * 1e9),
        Memory: spec.memBytes,
        MemorySwap: spec.memBytes, // no swap: the size is the size
        PidsLimit: 256,
        Init: true, // a real PID 1, so `sleep infinity` stops at once
        CapDrop: ['NET_RAW'], // no raw sockets / ARP tricks on the subnet bridge
        SecurityOpt: ['no-new-privileges'],
        LogConfig: { Type: 'json-file', Config: { 'max-size': '5m', 'max-file': '2' } },
        ...(spec.mounts?.length ? { Mounts: spec.mounts.map((m) => ({ Type: 'volume', Source: m.volume, Target: m.target })) } : {}),
        ...(spec.gpu ? { DeviceRequests: [{ Driver: 'nvidia', Count: -1, Capabilities: [['gpu']] }] } : {}),
        ...(spec.extraHosts?.length ? { ExtraHosts: spec.extraHosts } : {}),
      },
      NetworkingConfig: { EndpointsConfig: { [spec.network]: { Aliases: spec.aliases } } },
    });
    await this.req('POST', `/containers/${c.Id}/start`, 30_000);
    return c.Id;
  }

  /** A tar stream of a path inside a container (also works for created, not-running containers). */
  async archive(container: string, path: string): Promise<ReadableStream<Uint8Array>> {
    const res = await fetch(`${this.base}/containers/${encodeURIComponent(container)}/archive?path=${encodeURIComponent(path)}`, { signal: AbortSignal.timeout(60 * 60_000) });
    if (!res.ok || !res.body) throw new DockerError(res.status, `docker archive ${container}:${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.body;
  }

  /** A stopped helper container with one volume mounted read-only at /v (for archive), or a volume to write into. */
  async helper(name: string, volume: string, image: string, readOnly = true): Promise<string> {
    const c = await this.req<{ Id: string }>('POST', `/containers/create?name=${encodeURIComponent(name)}`, 30_000, {
      Image: image, Cmd: ['true'], Labels: { 'hc.kind': 'backup-helper' }, NetworkDisabled: true,
      HostConfig: { Mounts: [{ Type: 'volume', Source: volume, Target: '/v', ReadOnly: readOnly }], NetworkMode: 'none' },
    });
    return c.Id;
  }

  /** True when Docker has the NVIDIA runtime (NVIDIA Container Toolkit, ansible --tags gpu). */
  async gpuRuntime(): Promise<boolean> {
    try { const i = await this.req<{ Runtimes?: Record<string, unknown> }>('GET', '/info'); return !!i.Runtimes && 'nvidia' in i.Runtimes; } catch { return false; }
  }

  // ------------------------------------------------------------ stats
  /** One reading of a container's CPU time and memory (one-shot: no waiting for a second sample). */
  async stats(id: string): Promise<{ cpuNs: number; readAt: number; memBytes: number; memLimit: number } | null> {
    try {
      const s = await this.req<{
        read: string; cpu_stats: { cpu_usage: { total_usage: number } };
        memory_stats: { usage?: number; limit?: number; stats?: Record<string, number> };
      }>('GET', `/containers/${encodeURIComponent(id)}/stats?stream=false&one-shot=true`, 10_000);
      const inactive = s.memory_stats.stats?.inactive_file ?? s.memory_stats.stats?.total_inactive_file ?? 0;
      return { cpuNs: s.cpu_stats.cpu_usage.total_usage, readAt: Date.parse(s.read), memBytes: Math.max(0, (s.memory_stats.usage ?? 0) - inactive), memLimit: s.memory_stats.limit ?? 0 };
    } catch { return null; }
  }

  /** Running containers with their labels (platform + workloads), for the stats collector. */
  async running(): Promise<{ id: string; name: string; labels: Record<string, string> }[]> {
    const list = await this.req<{ Id: string; Names: string[]; Labels: Record<string, string> }[]>('GET', '/containers/json');
    return list.map((c) => ({ id: c.Id, name: (c.Names[0] ?? '').replace(/^\//, ''), labels: c.Labels ?? {} }));
  }

  // ------------------------------------------------------------ volumes
  async createVolume(name: string, labels: Record<string, string>): Promise<void> {
    await this.req('POST', '/volumes/create', 20_000, { Name: name, Labels: labels });
  }

  async removeVolume(name: string): Promise<void> {
    await this.req('DELETE', `/volumes/${encodeURIComponent(name)}`, 30_000);
  }

  /** Bytes used per volume name. /system/df computes sizes, so call it rarely (every 60 s). */
  async volumeUsage(): Promise<Map<string, number>> {
    const df = await this.req<{ Volumes: { Name: string; UsageData?: { Size: number } }[] | null }>('GET', '/system/df?type=volume', 60_000);
    return new Map((df.Volumes ?? []).map((v) => [v.Name, Math.max(0, v.UsageData?.Size ?? 0)]));
  }

  async startContainer(id: string): Promise<void> {
    await this.req('POST', `/containers/${encodeURIComponent(id)}/start`, 30_000);
  }

  async stopContainer(id: string, seconds = 10): Promise<void> {
    await this.req('POST', `/containers/${encodeURIComponent(id)}/stop?t=${seconds}`, (seconds + 20) * 1000);
  }

  async logs(id: string, tail = 200): Promise<string> {
    const raw = await fetch(`${this.base}/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&tail=${tail}`, { signal: AbortSignal.timeout(10_000) });
    if (!raw.ok) throw new DockerError(raw.status, `docker logs: HTTP ${raw.status}`);
    return demux(Buffer.from(await raw.arrayBuffer()));
  }

  /** Networks a container is on, with the DNS aliases it has on each (VPC endpoints). */
  async networkAliases(name: string): Promise<Record<string, string[]> | null> {
    try {
      const info = await this.req<{ NetworkSettings: { Networks: Record<string, { Aliases?: string[] | null }> } }>('GET', `/containers/${encodeURIComponent(name)}/json`);
      return Object.fromEntries(Object.entries(info.NetworkSettings.Networks ?? {}).map(([n, v]) => [n, v.Aliases ?? []]));
    } catch (e) {
      if (e instanceof DockerError && e.status === 404) return null;
      throw e;
    }
  }

  async connectNetwork(network: string, container: string, aliases?: string[]): Promise<void> {
    await this.req('POST', `/networks/${encodeURIComponent(network)}/connect`, 20_000, { Container: container, ...(aliases?.length ? { EndpointConfig: { Aliases: aliases } } : {}) });
  }

  async disconnectNetwork(network: string, container: string): Promise<void> {
    await this.req('POST', `/networks/${encodeURIComponent(network)}/disconnect`, 20_000, { Container: container, Force: true });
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

  /** Ops health sweep: crash evidence for one container (restart count, OOM, last health check). null = no such container. */
  async inspect(name: string): Promise<ContainerInspect | null> {
    try {
      const i = await this.req<{
        Id: string; RestartCount: number;
        State: { Status: string; ExitCode: number; OOMKilled: boolean; StartedAt: string; FinishedAt: string; Error?: string; Health?: { Status: string; FailingStreak?: number; Log?: { ExitCode: number; Output: string }[] } };
      }>('GET', `/containers/${encodeURIComponent(name)}/json`);
      const last = i.State.Health?.Log?.at(-1);
      return {
        id: i.Id.slice(0, 12), status: i.State.Status, restartCount: i.RestartCount, exitCode: i.State.ExitCode, oomKilled: i.State.OOMKilled,
        startedAt: Date.parse(i.State.StartedAt) || null, finishedAt: Date.parse(i.State.FinishedAt) || null, error: i.State.Error || null,
        health: i.State.Health?.Status ?? null, healthOutput: last && last.ExitCode !== 0 ? last.Output.trim().slice(0, 300) : null,
      };
    } catch (e) {
      if (e instanceof DockerError && e.status === 404) return null;
      throw e;
    }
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
