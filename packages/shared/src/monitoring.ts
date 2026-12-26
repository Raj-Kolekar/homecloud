// Contracts: metrics HomeCloud exports, alarm presets (with the query each one runs), logs, alarm views.

/** Metrics on hc-api's /v1/metrics (scraped by VictoriaMetrics every 15 s). Shown in the Metrics explorer. */
export const METRICS: { name: string; title: string; unit: 'ratio' | 'bytes' | 'percent' | 'count' | 'bps' | 'cpu'; by?: string; help: string }[] = [
  { name: 'hc_host_cpu_percent', title: 'Laptop CPU', unit: 'percent', help: 'All 12 threads together, from hc-agent.' },
  { name: 'hc_host_memory_used_ratio', title: 'Laptop RAM used', unit: 'ratio', help: 'Windows RAM in use, 0–1.' },
  { name: 'hc_host_disk_used_ratio', title: 'Laptop disk used', unit: 'ratio', help: 'C: drive, 0–1.' },
  { name: 'hc_host_battery_percent', title: 'Battery', unit: 'percent', help: 'Charge level (the laptop battery is your UPS).' },
  { name: 'hc_host_network_rx_bps', title: 'Network in', unit: 'bps', help: 'Bytes per second received.' },
  { name: 'hc_host_network_tx_bps', title: 'Network out', unit: 'bps', help: 'Bytes per second sent.' },
  { name: 'hc_host_gpu_percent', title: 'GPU busy', unit: 'percent', help: 'GTX 1650 Ti use: AI models and video on g.small workloads.' },
  { name: 'hc_host_gpu_memory_used_bytes', title: 'GPU memory used', unit: 'bytes', help: 'Of the card’s 4 GB.' },
  { name: 'hc_wsl_memory_used_bytes', title: 'WSL2 VM RAM used', unit: 'bytes', help: 'Where HomeCloud lives.' },
  { name: 'hc_container_cpu_cores', title: 'Container CPU', unit: 'cpu', by: 'name', help: 'CPU cores used per container (instances, service copies, platform).' },
  { name: 'hc_container_memory_bytes', title: 'Container RAM', unit: 'bytes', by: 'name', help: 'Memory per container.' },
  { name: 'hc_instance_up', title: 'Instance running', unit: 'count', by: 'instance', help: '1 while an instance that should run is running, else 0.' },
  { name: 'hc_service_healthy_copies', title: 'Service healthy copies', unit: 'count', by: 'service', help: 'Copies passing their health check.' },
  { name: 'hc_service_desired_copies', title: 'Service wanted copies', unit: 'count', by: 'service', help: 'Copies you asked for.' },
  { name: 'hc_volume_used_bytes', title: 'Volume used', unit: 'bytes', by: 'volume', help: 'Measured every 60 s.' },
  { name: 'hc_bucket_bytes', title: 'Bucket size', unit: 'bytes', by: 'bucket', help: 'Bytes stored in each bucket.' },
];

export type Comparison = '>' | '>=' | '<' | '<=';
export type AlarmKind = 'service-unhealthy' | 'instance-down' | 'ram-high' | 'disk-high' | 'battery-low' | 'on-battery' | 'volume-full' | 'bucket-full' | 'custom';

export interface AlarmPreset {
  kind: AlarmKind; title: string; needs: 'service' | 'instance' | 'volume' | 'bucket' | null;
  comparison: Comparison; threshold: number; forMinutes: number; explain: string;
}
export const ALARM_PRESETS: AlarmPreset[] = [
  { kind: 'service-unhealthy', title: 'Service has missing copies', needs: 'service', comparison: '>', threshold: 0, forMinutes: 1, explain: 'Wanted copies minus healthy copies is above 0 (a copy is down or failing its health check).' },
  { kind: 'instance-down', title: 'Instance is down', needs: 'instance', comparison: '<', threshold: 1, forMinutes: 1, explain: 'The instance should run but is not running.' },
  { kind: 'ram-high', title: 'Laptop RAM almost full', needs: null, comparison: '>', threshold: 0.9, forMinutes: 5, explain: 'Windows RAM in use is above 90 %. Things get slow when it swaps.' },
  { kind: 'disk-high', title: 'Laptop disk almost full', needs: null, comparison: '>', threshold: 0.9, forMinutes: 10, explain: 'The C: drive is more than 90 % full.' },
  { kind: 'battery-low', title: 'Battery low', needs: null, comparison: '<', threshold: 20, forMinutes: 1, explain: 'Charge is below 20 %: the power may be out and the laptop will shut down soon.' },
  // Found 2026-12-27: wall power was lost on 7 nights of 8 and the laptop ran flat each time (about 4 hours). "Battery low"
  // only fires in the last half hour; this one fires while there is still time to plug it back in.
  { kind: 'on-battery', title: 'Running on battery', needs: null, comparison: '>', threshold: 0, forMinutes: 5, explain: 'The laptop has run on battery for 5 minutes: the charger is unplugged or the power is out. It shuts down when the battery is empty.' },
  { kind: 'volume-full', title: 'Volume over its size limit', needs: 'volume', comparison: '>', threshold: 1, forMinutes: 1, explain: 'Used space divided by the size limit is above 1.' },
  { kind: 'bucket-full', title: 'Bucket almost full', needs: 'bucket', comparison: '>', threshold: 0.9, forMinutes: 1, explain: 'More than 90 % of the bucket size limit is used.' },
  { kind: 'custom', title: 'Any metric', needs: null, comparison: '>', threshold: 0, forMinutes: 1, explain: 'Your own query (MetricsQL, like PromQL) compared with a number.' },
];

const esc = (s: string) => s.replace(/["\\]/g, '');
/** The MetricsQL query an alarm runs every 30 s. */
export function alarmQuery(kind: AlarmKind, target: string | null, custom?: string): string {
  const t = esc(target ?? '');
  switch (kind) {
    case 'service-unhealthy': return `max(hc_service_desired_copies{service_id="${t}"}) - max(hc_service_healthy_copies{service_id="${t}"})`;
    case 'instance-down': return `max(hc_instance_up{instance_id="${t}"})`;
    case 'ram-high': return 'max(hc_host_memory_used_ratio)';
    case 'disk-high': return 'max(hc_host_disk_used_ratio)';
    case 'battery-low': return 'max(hc_host_battery_percent)';
    case 'on-battery': return 'max(hc_host_on_battery)';
    case 'volume-full': return `max(hc_volume_used_bytes{volume_id="${t}"}) / max(hc_volume_quota_bytes{volume_id="${t}"})`;
    case 'bucket-full': return `max(hc_bucket_bytes{bucket="${t}"}) / max(hc_bucket_quota_bytes{bucket="${t}"})`;
    case 'custom': return custom ?? '';
  }
}

export function compare(v: number, c: Comparison, t: number): boolean {
  return c === '>' ? v > t : c === '>=' ? v >= t : c === '<' ? v < t : v <= t;
}

export type AlarmState = 'OK' | 'ALARM' | 'NO DATA' | 'PENDING';
export interface AlarmView {
  id: string; name: string; kind: AlarmKind; target: string | null; targetName: string | null; query: string;
  comparison: Comparison; threshold: number; forMinutes: number; enabled: boolean;
  state: AlarmState; stateSince: number; lastValue: number | null; lastEvalAt: number | null; createdAt: number;
  /** Also publish to this SNS topic. */
  topicId: string | null;
}
export interface AlarmHistoryItem { ts: number; from: AlarmState; to: AlarmState; value: number | null; note: string }

export interface LogLine { ts: number; container: string; resource: string | null; stream: 'stdout' | 'stderr'; message: string }
export interface LogResult { lines: LogLine[]; histogram: { ts: number; count: number }[]; query: string; truncated: boolean }
export interface Series { label: string; points: [number, number][] }
export interface MonitoringStatus { metrics: 'ok' | 'down' | 'off'; logs: 'ok' | 'down' | 'off'; ntfy: 'ok' | 'down' | 'off'; ntfyTopic: string | null; ntfyUrl: string | null }
