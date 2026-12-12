// Phase 10 (ADR-0012): logs are kept 7 days in VictoriaLogs; before they age out, each day is archived to the
// hc-backup bucket in Glacier Deep Archive (~$0.001 per GB-month): newline JSON → gzip → AES-256-GCM with the backup key
// (same format as backups, so only the passphrase can read it) → homecloud/logs/YYYY/MM/YYYY-MM-DD.jsonl.gz.enc.
// Reading one back: restore it in S3 (Bulk, up to 48 h, cents), download, then `node src/cli.ts logs-decrypt`.
import { createGzip } from 'node:zlib';
import { Readable, Transform } from 'node:stream';
import { Encrypt } from './crypto.ts';
import type { Target } from './engine.ts';
import { ROOT } from './engine.ts';

export const archiveKey = (day: string) => `${ROOT}/logs/${day.slice(0, 4)}/${day.slice(5, 7)}/${day}.jsonl.gz.enc`;

/** Milliseconds offset of a time zone at an instant (e.g. +19 800 000 for Asia/Kolkata). */
function tzOffset(ms: number, timeZone: string): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - Math.floor(ms / 1000) * 1000;
}
/** [start, end) of a local calendar day, in UTC milliseconds. */
export function dayBounds(day: string, timeZone: string): [number, number] {
  const midnight = (d: string) => { const guess = Date.parse(`${d}T00:00:00Z`); return guess - tzOffset(guess - tzOffset(guess, timeZone), timeZone); };
  const next = new Date(Date.parse(`${day}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return [midnight(day), midnight(next)];
}
/** Days that still need archiving: after `lastDay`, within what VictoriaLogs still has, up to yesterday. */
export function pendingDays(today: string, lastDay: string | null, keepLocalDays: number): string[] {
  const out: string[] = [];
  for (let i = keepLocalDays - 1; i >= 1; i--) {
    const d = new Date(Date.parse(`${today}T12:00:00Z`) - i * 86_400_000).toISOString().slice(0, 10);
    if (!lastDay || d > lastDay) out.push(d);
  }
  return out;
}

/** Archives one day. `source` streams that day's log lines (VictoriaLogs export). Returns plain bytes and lines. */
export async function archiveDay(t: Target, master: Buffer, day: string, source: Readable): Promise<{ bytes: number; lines: number; key: string }> {
  let bytes = 0, lines = 0;
  const count = new Transform({ transform(chunk: Buffer, _e, cb) { bytes += chunk.length; for (const c of chunk) if (c === 10) lines++; cb(null, chunk); } });
  const enc = new Encrypt(master);
  for (const s of [source, count]) s.on('error', (e) => enc.destroy(e));
  const key = archiveKey(day);
  await t.api.s3Put(t.bucket, key, source.pipe(count).pipe(createGzip()).pipe(enc), { storageClass: 'DEEP_ARCHIVE' });
  return { bytes, lines, key };
}
