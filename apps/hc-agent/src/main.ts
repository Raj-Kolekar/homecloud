// hc-agent: runs on Windows (ADR-0005). WSL2 only sees its own VM, so this small program reads the real
// hardware and PUSHES it to hc-api: every 2 s while the Console is open, every 10 s otherwise (hc-api decides in its
// reply, AGENT_CADENCE). It never listens on a port: commands (power mode, reboot)
// are fetched from hc-api by long-polling, so nothing new is exposed on the laptop.
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { AGENT_CADENCE, AgentCommand, type CommandResult } from '@homecloud/shared';
import { Collector } from './collect.ts';
import { PowerShellSession } from './powershell.ts';
import { nextInterval, OVERLAYS } from './parse.ts';

// The Task Scheduler (S4U) may start us without a user profile loaded, so paths can come as arguments:
//   node src/main.ts --token-file <...>\HomeCloud\agent.token --log-file C:\ProgramData\HomeCloud\logs\hc-agent.log
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const run = promisify(execFile);
const API = (arg('api') ?? process.env.HC_API_URL ?? 'http://127.0.0.1:3001').replace(/\/$/, '');
const TOKEN_FILE = arg('token-file') ?? process.env.HC_AGENT_TOKEN_FILE ?? join(process.env.LOCALAPPDATA ?? '.', 'HomeCloud', 'agent.token');
const LOG_FILE = arg('log-file');

if (LOG_FILE) {
  try { if (statSync(LOG_FILE).size > 5 * 1024 * 1024) writeFileSync(LOG_FILE, ''); } catch { /* first run: no file yet */ }
}

function log(level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra });
  console.log(line);
  if (LOG_FILE) {
    try { appendFileSync(LOG_FILE, `${line}\n`); } catch { /* keep running even if the log file is locked */ }
  }
}

// ------------------------------------------------------------------ watchdog
// Task Scheduler only retries a task that fails to *start*; if the agent dies later, nothing brings it back
// (2026-12-11: the Hardware page went blank for hours). So the scheduled process is a tiny supervisor that runs
// the real agent as a child and restarts it: after 5 s normally, after 5 min when it crashed 5 times in 5 min.
/** The worker's exit code for "restart me" (asked for in the Console): no crash, so no waiting and no crash count. */
const RESTART_CODE = 75;
const WORKER = process.env.HC_AGENT_WORKER === '1';
if (!WORKER) await supervise();

async function supervise(): Promise<never> {
  const crashes: number[] = [];
  let child: ReturnType<typeof spawn> | null = null;
  process.on('SIGINT', () => { child?.kill(); process.exit(0); });
  for (;;) {
    child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
      env: { ...process.env, HC_AGENT_WORKER: '1' }, stdio: 'inherit', windowsHide: true,
    });
    const [code, signal] = await new Promise<[number | null, string | null]>((r) => {
      child!.once('exit', (c, s) => r([c, s]));
      child!.once('error', () => r([null, 'spawn failed']));
    });
    if (code === RESTART_CODE) { log('info', 'hc-agent restarting (asked from the Console)'); continue; }
    const now = Date.now();
    crashes.push(now);
    while (crashes.length && crashes[0]! < now - 5 * 60_000) crashes.shift();
    const backoff = crashes.length >= 5 ? 5 * 60_000 : 5000;
    log('error', 'hc-agent stopped; restarting', { code, signal, inSec: backoff / 1000, recentCrashes: crashes.length });
    await sleep(backoff);
  }
}

// ------------------------------------------------------------------ the agent (worker)
// Anything that escapes is logged with its reason before exiting, so the watchdog's restart is never a mystery.
for (const ev of ['uncaughtException', 'unhandledRejection'] as const) {
  process.on(ev, (e: unknown) => {
    log('error', `hc-agent crashed (${ev})`, { error: e instanceof Error ? e.stack ?? e.message : String(e) });
    process.exit(1);
  });
}
// If the supervisor is gone (task stopped), don't linger as an orphan that would double up on the next start.
setInterval(() => { try { process.kill(process.ppid, 0); } catch { process.exit(0); } }, 10_000).unref();

function readToken(): string {
  const t = readFileSync(TOKEN_FILE, 'utf8').trim();
  if (t.length < 32) throw new Error(`agent token in ${TOKEN_FILE} is too short`);
  return t;
}

const token = readToken();
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
const ps = new PowerShellSession();
const collector = new Collector(ps);

async function pushLoop(): Promise<void> {
  let failing = false;
  let interval: number = AGENT_CADENCE.watchingMs;
  for (;;) {
    const started = Date.now();
    try {
      const res = await fetch(`${API}/v1/agent/snapshot`, { method: 'POST', headers, body: JSON.stringify(collector.snapshot()), signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const next = nextInterval(await res.json().catch(() => null));
      if (next !== interval) log('info', next > AGENT_CADENCE.watchingMs ? 'nobody watching: slower pushes' : 'Console open: fast pushes', { everyMs: next });
      interval = next;
      collector.setWatching(interval <= AGENT_CADENCE.watchingMs);
      if (failing) log('info', 'hc-api reachable again');
      failing = false;
    } catch (e) {
      if (!failing) log('warn', 'cannot push snapshot (is the console stack up?)', { error: String(e) });
      failing = true;
      interval = AGENT_CADENCE.watchingMs; // retry soon, so the Console catches up as soon as hc-api is back
    }
    await sleep(Math.max(200, interval - (Date.now() - started)));
  }
}

async function commandLoop(): Promise<void> {
  for (;;) {
    try {
      const res = await fetch(`${API}/v1/agent/commands?wait=25`, { headers, signal: AbortSignal.timeout(35_000) });
      if (res.status === 204) continue;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const cmd = AgentCommand.parse(await res.json());
      const result = await execute(cmd);
      log(result.ok ? 'info' : 'warn', `command ${cmd.type}`, { id: cmd.id, ...result });
      await fetch(`${API}/v1/agent/commands/${encodeURIComponent(cmd.id)}/result`, { method: 'POST', headers, body: JSON.stringify(result), signal: AbortSignal.timeout(10_000) });
      if (cmd.type === 'restart-agent') { ps.close(); process.exit(RESTART_CODE); } // a fresh worker also loads updated code
    } catch {
      await sleep(5000); // hc-api down or restarting
    }
  }
}

async function execute(cmd: AgentCommand): Promise<CommandResult> {
  try {
    switch (cmd.type) {
      case 'set-power-profile': {
        const guid = OVERLAYS[cmd.profile];
        const rc = await ps.json<number>(`[int][HcPower]::PowerSetActiveOverlayScheme([Guid]'${guid}')`);
        return rc === 0 ? { ok: true, message: `power mode set to ${cmd.profile}` } : { ok: false, message: `PowerSetActiveOverlayScheme returned ${rc}` };
      }
      case 'reboot':
      case 'shutdown': {
        const flag = cmd.type === 'reboot' ? '/r' : '/s';
        await run('shutdown.exe', [flag, '/t', String(cmd.delaySec), '/c', `HomeCloud: ${cmd.type} requested from the Console`], { windowsHide: true });
        return { ok: true, message: `${cmd.type} in ${cmd.delaySec} s (cancel: shutdown /a)` };
      }
      case 'cancel-shutdown':
        await run('shutdown.exe', ['/a'], { windowsHide: true });
        return { ok: true, message: 'pending shutdown/reboot cancelled' };
      case 'restart-agent':
        return { ok: true, message: 'hc-agent is restarting' };
    }
  } catch (e) {
    return { ok: false, message: String(e).slice(0, 400) };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

process.on('SIGINT', () => { ps.close(); process.exit(0); });

log('info', 'hc-agent starting', { api: API });
await collector.start();
void commandLoop();
await pushLoop();
