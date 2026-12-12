// In-memory stand-in for the Docker API (networks + workload containers), used by the compute tests and the e2e stack.
// Behaves like the real thing where the reconcilers care: states, exit codes, IPs per subnet, labels, image pulls.
import type { Docker, DockerNetwork, Workload, WorkloadSpec } from '../src/docker.ts';

export interface FakeContainer extends Workload { network: string; spec: WorkloadSpec }

export function fakeDocker(opts: { images?: string[]; age?: number } = {}) {
  const nets = new Map<string, DockerNetwork & { cidr: string }>();
  const containers = new Map<string, FakeContainer>();
  const images = new Set(opts.images ?? ['nginx:1.27-alpine', 'traefik/whoami:v1.10.3', 'busybox:1.37', 'redis:7.4-alpine', 'ubuntu:24.04']);
  const lbNets = new Set<string>(['hc-platform']);
  let seq = 0;
  const ipFor = (network: string) => {
    const n = [...nets.values()].find((x) => x.name === network);
    const base = (n?.cidr ?? '10.99.0.0/24').split('/')[0]!.split('.').slice(0, 3).join('.');
    return `${base}.${10 + (++seq % 200)}`;
  };
  const d = {
    nets, images, lbNets, pulls: [] as string[],
    gpu: false, gpuRuntime: async () => d.gpu,
    ping: async () => 1, version: async () => '29.0.0-fake',
    containers_: containers,
    containers: async () => [],
    restart: async (id: string) => { const c = containers.get(id); if (c) c.state = 'running'; },
    diskUsage: async () => ({ images: 0, containers: 0, buildCache: 0, volumes: 0 }),
    prune: async () => 0,
    networks: async (label: string) => {
      const [k, v] = label.split('=');
      return [...nets.values()].filter((n) => (v === undefined ? k! in n.labels : n.labels[k!] === v));
    },
    networkContainers: async () => 0,
    createNetwork: async (s: { name: string; subnet: string; gateway: string; bridge: string; labels: Record<string, string> }) => {
      const id = `net${++seq}`;
      nets.set(id, { id, name: s.name, labels: s.labels, subnet: s.subnet, gateway: s.gateway, internal: false, bridge: s.bridge, gatewayMode: 'nat-unprotected', cidr: s.subnet });
      return id;
    },
    removeNetwork: async (id: string) => { nets.delete(id); },
    ensureImage: async () => {},
    runProbe: async () => ({ id: `probe${++seq}`, ip: '10.99.0.2' }),
    waitAndLogs: async () => ({ exitCode: 0, logs: 'REACHABLE\n' }),
    // ---- workloads
    workloads: async () => [...containers.values()].map((c) => ({ ...c })),
    imageTags: async () => new Set(images),
    pullImage: async (ref: string) => { d.pulls.push(ref); if (ref.startsWith('broken/')) throw new Error('manifest unknown'); images.add(ref); },
    runWorkload: async (spec: WorkloadSpec) => {
      if (!images.has(spec.image)) throw new Error(`No such image: ${spec.image}`);
      if ([...containers.values()].some((c) => c.name === spec.name)) throw new Error(`Conflict. The container name "/${spec.name}" is already in use`);
      const id = `c${(++seq).toString().padStart(11, '0')}${'0'.repeat(52)}`;
      containers.set(id, {
        id, name: spec.name, image: spec.image, state: 'running', status: 'Up', exitCode: null, labels: spec.labels,
        createdAt: Date.now() - (opts.age ?? 60_000), ip: ipFor(spec.network), network: spec.network, spec,
      });
      return id;
    },
    startContainer: async (id: string) => { const c = containers.get(id); if (!c) throw new Error('404'); c.state = 'running'; c.exitCode = null; },
    stopContainer: async (id: string) => { const c = containers.get(id); if (c) { c.state = 'exited'; c.exitCode = 0; } },
    removeContainer: async (id: string) => { containers.delete(id); d.helpers.delete(id); },
    // ---- Phase 8.1 backups: a tiny tar per path, helper containers for volumes
    helpers: new Map<string, string>(),
    archives: [] as string[],
    helper: async (name: string, volume: string) => { const id = `helper-${name}`; d.helpers.set(id, volume); return id; },
    archive: async (container: string, path: string) => {
      d.archives.push(`${container}:${path}`);
      const what = d.helpers.get(container) ?? container;
      const header = Buffer.alloc(512);
      header.write(`${path.slice(1)}/data.txt`, 0);
      header.write('ustar', 257);
      const body = Buffer.from(`contents of ${what}${path}\n`.padEnd(512, ' '));
      return new ReadableStream<Uint8Array>({ start(c) { c.enqueue(header); c.enqueue(body); c.enqueue(Buffer.alloc(1024)); c.close(); } });
    },
    logs: async (id: string) => `log line from ${containers.get(id)?.name ?? id}\n`,
    containerNetworks: async (name: string) => (name === 'hc-lb' ? [...lbNets] : null),
    lbAliases: new Map<string, string[]>(),
    networkAliases: async (name: string) => (name === 'hc-lb' ? Object.fromEntries([...lbNets].map((n) => [n, d.lbAliases.get(n) ?? []])) : null),
    connectNetwork: async (n: string, c?: string, aliases?: string[]) => {
      if (c && c !== 'hc-lb') { d.reconnects.push({ container: c, network: n, aliases: aliases ?? [] }); return; } // Phase 10 DNS aliases
      lbNets.add(n); d.lbAliases.set(n, aliases ?? []);
    },
    disconnectNetwork: async (n: string, c?: string) => { if (c && c !== 'hc-lb') return; lbNets.delete(n); d.lbAliases.delete(n); },
    reconnects: [] as { container: string; network: string; aliases: string[] }[],
    running: async () => [...containers.values()].filter((c) => c.state === 'running').map((c) => ({ id: c.id, name: c.name, labels: c.labels })),
    // ---- volumes (Phase 4)
    volumes: new Map<string, { labels: Record<string, string>; bytes: number }>(),
    createVolume: async (name: string, labels: Record<string, string>) => { d.volumes.set(name, { labels, bytes: 0 }); },
    removeVolume: async (name: string) => {
      if ([...containers.values()].some((c) => (c.spec.mounts ?? []).some((m) => m.volume === name))) throw new Error('volume is in use');
      d.volumes.delete(name);
    },
    volumeUsage: async () => new Map([...d.volumes].map(([n, v]) => [n, v.bytes])),
    // ---- test helpers
    kill: (pred: (c: FakeContainer) => boolean, code = 137) => { for (const c of containers.values()) if (pred(c)) { c.state = 'exited'; c.exitCode = code; } },
    byKind: (kind: string) => [...containers.values()].filter((c) => c.labels['hc.kind'] === kind),
  };
  return d;
}

export type FakeDocker = ReturnType<typeof fakeDocker>;
export const asDocker = (d: FakeDocker) => d as unknown as Docker;
