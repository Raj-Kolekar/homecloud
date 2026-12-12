// Overview (design screen A). Phase 1: health strip, host charts and activity are real; resource cards
// show their empty state until the phase that brings them.
import { useEffect, useMemo, useState } from 'react';
import { Bell, Cloud, Cpu, Database, DollarSign, Layers, Plus, Server, Share2, type LucideIcon } from 'lucide-react';
import { formatMem, type AlarmView, type AuditEntry, type BucketView, type HistoryPoint, type InstanceView, type ServiceView, type SubnetView, type VpcView } from '@homecloud/shared';
import { api } from '../api.ts';
import { usePoll } from '../poll.ts';
import { useLive } from '../data.tsx';
import { ago, gb } from '../format.ts';
import { AreaChart } from '../components/charts.tsx';
import { Panel, PanelGrid, ResetLayout } from '../components/panel.tsx';
import { Bar, Button, Card, IconTile, IdChip, Learn, PageHeader, RegionBadge, Segmented, Skeleton, StatusPill } from '../components/ui.tsx';
import type { Region } from '../shell/Shell.tsx';
import { HealthStrip } from './HealthStrip.tsx';

type Range = '15m' | '1h' | '24h';
interface AwsSummary { connected: boolean; running: number; monthToDate: number | null; currency: string }

export function Overview({ go, region }: { go: (k: string) => void; region: Region }) {
  const { view, snapshot } = useLive();
  const [range, setRange] = useState<Range>('1h');
  const [points, setPoints] = useState<HistoryPoint[] | null>(null);
  const cpuData = useMemo(() => points?.map((p) => p.cpu) ?? [], [points]);
  const ramData = useMemo(() => points?.map((p) => p.ramUsed) ?? [], [points]);
  const [hover, setHover] = useState<number | null>(null);
  const [activity, setActivity] = useState<AuditEntry[] | null>(null);
  const [net, setNet] = useState<{ vpcs: VpcView[]; subnets: SubnetView[] } | null>(null);
  const [compute, setCompute] = useState<{ instances: InstanceView[]; services: ServiceView[] } | null>(null);
  const [buckets, setBuckets] = useState<BucketView[] | null>(null);
  const [alarms, setAlarms] = useState<AlarmView[] | null>(null);
  const [aws, setAws] = useState<AwsSummary | null>(null);
  usePoll(async (alive) => { const x = await api<AwsSummary>('/v1/aws/summary').catch(() => null); if (alive()) setAws(x); }, 120_000, []);

  usePoll(async (alive) => {
    const r = await api<{ points: HistoryPoint[] }>(`/v1/host/history?range=${range}`);
    if (alive()) setPoints(r.points);
  }, range === '24h' ? 60_000 : 10_000, [range]); // 24 h points are 4-minute averages: no need to ask every 10 s
  usePoll(async (alive) => {
    const [a, vpcs, subnets, instances, services] = await Promise.all([
      api<AuditEntry[]>('/v1/audit?limit=6').catch(() => null),
      api<VpcView[]>('/v1/vpcs').catch(() => null),
      api<SubnetView[]>('/v1/subnets').catch(() => null),
      api<InstanceView[]>('/v1/instances').catch(() => null),
      api<ServiceView[]>('/v1/services').catch(() => null),
    ]);
    const [bk, al] = await Promise.all([api<BucketView[]>('/v1/buckets').catch(() => null), api<AlarmView[]>('/v1/alarms').catch(() => null)]);
    if (!alive()) return;
    setBuckets(bk);
    setAlarms(al);
    setActivity(a);
    if (vpcs && subnets) setNet({ vpcs, subnets });
    if (instances && services) setCompute({ instances, services });
  }, 15_000, []);
  const live = compute?.instances.filter((i) => i.desired !== 'terminated') ?? [];
  const runningN = live.filter((i) => i.state === 'running').length;
  const copies = compute?.services.reduce((a, s) => a + s.copies.filter((c) => c.state === 'healthy').length, 0) ?? 0;
  const wanted = compute?.services.reduce((a, s) => a + s.desiredCount, 0) ?? 0;

  const showLocal = region !== 'ap-south-1';
  const showAws = region !== 'home-1';
  const loading = !view;
  const label = (i: number, kind: 'cpu' | 'ram') => {
    const p = points?.[i];
    if (!p) return '';
    const mins = Math.round((Date.now() - p.t) / 60000);
    return `${mins ? `-${mins} min` : 'now'} · ${kind === 'cpu' ? `${p.cpu}%` : `${gb(p.ramUsed)} GB`}`;
  };

  return (
    <>
      <PageHeader
        title="Overview"
        sub="What's running on home-1 and in ap-south-1 right now."
        actions={<>
          <ResetLayout prefix="overview:" />
          <Button onClick={() => go('hardware')}><Cpu size={14} />Hardware</Button>
          <Button variant="primary" onClick={() => { sessionStorage.setItem('hc-launch-image', 'nginx:1.27-alpine'); go('instances'); }}><Plus size={14} />Launch instance</Button>
        </>}
      />

      <HealthStrip />

      {loading ? (
        <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))' }}>
          {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-[112px]" />)}
        </div>
      ) : (
        <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))' }}>
          {showLocal && (
            <StatCard icon={Server} title="Instances" region="home-1" value={String(runningN)} unit="running"
              pill={live.some((i) => i.state === 'failed') ? <StatusPill tone="red">Failed</StatusPill> : live.some((i) => i.state === 'pending') ? <StatusPill tone="amber">Starting</StatusPill> : undefined}
              sub={live.length ? `${live.length} total · ${live.filter((i) => i.state === 'stopped').length} stopped` : 'Launch your first instance'} onClick={() => go('instances')} />
          )}
          {showLocal && (
            <StatCard icon={Layers} title="Services" region="home-1" value={`${copies}/${wanted}`} unit="copies healthy" learn
              pill={compute?.services.some((s) => s.state === 'failed') ? <StatusPill tone="red">Failed</StatusPill> : compute?.services.some((s) => s.state !== 'steady') ? <StatusPill tone="blue">Changing</StatusPill> : undefined}
              sub={compute?.services.length ? compute.services.map((s) => s.name).join(' · ') : 'Keep N copies alive, ECS-style'} onClick={() => go('services')} />
          )}
          {showLocal && (
            <StatCard
              icon={Share2}
              title="Networks"
              region="home-1"
              value={String(net?.vpcs.length ?? 0)}
              unit={`VPC${net?.vpcs.length === 1 ? '' : 's'} · ${net?.subnets.length ?? 0} subnets`}
              pill={net && net.subnets.some((x) => x.state !== 'available') ? <StatusPill tone="amber">Changing</StatusPill> : undefined}
              sub={net?.vpcs.length ? net.vpcs.map((v) => `${v.name} ${v.cidr}`).join(' · ') : 'Create your first VPC'}
              onClick={() => go('vpcs')}
            />
          )}
          {showLocal && (
            <StatCard icon={Database} title="Buckets" region="home-1" value={String(buckets?.length ?? 0)} unit={`· ${formatMem((buckets ?? []).reduce((a, b) => a + b.bytes, 0))}`}
              sub={buckets?.length ? buckets.map((b) => b.name).join(' · ') : 'S3-style storage on the SSD'} onClick={() => go('buckets')} />
          )}
          {(() => {
            const firing = (alarms ?? []).filter((a) => a.enabled && a.state === 'ALARM');
            return (
              <StatCard icon={Bell} tone="amber" title="Open alarms" value={String(firing.length)} unit={`of ${alarms?.length ?? 0} alarms`}
                pill={firing.length ? <StatusPill tone="red">Firing</StatusPill> : alarms?.length ? <StatusPill tone="green">All OK</StatusPill> : undefined}
                sub={firing.length ? firing.map((a) => a.name).join(' · ') : alarms?.length ? 'Watching; pushes go to your phone' : 'Create an alarm that pushes to your phone'} onClick={() => go('alarms')} />
            );
          })()}
          {showAws && <StatCard icon={DollarSign} tone="orange" title="AWS spend" region="ap-south-1"
            value={aws?.connected && aws.monthToDate !== null ? `$${aws.monthToDate.toFixed(2)}` : '—'} unit={aws?.connected ? 'this month' : 'not connected'}
            sub={aws?.connected ? 'From Cost Explorer, read once a day' : 'Connect your account on the AWS page'} onClick={() => go('costs')} />}
          {showAws && <StatCard icon={Cloud} tone="orange" title="AWS stacks" region="ap-south-1" value={aws?.connected ? String(aws.running) : '0'} unit="deployed"
            sub={aws?.connected ? 'Guardrails, network, backup, burst, labs' : 'On/off CloudFormation stacks'} onClick={() => go('aws')} />}
          {showLocal && snapshot && (
            <StatCard
              icon={Cpu}
              tone="green"
              title="Host"
              region="home-1"
              value={`${Math.round(snapshot.cpu.total)}%`}
              unit="CPU"
              bar={view.wsl.memTotalBytes ? (view.wsl.memTotalBytes - view.wsl.memAvailableBytes) / view.wsl.memTotalBytes : 0}
              sub={`WSL RAM ${gb(view.wsl.memTotalBytes - view.wsl.memAvailableBytes)} / ${gb(view.wsl.memTotalBytes)} GB · ${view.wsl.containers} containers`}
              onClick={() => go('hardware')}
            />
          )}
        </div>
      )}

      {showLocal && (
        <>
          <div className="flex items-center justify-between mt-1">
            <span className="label">Host · last {range === '15m' ? '15 minutes' : range === '1h' ? 'hour' : '24 hours'}</span>
            <Segmented mono value={range} onChange={setRange} options={[{ value: '15m', label: '15m' }, { value: '1h', label: '1h' }, { value: '24h', label: '24h' }]} />
          </div>
          <PanelGrid id="overview:host" min={300} fit>
            <Panel id="overview:cpu" height={96} title="CPU" actions={<span><span className="font-mono text-[18px] font-semibold">{snapshot ? `${Math.round(snapshot.cpu.total)}%` : '—'}</span> <span className="text-faint text-[12px]">{snapshot ? `${snapshot.cpu.cores} threads` : ''}</span></span>}>
              {({ maximized, height }) => (<>
                {points ? <AreaChart data={cpuData} max={100} color="var(--accent)" height={height} hover={hover} onHover={setHover} label={(i) => label(i, 'cpu')} /> : <Skeleton className="h-24" />}
                <Axis range={range} />
              </>)}
            </Panel>
            <Panel id="overview:ram" height={96} title="Windows RAM" actions={<span><span className="font-mono text-[18px] font-semibold">{snapshot ? gb(snapshot.memory.usedBytes) : '—'}</span> <span className="text-faint text-[12px]">{snapshot ? `of ${gb(snapshot.memory.totalBytes)} GB` : ''}</span></span>}>
              {({ maximized, height }) => (<>
                {points ? <AreaChart data={ramData} max={snapshot?.memory.totalBytes ?? 1} color="var(--purple)" height={height} hover={hover} onHover={setHover} label={(i) => label(i, 'ram')} /> : <Skeleton className="h-24" />}
                <Axis range={range} />
              </>)}
            </Panel>
          </PanelGrid>
        </>
      )}

      <Panel id="overview:activity" title="Recent activity" bodyClassName="!px-0 !pb-0" actions={<a className="text-[12.5px]" href="#/audit" onClick={(e) => { e.preventDefault(); go('audit'); }}>Open audit log →</a>}>
        <div className="border-t border-line mt-2"><ActivityTable rows={activity} /></div>
      </Panel>
    </>
  );
}

function Axis({ range }: { range: Range }) {
  return <div className="flex justify-between font-mono text-[11px] text-faint mt-1"><span>-{range === '15m' ? '15 min' : range === '1h' ? '1 hour' : '24 hours'}</span><span>now</span></div>;
}

function StatCard({ icon: Icon, tone = 'accent', title, region, value, unit, pill, bar, sub, learn, onClick }: {
  icon: LucideIcon; tone?: 'accent' | 'green' | 'amber' | 'orange'; title: string; region?: 'home-1' | 'ap-south-1'; value: string; unit: string;
  pill?: React.ReactNode; bar?: number; sub: string; learn?: boolean; onClick?: () => void;
}) {
  return (
    // A div, not a <button>: the card can contain its own (?) button, and buttons may not be nested.
    <div
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      onClick={onClick}
      onKeyDown={onClick ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick(); } } : undefined}
      className={`group text-left bg-surface border border-line rounded-xl shadow-card px-4 py-3.5 min-h-[124px] flex flex-col gap-2 transition-[box-shadow,border-color,transform] ${onClick ? 'cursor-pointer hover:shadow-card-hover hover:border-line2 hover:-translate-y-px focus-visible:outline-2 focus-visible:outline-accent' : ''}`}
    >
      <div className="flex items-center gap-2 text-[12.5px] font-medium text-muted">
        <IconTile tone={tone} size={26}><Icon size={14} strokeWidth={2} /></IconTile>
        {title}{region && <RegionBadge region={region} />}
        {learn && <span className="ml-auto" onClick={(e) => e.stopPropagation()}><Learn tip="desired" /></span>}
      </div>
      <div className="flex items-baseline gap-1.5">
        <span className="font-mono text-[24px] font-semibold tracking-[-0.02em]">{value}</span>
        <span className="text-[12px] text-muted">{unit}</span>
        {pill && <span className="ml-auto">{pill}</span>}
      </div>
      {bar !== undefined && <Bar ratio={bar} height={5} />}
      <div className="text-[12px] text-faint mt-auto">{sub}</div>
    </div>
  );
}

export function ActivityTable({ rows }: { rows: AuditEntry[] | null }) {
  if (!rows) return <div className="p-4"><Skeleton className="h-24" /></div>;
  if (rows.length === 0) return <div className="px-4 py-6 text-muted">Nothing yet. Every change you make in the Console shows up here.</div>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[620px] border-collapse text-[12.5px]">
        <thead>
          <tr className="text-left">
            {['When', 'Who', 'Action', 'Resource', 'Source', 'Result'].map((h) => <th key={h} className="label font-medium px-4 py-2.5 border-b border-line bg-surface2 last:text-right">{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="hover:bg-surface2" title={r.detail ?? undefined}>
              <td className="px-4 py-2 border-b border-line text-muted whitespace-nowrap">{ago(r.ts)}</td>
              <td className="px-4 py-2 border-b border-line">
                <span className="inline-flex items-center gap-2"><span className="size-[20px] rounded-full bg-accent-bg text-accent grid place-items-center text-[9.5px] font-semibold">{r.actor.slice(0, 2).toUpperCase()}</span>{r.actor}</span>
              </td>
              <td className="px-4 py-2 border-b border-line font-mono text-[12px] text-purple">{r.action}</td>
              <td className="px-4 py-2 border-b border-line">{r.resource ? <IdChip id={r.resource} /> : <span className="text-faint">—</span>}</td>
              <td className="px-4 py-2 border-b border-line font-mono text-[11.5px] text-faint">{r.source ?? '—'}</td>
              <td className="px-4 py-2 border-b border-line text-right"><StatusPill tone={r.result === 'OK' ? 'green' : 'red'}>{r.result}</StatusPill></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
