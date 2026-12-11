// One long-lived PowerShell process, reused for every query. Starting powershell.exe costs ~0.5 s and
// ~60 MB each time, so spawning one per sample every few seconds would waste more than it measures.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

const MARK = '__HC_END__';

// Loaded once: read/set the Windows 11 power mode (overlay) through powrprof.dll, no admin needed.
const PRELUDE = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class HcPower {
  [DllImport("powrprof.dll")] public static extern uint PowerGetEffectiveOverlayScheme(out Guid g);
  [DllImport("powrprof.dll")] public static extern uint PowerSetActiveOverlayScheme(Guid g);
}
"@
`;

// `powershell -Command -` reads stdin like a console, where multi-line blocks are fragile. Sending every
// script as one base64-decoded line avoids all quoting and continuation problems.
function oneLine(script: string): string {
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  return `iex ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')))
`;
}

export class PowerShellSession {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private queue: { script: string; timeoutMs: number; resolve: (s: string) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout }[] = [];
  private busy = false;

  private start(): ChildProcessWithoutNullStreams {
    const p = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'], {
      windowsHide: true,
    });
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d: string) => this.onData(d));
    p.stderr.on('data', () => { /* errors are reported through the JSON envelope */ });
    // Without these listeners a failed spawn, or a write into a PowerShell that is dying (e.g. just killed after a
    // timeout), is an uncaught 'error' event and takes the whole agent down (seen 2026-12-11 under memory pressure).
    // Any of them only costs the current query; the next one starts a fresh session.
    p.on('exit', () => this.died(p, 'powershell exited'));
    p.on('error', (e) => this.died(p, `powershell failed: ${e.message}`));
    p.stdin.on('error', (e) => this.died(p, `powershell stdin: ${e.message}`));
    p.stdin.write(oneLine(PRELUDE));
    return p;
  }

  /** Called once per process (exit, spawn error or broken stdin, whichever comes first). */
  private died(p: ChildProcessWithoutNullStreams, why: string): void {
    if (this.proc !== p) return;
    this.proc = null;
    this.buffer = '';
    if (p.exitCode === null) p.kill();
    const cur = this.queue.shift();
    if (cur) { clearTimeout(cur.timer); cur.reject(new Error(why)); }
    this.busy = false;
    this.pump();
  }

  /** Runs a script whose last output is a JSON string; returns the parsed value. */
  async json<T>(script: string, timeoutMs = 30000): Promise<T> {
    const out = await this.run(`try { $r = & { ${script} }; @{ ok = $true; v = $r } | ConvertTo-Json -Compress -Depth 6 } catch { @{ ok = $false; e = "$_" } | ConvertTo-Json -Compress }`, timeoutMs);
    const env = JSON.parse(out) as { ok: boolean; v?: T; e?: string };
    if (!env.ok) throw new Error(env.e ?? 'powershell error');
    return env.v as T;
  }

  private run(script: string, timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      this.queue.push({ script, resolve, reject, timeoutMs });
      this.pump();
    });
  }

  private pump(): void {
    if (this.busy || this.queue.length === 0) return;
    this.busy = true;
    this.proc ??= this.start();
    const cur = this.queue[0]!;
    // The clock starts when the script is actually sent, not while it waits in the queue.
    const proc = this.proc;
    cur.timer = setTimeout(() => {
      // A stuck command poisons the session; kill it and let the next call start a fresh one.
      cur.reject(new Error(`powershell timed out after ${cur.timeoutMs} ms`));
      this.died(proc, 'powershell timed out');
    }, cur.timeoutMs);
    this.proc.stdin.write(oneLine(cur.script) + `Write-Output '${MARK}'\n`);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf(MARK)) !== -1) {
      const out = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + MARK.length).replace(/^\r?\n/, '');
      const cur = this.queue.shift();
      this.busy = false;
      if (cur) { clearTimeout(cur.timer); cur.resolve(out); }
      this.pump();
    }
  }

  close(): void {
    this.proc?.kill();
  }
}
