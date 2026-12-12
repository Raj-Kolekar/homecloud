// /v1/backups (Phase 8.1): passphrase, what to include, run now, runs list, restore drill, nightly schedule.
// The real restore is a CLI command the owner runs (src/cli.ts backup-restore): HomeCloud never overwrites live data itself.
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { BACKUP_DEFAULTS, LOG_ARCHIVE, checkBackupPassphrase, checkBackupTime, type BackupConfig, type BackupRunView, type BackupStatus, type DrillView, type LogArchiveStatus } from '@homecloud/shared';
import type { Readable } from 'node:stream';
import { archiveDay, dayBounds, pendingDays } from './logarchive.ts';
import { getSetting, setSetting, type Db } from '../db.ts';
import { HttpError } from '../net/store.ts';
import { DEFAULT_ALIAS, type Kms } from '../appsvc/kms.ts';
import { deriveKey, keyMatches, type KdfParams } from './crypto.ts';
import { drill, listRunIds, newKey, readRunJson, runBackup, type EngineDeps, type Target } from './engine.ts';

type Audit = (req: FastifyRequest | null, actor: string, action: string, resource: string | null, result: 'OK' | 'FAILED', detail?: string) => void;
type Log = { warn: (o: object, m?: string) => void; info: (o: object, m?: string) => void };

export interface BackupDeps {
  db: Db; audit: Audit; log: Log; kms: Kms | null;
  engine: Omit<EngineDeps, 'onStep'>;
  /** The hc-backup bucket through the Phase 7 AWS connection, or a plain-word reason it isn't available. */
  target: () => Promise<Target | string>;
  notify: (title: string, message: string) => Promise<void>;
  timeZone: string; now?: () => Date;
  /** Phase 10: one day's log lines from VictoriaLogs (newline JSON), for the archive. */
  logs?: (startMs: number, endMs: number) => Promise<Readable>;
}
interface ArchiveState { enabled: boolean; lastDay: string | null; lastAt: number | null; lastBytes: number | null; lastError: string | null; lastTryAt: number | null }

/** A missed nightly run (laptop off at that time) still runs if hc-api is back within this many minutes. */
const CATCH_UP_MIN = 360;

interface KeyRecord { kdf: KdfParams; check: string; sealed: string; setAt: number }

function local(d: Date, timeZone: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

export function registerBackupRoutes(app: FastifyInstance, d: BackupDeps) {
  const now = d.now ?? (() => new Date());
  const who = (req: FastifyRequest) => req.user!.username;
  const config = () => ({ ...BACKUP_DEFAULTS, ...getSetting<Partial<BackupConfig>>(d.db, 'backupConfig', {}) });
  const keyRec = () => getSetting<KeyRecord | null>(d.db, 'backupKey', null);
  let running: { startedAt: number; step: string } | null = null;
  let runsCache: { at: number; list: BackupRunView[] } | null = null;

  const master = async (): Promise<Buffer> => {
    const k = keyRec();
    if (!k) throw new HttpError(409, 'Set a backup passphrase first.');
    if (!d.kms) throw new HttpError(503, 'KMS (hc-kms) is needed to unlock the backup key on this host.');
    return Buffer.from(await d.kms.open(k.sealed), 'base64');
  };
  const target = async (): Promise<Target> => {
    const t = await d.target();
    if (typeof t === 'string') throw new HttpError(409, t);
    return t;
  };

  const nextAt = (): number | null => {
    const cfg = config();
    const [h, m] = cfg.at.split(':').map(Number) as [number, number];
    const n = now();
    const l = local(n, d.timeZone);
    const target = h * 60 + m;
    const doneToday = getSetting<string | null>(d.db, 'backupLastDay', null) === l.day;
    if (!doneToday && l.minutes >= target && l.minutes < target + CATCH_UP_MIN) return n.getTime(); // due now (missed while off)
    const until = (target - l.minutes + 1440) % 1440 || 1440;
    return Math.floor((n.getTime() + until * 60_000) / 60_000) * 60_000; // on the minute
  };

  app.get('/v1/backups/status', async (): Promise<BackupStatus> => {
    const k = keyRec();
    let reason: string | null = null;
    let bucket: string | null = null;
    if (!k) reason = 'Set a backup passphrase first.';
    const t = await d.target().catch((e) => String(e));
    if (typeof t === 'string') reason = reason ?? t; else bucket = t.bucket;
    return {
      ready: !reason, reason, passphraseSet: !!k, bucket, running, config: config(),
      last: getSetting<BackupRunView | null>(d.db, 'backupLast', null), lastSuccessAt: getSetting<number | null>(d.db, 'backupLastSuccessAt', null),
      nextAt: nextAt(), lastDrill: getSetting<DrillView | null>(d.db, 'backupLastDrill', null),
    };
  });

  app.post('/v1/backups/passphrase', async (req) => {
    const b = z.object({ passphrase: z.string().max(200), current: z.string().max(200).optional() }).parse(req.body);
    const err = checkBackupPassphrase(b.passphrase);
    if (err) throw new HttpError(400, `Passphrase: ${err}`);
    if (!d.kms) throw new HttpError(503, 'KMS (hc-kms) is needed to keep the backup key on this host.');
    const old = keyRec();
    if (old) {
      if (!b.current) throw new HttpError(400, 'Current passphrase: enter it to change the passphrase.');
      if (!keyMatches(await deriveKey(b.current, old.kdf), old.check)) throw new HttpError(403, 'Current passphrase: that is not it.');
    }
    await d.kms.ensureDefault();
    const k = await newKey(b.passphrase);
    setSetting(d.db, 'backupKey', { kdf: k.kdf, check: k.check, sealed: await d.kms.seal(DEFAULT_ALIAS, k.key.toString('base64')), setAt: Date.now() } satisfies KeyRecord);
    k.key.fill(0);
    d.audit(req, who(req), old ? 'ChangeBackupPassphrase' : 'SetBackupPassphrase', 'backups', 'OK', old ? 'older runs still need the old passphrase' : '');
    return { ok: true };
  });

  app.put('/v1/backups/config', async (req) => {
    const b = z.object({ volumes: z.array(z.string().max(40)).max(50), buckets: z.array(z.string().max(63)).max(50), at: z.string().max(5), keepRuns: z.number().int().min(3).max(365) }).parse(req.body);
    const t = checkBackupTime(b.at);
    if (t) throw new HttpError(400, `Time: ${t}`);
    const unknown = b.volumes.filter((v) => !d.engine.volumeExists(v));
    if (unknown.length) throw new HttpError(400, `Volumes: ${unknown.join(', ')} not found.`);
    setSetting(d.db, 'backupConfig', b);
    d.audit(req, who(req), 'UpdateBackupConfig', 'backups', 'OK', `${b.volumes.length} volume(s), ${b.buckets.length} bucket(s), ${b.at}, keep ${b.keepRuns}`);
    return config();
  });

  /** One run at a time, in the background. */
  const start = async (trigger: 'nightly' | 'manual', req: FastifyRequest | null): Promise<void> => {
    if (running) throw new HttpError(409, `A ${running.step.startsWith('Checking run') ? 'drill' : 'backup'} is running (${running.step}).`);
    const t = await target();
    const m = await master();
    const k = keyRec()!;
    running = { startedAt: Date.now(), step: 'Starting' };
    const actor = req ? who(req) : 'backup';
    void (async () => {
      const started = Date.now();
      try {
        const run = await runBackup({ ...d.engine, onStep: (s) => { if (running) running.step = s; } }, t, m, k.kdf, config(), trigger);
        const v: BackupRunView = { id: run.runId, startedAt: run.startedAt, finishedAt: run.finishedAt, ok: true, error: null, bytes: run.bytes, items: run.items, trigger };
        setSetting(d.db, 'backupLast', v);
        setSetting(d.db, 'backupLastSuccessAt', run.finishedAt);
        d.audit(req, actor, 'Backup', run.runId, 'OK', `${trigger}: ${run.items.map((i) => `${i.name}${i.newObjects !== undefined ? ` (${i.newObjects} new)` : ''}`).join(', ')} · ${Math.round(run.bytes / 1024)} KB`);
      } catch (e) {
        const msg = (e as Error).message?.slice(0, 300) ?? String(e);
        setSetting(d.db, 'backupLast', { id: '', startedAt: started, finishedAt: Date.now(), ok: false, error: msg, bytes: 0, items: [], trigger } satisfies BackupRunView);
        d.audit(req, actor, 'Backup', null, 'FAILED', `${trigger}: ${msg}`);
        d.log.warn({ err: msg }, 'backup failed');
        if (trigger === 'nightly') {
          const retried = getSetting<number | null>(d.db, 'backupRetryAt', null) === -1;
          if (!retried) setSetting(d.db, 'backupRetryAt', Date.now() + 3_600_000);
          else await d.notify('HomeCloud backup FAILED', `Tonight's backup failed twice: ${msg}. Open Backups in the Console.`).catch(() => {});
        }
      } finally { m.fill(0); running = null; runsCache = null; }
    })();
  };

  app.post('/v1/backups/run', async (req) => { await start('manual', req); return { started: true }; });

  app.get('/v1/backups/runs', async (): Promise<BackupRunView[]> => {
    // Served from the cache also while a run is busy (the page polls every 3 s then; each miss is up to 61 S3 calls).
    // The cache is dropped when a run ends, so the new run shows up right after.
    if (runsCache && Date.now() - runsCache.at < 60_000) return runsCache.list;
    const t = await target();
    const ids = (await listRunIds(t)).reverse().slice(0, 60);
    const list: BackupRunView[] = [];
    for (let i = 0; i < ids.length; i += 8) {
      const batch = await Promise.all(ids.slice(i, i + 8).map((id) => readRunJson(t, id).catch(() => null)));
      for (const r of batch) if (r) list.push({ id: r.runId, startedAt: r.startedAt, finishedAt: r.finishedAt, ok: true, error: null, bytes: r.bytes, items: r.items, trigger: r.trigger });
    }
    runsCache = { at: Date.now(), list };
    return list;
  });

  app.post('/v1/backups/runs/:id/drill', async (req) => {
    const { id } = z.object({ id: z.string().regex(/^[0-9TZ-]{20,30}$/) }).parse(req.params);
    if (running) throw new HttpError(409, `Busy: ${running.step}.`);
    const t = await target();
    const m = await master();
    running = { startedAt: Date.now(), step: `Checking run ${id}` };
    try {
      const r = await drill(t, m, id, join(d.engine.dataDir === ':memory:' ? '/tmp' : d.engine.dataDir, `drill-${Date.now()}`));
      setSetting(d.db, 'backupLastDrill', r);
      d.audit(req, who(req), 'RestoreDrill', id, r.ok ? 'OK' : 'FAILED', r.ok ? r.detail : r.problems.join('; ').slice(0, 300));
      return r;
    } finally { m.fill(0); running = null; }
  });

  // ------------------------------------------------------------ Phase 10 log archive (ADR-0012)
  const arch = () => getSetting<ArchiveState>(d.db, 'logArchive', { enabled: false, lastDay: null, lastAt: null, lastBytes: null, lastError: null, lastTryAt: null });
  const setArch = (p: Partial<ArchiveState>) => setSetting(d.db, 'logArchive', { ...arch(), ...p });
  let archiving: string | null = null;
  const archiveReason = async (): Promise<string | null> => {
    if (!d.logs) return 'The log store (VictoriaLogs) is not configured on this host.';
    if (!keyRec()) return 'Set a backup passphrase first: archives use the backup key.';
    const t = await d.target().catch((e) => String(e));
    return typeof t === 'string' ? t : null;
  };
  const pending = () => pendingDays(local(now(), d.timeZone).day, arch().lastDay, LOG_ARCHIVE.keepLocalDays);
  /** Archives the oldest pending day. One at a time; a failure waits an hour (no retry loop). */
  const archiveNext = async (req: FastifyRequest | null): Promise<string | null> => {
    const day = pending()[0];
    if (!day || archiving || running) return null;
    archiving = day;
    setArch({ lastTryAt: Date.now() });
    let m: Buffer | null = null;
    try {
      const [start, end] = dayBounds(day, d.timeZone);
      const t = await target();
      m = await master();
      const r = await archiveDay(t, m, day, await d.logs!(start, end));
      setArch({ lastDay: day, lastAt: Date.now(), lastBytes: r.bytes, lastError: null });
      d.audit(req, req ? who(req) : 'backup', 'ArchiveLogs', day, 'OK', `${r.lines} lines, ${(r.bytes / 1e6).toFixed(1)} MB before gzip → s3://${t.bucket}/${r.key} (Deep Archive)`);
      return day;
    } catch (e) {
      const msg = (e as Error).message;
      setArch({ lastError: `${day}: ${msg}` });
      d.audit(req, req ? who(req) : 'backup', 'ArchiveLogs', day, 'FAILED', msg.slice(0, 200));
      throw e;
    } finally { m?.fill(0); archiving = null; }
  };
  app.get('/v1/backups/log-archive', async (): Promise<LogArchiveStatus> => {
    const a = arch();
    const reason = await archiveReason();
    return { enabled: a.enabled, ready: !reason, reason, lastDay: a.lastDay, lastAt: a.lastAt, lastBytes: a.lastBytes, lastError: a.lastError, pending: pending(), running: archiving };
  });
  app.put('/v1/backups/log-archive', async (req) => {
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    setArch({ enabled });
    d.audit(req, who(req), 'SetLogArchive', null, 'OK', enabled ? `on: every day at ${LOG_ARCHIVE.at}, Deep Archive` : 'off');
    return { enabled };
  });
  app.post('/v1/backups/log-archive/run', async (req) => {
    const why = await archiveReason();
    if (why) throw new HttpError(409, why);
    if (!pending().length) return { archived: [] };
    const done: string[] = [];
    try { for (let day = await archiveNext(req); day; day = await archiveNext(req)) done.push(day); }
    catch (e) { throw new HttpError(502, `Archived ${done.length} day(s), then: ${(e as Error).message}`); }
    return { archived: done };
  });

  // ------------------------------------------------------------ nightly
  const tick = async () => {
    // Log archive: from 03:00, the oldest pending day per minute; after a failure, again in an hour.
    const a = arch();
    const [ah, am] = LOG_ARCHIVE.at.split(':').map(Number) as [number, number];
    if (a.enabled && !archiving && !running && local(now(), d.timeZone).minutes >= ah * 60 + am && pending().length
      && (!a.lastError || Date.now() - (a.lastTryAt ?? 0) >= LOG_ARCHIVE.retryAfterMin * 60_000) && !(await archiveReason())) {
      await archiveNext(null).catch(() => {});
    }
    if (running || !keyRec()) return;
    const cfg = config();
    const [h, mm] = cfg.at.split(':').map(Number) as [number, number];
    const l = local(now(), d.timeZone);
    const retryAt = getSetting<number | null>(d.db, 'backupRetryAt', null);
    if (retryAt && retryAt > 0 && Date.now() >= retryAt) {
      setSetting(d.db, 'backupRetryAt', -1); // the one retry
      await start('nightly', null).catch((e) => d.log.warn({ err: String(e) }, 'backup retry could not start'));
      return;
    }
    // At the set time, or up to 6 h later if hc-api was down then; not in the middle of the evening.
    if (l.minutes < h * 60 + mm || l.minutes >= h * 60 + mm + CATCH_UP_MIN || getSetting<string | null>(d.db, 'backupLastDay', null) === l.day) return;
    setSetting(d.db, 'backupLastDay', l.day);
    setSetting(d.db, 'backupRetryAt', null);
    await start('nightly', null).catch(async (e) => {
      const msg = (e as Error).message;
      d.audit(null, 'backup', 'Backup', null, 'FAILED', `nightly: ${msg}`);
      await d.notify('HomeCloud backup did not run', `${msg} Open Backups in the Console.`).catch(() => {});
    });
  };
  let timer: NodeJS.Timeout | null = null;
  return {
    start: () => { timer = setInterval(() => { void tick().catch(() => {}); }, 60_000); },
    stop: () => { if (timer) clearInterval(timer); },
    tick, idle: async () => { while (running) await new Promise((r) => setTimeout(r, 20)); },
    lastSuccessAt: () => getSetting<number | null>(d.db, 'backupLastSuccessAt', null),
  };
}
