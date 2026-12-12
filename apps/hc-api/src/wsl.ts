// Facts about the Linux side. Inside a container, /proc/meminfo still shows the whole WSL2 VM.
import { readFileSync } from 'node:fs';
import os from 'node:os';

export function readMeminfo(text?: string): { totalBytes: number; availableBytes: number } {
  // HC_MEMINFO_TEXT: test/demo stacks running on Windows (no /proc) pass /proc/meminfo-style text instead of the host's RAM.
  const src = text ?? process.env.HC_MEMINFO_TEXT ?? safeRead('/proc/meminfo');
  const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(src)?.[1] ?? 0) * 1024;
  const total = kb('MemTotal') || os.totalmem();
  const avail = kb('MemAvailable') || os.freemem();
  return { totalBytes: total, availableBytes: avail };
}

function safeRead(p: string): string {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

export function kernel(): string {
  return os.release();
}
