// Overview (design screen A). Phase 1: health strip, host charts and activity are real; resource cards
// show their empty state until the phase that brings them.
import { useEffect, useState } from 'react';
import { Bell, Cloud, Cpu, Database, DollarSign, Layers, Plus, Server, Share2, type LucideIcon } from 'lucide-react';
import type { AuditEntry, HistoryPoint, SubnetView, VpcView } from '@homecloud/shared';
import { api } from '../api.ts';
import { usePoll } from '../poll.ts';
import { useLive } from '../data.tsx';
import { ago, gb } from '../format.ts';
import { AreaChart } from '../components/charts.tsx';
import { Bar, Button, Card, IconTile, IdChip, Learn, PageHeader, RegionBadge, Segmented, Skeleton, StatusPill } from '../components/ui.tsx';
import type { Region } from '../shell/Shell.tsx';
import { HealthStrip } from './HealthStrip.tsx';

type Range = '15m' | '1h' | '24h';

export function Overview({ go, region }: { go: (k: string) => void; region: Region }) {
  const { view, snapshot } = useLive();
  const [range, setRange] = useState<Range>('1h');
  const [points, setPoints] = useState<HistoryPoint[] | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [activity, setActivity] = useState<AuditEntry[] | null>(null);
  const [net, setNet] = useState<{ vpcs: VpcView[]; subnets: SubnetView[] } | null>(null);

  usePoll(async (alive) => {
    const r = await api<{ points: HistoryPoint[] }>(`/v1/host/history?range=${range}`);
    if (alive()) setPoints(r.points);
  }, 10_000, [range]);
  usePoll(async (alive) => {
    const [a, vpcs, subnets] = await Promise.all([
      api<AuditEntry[]>('/v1/audit?limit=6').catch(() => null),
      api<VpcView[]>('/v1/vpcs').catch(() => null),
      api<SubnetView[]>('/v1/subnets').catch(() => null),
    ]);
    if (!alive()) return;
    setActivity(a);
    if (vpcs && subnets) setNet({ vpcs, subnets });
  }, 30_000, []);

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
          <Button onClick={() => go('hardware')}><Cpu size={14} />Hardware</Button>
          <Button variant="primary" disabled title="Instances arrive in Phase 3"><Plus size={14} />Launch instance</Button>
        </>}
      />

      <HealthStrip />

      {loading ? (
        <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))' }}>
          {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-[112px]" />)}
        </div>
      ) : (
        <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))' }}>
          {showLocal && <StatCard icon={Server} title="Instances" region="home-1" value="0" unit="running" sub="Launch your first instance in Phase 3" />}
          {showLocal && <StatCard icon={Layers} title="Services" region="home-1" value="0/0" unit="copies running" learn sub="Keep N copies alive, ECS-style (Phase 3)" />}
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
          {showLocal && <StatCard icon={Database} title="Buckets" region="home-1" value="0" unit="· 0 GB" sub="S3-style storage on the SSD (Phase 4)" />}
          <StatCard icon={Bell} tone="amber" title="Open alarms" value="0" unit="alarms" pill={<StatusPill tone="muted">Phase 5</StatusPill>} sub="Rules that push to your phone" />
          {showAws && <StatCard icon={DollarSign} tone="orange" title="AWS spend" region="ap-south-1" value="—" unit="not connected" sub="Budget and spend appear in Phase 7" />}
          {showAws && <StatCard icon={Cloud} tone="orange" title="AWS stacks" region="ap-south-1" value="0" unit="running" sub="On/off CloudFormation stacks (Phase 7)" />}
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
          <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))' }}>
            <Card>
              <div className="flex items-baseline justify-between mb-2">
                <span className="text-muted text-[12.5px] font-medium">CPU</span>
                <span><span className="font-mono text-[18px] font-semibold">{snapshot ? `${Math.round(snapshot.cpu.total)}%` : '—'}</span> <span className="text-faint text-[12px]">{snapshot ? `${snapshot.cpu.cores} threads` : ''}</span></span>
              </div>
              {points ? <AreaChart data={points.map((p) => p.cpu)} max={100} color="var(--accent)" hover={hover} onHover={setHover} label={(i) => label(i, 'cpu')} /> : <Skeleton className="h-24" />}
              <Axis range={range} />
            </Card>
            <Card>
              <div className="flex items-baseline justify-between mb-2">
                <span className="text-muted text-[12.5px] font-medium">Windows RAM</span>
                <span><span className="font-mono text-[18px] font-semibold">{snapshot ? gb(snapshot.memory.usedBytes) : '—'}</span> <span className="text-faint text-[12px]">{snapshot ? `of ${gb(snapshot.memory.totalBytes)} GB` : ''}</span></span>
              </div>
              {points ? <AreaChart data={points.map((p) => p.ramUsed)} max={snapshot?.memory.totalBytes ?? 1} color="var(--purple)" hover={hover} onHover={setHover} label={(i) => label(i, 'ram')} /> : <Skeleton className="h-24" />}
              <Axis range={range} />
            </Card>
          </div>
        </>
      )}

      <Card className="!px-0 !py-0 overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-line">
          <span className="font-semibold">Recent activity</span>
          <a href="#/audit" onClick={(e) => { e.preventDefault(); go('audit'); }}>Open audit log →</a>
        </div>
        <ActivityTable rows={activity} />
      </Card>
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
