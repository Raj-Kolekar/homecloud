// Pages: Logs (CloudWatch Logs), Metrics & dashboards, Alarms. hc-api proxies everything; the Console never
// talks to VictoriaMetrics/Logs directly. Rules from CLAUDE.md: usePoll only, forms explain problems, phones get cards.
import { useMemo, useState } from 'react';
import { Bell, ChevronDown, ChevronRight, Pause, Play, Plus, Search, Trash2 } from 'lucide-react';
import {
  ALARM_PRESETS, alarmQuery, formatMem, METRICS,
  type AlarmHistoryItem, type AlarmKind, type AlarmView, type BucketView, type Comparison, type InstanceView, type LogLine, type LogResult,
  type MonitoringStatus, type Series, type ServiceView, type VolumeView,
} from '@homecloud/shared';
import { api } from '../api.ts';
import { Button, Card, IconTile, PageHeader, Segmented, Skeleton, StatusPill } from '../components/ui.tsx';
import { Field, FormFooter, SlideOver, fieldCls, firstProblem, inputCls } from '../components/forms.tsx';
import { LineChart } from '../components/charts.tsx';
import { Panel, PanelGrid, ResetLayout } from '../components/panel.tsx';
import { useApp } from '../components/overlays.tsx';
import { usePoll } from '../poll.ts';
import { useWidth } from '../shell/Shell.tsx';
import { Table, Td } from './Networks.tsx';
import { ago } from '../format.ts';
import { AddToDashboard, CustomDashboards } from './Dashboards.tsx';
import { CopyButton } from '../components/copy.tsx';
import { Select } from '../components/select.tsx';

type Go = (k: string) => void;
export const RANGES = { '15m': 15 * 60_000, '1h': 3600_000, '6h': 6 * 3600_000, '24h': 86_400_000, '7d': 7 * 86_400_000 } as const;
export type Range = keyof typeof RANGES;
export const RANGE_OPTIONS = (['15m', '1h', '6h', '24h', '7d'] as Range[]).map((r) => ({ value: r, label: r }));

export function fmtUnit(unit: string): (v: number) => string {
  if (unit === 'bytes') return (v) => formatMem(v);
  if (unit === 'ratio') return (v) => `${(v * 100).toFixed(1)}%`;
  if (unit === 'percent') return (v) => `${v.toFixed(1)}%`;
  if (unit === 'bps') return (v) => (v > 1e6 ? `${(v / 1e6).toFixed(1)} MB/s` : `${(v / 1e3).toFixed(1)} kB/s`);
  if (unit === 'cpu') return (v) => `${v.toFixed(2)} CPU`;
  return (v) => (Math.abs(v) >= 100 || Number.isInteger(v) ? String(Math.round(v * 100) / 100) : v.toFixed(3));
}

function useResources() {
  const [r, setR] = useState<{ instances: InstanceView[]; services: ServiceView[]; volumes: VolumeView[]; buckets: BucketView[] } | null>(null);
  usePoll(async (alive) => {
    const [instances, services, volumes, buckets] = await Promise.all([
      api<InstanceView[]>('/v1/instances').catch(() => []), api<ServiceView[]>('/v1/services').catch(() => []),
      api<VolumeView[]>('/v1/volumes').catch(() => []), api<BucketView[]>('/v1/buckets').catch(() => []),
    ]);
    if (alive()) setR({ instances: instances.filter((i) => i.desired !== 'terminated'), services, volumes, buckets });
  }, 30_000, []);
  return r;
}

function StatusLine({ s }: { s: MonitoringStatus | null }) {
  if (!s) return null;
  const pill = (x: string) => <StatusPill tone={x === 'ok' ? 'green' : x === 'off' ? 'muted' : 'red'}>{x}</StatusPill>;
  return <Card className="!py-2 text-[12px] text-muted flex flex-wrap gap-x-4 gap-y-1">metrics store {pill(s.metrics)} log store {pill(s.logs)} phone push {pill(s.ntfy)}</Card>;
}

// ================================================================== logs
export function LogsPage() {
  const res = useResources();
  const [resource, setResource] = useState('');
  const [q, setQ] = useState('');
  const [applied, setApplied] = useState('');
  const [range, setRange] = useState<Range>('1h');
  const [live, setLive] = useState(false);
  const [data, setData] = useState<LogResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [status, setStatus] = useState<MonitoringStatus | null>(null);
  const narrow = useWidth() < 640;
  const refresh = usePoll(async (alive) => {
    const end = Date.now();
    const p = new URLSearchParams({ q: applied, start: String(end - RANGES[range]), end: String(end), limit: '300' });
    if (resource.startsWith('c:')) p.set('container', resource.slice(2)); else if (resource) p.set('resource', resource);
    const [st, r] = await Promise.all([api<MonitoringStatus>('/v1/monitoring/status').catch(() => null), api<LogResult>(`/v1/logs?${p}`).then((x) => ({ x }), (e) => ({ e: (e as Error).message }))]);
    if (!alive()) return;
    setStatus(st);
    if ('x' in r) { setData(r.x); setErr(null); } else setErr(r.e);
  }, live ? 3000 : 60_000, [resource, applied, range, live]);
  const maxBar = Math.max(1, ...(data?.histogram ?? []).map((h) => h.count));
  return (
    <>
      <PageHeader title="Logs" sub="Everything your instances, service copies and HomeCloud itself print. Kept 7 days. AWS: CloudWatch Logs" actions={<ResetLayout prefix="logs:" />} />
      <StatusLine s={status} />
      <Card>
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); setApplied(q); refresh(); }}>
          <label className="text-[11.5px] text-faint min-w-[200px]">From
            <Select value={resource} onChange={(e) => setResource(e.target.value)} className={`${inputCls} !h-8 block mt-0.5`}>
              <option value="">Everything</option>
              {res?.services.length ? <optgroup label="Services">{res.services.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</optgroup> : null}
              {res?.instances.length ? <optgroup label="Instances">{res.instances.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}</optgroup> : null}
              <optgroup label="HomeCloud itself">{['hc-api', 'hc-lb', 'hc-garage', 'hc-netd', 'hc-console'].map((c) => <option key={c} value={`c:${c}`}>{c}</option>)}</optgroup>
            </Select>
          </label>
          <label className="text-[11.5px] text-faint flex-1 min-w-[220px]">Contains (words, or LogsQL like <span className="font-mono">error OR timeout</span>)
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="e.g. error" className={`${inputCls} !h-8 block mt-0.5`} />
          </label>
          <Button variant="primary" type="submit"><Search size={14} />Search</Button>
          <Segmented value={range} onChange={setRange} options={(['15m', '1h', '6h', '24h', '7d'] as Range[]).map((r) => ({ value: r, label: r }))} />
          <Button onClick={() => setLive((x) => !x)}>{live ? <><Pause size={14} />Stop live</> : <><Play size={14} />Live tail</>}</Button>
        </form>
      </Card>
      {err && <Card className="!py-2.5 text-[12.5px] text-red">{err}</Card>}
      {!data ? <Skeleton className="h-48" /> : (
        <>
          <Panel id="logs:histogram" height={64} title="Lines over time">{({ maximized, height }) => (<>
            <div className="flex items-end gap-[2px]" style={{ height: maximized ? Math.min(height, 360) : height }}>
              {data.histogram.map((h) => <div key={h.ts} title={`${new Date(h.ts).toLocaleTimeString()}: ${h.count}`} className="flex-1 rounded-t-sm" style={{ height: `${Math.max(2, (h.count / maxBar) * 100)}%`, background: 'var(--accent)', opacity: 0.7 }} />)}
              {data.histogram.length === 0 && <div className="text-[12px] text-faint">No lines in this time range.</div>}
            </div>
            <div className="text-[11.5px] text-faint mt-1.5">{data.lines.length}{data.truncated ? '+' : ''} lines · query <span className="font-mono">{data.query}</span>{live && ' · live: refreshes every 3 s'}</div>
          </>)}</Panel>
          <Panel id="logs:lines" height={560} title="Log lines" bodyClassName="!px-0 !pb-0">{({ height }) => (
            <LogLines lines={data.lines} height={height} narrow={narrow} />
          )}</Panel>
        </>
      )}
    </>
  );
}

const lineKey = (l: LogLine) => `${l.ts}|${l.container}|${l.message.slice(0, 60)}`;
const shortSource = (c: string) => c.replace(/^hc-(svc-[0-9a-f]{8}|i-[0-9a-f]{8})-?/, '$1 ');

/** The message as readable text: JSON pretty-printed, anything else as it is. */
function pretty(message: string): { text: string; json: boolean } {
  const t = message.trim();
  if (t.startsWith('{') || t.startsWith('[')) { try { return { text: JSON.stringify(JSON.parse(t), null, 2), json: true }; } catch { /* not JSON */ } }
  return { text: message, json: false };
}

/** Log lines like CloudWatch Logs: one line each with a caret; click (or Enter) opens the full event. Stays open across live refreshes. */
function LogLines({ lines, height, narrow }: { lines: LogLine[]; height: number; narrow: boolean }) {
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const toggle = (k: string) => setOpen((o) => { const n = new Set(o); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const allOpen = lines.length > 0 && lines.every((l) => open.has(lineKey(l)));
  return (
    <div className="border-t border-line">
      <div className="flex items-center gap-3 px-3 h-8 border-b border-line bg-surface2 text-[11.5px] text-muted font-medium">
        <button type="button" className="size-5 grid place-items-center rounded hover:bg-surface3" aria-label={allOpen ? 'Close all lines' : 'Open all lines'} title={allOpen ? 'Close all' : 'Open all'}
          onClick={() => setOpen(allOpen ? new Set() : new Set(lines.map(lineKey)))}>{allOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button>
        <span className={narrow ? '' : 'w-[150px] shrink-0'}>Timestamp</span>
        {!narrow && <span className="w-[130px] shrink-0">Source</span>}
        {!narrow && <span>Message</span>}
      </div>
      <div className="overflow-auto font-mono text-[11.5px]" style={{ maxHeight: height }}>
        {lines.map((l) => {
          const k = lineKey(l), isOpen = open.has(k);
          const p = isOpen ? pretty(l.message) : null;
          return (
            <div key={k} className={`border-b border-line ${isOpen ? 'bg-surface2' : ''}`}>
              <button type="button" aria-expanded={isOpen} onClick={() => toggle(k)}
                className={`w-full text-left px-3 py-1 flex gap-3 items-start hover:bg-surface2 ${narrow ? 'flex-wrap gap-y-0.5' : ''}`}>
                <span className="size-5 grid place-items-center shrink-0 text-faint">{isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
                <span className={`text-faint shrink-0 ${narrow ? '' : 'w-[150px]'}`}>{new Date(l.ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
                <span className={`shrink-0 truncate ${narrow ? '' : 'w-[130px]'} ${l.stream === 'stderr' ? 'text-amber' : 'text-accent'}`}>{shortSource(l.container)}</span>
                <span className={`min-w-0 flex-1 ${narrow ? 'basis-full pl-8' : ''} truncate`}>{l.message}</span>
              </button>
              {isOpen && p && (
                <div className="pl-11 pr-3 pb-2.5 font-sans text-[12px]">
                  <div className="flex flex-wrap gap-x-5 gap-y-0.5 text-muted mb-1.5">
                    <span>time <span className="font-mono text-fg">{new Date(l.ts).toISOString()}</span></span>
                    <span>source <span className="font-mono text-fg">{l.container}</span></span>
                    <span>stream <span className={`font-mono ${l.stream === 'stderr' ? 'text-amber' : 'text-fg'}`}>{l.stream}</span></span>
                    {p.json && <span className="text-faint">JSON</span>}
                    <span className="ml-auto"><CopyButton small variant="ghost" text={l.message} what="log line" /></span>
                  </div>
                  <pre className="m-0 p-2.5 rounded-md bg-surface border border-line font-mono text-[11.5px] whitespace-pre-wrap break-all max-h-[420px] overflow-auto">{p.text}</pre>
                </div>
              )}
            </div>
          );
        })}
        {lines.length === 0 && <div className="p-4 text-muted font-sans text-[12.5px]">Nothing matches. Try a longer time range or "Everything".</div>}
      </div>
    </div>
  );
}

// ================================================================== metrics
export function Chart({ title, query, unit, range, threshold, id, actions }: { title: string; query: string; unit: string; range: Range; threshold?: number | null; /** Panel id (size/order); default chart:<title> */ id?: string; actions?: React.ReactNode }) {
  const [s, setS] = useState<Series[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  usePoll(async (alive) => {
    const end = Date.now();
    try { const x = await api<Series[]>(`/v1/monitoring/range?query=${encodeURIComponent(query)}&start=${end - RANGES[range]}&end=${end}`); if (alive()) { setS(x); setErr(null); } }
    catch (e) { if (alive()) setErr((e as Error).message); }
  }, range === '15m' ? 15_000 : 60_000, [query, range]);
  return (
    <Panel id={id ?? `chart:${title}`} title={title} actions={actions}>
      {({ height }) => (err ? <div className="text-[12px] text-red">{err}</div> : !s ? <Skeleton style={{ height }} /> : <LineChart series={s} height={height} format={fmtUnit(unit)} threshold={threshold} />)}
    </Panel>
  );
}

type MetricsTab = 'auto' | 'custom' | 'explore';
export function MetricsPage({ tab: tabParam, go }: { tab?: string; go: Go }) {
  const tab: MetricsTab = tabParam === 'custom' || tabParam === 'explore' ? tabParam : 'auto';
  const setTab = (t: MetricsTab) => go(t === 'auto' ? 'metrics' : `metrics/${t}`);
  const [range, setRange] = useState<Range>(() => (sessionStorage.getItem('hc-metrics-range') as Range | null) ?? '1h');
  const pickRange = (r: Range) => { sessionStorage.setItem('hc-metrics-range', r); setRange(r); };
  const [adding, setAdding] = useState(false);
  const [metric, setMetric] = useState(METRICS[0]!.name);
  const [custom, setCustom] = useState('');
  const [query, setQuery] = useState('');
  const m = METRICS.find((x) => x.name === metric)!;
  const q = query || (m.by ? `${metric}` : `max(${metric})`);
  return (
    <>
      <PageHeader title="Metrics & dashboards" sub="Numbers over time for the laptop, every container and service. Kept 30 days. AWS: CloudWatch Metrics"
        actions={tab === 'custom' ? undefined : <>{tab === 'auto' && <ResetLayout prefix="chart:" />}<Segmented value={range} onChange={pickRange} options={RANGE_OPTIONS} /></>} />
      <Segmented value={tab} onChange={setTab} options={[{ value: 'auto', label: 'Automatic dashboard' }, { value: 'custom', label: 'Custom dashboards' }, { value: 'explore', label: 'Explorer' }]} />
      {tab === 'custom' ? <CustomDashboards go={go} /> : tab === 'auto' ? (
        <PanelGrid id="chart:dashboard" min={460}>
          <Chart title="Laptop CPU" query="max(hc_host_cpu_percent)" unit="percent" range={range} />
          <Chart title="Laptop RAM used" query="max(hc_host_memory_used_ratio)" unit="ratio" range={range} threshold={0.9} />
          <Chart title="Service healthy copies" query="max by (service) (hc_service_healthy_copies)" unit="count" range={range} />
          <Chart title="Top containers by RAM" query="topk(6, max by (name) (hc_container_memory_bytes))" unit="bytes" range={range} />
          <Chart title="Top containers by CPU" query="topk(6, max by (name) (hc_container_cpu_cores))" unit="cpu" range={range} />
          <Chart title="Battery" query="max(hc_host_battery_percent)" unit="percent" range={range} threshold={20} />
        </PanelGrid>
      ) : (
        <>
          <Card>
            <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); setQuery(custom.trim()); }}>
              <label className="text-[11.5px] text-faint min-w-[240px]">Metric
                <Select value={metric} onChange={(e) => { setMetric(e.target.value); setQuery(''); setCustom(''); }} className={`${inputCls} !h-8 block mt-0.5`}>
                  {METRICS.map((x) => <option key={x.name} value={x.name}>{x.title}</option>)}
                </Select>
              </label>
              <label className="text-[11.5px] text-faint flex-1 min-w-[260px]">Or a query (MetricsQL, like PromQL)
                <input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder={`e.g. rate(${metric}[5m])`} className={`${inputCls} !h-8 block mt-0.5 font-mono`} />
              </label>
              <Button variant="primary" type="submit">Show</Button>
              <Button onClick={() => setAdding(true)}><Plus size={14} />Add to dashboard</Button>
            </form>
            <div className="text-[12px] text-muted mt-2">{query ? <>Your query <span className="font-mono">{query}</span></> : m.help}</div>
          </Card>
          <Chart title={query ? 'Your query' : m.title} query={q} unit={query ? 'count' : m.unit} range={range} />
          {adding && <AddToDashboard widget={{ title: query ? 'My query' : m.title, query: q, unit: query ? 'count' : m.unit, threshold: null }} onClose={() => setAdding(false)} go={go} />}
        </>
      )}
    </>
  );
}

// ================================================================== alarms
const STATE_TONE: Record<string, 'green' | 'red' | 'amber' | 'muted'> = { OK: 'green', ALARM: 'red', PENDING: 'amber', 'NO DATA': 'muted' };

export function AlarmsPage({ go }: { go: Go }) {
  const { toast, confirm } = useApp();
  const [rows, setRows] = useState<AlarmView[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<AlarmView | null>(null);
  const [status, setStatus] = useState<MonitoringStatus | null>(null);
  const narrow = useWidth() < 640;
  const reload = usePoll(async (alive) => {
    const [a, s] = await Promise.all([api<AlarmView[]>('/v1/alarms'), api<MonitoringStatus>('/v1/monitoring/status').catch(() => null)]);
    if (alive()) { setRows(a); setStatus(s); }
  }, 10_000, []);
  const toggle = (a: AlarmView) => api(`/v1/alarms/${a.id}`, { method: 'POST', body: { enabled: !a.enabled } }).then(() => { toast(a.enabled ? 'Alarm paused' : 'Alarm on'); reload(); }).catch((e) => toast((e as Error).message, 'error'));
  return (
    <>
      <PageHeader title="Alarms" sub="Rules that watch a number and push to your phone when it goes wrong, and again when it's fixed. AWS: CloudWatch Alarms"
        actions={<Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create alarm</Button>} />
      <StatusLine s={status} />
      {status?.ntfy !== 'ok' ? null : <Card className="!py-2.5 text-[12.5px] text-muted">Pushes go to your ntfy topic: set it up once in <button className="text-accent" onClick={() => go('settings')}>Settings → Alerts</button>.</Card>}
      {!rows ? <Skeleton className="h-40" /> : rows.length === 0 ? (
        <Card className="!py-8 flex flex-col items-center text-center gap-3">
          <IconTile size={44}><Bell size={20} /></IconTile>
          <div className="text-[16px] font-semibold">Create your first alarm</div>
          <div className="text-muted max-w-[540px]">Try <b>Service has missing copies</b> for your <b>web</b> service. Stop a copy: within a minute your phone buzzes; when HomeCloud replaces it, you get "OK again".</div>
          <Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create alarm</Button>
        </Card>
      ) : narrow ? (
        <div className="grid gap-2">{rows.map((a) => (
          <Card key={a.id} className="!p-3"><button className="w-full text-left" onClick={() => setOpen(a)}>
            <div className="flex justify-between gap-2"><span className="font-medium">{a.name}</span><StatusPill tone={STATE_TONE[a.state] ?? 'muted'}>{a.enabled ? a.state : 'paused'}</StatusPill></div>
            <div className="text-[12px] text-muted mt-1">{a.targetName ?? 'laptop'} · {a.comparison} {a.threshold} for {a.forMinutes} min · now {a.lastValue ?? '—'}</div>
          </button></Card>
        ))}</div>
      ) : (
        <Card className="!p-0 overflow-hidden">
          <Table head={['Alarm', 'State', 'Rule', 'Now', 'Since', '']}>
            {rows.map((a) => (
              <tr key={a.id} className="hover:bg-surface2 cursor-pointer" onClick={() => setOpen(a)}>
                <Td><div className="font-medium">{a.name}</div><div className="text-[11.5px] text-faint">{a.targetName ?? 'laptop'}</div></Td>
                <Td><StatusPill tone={a.enabled ? STATE_TONE[a.state] ?? 'muted' : 'muted'}>{a.enabled ? a.state : 'paused'}</StatusPill></Td>
                <Td><span className="font-mono text-[12px]">{a.comparison} {a.threshold}</span> for {a.forMinutes} min</Td>
                <Td mono>{a.lastValue === null ? '—' : +a.lastValue.toFixed(3)}</Td>
                <Td>{ago(a.stateSince)}</Td>
                <Td right><div className="flex justify-end gap-1" onClick={(e) => e.stopPropagation()}>
                  <Button small onClick={() => void toggle(a)}>{a.enabled ? 'Pause' : 'Turn on'}</Button>
                  <Button small variant="ghost" aria-label={`Delete ${a.name}`} onClick={() => confirm({
                    title: `Delete alarm ${a.name}?`, danger: true, confirmLabel: 'Delete', body: 'It stops watching at once; its history is removed.',
                    onConfirm: async () => { await api(`/v1/alarms/${a.id}`, { method: 'DELETE' }); toast('Alarm deleted'); reload(); },
                  })}><Trash2 size={13} /></Button>
                </div></Td>
              </tr>
            ))}
          </Table>
        </Card>
      )}
      {creating && <CreateAlarm onClose={() => setCreating(false)} onDone={() => { setCreating(false); reload(); }} />}
      {open && <AlarmDetail a={open} onClose={() => setOpen(null)} />}
    </>
  );
}

function AlarmDetail({ a, onClose }: { a: AlarmView; onClose: () => void }) {
  const [h, setH] = useState<AlarmHistoryItem[] | null>(null);
  usePoll(async (alive) => { const x = await api<AlarmHistoryItem[]>(`/v1/alarms/${a.id}/history`); if (alive()) setH(x); }, 15_000, [a.id]);
  return (
    <SlideOver title={a.name} sub={<span className="font-mono text-[11.5px] break-all">{a.query} {a.comparison} {a.threshold} for {a.forMinutes} min</span>} onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      <Chart title="Last 6 hours" query={a.query} unit="count" range="6h" threshold={a.threshold} />
      <div>
        <div className="label mb-2">History</div>
        {!h ? <Skeleton className="h-20" /> : h.length === 0 ? <div className="text-muted text-[12.5px]">No changes yet.</div> : (
          <div className="grid gap-1.5">{h.map((x, i) => (
            <div key={i} className="text-[12.5px] flex flex-wrap items-center gap-2 border-b border-line pb-1.5">
              <span className="text-faint w-[70px]">{ago(x.ts)}</span><StatusPill tone={STATE_TONE[x.to] ?? 'muted'}>{x.to}</StatusPill><span className="text-muted">{x.note}</span>
            </div>
          ))}</div>
        )}
      </div>
    </SlideOver>
  );
}

function CreateAlarm({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { toast } = useApp();
  const res = useResources();
  const [kind, setKind] = useState<AlarmKind>('service-unhealthy');
  const preset = ALARM_PRESETS.find((p) => p.kind === kind)!;
  const [targetPick, setTarget] = useState('');
  const [threshold, setThreshold] = useState(String(preset.threshold));
  const [comparison, setComparison] = useState<Comparison>(preset.comparison);
  const [forMin, setForMin] = useState(String(preset.forMinutes));
  const [custom, setCustom] = useState('max(hc_host_cpu_percent)');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [topics, setTopics] = useState<{ id: string; name: string }[]>([]);
  const [topicId, setTopicId] = useState('');
  usePoll(async (alive) => { const x = await api<{ id: string; name: string }[]>('/v1/topics').catch(() => []); if (alive()) setTopics(x); }, 60_000, []);
  const options = useMemo(() => {
    if (!res) return [];
    if (preset.needs === 'service') return res.services.map((s) => ({ id: s.id, label: s.name }));
    if (preset.needs === 'instance') return res.instances.map((i) => ({ id: i.id, label: i.name }));
    if (preset.needs === 'volume') return res.volumes.map((v) => ({ id: v.id, label: v.name }));
    if (preset.needs === 'bucket') return res.buckets.map((b) => ({ id: b.name, label: b.name }));
    return [];
  }, [res, preset.needs]);
  const target = preset.needs ? (options.some((o) => o.id === targetPick) ? targetPick : options[0]?.id ?? '') : null;
  const targetLabel = options.find((o) => o.id === target)?.label;
  const autoName = `${preset.title}${targetLabel ? `: ${targetLabel}` : ''}`;
  const query = alarmQuery(kind, target, custom);
  const t = Number(threshold);
  const f = Number(forMin);
  const problem = firstProblem([
    ['Watches', preset.needs && !res ? 'Loading…' : preset.needs && !target ? `You have no ${preset.needs} yet: create one first.` : null],
    ['Query', kind === 'custom' && !custom.trim() ? 'Enter a MetricsQL query.' : null],
    ['Threshold', threshold === '' || !Number.isFinite(t) ? 'Enter a number.' : null],
    ['For', !(f >= 0 && f <= 120) ? 'Choose 0 to 120 minutes.' : null],
    ['Name', (name || autoName).length > 60 ? 'Keep it under 60 characters.' : null],
  ]);
  const pick = (k: AlarmKind) => { const p = ALARM_PRESETS.find((x) => x.kind === k)!; setKind(k); setThreshold(String(p.threshold)); setComparison(p.comparison); setForMin(String(p.forMinutes)); };
  return (
    <SlideOver title="Create alarm" sub="Checked every 30 seconds. Pushes to your phone on ALARM and on OK again." onClose={onClose}
      summary={[
        { label: 'Name', value: name || autoName },
        { label: 'Watches', value: preset.needs ? (targetLabel ? `${preset.title}: ${targetLabel}` : '') : preset.title },
        { label: 'Fires when', value: <span className="font-mono">{comparison} {threshold}</span> },
        { label: 'For', value: `${forMin || 0} minute(s)` },
        { label: 'Notifies', value: 'your phone (ntfy), on ALARM and on OK' },
      ]}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={async () => {
        setBusy(true);
        try { await api('/v1/alarms', { method: 'POST', body: { name: name || autoName, kind, target, query: kind === 'custom' ? custom : undefined, comparison, threshold: t, forMinutes: f, topicId: topicId || null } }); toast('Alarm created'); onDone(); }
        catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
      }}>{busy ? 'Creating…' : 'Create alarm'}</Button></FormFooter>}>
      <div className="grid gap-2">
        {ALARM_PRESETS.map((p) => (
          <button key={p.kind} type="button" onClick={() => pick(p.kind)} aria-pressed={p.kind === kind}
            className={`text-left rounded-xl border px-3 py-2 ${p.kind === kind ? 'border-accent ring-2 ring-accent-bg bg-surface' : 'border-line bg-surface2 hover:border-line2'}`}>
            <span className="block font-medium">{p.title}</span><span className="block text-[12px] text-muted">{p.explain}</span>
          </button>
        ))}
      </div>
      {preset.needs && (
        <Field label={`Watches this ${preset.needs}`}>
          <Select value={target ?? ''} onChange={(e) => setTarget(e.target.value)} className={inputCls}>
            {options.length === 0 && <option value="">No {preset.needs} yet</option>}
            {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </Select>
        </Field>
      )}
      {kind === 'custom' && <Field label="Query (MetricsQL)" hint="Must return one number, e.g. max(...)"><input value={custom} onChange={(e) => setCustom(e.target.value)} className={fieldCls(null, 'font-mono')} /></Field>}
      <div className="flex flex-wrap gap-2 items-end">
        <label className="text-[11.5px] text-faint">Alarm when value
          <Select value={comparison} onChange={(e) => setComparison(e.target.value as Comparison)} className={`${inputCls} !h-9 !w-[80px] block mt-0.5`}>{(['>', '>=', '<', '<='] as Comparison[]).map((c) => <option key={c}>{c}</option>)}</Select>
        </label>
        <label className="text-[11.5px] text-faint">Threshold<input value={threshold} onChange={(e) => setThreshold(e.target.value)} inputMode="decimal" className={`${inputCls} !w-[110px] block mt-0.5 font-mono`} /></label>
        <label className="text-[11.5px] text-faint">for (minutes)<input value={forMin} onChange={(e) => setForMin(e.target.value.replace(/\D/g, ''))} inputMode="numeric" className={`${inputCls} !w-[90px] block mt-0.5`} /></label>
      </div>
      <Field label="Name" hint={`Default: ${autoName}`}><input value={name} onChange={(e) => setName(e.target.value)} placeholder={autoName} className={inputCls} /></Field>
      <Field label="Also publish to a topic (optional)" hint="Besides your phone: e.g. a queue a script reads, or a web address. AWS: SNS alarm action">
        <Select value={topicId} onChange={(e) => setTopicId(e.target.value)} className={inputCls}>
          <option value="">Only my phone</option>
          {topics.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </Select>
      </Field>
      {(!preset.needs || target) && (kind !== 'custom' || custom.trim()) && <Chart title="Preview: last hour, with your threshold" query={query} unit="count" range="1h" threshold={Number.isFinite(t) ? t : null} />}
    </SlideOver>
  );
}

