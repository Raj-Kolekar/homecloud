// Gathers the Windows host snapshot. Fast values (CPU, RAM) come from Node itself; slower ones are refreshed
// on their own timers and cached, so building a snapshot (every 2 s while watched, 10 s otherwise) stays cheap.
import os from 'node:os';
import { execFile } from 'node:child_process';
import { statfs, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { AGENT_CADENCE, AGENT_VERSION, type HostSnapshot } from '@homecloud/shared';
import { cpuPercents, overlayToProfile, parseBattery, parseNvidiaSmi, rate, type GpuReading } from './parse.ts';
import type { PowerShellSession } from './powershell.ts';

const run = promisify(execFile);
const log = (msg: string) => console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'warn', msg }));

interface Slow {
  osName: string;
  battery: HostSnapshot['battery'];
  power: HostSnapshot['power'];
  wslVmBytes: number | null;
  rxBps: number;
  txBps: number;
  gpu: GpuReading | null;
  disk: HostSnapshot['disk'];
}

export class Collector {
  private prevCpu = os.cpus();
  private net: { t: number; rx: number; tx: number } | null = null;
  private slow: Slow = {
    osName: `${os.type()} ${os.release()}`,
    battery: { present: false, percent: null, charging: null, onBattery: false, minutesLeft: null },
    power: { profile: 'unknown', scheme: 'unknown' },
    wslVmBytes: null,
    rxBps: 0,
    txBps: 0,
    gpu: null,
    disk: { mount: 'C:', totalBytes: 0, freeBytes: 0, wslVhdxBytes: null, ssdModel: null, ssdHealth: null },
  };
  private timers: NodeJS.Timeout[] = [];

  private ps: PowerShellSession;

  constructor(ps: PowerShellSession) {
    this.ps = ps;
  }

  // The PowerShell and nvidia-smi checks follow the push pace: every 10 s / 15 s while the Console is open, every
  // 30 s / 60 s otherwise (nvidia-smi also wakes the GPU). Opening the Console refreshes them at once.
  private watching = true;
  private slowTimer: NodeJS.Timeout | undefined;
  private gpuTimer: NodeJS.Timeout | undefined;

  async start(): Promise<void> {
    await Promise.allSettled([this.refreshOnce(), this.refreshSlow(), this.refreshGpu(), this.refreshDisk()]);
    this.scheduleSlow();
    this.scheduleGpu();
    this.timers.push(setInterval(() => void this.refreshDisk().catch((e) => log(`disk: ${e}`)), 60_000));
  }

  stop(): void {
    this.timers.forEach(clearInterval);
    clearTimeout(this.slowTimer);
    clearTimeout(this.gpuTimer);
  }

  setWatching(watching: boolean): void {
    if (watching === this.watching) return;
    this.watching = watching;
    if (watching) { // the person who just opened the Console should see fresh battery/network/GPU numbers now
      clearTimeout(this.slowTimer);
      clearTimeout(this.gpuTimer);
      void this.refreshSlow().catch((e) => log(`slow: ${e}`)).finally(() => this.scheduleSlow());
      void this.refreshGpu().finally(() => this.scheduleGpu());
    }
  }

  private scheduleSlow(): void {
    const ms = AGENT_CADENCE.slowChecksMs[this.watching ? 'watching' : 'idle'];
    clearTimeout(this.slowTimer);
    this.slowTimer = setTimeout(() => void this.refreshSlow().catch((e) => log(`slow: ${e}`)).finally(() => this.scheduleSlow()), ms);
  }

  private scheduleGpu(): void {
    const ms = AGENT_CADENCE.gpuChecksMs[this.watching ? 'watching' : 'idle'];
    clearTimeout(this.gpuTimer);
    this.gpuTimer = setTimeout(() => void this.refreshGpu().finally(() => this.scheduleGpu()), ms);
  }

  snapshot(): HostSnapshot {
    const cur = os.cpus();
    const { perCore, total } = cpuPercents(this.prevCpu, cur);
    this.prevCpu = cur;
    const totalMem = os.totalmem();
    return {
      ts: Date.now(),
      agentVersion: AGENT_VERSION,
      host: { name: os.hostname(), os: this.slow.osName, uptimeSec: Math.round(os.uptime()) },
      cpu: { model: cur[0]?.model.trim() ?? 'CPU', cores: cur.length, perCore, total, speedMhz: cur[0]?.speed ?? 0, tempC: null },
      memory: { totalBytes: totalMem, usedBytes: totalMem - os.freemem(), wslVmBytes: this.slow.wslVmBytes },
      disk: this.slow.disk,
      battery: this.slow.battery,
      network: { rxBps: this.slow.rxBps, txBps: this.slow.txBps, tailscaleIp: tailscaleIp() },
      gpu: this.slow.gpu,
      power: this.slow.power,
    };
  }

  /** Values that never change while running. */
  private async refreshOnce(): Promise<void> {
    const r = await this.ps.json<{ caption: string; ver: string; build: string }>(
      `$o = Get-CimInstance Win32_OperatingSystem; $k = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion';
       @{ caption = $o.Caption; ver = $k.DisplayVersion; build = "$($k.CurrentBuild).$($k.UBR)" }`,
    );
    this.slow.osName = `${r.caption.replace(/^Microsoft\s+/, '')} ${r.ver} (${r.build})`;
  }

  private async refreshSlow(): Promise<void> {
    const r = await this.ps.json<{
      bat: { EstimatedChargeRemaining: number; BatteryStatus: number; EstimatedRunTime: number } | null;
      rx: number; tx: number; overlay: string; scheme: string; vmmem: number | null;
    }>(
      `$b = Get-CimInstance Win32_Battery | Select-Object -First 1 EstimatedChargeRemaining, BatteryStatus, EstimatedRunTime
       $s = Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Get-NetAdapterStatistics -ErrorAction SilentlyContinue
       $rx = ($s | Measure-Object ReceivedBytes -Sum).Sum; $tx = ($s | Measure-Object SentBytes -Sum).Sum
       $g = [Guid]::Empty; [void][HcPower]::PowerGetEffectiveOverlayScheme([ref]$g)
       $scheme = ((powercfg /getactivescheme) -replace '^.*\\((.*)\\)\\s*$', '$1')
       $vm = (Get-Process -Name vmmemWSL, vmmem -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum
       @{ bat = $b; rx = [double]$rx; tx = [double]$tx; overlay = "$g"; scheme = "$scheme"; vmmem = $vm }`,
    );
    const now = Date.now();
    if (this.net) {
      this.slow.rxBps = rate(this.net.rx, r.rx, now - this.net.t);
      this.slow.txBps = rate(this.net.tx, r.tx, now - this.net.t);
    }
    this.net = { t: now, rx: r.rx, tx: r.tx };
    this.slow.battery = parseBattery(r.bat);
    this.slow.power = { profile: overlayToProfile(r.overlay), scheme: r.scheme || 'unknown' };
    this.slow.wslVmBytes = r.vmmem && r.vmmem > 0 ? r.vmmem : null;
  }

  private async refreshGpu(): Promise<void> {
    try {
      const { stdout } = await run(
        'nvidia-smi.exe',
        ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'],
        { windowsHide: true, timeout: 5000 },
      );
      this.slow.gpu = parseNvidiaSmi(stdout);
    } catch {
      this.slow.gpu = null; // no NVIDIA driver, or the GPU is asleep
    }
  }

  private async refreshDisk(): Promise<void> {
    const fs = await statfs('C:\\');
    const disk: HostSnapshot['disk'] = {
      mount: 'C:',
      totalBytes: fs.blocks * fs.bsize,
      freeBytes: fs.bavail * fs.bsize,
      wslVhdxBytes: null,
      ssdModel: this.slow.disk.ssdModel,
      ssdHealth: this.slow.disk.ssdHealth,
    };
    try {
      const r = await this.ps.json<{ base: string | null; model: string | null; health: string | null }>(
        `$d = Get-ChildItem 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss' -ErrorAction SilentlyContinue |
           ForEach-Object { Get-ItemProperty $_.PSPath } | Where-Object { $_.DistributionName -like 'Ubuntu*' } | Select-Object -First 1
         $p = Get-PhysicalDisk | Where-Object MediaType -eq 'SSD' | Select-Object -First 1
         @{ base = $d.BasePath; model = $p.FriendlyName; health = "$($p.HealthStatus)" }`,
        60_000,
      );
      disk.ssdModel = r.model;
      disk.ssdHealth = r.health || null;
      if (r.base) disk.wslVhdxBytes = (await stat(`${r.base}\\ext4.vhdx`)).size;
    } catch (e) {
      log(`disk details: ${e}`);
    }
    this.slow.disk = disk;
  }
}

function tailscaleIp(): string | null {
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (!/tailscale/i.test(name)) continue;
    const v4 = addrs?.find((a) => a.family === 'IPv4');
    if (v4) return v4.address;
  }
  return null;
}
