// Custom dashboards (AWS: CloudWatch dashboards): a list on Metrics → Custom dashboards, and one page per dashboard with
// its metric widgets in a PanelGrid (resize, move, maximize). The widget list is saved in hc-api; box sizes and order
// are remembered per browser, like every other page.
import { useState } from 'react';
import { LayoutDashboard, Pencil, Plus, Trash2, X } from 'lucide-react';
import {
  checkDashboardName, MAX_WIDGETS, METRICS, WIDGET_UNITS, WIDGET_UNIT_LABEL,
  type DashboardView, type DashboardWidget, type Series, type WidgetUnit,
} from '@homecloud/shared';
import { api } from '../api.ts';
import { Button, Card, IconTile, PageHeader, Segmented, Skeleton } from '../components/ui.tsx';
import { Field, FormFooter, SlideOver, fieldCls, firstProblem, inputCls } from '../components/forms.tsx';
import { LineChart } from '../components/charts.tsx';
import { PanelGrid, ResetLayout } from '../components/panel.tsx';
import { useApp } from '../components/overlays.tsx';
import { usePoll } from '../poll.ts';
import { useWidth } from '../shell/Shell.tsx';
import { Table, Td } from './Networks.tsx';
import { ago } from '../format.ts';
import { Chart, fmtUnit, RANGE_OPTIONS, RANGES, type Range } from './Monitoring.tsx';
import { Select } from '../components/select.tsx';

type Go = (k: string) => void;
type WidgetDraft = Omit<DashboardWidget, 'id'>;

const newWidgetId = () => `w${Math.random().toString(36).slice(2, 10).padEnd(6, '0')}`;
const metricQuery = (name: string) => { const m = METRICS.find((x) => x.name === name)!; return m.by ? `max by (${m.by}) (${m.name})` : `max(${m.name})`; };

const TEMPLATES: { key: string; label: string; help: string; widgets: WidgetDraft[] }[] = [
  { key: 'empty', label: 'Empty', help: 'Add your own widgets next.', widgets: [] },
  { key: 'laptop', label: 'Laptop basics', help: 'CPU, RAM, disk and network of the laptop.', widgets: [
    { title: 'Laptop CPU', query: 'max(hc_host_cpu_percent)', unit: 'percent', threshold: 90 },
    { title: 'Laptop RAM used', query: 'max(hc_host_memory_used_ratio)', unit: 'ratio', threshold: 0.9 },
    { title: 'Laptop disk used', query: 'max(hc_host_disk_used_ratio)', unit: 'ratio', threshold: null },
    { title: 'Network in', query: 'max(hc_host_network_rx_bps)', unit: 'bps', threshold: null },
  ] },
  { key: 'containers', label: 'Containers', help: 'The busiest containers by CPU and RAM.', widgets: [
    { title: 'Top containers by CPU', query: 'topk(6, max by (name) (hc_container_cpu_cores))', unit: 'cpu', threshold: null },
    { title: 'Top containers by RAM', query: 'topk(6, max by (name) (hc_container_memory_bytes))', unit: 'bytes', threshold: null },
  ] },
  { key: 'services', label: 'Services', help: 'Healthy copies per service and instances up.', widgets: [
    { title: 'Service healthy copies', query: 'max by (service) (hc_service_healthy_copies)', unit: 'count', threshold: null },
    { title: 'Instances running', query: 'max by (instance) (hc_instance_up)', unit: 'count', threshold: null },
  ] },
];

// ------------------------------------------------------------------ list (Metrics → Custom dashboards)
export function CustomDashboards({ go }: { go: Go }) {
  const { toast, confirm } = useApp();
  const [rows, setRows] = useState<DashboardView[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const narrow = useWidth() < 640;
  const reload = usePoll(async (alive) => {
    try { const r = await api<DashboardView[]>('/v1/dashboards'); if (alive()) { setRows(r); setErr(null); } }
    catch (e) { if (alive()) setErr((e as Error).message); }
  }, 30_000, []);
  const del = (d: DashboardView) => confirm({
    title: `Delete ${d.name}?`, danger: true, typeToConfirm: d.name, confirmLabel: 'Delete',
    body: `Its ${d.widgets.length} widget(s) go with it. The metrics themselves stay.`,
    onConfirm: async () => { await api(`/v1/dashboards/${d.id}`, { method: 'DELETE' }); toast(`Deleted ${d.name}`); reload(); },
  });
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-[15px] font-semibold">Custom dashboards <span className="text-faint font-normal">({rows?.length ?? '…'})</span></div>
        <Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create dashboard</Button>
      </div>
      {err && <Card className="!py-2.5 text-[12.5px] text-red">{err}</Card>}
      {!rows ? <Skeleton className="h-32" /> : rows.length === 0 ? (
        <Card className="text-center py-10 grid justify-items-center gap-2">
          <IconTile tone="accent"><LayoutDashboard size={16} /></IconTile>
          <div className="font-semibold">No dashboards yet</div>
          <div className="text-muted text-[12.5px] max-w-[460px]">Put the charts you care about on one page: your web shop's service, the laptop, a few containers. Start empty or from a template.</div>
          <Button variant="primary" onClick={() => setCreating(true)}><Plus size={14} />Create dashboard</Button>
        </Card>
      ) : narrow ? (
        <div className="grid gap-2">{rows.map((d) => (
          <Card key={d.id} className="!py-3 flex items-center gap-3">
            <button type="button" className="min-w-0 flex-1 text-left" onClick={() => go(`dashboards/${d.id}`)}>
              <div className="font-medium text-accent truncate">{d.name}</div>
              <div className="text-faint text-[12px]">{d.widgets.length} widget(s) · updated {ago(d.updatedAt)}</div>
            </button>
            <Button small variant="ghost" aria-label={`Delete ${d.name}`} onClick={() => del(d)}><Trash2 size={14} /></Button>
          </Card>
        ))}</div>
      ) : (
        <Card className="!p-0 overflow-hidden">
          <Table head={['Name', 'Widgets', 'Last update', 'Created by', '']}>
            {rows.map((d) => (
              <tr key={d.id} className="hover:bg-surface2 cursor-pointer" onClick={() => go(`dashboards/${d.id}`)}>
                <Td><span className="font-medium text-accent">{d.name}</span></Td>
                <Td>{d.widgets.length}</Td>
                <Td>{ago(d.updatedAt)}</Td>
                <Td>{d.createdBy}</Td>
                <Td right><span onClick={(e) => e.stopPropagation()}><Button small variant="ghost" aria-label={`Delete ${d.name}`} onClick={() => del(d)}><Trash2 size={14} /></Button></span></Td>
              </tr>
            ))}
          </Table>
        </Card>
      )}
      {creating && <CreateDashboard taken={(rows ?? []).map((r) => r.name)} onClose={() => setCreating(false)} onDone={(id) => { setCreating(false); go(`dashboards/${id}`); }} />}
    </>
  );
}

function CreateDashboard({ taken, onClose, onDone }: { taken: string[]; onClose: () => void; onDone: (id: string) => void }) {
  const { toast } = useApp();
  const [name, setName] = useState('');
  const [tpl, setTpl] = useState('laptop');
  const [busy, setBusy] = useState(false);
  const c = checkDashboardName(name, taken);
  const t = TEMPLATES.find((x) => x.key === tpl)!;
  const problem = firstProblem([['Name', c.error]]);
  async function submit() {
    setBusy(true);
    try {
      const d = await api<DashboardView>('/v1/dashboards', { method: 'POST', body: { name: name.trim(), widgets: t.widgets.map((w) => ({ ...w, id: newWidgetId() })) } });
      toast(`Created ${d.name}`);
      onDone(d.id);
    } catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
  }
  return (
    <SlideOver title="Create dashboard" sub="A page of charts you choose. AWS: CloudWatch dashboard" onClose={onClose}
      summary={[
        { label: 'Name', value: name.trim() },
        { label: 'Starts with', value: t.widgets.length ? `${t.widgets.length} widget(s): ${t.widgets.map((w) => w.title).join(', ')}` : 'no widgets' },
        { label: 'Time range', value: 'chosen on the dashboard (15 minutes to 7 days)' },
      ]}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={submit}>{busy ? 'Creating…' : 'Create dashboard'}</Button></FormFooter>}>
      <Field label="Name" hint="Up to 60 characters, e.g. Web shop" error={name ? c.error : null} fix={c.fix} onFix={setName}>
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!(name && c.error)} className={fieldCls(name ? c.error : null)} />
      </Field>
      <Field group label="Start with">
        <div className="grid gap-2 sm:grid-cols-2">
          {TEMPLATES.map((x) => (
            <label key={x.key} className={`flex gap-2.5 items-start p-3 rounded-lg border cursor-pointer ${tpl === x.key ? 'border-accent bg-accent-bg' : 'border-line hover:bg-surface2'}`}>
              <input type="radio" name="tpl" className="mt-1" checked={tpl === x.key} onChange={() => setTpl(x.key)} />
              <span><span className="font-medium block">{x.label}</span><span className="text-muted text-[12px]">{x.help}</span></span>
            </label>
          ))}
        </div>
      </Field>
    </SlideOver>
  );
}

// ------------------------------------------------------------------ one dashboard
export function DashboardDetail({ id, go }: { id: string; go: Go }) {
  const { toast, confirm } = useApp();
  const [d, setD] = useState<DashboardView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [range, setRange] = useState<Range>(() => (sessionStorage.getItem('hc-metrics-range') as Range | null) ?? '1h');
  const pickRange = (r: Range) => { sessionStorage.setItem('hc-metrics-range', r); setRange(r); };
  const [editing, setEditing] = useState<DashboardWidget | 'new' | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [all, setAll] = useState<DashboardView[]>([]);
  usePoll(async (alive) => {
    try {
      const [x, list] = await Promise.all([api<DashboardView>(`/v1/dashboards/${id}`), api<DashboardView[]>('/v1/dashboards')]);
      if (alive()) { setD(x); setAll(list); setErr(null); }
    } catch (e) { if (alive()) setErr((e as Error).message); }
  }, 60_000, [id]);
  const save = async (next: { name?: string; widgets?: DashboardWidget[] }, msg: string) => {
    if (!d) return;
    try { const x = await api<DashboardView>(`/v1/dashboards/${id}`, { method: 'PUT', body: { name: next.name ?? d.name, widgets: next.widgets ?? d.widgets } }); setD(x); toast(msg); }
    catch (e) { toast((e as Error).message, 'error'); throw e; }
  };
  if (err && !d) return <><PageHeader title="Dashboard" sub={<a href="#/metrics/custom">← Custom dashboards</a>} /><Card className="text-red text-[12.5px]">{err}</Card></>;
  if (!d) return <Skeleton className="h-64" />;
  const remove = (w: DashboardWidget) => confirm({
    title: `Remove ${w.title}?`, body: 'Only the chart leaves this dashboard; the metric stays.', confirmLabel: 'Remove',
    onConfirm: () => save({ widgets: d.widgets.filter((x) => x.id !== w.id) }, `Removed ${w.title}`),
  });
  const full = d.widgets.length >= MAX_WIDGETS;
  return (
    <>
      <PageHeader title={d.name}
        sub={<><a href="#/metrics/custom" onClick={(e) => { e.preventDefault(); go('metrics/custom'); }}>Custom dashboards</a> · {d.widgets.length} widget(s) · updated {ago(d.updatedAt)} · AWS: CloudWatch dashboard</>}
        actions={<>
          <ResetLayout prefix={`dash:${d.id}:`} />
          <Segmented value={range} onChange={pickRange} options={RANGE_OPTIONS} />
          <Button onClick={() => setRenaming(true)}><Pencil size={14} />Rename</Button>
          <Button variant="danger" onClick={() => confirm({
            title: `Delete ${d.name}?`, danger: true, typeToConfirm: d.name, confirmLabel: 'Delete', body: `Its ${d.widgets.length} widget(s) go with it. The metrics themselves stay.`,
            onConfirm: async () => { await api(`/v1/dashboards/${d.id}`, { method: 'DELETE' }); toast(`Deleted ${d.name}`); go('metrics/custom'); },
          })}><Trash2 size={14} />Delete</Button>
          <Button variant="primary" disabled={full} title={full ? `Up to ${MAX_WIDGETS} widgets per dashboard` : undefined} onClick={() => setEditing('new')}><Plus size={14} />Add widget</Button>
        </>} />
      {d.widgets.length === 0 ? (
        <Card className="text-center py-10 grid justify-items-center gap-2">
          <IconTile tone="accent"><LayoutDashboard size={16} /></IconTile>
          <div className="font-semibold">This dashboard is empty</div>
          <div className="text-muted text-[12.5px]">Add a widget: pick a metric (or write a query) and how to show its numbers.</div>
          <Button variant="primary" onClick={() => setEditing('new')}><Plus size={14} />Add widget</Button>
        </Card>
      ) : (
        <PanelGrid id={`dash:${d.id}:grid`} min={420}>
          {d.widgets.map((w) => (
            <Chart key={w.id} id={`dash:${d.id}:${w.id}`} title={w.title} query={w.query} unit={w.unit} range={range} threshold={w.threshold}
              actions={<span className="flex items-center">
                <button type="button" className="size-7 rounded-md grid place-items-center text-faint hover:text-fg hover:bg-surface2" aria-label={`Edit ${w.title}`} title="Edit widget" onClick={() => setEditing(w)}><Pencil size={13} /></button>
                <button type="button" className="size-7 rounded-md grid place-items-center text-faint hover:text-fg hover:bg-surface2" aria-label={`Remove ${w.title}`} title="Remove from dashboard" onClick={() => remove(w)}><X size={14} /></button>
              </span>} />
          ))}
        </PanelGrid>
      )}
      {editing && (
        <WidgetForm initial={editing === 'new' ? null : editing} dashboard={d.name} onClose={() => setEditing(null)}
          onSave={async (w) => {
            const widgets = editing === 'new' ? [...d.widgets, { ...w, id: newWidgetId() }] : d.widgets.map((x) => (x.id === editing.id ? { ...w, id: x.id } : x));
            await save({ widgets }, editing === 'new' ? `Added ${w.title}` : `Saved ${w.title}`);
            setEditing(null);
          }} />
      )}
      {renaming && <RenameDashboard d={d} taken={all.filter((x) => x.id !== d.id).map((x) => x.name)} onClose={() => setRenaming(false)}
        onSave={async (name) => { await save({ name }, `Renamed to ${name}`); setRenaming(false); }} />}
    </>
  );
}

function RenameDashboard({ d, taken, onClose, onSave }: { d: DashboardView; taken: string[]; onClose: () => void; onSave: (name: string) => Promise<void> }) {
  const [name, setName] = useState(d.name);
  const [busy, setBusy] = useState(false);
  const c = checkDashboardName(name, taken);
  const problem = firstProblem([['Name', c.error]]);
  return (
    <SlideOver title={`Rename ${d.name}`} sub="Widgets and layout stay as they are." onClose={onClose}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem || name.trim() === d.name} onClick={async () => { setBusy(true); try { await onSave(name.trim()); } catch { setBusy(false); } }}>{busy ? 'Saving…' : 'Rename'}</Button></FormFooter>}>
      <Field label="Name" error={c.error} fix={c.fix} onFix={setName}>
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!c.error} className={fieldCls(c.error)} />
      </Field>
    </SlideOver>
  );
}

/** Add or edit one widget: a metric from the list or a MetricsQL query, how to show its numbers, an optional line. Live preview. */
function WidgetForm({ initial, dashboard, onClose, onSave }: { initial: DashboardWidget | null; dashboard: string; onClose: () => void; onSave: (w: WidgetDraft) => Promise<void> }) {
  const fromList = initial ? METRICS.find((m) => metricQuery(m.name) === initial.query) : METRICS[0];
  const [mode, setMode] = useState<'metric' | 'query'>(initial && !fromList ? 'query' : 'metric');
  const [metric, setMetric] = useState(fromList?.name ?? METRICS[0]!.name);
  const [query, setQuery] = useState(initial?.query ?? '');
  const [title, setTitle] = useState(initial?.title ?? '');
  const [unit, setUnit] = useState<WidgetUnit>(initial?.unit ?? 'count');
  const [threshold, setThreshold] = useState(initial?.threshold === null || initial?.threshold === undefined ? '' : String(initial.threshold));
  const [busy, setBusy] = useState(false);
  const m = METRICS.find((x) => x.name === metric)!;
  const q = mode === 'metric' ? metricQuery(metric) : query.trim();
  const u: WidgetUnit = mode === 'metric' ? m.unit : unit;
  const shownTitle = title.trim() || (mode === 'metric' ? m.title : '');
  const t = threshold.trim() === '' ? null : Number(threshold);
  const qErr = mode === 'query' && !q ? 'Write a MetricsQL query, e.g. max(hc_host_cpu_percent).' : q.length > 500 ? 'Keep the query under 500 characters.' : null;
  const tErr = t !== null && !Number.isFinite(t) ? 'A number, or leave it empty.' : null;
  const problem = firstProblem([
    ['Query', qErr],
    ['Title', !shownTitle ? 'Give the chart a title.' : shownTitle.length > 60 ? 'Keep it to 60 characters.' : null],
    ['Line at', tErr],
  ]);
  return (
    <SlideOver title={initial ? `Edit ${initial.title}` : 'Add widget'} sub={`On ${dashboard}. A line chart of one metric or query.`} onClose={onClose}
      summary={[
        { label: 'Title', value: shownTitle },
        { label: 'Query (MetricsQL)', value: q ? <span className="font-mono text-[11.5px]">{q}</span> : '' },
        { label: 'Numbers shown as', value: WIDGET_UNIT_LABEL[u] },
        { label: 'Line at', value: t === null ? 'none' : String(t) },
      ]}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem}
        onClick={async () => { setBusy(true); try { await onSave({ title: shownTitle, query: q, unit: u, threshold: t }); } catch { setBusy(false); } }}>{busy ? 'Saving…' : initial ? 'Save widget' : 'Add widget'}</Button></FormFooter>}>
      <Field group label="What to show">
        <Segmented value={mode} onChange={setMode} options={[{ value: 'metric', label: 'A metric' }, { value: 'query', label: 'My own query' }]} />
      </Field>
      {mode === 'metric' ? (
        <Field label="Metric" hint={m.help}>
          <Select value={metric} onChange={(e) => setMetric(e.target.value)} className={inputCls}>
            {METRICS.map((x) => <option key={x.name} value={x.name}>{x.title}{x.by ? ` (per ${x.by})` : ''}</option>)}
          </Select>
        </Field>
      ) : (
        <>
          <Field label="Query" hint="MetricsQL (like PromQL), e.g. topk(5, max by (name) (hc_container_cpu_cores))" error={query ? qErr : null}>
            <textarea value={query} onChange={(e) => setQuery(e.target.value)} rows={3} spellCheck={false} aria-invalid={!!(query && qErr)} className={`${fieldCls(query ? qErr : null, 'font-mono')} !h-auto py-2`} />
          </Field>
          <Field label="Numbers are">
            <Select value={unit} onChange={(e) => setUnit(e.target.value as WidgetUnit)} className={inputCls}>
              {WIDGET_UNITS.map((x) => <option key={x} value={x}>{WIDGET_UNIT_LABEL[x]}</option>)}
            </Select>
          </Field>
        </>
      )}
      <Field label="Title" hint={mode === 'metric' ? `Empty = "${m.title}"` : undefined}>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={mode === 'metric' ? m.title : 'e.g. Shop CPU'} className={inputCls} />
      </Field>
      <Field label="Dashed line at (optional)" hint={u === 'ratio' ? 'In the raw unit: 0.9 = 90 %.' : 'e.g. an alarm threshold, in the same unit as the numbers.'} error={tErr}>
        <input value={threshold} onChange={(e) => setThreshold(e.target.value)} inputMode="decimal" aria-invalid={!!tErr} className={fieldCls(tErr, 'font-mono')} />
      </Field>
      <Field group label="Preview (last hour)">
        <Preview query={q} unit={u} threshold={tErr ? null : t} />
      </Field>
    </SlideOver>
  );
}

function Preview({ query, unit, threshold }: { query: string; unit: WidgetUnit; threshold: number | null }) {
  const [s, setS] = useState<Series[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  usePoll(async (alive) => {
    if (!query) { setS([]); return; }
    const end = Date.now();
    try { const x = await api<Series[]>(`/v1/monitoring/range?query=${encodeURIComponent(query)}&start=${end - RANGES['1h']}&end=${end}`); if (alive()) { setS(x); setErr(null); } }
    catch (e) { if (alive()) { setErr((e as Error).message); setS(null); } }
  }, 30_000, [query]);
  return (
    <div className="bg-surface border border-line rounded-xl p-3">
      {err ? <div className="text-[12px] text-red">{err}</div> : !s ? <Skeleton className="h-[160px]" /> : <LineChart series={s} height={160} format={fmtUnit(unit)} threshold={threshold} />}
    </div>
  );
}

/** From Explorer: put the current chart on a dashboard (an existing one or a new one). */
export function AddToDashboard({ widget, onClose, go }: { widget: WidgetDraft; onClose: () => void; go: Go }) {
  const { toast } = useApp();
  const [list, setList] = useState<DashboardView[] | null>(null);
  const [pick, setPick] = useState('');
  const [newName, setNewName] = useState('');
  const [title, setTitle] = useState(widget.title);
  const [busy, setBusy] = useState(false);
  usePoll(async (alive) => { const r = await api<DashboardView[]>('/v1/dashboards').catch(() => []); if (alive()) { setList(r); setPick((p) => p || (r[0]?.id ?? 'new')); } }, 60_000, []);
  const target = list?.find((x) => x.id === pick);
  const c = checkDashboardName(newName, (list ?? []).map((x) => x.name));
  const problem = firstProblem([
    ['Dashboard', !list ? 'Loading your dashboards…' : pick === 'new' ? c.error : !target ? 'Pick a dashboard.' : target.widgets.length >= MAX_WIDGETS ? `It already has ${MAX_WIDGETS} widgets.` : null],
    ['Title', !title.trim() ? 'Give the chart a title.' : title.trim().length > 60 ? 'Keep it to 60 characters.' : null],
  ]);
  async function submit() {
    setBusy(true);
    const w = { ...widget, title: title.trim(), id: newWidgetId() };
    try {
      const d = pick === 'new'
        ? await api<DashboardView>('/v1/dashboards', { method: 'POST', body: { name: newName.trim(), widgets: [w] } })
        : await api<DashboardView>(`/v1/dashboards/${target!.id}`, { method: 'PUT', body: { name: target!.name, widgets: [...target!.widgets, w] } });
      toast(`Added to ${d.name}`);
      onClose();
      go(`dashboards/${d.id}`);
    } catch (e) { toast((e as Error).message, 'error'); setBusy(false); }
  }
  return (
    <SlideOver title="Add to dashboard" sub={<span className="font-mono text-[11.5px]">{widget.query}</span>} onClose={onClose}
      summary={[
        { label: 'Dashboard', value: pick === 'new' ? (newName.trim() ? `${newName.trim()} (new)` : '') : target?.name ?? '' },
        { label: 'Title', value: title.trim() },
        { label: 'Query', value: <span className="font-mono text-[11.5px]">{widget.query}</span> },
      ]}
      footer={<FormFooter problem={problem}><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !!problem} onClick={submit}>{busy ? 'Adding…' : 'Add to dashboard'}</Button></FormFooter>}>
      <Field label="Dashboard">
        <Select value={pick} onChange={(e) => setPick(e.target.value)} className={inputCls}>
          {(list ?? []).map((x) => <option key={x.id} value={x.id}>{x.name} · {x.widgets.length} widget(s)</option>)}
          <option value="new">New dashboard…</option>
        </Select>
      </Field>
      {pick === 'new' && (
        <Field label="New dashboard name" error={newName ? c.error : null} fix={c.fix} onFix={setNewName}>
          <input autoFocus value={newName} onChange={(e) => setNewName(e.target.value)} aria-invalid={!!(newName && c.error)} className={fieldCls(newName ? c.error : null)} />
        </Field>
      )}
      <Field label="Chart title">
        <input value={title} onChange={(e) => setTitle(e.target.value)} className={inputCls} />
      </Field>
    </SlideOver>
  );
}
