// Phase 5 metrics: a small collector for per-container CPU/RAM (docker stats, one-shot) and the Prometheus text page
// that VictoriaMetrics scrapes every 15 s (/v1/agent/metrics, agent token). No cAdvisor (ADR-0005).
import type { HostSnapshot } from '@homecloud/shared';
import type { Docker } from '../docker.ts';

export interface ContainerSample { name: string; kind: string; resource: string; service: string; cpuCores: number; memBytes: number }

type Log = { warn: (o: object, m?: string) => void };

export class StatsCollector {
  private docker: Docker;
  private log: Log;
  private prev = new Map<string, { cpuNs: number; at: number }>();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private lastErr = '';
  samples: ContainerSample[] = [];
  /** Eco mode: on battery the collector reads every 60 s instead of 15 s. */
  eco: () => boolean;

  constructor(docker: Docker, log: Log, eco: () => boolean) {
    this.docker = docker;
    this.log = log;
    this.eco = eco;
  }

  start(): void {
    const loop = async () => {
      await this.collect();
      this.timer = setTimeout(() => void loop(), this.eco() ? 60_000 : 15_000);
    };
    void loop();
  }

  stop(): void { if (this.timer) clearTimeout(this.timer); }

  async collect(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const list = await this.docker.running();
      const out: ContainerSample[] = [];
      const seen = new Set<string>();
      await Promise.all(list.map(async (c) => {
        const s = await this.docker.stats(c.id);
        if (!s) return;
        seen.add(c.id);
        const p = this.prev.get(c.id);
        this.prev.set(c.id, { cpuNs: s.cpuNs, at: s.readAt });
        const dt = p ? (s.readAt - p.at) * 1e6 : 0; // ms → ns
        const cores = p && dt > 0 && s.cpuNs >= p.cpuNs ? (s.cpuNs - p.cpuNs) / dt : 0;
        const kind = c.labels['hc.kind'] ?? (c.labels['hc.platform'] ? 'platform' : 'other');
        out.push({
          name: c.name, kind, resource: c.labels['hc.id'] ?? c.labels['hc.service'] ?? c.name, service: c.labels['hc.service'] ?? '',
          cpuCores: +cores.toFixed(4), memBytes: s.memBytes,
        });
      }));
      for (const id of this.prev.keys()) if (!seen.has(id)) this.prev.delete(id);
      this.samples = out.sort((a, b) => a.name.localeCompare(b.name));
      this.lastErr = '';
    } catch (e) {
      const m = String(e);
      if (m !== this.lastErr) this.log.warn({ err: m }, 'stats collection failed'); // once per distinct error
      this.lastErr = m;
    } finally { this.busy = false; }
  }
}

// ------------------------------------------------------------------ Prometheus text
type Labels = Record<string, string>;
const lbl = (l: Labels) => {
  const e = Object.entries(l);
  return e.length ? `{${e.map(([k, v]) => `${k}="${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ')}"`).join(',')}}` : '';
};

export class MetricsText {
  private lines: string[] = [];
  private declared = new Set<string>();
  add(name: string, help: string, value: number | null | undefined, labels: Labels = {}): void {
    if (value === null || value === undefined || !Number.isFinite(value)) return;
    if (!this.declared.has(name)) {
      this.declared.add(name);
      this.lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    }
    this.lines.push(`${name}${lbl(labels)} ${value}`);
  }
  toString(): string { return this.lines.join('\n') + '\n'; }
}

export interface MetricsInput {
  snapshot: HostSnapshot | null; snapshotAgeSec: number | null;
  wsl: { totalBytes: number; availableBytes: number };
  containers: ContainerSample[];
  instances: { id: string; name: string; running: boolean }[];
  services: { id: string; name: string; desired: number; healthy: number }[];
  volumes: { id: string; name: string; usedBytes: number | null; quotaBytes: number }[];
  buckets: { name: string; bytes: number; objects: number; quotaBytes: number | null }[];
  /** Phase 8.1: when the last backup finished OK (ms), if ever. */
  backupLastSuccessAt?: number | null;
}

export function renderMetrics(i: MetricsInput): string {
  const m = new MetricsText();
  const s = i.snapshot;
  if (s && i.snapshotAgeSec !== null && i.snapshotAgeSec < 60) {
    m.add('hc_host_cpu_percent', 'Laptop CPU use, all threads (hc-agent)', s.cpu.total);
    m.add('hc_host_memory_used_ratio', 'Windows RAM in use, 0-1', s.memory.totalBytes ? s.memory.usedBytes / s.memory.totalBytes : null);
    m.add('hc_host_memory_used_bytes', 'Windows RAM in use', s.memory.usedBytes);
    m.add('hc_host_disk_used_ratio', 'C: drive used, 0-1', s.disk.totalBytes ? (s.disk.totalBytes - s.disk.freeBytes) / s.disk.totalBytes : null);
    if (s.battery.present) {
      m.add('hc_host_battery_percent', 'Battery charge', s.battery.percent);
      m.add('hc_host_on_battery', '1 while running on battery (power cut)', s.battery.onBattery ? 1 : 0);
    }
    m.add('hc_host_network_rx_bps', 'Bytes per second received', s.network.rxBps);
    m.add('hc_host_network_tx_bps', 'Bytes per second sent', s.network.txBps);
    if (s.gpu) {
      m.add('hc_host_gpu_percent', 'GPU busy (hc-agent, nvidia-smi)', s.gpu.utilPct);
      m.add('hc_host_gpu_memory_used_bytes', 'GPU memory in use', s.gpu.memUsedMB * 1024 * 1024);
      m.add('hc_host_gpu_memory_total_bytes', 'GPU memory size', s.gpu.memTotalMB * 1024 * 1024);
    }
  }
  if (i.backupLastSuccessAt) m.add('hc_backup_last_success_timestamp', 'When the last backup to hc-backup finished OK (unix seconds)', Math.round(i.backupLastSuccessAt / 1000));
  m.add('hc_agent_snapshot_age_seconds', 'Seconds since hc-agent last reported', i.snapshotAgeSec);
  m.add('hc_wsl_memory_used_bytes', 'WSL2 VM memory in use', i.wsl.totalBytes - i.wsl.availableBytes);
  m.add('hc_wsl_memory_total_bytes', 'WSL2 VM memory size', i.wsl.totalBytes);
  for (const c of i.containers) {
    const l = { name: c.name, kind: c.kind, resource: c.resource, ...(c.service ? { service_id: c.service } : {}) };
    m.add('hc_container_cpu_cores', 'CPU cores used by the container', c.cpuCores, l);
    m.add('hc_container_memory_bytes', 'Memory used by the container', c.memBytes, l);
  }
  for (const x of i.instances) m.add('hc_instance_up', '1 if an instance that should run is running', x.running ? 1 : 0, { instance_id: x.id, instance: x.name });
  for (const x of i.services) {
    m.add('hc_service_desired_copies', 'Copies wanted', x.desired, { service_id: x.id, service: x.name });
    m.add('hc_service_healthy_copies', 'Copies passing their health check', x.healthy, { service_id: x.id, service: x.name });
  }
  for (const v of i.volumes) {
    m.add('hc_volume_used_bytes', 'Volume space used (measured every 60 s)', v.usedBytes, { volume_id: v.id, volume: v.name });
    m.add('hc_volume_quota_bytes', 'Volume size limit (soft)', v.quotaBytes, { volume_id: v.id, volume: v.name });
  }
  for (const b of i.buckets) {
    m.add('hc_bucket_bytes', 'Bytes stored in the bucket', b.bytes, { bucket: b.name });
    m.add('hc_bucket_objects', 'Objects in the bucket', b.objects, { bucket: b.name });
    m.add('hc_bucket_quota_bytes', 'Bucket size limit', b.quotaBytes, { bucket: b.name });
  }
  return m.toString();
}
