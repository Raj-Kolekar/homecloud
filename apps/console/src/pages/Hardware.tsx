// Hardware (design screen B), adapted for Windows 11 + WSL2 (docs/v2/02-phase-plans.md > Design changes).
import { useEffect, useRef, useState } from 'react';
import { activeCls, cardCls, contentMinHeight, Maximized, MoveHandle, PanelButtons, PanelGrid, ResetLayout, ResizeHandle, usePanelSize } from '../components/panel.tsx';
import { AlertTriangle, BatteryCharging, BatteryFull, BatteryWarning, CheckCircle2, Cpu, HardDrive, RefreshCw, Zap } from 'lucide-react';
import { type CleanupPreview, type RestartReply, type Limits, type PowerProfile } from '@homecloud/shared';
import { api } from '../api.ts';
import { useLive } from '../data.tsx';
import { bitsPerSec, bytes, gb, GB, meterTone, uptime } from '../format.ts';
import { Sparkline } from '../components/charts.tsx';
import { Bar, Button, Card, IconTile, Learn, PageHeader, Segmented, Skeleton, Toggle } from '../components/ui.tsx';
import { useApp } from '../components/overlays.tsx';
import { Select } from '../components/select.tsx';
import { inputCls } from '../components/forms.tsx';

const PROFILES: { value: Exclude<PowerProfile, 'unknown'>; label: string; blurb: string }[] = [
  { value: 'efficiency', label: 'Power saver', blurb: 'Lower clocks, less heat and fan noise.' },
  { value: 'balanced', label: 'Balanced', blurb: 'Windows decides. The default.' },
  { value: 'performance', label: 'Performance', blurb: 'The CPU boosts more. Expect more fan noise and a few extra watts under load.' },
];

const RESTART_NOTE: Record<string, string> = {
  'hc-agent': 'The hardware numbers pause for up to half a minute. Instances and services are not affected.',
  'hc-api': 'The Console loses its connection for a few seconds, then reconnects on its own.',
  'hc-console': 'This page loses its connection for a few seconds, then reconnects on its own.',
  'hc-sqs': 'Messages still waiting in queues are lost: they are kept in memory. The queues themselves stay.',
  'hc-lb': 'Services can\'t be opened for a few seconds.',
  'hc-ai': 'The model is loaded again at the next question, which can take a few minutes. If it is loading right now, wait instead: a restart begins the loading again.',
};
/** After restarting something this page talks through: until HomeCloud answers again, at most a minute. */
async function waitForApi(): Promise<void> {
  await new Promise((r) => setTimeout(r, 2500));
  for (let i = 0; i < 30; i++) {
    const h = await api<{ name: string; state: string }[]>('/v1/platform/health').catch(() => null);
    if (h && !h.some((x) => x.name === 'docker' && x.state === 'down')) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error('HomeCloud has not answered for a minute. Check it on the laptop: docker ps');
}

export function Hardware() {
  const { snapshot: s, view, net, refresh, setHealthOverride } = useLive();
  const { toast, confirm } = useApp();
  const [limits, setLimits] = useState<Limits | null>(null);
  const [saved, setSaved] = useState<Limits | null>(null);
  const [service, setService] = useState('hc-agent');
  const [services, setServices] = useState<{ name: string; what: string; where: 'windows' | 'wsl' }[]>([]);
  useEffect(() => { api<typeof services>('/v1/platform/services').then(setServices).catch(() => {}); }, []);
  const [cleanup, setCleanup] = useState<CleanupPreview | null>(null);

  useEffect(() => {
    if (view && !saved) { setLimits(view.limits); setSaved(view.limits); }
  }, [view, saved]);
  const [cleanupError, setCleanupError] = useState(false);
  useEffect(() => { api<CleanupPreview>('/v1/cleanup').then(setCleanup).catch(() => setCleanupError(true)); }, []);

  if (!s || !view) {
    return (
      <>
        <PageHeader title="Hardware" sub="Waiting for hc-agent on Windows to report…" />
        <Card className="text-muted">
          {view && !s ? <>hc-agent hasn’t reported yet. Check the <span className="font-mono">HomeCloud-Agent</span> task in Windows Task Scheduler. <Learn tip="agent" /></> : <Skeleton className="h-40" />}
        </Card>
      </>
    );
  }

  const wslUsed = view.wsl.memTotalBytes - view.wsl.memAvailableBytes;
  const diskUsed = s.disk.totalBytes - s.disk.freeBytes;
  const hostname = s.host.name;
  const eco = s.power.profile === 'efficiency';
  const dirty = !!limits && !!saved && (limits.workloadRamBytes !== saved.workloadRamBytes || limits.workloadCpuPct !== saved.workloadCpuPct);
  const maxRam = Math.max(1, view.wsl.memTotalBytes / GB - 0.6);

  function setProfile(p: Exclude<PowerProfile, 'unknown'>) {
    const meta = PROFILES.find((x) => x.value === p)!;
    confirm({
      title: `Switch to ${meta.label}?`,
      body: <>{meta.blurb} Applies within a second, no restart. This is the same as Settings → System → Power → Power mode.</>,
      confirmLabel: `Use ${meta.label}`,
      onConfirm: async () => {
        await api('/v1/host/power-profile', { method: 'POST', body: { profile: p } });
        toast(`Power mode: ${meta.label}`);
        setTimeout(() => void refresh(), 1500);
      },
    });
  }

  function runCleanup() {
    if (!cleanup) return;
    confirm({
      title: `Free ${bytes(cleanup.totalBytes)}?`,
      body: 'Removes Docker leftovers only: images nothing uses, stopped platform containers and old build cache. Nothing you created, and never volumes.',
      items: cleanup.items.map((i) => ({ label: i.label, value: bytes(i.bytes) })),
      confirmLabel: `Free ${bytes(cleanup.totalBytes)}`,
      onConfirm: async () => {
        const r = await api<{ freedBytes: number }>('/v1/cleanup', { method: 'POST' });
        toast(`Freed ${bytes(r.freedBytes)}`);
        setCleanup(await api<CleanupPreview>('/v1/cleanup'));
      },
    });
  }

  function restart() {
    confirm({
      title: `Restart ${service}?`,
      body: RESTART_NOTE[service] ?? 'It comes back in a few seconds.',
      confirmLabel: 'Restart',
      onConfirm: async () => {
        setHealthOverride(service, 'degraded');
        try {
          const r = await api<RestartReply>(`/v1/platform/services/${service}/restart`, { method: 'POST' });
          if (!r.back) await waitForApi();
          toast(r.back ? r.message : `${service} is back`);
        } finally { setHealthOverride(service, null); void refresh(); }
      },
    });
  }

  function power(action: 'reboot' | 'shutdown') {
    confirm({
      title: action === 'reboot' ? 'Reboot the laptop?' : 'Shut down the laptop?',
      danger: true,
      typeToConfirm: hostname,
      body: action === 'reboot'
        ? 'Windows restarts in 60 seconds. Everything comes back on its own (boot task + Tailscale unattended), usually within 5 minutes.'
        : 'Windows shuts down in 60 seconds. HomeCloud stays off until someone presses the power button.',
      confirmLabel: action === 'reboot' ? 'Reboot in 60 s' : 'Shut down in 60 s',
      onConfirm: async () => {
        await api('/v1/host/power', { method: 'POST', body: { action, confirm: hostname } });
        toast(`${action === 'reboot' ? 'Reboot' : 'Shutdown'} scheduled in 60 s. Use “Cancel pending” to stop it.`, 'warn');
      },
    });
  }

  async function saveLimits() {
    if (!limits) return;
    try {
      const r = await api<Limits>('/v1/limits', { method: 'PUT', body: limits });
      setSaved(r);
      toast('Limits saved');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }

  const ramGb = limits ? limits.workloadRamBytes / GB : 0;
  const ramHint = !limits ? '' : ramGb > maxRam - 0.3 ? 'Leaves very little room for HomeCloud itself.' : `Room for about ${Math.floor((ramGb * 1024) / 256)} t.micro instances (256 MB each).`;

  return (
    <>
      <PageHeader
        title="Hardware"
        chip={<span className="font-mono text-[12px] font-normal bg-surface3 rounded px-1.5 py-0.5">{hostname}</span>}
        sub={`${s.host.os} + WSL2 · ${s.cpu.model.replace(/ with .*$/, '')} · ${gb(s.memory.totalBytes)} GB · up ${uptime(s.host.uptimeSec)}`}
        actions={<><span className="flex items-center gap-2 text-[12px] text-muted bg-surface border border-line rounded-full px-3 h-7 shadow-card"><span className="size-2 rounded-full bg-green hc-pulse" />Live · every 2 s</span><ResetLayout prefix="hardware:" /></>}
      />

      <PanelGrid id="hardware:tiles" min={340}>
        <Tile title="CPU" value={`${Math.round(s.cpu.total)}%`} right={s.cpu.tempC !== null ? <span style={{ color: s.cpu.tempC > 70 ? 'var(--amber)' : undefined }}>{s.cpu.tempC} °C</span> : <span className="text-faint" title="Install LibreHardwareMonitor to show CPU temperature">temp —</span>}>
          <div className="grid gap-1 flex-1 min-h-14 items-end" style={{ gridTemplateColumns: `repeat(${s.cpu.perCore.length}, 1fr)` }}>
            {s.cpu.perCore.map((c, i) => (
              <div key={i} className="h-full bg-surface3 rounded flex items-end overflow-hidden" title={`thread ${i}: ${c}%`}>
                <div className="w-full rounded transition-[height] duration-[600ms]" style={{ height: `${Math.max(3, c)}%`, background: c > 60 ? 'var(--amber)' : 'var(--accent)' }} />
              </div>
            ))}
          </div>
          <Foot left={<>{s.cpu.perCore.length} threads · power mode <b>{PROFILES.find((p) => p.value === s.power.profile)?.label ?? 'unknown'}</b></>} right={`${(s.cpu.speedMhz / 1000).toFixed(1)} GHz base`} />
        </Tile>

        <Tile title="RAM" value={`${gb(s.memory.usedBytes)} / ${gb(s.memory.totalBytes)} GB`} valueTone={meterTone(s.memory.usedBytes / s.memory.totalBytes)} right="Windows">
          <div className="text-[12px] text-muted mb-1">WSL2 VM (HomeCloud lives here): <span className="font-mono">{gb(wslUsed)} / {gb(view.wsl.memTotalBytes)} GB</span></div>
          {/* The amber tick marks the workload limit: how much of this memory your instances and services may use. */}
          <div className="relative h-3 bg-surface3 rounded-full overflow-hidden flex">
            <div style={{ width: `${(wslUsed / view.wsl.memTotalBytes) * 100}%`, background: 'var(--purple)' }} />
            <div className="absolute top-0 bottom-0 w-[3px] rounded-full bg-amber" style={{ left: `calc(${Math.min(100, (view.limits.workloadRamBytes / view.wsl.memTotalBytes) * 100)}% - 1.5px)` }}
              title={`Workload limit ${gb(view.limits.workloadRamBytes)} GB: your instances and services may use up to here`} />
          </div>
          <Foot left={<><Swatch c="var(--purple)" />In use {gb(wslUsed)} GB · <Swatch c="var(--surface3)" />Free {gb(view.wsl.memAvailableBytes)} GB · <span className="inline-block w-[3px] h-2.5 rounded-full bg-amber mr-1 align-middle" />App limit {gb(view.limits.workloadRamBytes)} GB</>} />
        </Tile>

        <Tile title="GPU" value={s.gpu ? `${s.gpu.utilPct}%` : '—'} right={s.gpu?.tempC != null ? `${s.gpu.tempC} °C` : ''}>
          {s.gpu ? (
            <>
              <div className="text-[12px] text-muted mb-1">VRAM <span className="font-mono">{(s.gpu.memUsedMB / 1024).toFixed(1)} / {(s.gpu.memTotalMB / 1024).toFixed(1)} GB</span></div>
              <Bar ratio={s.gpu.memUsedMB / s.gpu.memTotalMB} tone="blue" />
              <Foot left={`${s.gpu.name.replace('NVIDIA GeForce ', '')} · ${s.gpu.utilPct < 5 ? 'idle' : 'busy'}`} right="used by g.* sizes" />
            </>
          ) : <div className="text-muted text-[12.5px]">No NVIDIA GPU reported (driver missing or GPU asleep).</div>}
        </Tile>

        <Tile title="Disk" value={`${gb(diskUsed, 0)} / ${gb(s.disk.totalBytes, 0)} GB`} right={s.disk.ssdHealth ? <span className="inline-flex items-center gap-1" style={{ color: s.disk.ssdHealth === 'Healthy' ? 'var(--green)' : 'var(--amber)' }}><CheckCircle2 size={13} />SSD {s.disk.ssdHealth.toLowerCase()}</span> : ''}>
          <div className="h-3 bg-surface3 rounded-full overflow-hidden flex">
            <div style={{ width: `${((diskUsed - (s.disk.wslVhdxBytes ?? 0)) / s.disk.totalBytes) * 100}%`, background: 'var(--muted)' }} />
            <div style={{ width: `${((s.disk.wslVhdxBytes ?? 0) / s.disk.totalBytes) * 100}%`, background: 'var(--orange)' }} />
          </div>
          <Foot
            left={<><Swatch c="var(--muted)" />Windows {gb(diskUsed - (s.disk.wslVhdxBytes ?? 0), 0)} GB · <Swatch c="var(--orange)" />WSL disk {gb(s.disk.wslVhdxBytes, 1)} GB</>}
            right={`${s.disk.mount} · ${gb(s.disk.freeBytes, 0)} GB free`}
          />
        </Tile>

        <Tile
          title={<span className="inline-flex items-center gap-1.5">Battery <Learn tip="battery" /></span>}
          value={s.battery.present ? `${s.battery.percent}%` : '—'}
          warn={s.battery.onBattery}
          right={!s.battery.present ? '' : s.battery.onBattery
            ? <span className="inline-flex items-center gap-1 text-amber"><BatteryWarning size={14} />On battery</span>
            : <span className="inline-flex items-center gap-1 text-green">{s.battery.charging ? <BatteryCharging size={14} /> : <BatteryFull size={14} />}{s.battery.charging ? 'Charging' : 'On mains'}</span>}
        >
          <Bar ratio={(s.battery.percent ?? 0) / 100} tone={s.battery.onBattery ? 'amber' : 'green'} height={12} />
          <Foot left={s.battery.onBattery && s.battery.minutesLeft ? `about ${Math.floor(s.battery.minutesLeft / 60)} h ${s.battery.minutesLeft % 60} min left` : 'acts as your UPS'} right="charge limit: set in HP BIOS" />
        </Tile>

        <Tile title="Network" value={bitsPerSec(s.network.rxBps + s.network.txBps)} right={<span className="font-mono text-[11.5px]">{s.network.tailscaleIp ? `Tailscale ${s.network.tailscaleIp}` : 'Tailscale off'}</span>}>
          <div className="grid grid-cols-2 gap-3 flex-1 min-h-[58px]">
            <div className="flex flex-col min-h-0"><div className="text-[11.5px] text-faint">In · <span className="font-mono">{bitsPerSec(s.network.rxBps)}</span></div><div className="relative flex-1 min-h-10"><div className="absolute inset-0"><Sparkline data={net.rx} color="var(--blue)" height="100%" /></div></div></div>
            <div className="flex flex-col min-h-0"><div className="text-[11.5px] text-faint">Out · <span className="font-mono">{bitsPerSec(s.network.txBps)}</span></div><div className="relative flex-1 min-h-10"><div className="absolute inset-0"><Sparkline data={net.tx} color="var(--purple)" height="100%" /></div></div></div>
          </div>
        </Tile>

        <Tile title="System" value={uptime(s.host.uptimeSec)} right="uptime">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[12.5px]">
            <Row k="Windows" v={s.host.os} />
            <Row k="WSL kernel" v={view.wsl.kernel} mono />
            <Row k="Docker" v={view.wsl.dockerVersion ? `${view.wsl.dockerVersion} · ${view.wsl.containers} running` : 'unreachable'} mono />
            <Row k="Power plan" v={s.power.scheme} />
            <Row k="hc-agent" v={`v${s.agentVersion} · ${view.ageSec ?? '—'} s ago`} mono />
          </dl>
        </Tile>
      </PanelGrid>

      <Card className="!p-0">
        <div className="px-4 py-3 border-b border-line font-semibold">Controls</div>
        <ControlRow icon={<Zap size={16} />} tone="green" title="Eco mode" desc={eco ? 'On · Windows power mode is “Power saver”.' : 'Switches Windows to its power-saving mode to cut heat and fan noise. Your apps keep running.'}>
          <Toggle label="Eco mode" on={eco} onChange={(v) => setProfile(v ? 'efficiency' : 'balanced')} />
        </ControlRow>
        <ControlRow icon={<Cpu size={16} />} tone="accent" title="CPU profile" desc="Windows power mode. Applies within a second, no restart.">
          <Segmented value={s.power.profile === 'unknown' ? 'balanced' : s.power.profile} onChange={setProfile} options={PROFILES.map((p) => ({ value: p.value, label: p.label }))} />
        </ControlRow>
        <ControlRow icon={<HardDrive size={16} />} tone="amber" title="Clean up" desc="Unused Docker images and old build cache. Never containers or your data.">
          <Button onClick={runCleanup} disabled={!cleanup || cleanup.totalBytes < 1024 * 1024}>{cleanupError ? 'Docker unreachable' : !cleanup ? 'Checking…' : cleanup.totalBytes < 1024 * 1024 ? 'Nothing to clean' : `Clean up ${bytes(cleanup.totalBytes)}`}</Button>
        </ControlRow>
        <ControlRow icon={<RefreshCw size={16} />} tone="purple" title="Restart a platform service" desc="Use this if a part of HomeCloud seems stuck.">
          <div className="flex gap-2">
            <Select aria-label="Platform service" value={service} onChange={(e) => setService(e.target.value)} className={`${inputCls} !h-8 !w-[242px] text-[12.5px]`}>
              {([['windows', 'On Windows'], ['wsl', 'In WSL']] as const).map(([w, label]) => <optgroup key={w} label={label}>{services.filter((x) => x.where === w).map((x) => <option key={x.name} value={x.name}>{x.name} · {x.what}</option>)}</optgroup>)}
            </Select>
            <Button onClick={restart} disabled={!services.length}>Restart</Button>
          </div>
        </ControlRow>
      </Card>

      {limits && (
        <Card>
          <div className="flex items-center gap-1.5 font-semibold mb-3">Workload limits <Learn tip="limits" /></div>
          <Slider
            label="Max RAM for workloads"
            min={1} max={Number(maxRam.toFixed(1))} step={0.1}
            value={ramGb}
            onChange={(v) => setLimits({ ...limits, workloadRamBytes: Math.round(v * GB) })}
            shown={`${ramGb.toFixed(1)} GB of ${gb(view.wsl.memTotalBytes)} GB (WSL)`}
            hint={ramHint}
          />
          <Slider
            label="Max CPU for workloads"
            min={20} max={100} step={5}
            value={limits.workloadCpuPct}
            onChange={(v) => setLimits({ ...limits, workloadCpuPct: v })}
            shown={`${limits.workloadCpuPct}%`}
            hint={`≈ ${((s.cpu.perCore.length * limits.workloadCpuPct) / 100).toFixed(1)} threads available to instances and services.`}
          />
          <div className="flex justify-end gap-2 mt-2">
            <Button variant="ghost" disabled={!dirty} onClick={() => setLimits(saved)}>Reset</Button>
            <Button variant="primary" disabled={!dirty} onClick={saveLimits}>Save limits</Button>
          </div>
        </Card>
      )}

      <div className="border border-red/50 rounded-xl bg-red-bg px-4 py-3.5">
        <div className="flex items-center gap-1.5 font-semibold text-red mb-1"><AlertTriangle size={15} />Danger zone</div>
        <p className="text-muted m-0 mb-3">These restart or stop Windows, and with it every instance and service. You’ll be asked to type the hostname. After a reboot, HomeCloud comes back on its own in about 5 minutes.</p>
        <div className="flex flex-wrap gap-2">
          <Button variant="danger" onClick={() => power('reboot')}>Reboot host</Button>
          <Button variant="danger" onClick={() => power('shutdown')}>Shut down host</Button>
          <Button variant="ghost" onClick={() => api('/v1/host/power', { method: 'POST', body: { action: 'cancel' } }).then(() => toast('Pending reboot/shutdown cancelled')).catch((e) => toast((e as Error).message, 'error'))}>Cancel pending</Button>
        </div>
      </div>
    </>
  );
}

function Tile({ title, value, right, children, valueTone, warn }: { title: React.ReactNode; value: string; right?: React.ReactNode; children: React.ReactNode; valueTone?: string; warn?: boolean }) {
  const id = `hardware:${typeof title === 'string' ? title : 'tile'}`;
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(`hc-panel:${id}`) === 'collapsed');
  const [max, setMax] = useState(false);
  const toggle = () => setCollapsed((c) => { const n = !c; if (n) localStorage.setItem(`hc-panel:${id}`, 'collapsed'); else localStorage.removeItem(`hc-panel:${id}`); return n; });
  const size = usePanelSize(id);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const on = (e: Event) => { if (id.startsWith((e as CustomEvent<string>).detail)) setCollapsed(false); };
    window.addEventListener('hc-panels-reset', on);
    return () => window.removeEventListener('hc-panels-reset', on);
  }, [id]);
  const body = (big: boolean) => (
    <>
      <div className={`font-mono font-semibold tracking-[-0.02em] ${big ? 'text-[40px]' : 'text-[22px]'}`} style={valueTone ? { color: `var(--${valueTone})` } : undefined}>{value}</div>
      {children}
    </>
  );
  return (
    <div ref={(el) => { size.ref.current = el; }} data-panel-id={id} style={size.style} className="relative min-w-0">
      <div data-panel-card className={`${cardCls} ${warn ? 'border-amber' : 'border-line'} ${size.active ? activeCls : ''}`}>
      <div ref={size.measureRef} className="px-4 py-3.5 flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1 min-w-0"><MoveHandle title={typeof title === 'string' ? title : 'tile'} panel={size} /><span className="text-[12.5px] font-medium text-muted">{title}</span></span>
        <span className="flex items-center gap-1 ml-auto">
          {!collapsed && <span className="text-[12px] text-muted text-right">{right}</span>}
          {collapsed && <span className="font-mono text-[13px] font-semibold">{value}</span>}
          <PanelButtons collapsed={collapsed} onToggle={() => { size.glide(); toggle(); }} onMaximize={() => setMax(true)} title={typeof title === 'string' ? title : 'tile'} />
        </span>
      </div>
      {/* Taller = the graphic grows; never shorter than the content (min-content), so nothing hides behind a scrollbar. */}
      {!collapsed && <div ref={bodyRef} className="flex flex-col gap-2.5 pb-3" style={size.size.h ? { height: size.size.h, minHeight: 'min-content' } : undefined}>{body(false)}</div>}
      </div>
      {!collapsed && <ResizeHandle title={typeof title === 'string' ? title : 'tile'} panel={size} bodyRef={bodyRef} defaultH={140} minH={() => contentMinHeight(bodyRef.current)} />}
      </div>
      {max && <Maximized title={title} onClose={() => setMax(false)}>{() => <div className="flex-1 min-h-0 flex flex-col gap-4">{body(true)}</div>}</Maximized>}
    </div>
  );
}

function Foot({ left, right }: { left: React.ReactNode; right?: React.ReactNode }) {
  return <div className="flex flex-wrap justify-between gap-x-3 gap-y-0.5 text-[11.5px] text-faint mt-auto"><span>{left}</span>{right && <span className="font-mono text-right ml-auto">{right}</span>}</div>;
}

function Swatch({ c }: { c: string }) {
  return <span className="inline-block size-2 rounded-sm mr-1 align-middle" style={{ background: c }} />;
}

function Row({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return <><dt className="text-faint">{k}</dt><dd className={`m-0 truncate ${mono ? 'font-mono text-[12px]' : ''}`} title={v}>{v}</dd></>;
}

function ControlRow({ icon, tone, title, desc, children }: { icon: React.ReactNode; tone: string; title: string; desc: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3 px-4 py-3 border-b border-line last:border-b-0">
      <IconTile tone={tone as 'accent'}>{icon}</IconTile>
      <div className="flex-1 min-w-[200px]">
        <div className="font-medium">{title}</div>
        <div className="text-[12px] text-faint">{desc}</div>
      </div>
      {children}
    </div>
  );
}

function Slider({ label, min, max, step, value, onChange, shown, hint }: { label: string; min: number; max: number; step: number; value: number; onChange: (v: number) => void; shown: string; hint: string }) {
  return (
    <label className="block mb-4">
      <div className="flex justify-between text-[12.5px]"><span>{label}</span><span className="font-mono">{shown}</span></div>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} className="w-full accent-[var(--green)] mt-1.5" />
      <div className="text-[11.5px] text-faint">{hint}</div>
    </label>
  );
}
