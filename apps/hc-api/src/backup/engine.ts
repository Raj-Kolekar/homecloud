// Backups to the hc-backup S3 bucket. One run:
//   1. database   VACUUM INTO a consistent copy          → runs/<id>/db.enc
//   2. KMS keys   tar of hc-kms:/data (Docker API)        → runs/<id>/kms.enc
//   3. volumes    tar through a read-only helper container → runs/<id>/volumes/<vol>.enc
//   4. buckets    each changed object once                → objects/<hmac>.enc   (unchanged ones are reused)
//   5. manifest   everything above, encrypted             → runs/<id>/manifest.enc
//   6. run.json   plain: time, sizes, KDF salt, check     → written LAST, so a run without it is incomplete
// Then old runs are pruned (keep N) and objects no kept run uses are deleted.
import { createReadStream, createWriteStream, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import type { BackupConfig, BackupItemKind, BackupRunView, DrillView } from '@homecloud/shared';
import type { AwsApi } from '../aws/client.ts';
import type { Docker } from '../docker.ts';
import type { Garage } from '../storage/garage.ts';
import { checkValue, Decrypt, deriveKey, Encrypt, keyMatches, newKdf, objectId, openBuffer, sealBuffer, type KdfParams } from './crypto.ts';

export const ROOT = 'homecloud';
export const HELPER_IMAGE = 'busybox:1.37';
export interface Target { api: AwsApi; bucket: string }

interface Item { kind: BackupItemKind; name: string; key: string; bytes: number; sha256: string }
interface ObjEntry { k: string; size: number; id: string; sha: string | null; lm: string }
export interface Manifest { format: 1; runId: string; startedAt: number; items: Item[]; buckets: Record<string, ObjEntry[]> }
export interface RunJson { format: 1; runId: string; startedAt: number; finishedAt: number; ok: true; bytes: number; kdf: KdfParams; check: string; trigger: 'nightly' | 'manual'; items: BackupRunView['items'] }

export const runPrefix = (id: string) => `${ROOT}/runs/${id}/`;
const objKey = (id: string) => `${ROOT}/objects/${id}.enc`;
const toNode = (s: ReadableStream<Uint8Array> | Readable) => (s instanceof Readable ? s : Readable.fromWeb(s as import('node:stream/web').ReadableStream<Uint8Array>));
async function readAll(s: Readable): Promise<Buffer> { const parts: Buffer[] = []; for await (const c of s) parts.push(Buffer.from(c)); return Buffer.concat(parts); }

/** Upload `source` encrypted; returns the plaintext hash and size. */
async function putEncrypted(t: Target, key: string, master: Buffer, source: Readable): Promise<{ sha256: string; bytes: number }> {
  const enc = new Encrypt(master);
  source.on('error', (e) => enc.destroy(e));
  await t.api.s3Put(t.bucket, key, source.pipe(enc));
  return { sha256: enc.plainSha256, bytes: enc.plainBytes };
}

/** Download + decrypt into `sink`; returns the plaintext hash and size (throws if the file was changed). */
export async function getDecrypted(t: Target, key: string, master: Buffer, sink: Writable): Promise<{ sha256: string; bytes: number }> {
  const s = await t.api.s3Get(t.bucket, key);
  if (!s) throw new Error(`${key} is missing in the bucket`);
  const dec = new Decrypt(master);
  await pipeline(s, dec, sink);
  return { sha256: dec.plainSha256, bytes: dec.plainBytes };
}
const nullSink = () => new Writable({ write(_c, _e, cb) { cb(); } });

export async function readRunJson(t: Target, id: string): Promise<RunJson | null> {
  const s = await t.api.s3Get(t.bucket, `${runPrefix(id)}run.json`);
  return s ? (JSON.parse((await readAll(s)).toString('utf8')) as RunJson) : null;
}
export async function readManifest(t: Target, id: string, master: Buffer): Promise<Manifest> {
  const s = await t.api.s3Get(t.bucket, `${runPrefix(id)}manifest.enc`);
  if (!s) throw new Error(`run ${id} has no manifest`);
  return JSON.parse(openBuffer(master, await readAll(s)).toString('utf8')) as Manifest;
}
export async function listRunIds(t: Target): Promise<string[]> {
  const keys = await t.api.s3List(t.bucket, `${ROOT}/runs/`);
  return [...new Set(keys.filter((k) => k.key.endsWith('/run.json')).map((k) => k.key.split('/')[2]!))].sort();
}

export interface EngineDeps {
  dataDir: string; dbExec: (sql: string) => void;
  docker: Docker; garage: Garage | null; kmsContainer: string | null;
  volumeName: (id: string) => string; volumeExists: (id: string) => boolean; volumeLabel: (id: string) => string;
  onStep?: (step: string) => void;
}

export async function runBackup(d: EngineDeps, t: Target, master: Buffer, kdf: KdfParams, cfg: BackupConfig, trigger: 'nightly' | 'manual'): Promise<RunJson> {
  const startedAt = Date.now();
  const runId = new Date(startedAt).toISOString().replace(/[:.]/g, '-');
  const prefix = runPrefix(runId);
  const items: Item[] = [];
  const summary: BackupRunView['items'] = [];
  const step = (s: string) => d.onStep?.(s);

  // 1. database: a consistent copy, then stream it
  step('Copying the database');
  const tmp = join(d.dataDir === ':memory:' ? '/tmp' : d.dataDir, `backup-${runId}.db`);
  mkdirSync(dirname(tmp), { recursive: true });
  try {
    d.dbExec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    step('Uploading the database');
    const r = await putEncrypted(t, `${prefix}db.enc`, master, createReadStream(tmp));
    items.push({ kind: 'db', name: 'hc-api database', key: `${prefix}db.enc`, ...r });
    summary.push({ kind: 'db', name: 'hc-api database', bytes: r.bytes });
  } finally { rmSync(tmp, { force: true }); }

  // 2. KMS keys (without them, nothing encrypted can ever be read again)
  if (d.kmsContainer) {
    step('Uploading the KMS keys');
    const r = await putEncrypted(t, `${prefix}kms.enc`, master, toNode(await d.docker.archive(d.kmsContainer, '/data')));
    items.push({ kind: 'kms', name: 'KMS keys', key: `${prefix}kms.enc`, ...r });
    summary.push({ kind: 'kms', name: 'KMS keys', bytes: r.bytes });
  }

  // 3. volumes through a stopped, read-only helper container
  const wanted = cfg.volumes.filter((v) => d.volumeExists(v));
  if (wanted.length && !(await d.docker.imageTags()).has(HELPER_IMAGE)) await d.docker.pullImage(HELPER_IMAGE);
  for (const v of wanted) {
    step(`Uploading volume ${d.volumeLabel(v)}`);
    const helper = await d.docker.helper(`hc-backup-${randomBytes(3).toString('hex')}`, d.volumeName(v), HELPER_IMAGE);
    try {
      const key = `${prefix}volumes/${v}.enc`;
      const r = await putEncrypted(t, key, master, toNode(await d.docker.archive(helper, '/v')));
      items.push({ kind: 'volume', name: v, key, ...r });
      summary.push({ kind: 'volume', name: d.volumeLabel(v), bytes: r.bytes });
    } finally { await d.docker.removeContainer(helper); }
  }

  // 4. buckets, incremental: an object's id depends on bucket, key, size and time, so unchanged objects are reused
  const buckets: Manifest['buckets'] = {};
  if (cfg.buckets.length && d.garage) {
    step('Checking which objects are already backed up');
    const have = new Set((await t.api.s3List(t.bucket, `${ROOT}/objects/`)).map((o) => o.key.slice(`${ROOT}/objects/`.length).replace(/\.enc$/, '')));
    const prev = await previousShas(t, master);
    for (const b of cfg.buckets) {
      const list = await d.garage.listAll(b);
      const entries: ObjEntry[] = [];
      let fresh = 0;
      let bytes = 0;
      for (const o of list) {
        const id = objectId(master, `${b}\n${o.key}\n${o.size}\n${o.lastModified}`);
        let sha = prev.get(id) ?? null;
        if (!have.has(id)) {
          step(`Uploading ${b}/${o.key}`);
          const res = await d.garage.get(b, o.key);
          if (!res?.body) continue; // deleted meanwhile
          const r = await putEncrypted(t, objKey(id), master, toNode(res.body));
          sha = r.sha256; fresh++; have.add(id);
        }
        bytes += o.size;
        entries.push({ k: o.key, size: o.size, id, sha, lm: o.lastModified });
      }
      buckets[b] = entries;
      summary.push({ kind: 'bucket', name: b, bytes, objects: entries.length, newObjects: fresh });
    }
  }

  // 5. manifest, 6. run.json (last)
  step('Writing the manifest');
  const manifest: Manifest = { format: 1, runId, startedAt, items, buckets };
  await t.api.s3Put(t.bucket, `${prefix}manifest.enc`, sealBuffer(master, Buffer.from(JSON.stringify(manifest))));
  const run: RunJson = {
    format: 1, runId, startedAt, finishedAt: Date.now(), ok: true, bytes: summary.reduce((a, x) => a + x.bytes, 0),
    kdf, check: checkValue(master), trigger, items: summary,
  };
  await t.api.s3Put(t.bucket, `${prefix}run.json`, Buffer.from(JSON.stringify(run, null, 2)));

  // prune
  step('Pruning old runs');
  await prune(t, master, cfg.keepRuns);
  return run;
}

/** Plaintext hashes known from the latest readable manifest (so unchanged objects keep a hash to verify against). */
async function previousShas(t: Target, master: Buffer): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const id of (await listRunIds(t)).reverse()) {
    try {
      const m = await readManifest(t, id, master);
      for (const list of Object.values(m.buckets)) for (const o of list) if (o.sha) out.set(o.id, o.sha);
      break;
    } catch { /* made with another passphrase, or incomplete: try an older one */ }
  }
  return out;
}

export async function prune(t: Target, master: Buffer, keep: number): Promise<{ runs: number; objects: number }> {
  const ids = await listRunIds(t);
  const drop = ids.slice(0, Math.max(0, ids.length - keep));
  const all = await t.api.s3List(t.bucket, `${ROOT}/runs/`);
  // Also drop leftovers of runs that never finished (no run.json) and are over a day old.
  const unfinished = [...new Set(all.map((k) => k.key.split('/')[2]!))].filter((id) => !ids.includes(id) && Date.now() - Date.parse(id.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d+)Z$/, 'T$1:$2:$3.$4Z')) > 86_400_000);
  const dropKeys = all.filter((k) => [...drop, ...unfinished].includes(k.key.split('/')[2]!)).map((k) => k.key);
  if (dropKeys.length) await t.api.s3Delete(t.bucket, dropKeys);
  // Objects no kept run refers to. If any kept manifest can't be read, keep every object (never delete what might be needed).
  const used = new Set<string>();
  for (const id of ids.slice(ids.length - Math.min(keep, ids.length))) {
    try { for (const list of Object.values((await readManifest(t, id, master)).buckets)) for (const o of list) used.add(o.id); }
    catch { return { runs: drop.length, objects: 0 }; }
  }
  const objs = (await t.api.s3List(t.bucket, `${ROOT}/objects/`)).map((o) => o.key).filter((k) => !used.has(k.slice(`${ROOT}/objects/`.length).replace(/\.enc$/, '')));
  if (objs.length) await t.api.s3Delete(t.bucket, objs);
  return { runs: drop.length, objects: objs.length };
}

// ------------------------------------------------------------------ restore drill (nothing live is touched)
export async function drill(t: Target, master: Buffer, runId: string, scratch: string, sample = 25): Promise<DrillView> {
  const problems: string[] = [];
  let checked = 0;
  const run = await readRunJson(t, runId);
  if (!run) return { runId, at: Date.now(), ok: false, checked, problems: ['run.json is missing: this run never finished.'], detail: '' };
  if (!keyMatches(master, run.check)) return { runId, at: Date.now(), ok: false, checked, problems: ['This run was made with a different passphrase. Restore it with the CLI and that passphrase.'], detail: '' };
  const m = await readManifest(t, runId, master);
  mkdirSync(scratch, { recursive: true });
  const details: string[] = [];
  try {
    for (const it of m.items) {
      try {
        if (it.kind === 'db') {
          const file = join(scratch, 'drill.db');
          const r = await getDecrypted(t, it.key, master, createWriteStream(file));
          if (r.sha256 !== it.sha256) throw new Error('hash differs');
          const db = new DatabaseSync(file, { readOnly: true });
          try {
            const ok = (db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
            if (ok !== 'ok') throw new Error(`integrity_check: ${ok}`);
            const users = (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
            details.push(`database ${Math.round(r.bytes / 1024)} KB, integrity ok, ${users} user(s)`);
          } finally { db.close(); rmSync(file, { force: true }); }
        } else {
          let head = Buffer.alloc(0);
          const sink = new Writable({ write(c, _e, cb) { if (head.length < 512) head = Buffer.concat([head, c]).subarray(0, 512); cb(); } });
          const r = await getDecrypted(t, it.key, master, sink);
          if (r.sha256 !== it.sha256) throw new Error('hash differs');
          if (head.subarray(257, 262).toString() !== 'ustar') throw new Error('not a tar archive');
          details.push(`${it.kind === 'kms' ? 'KMS keys' : `volume ${it.name}`} ${Math.round(r.bytes / 1024)} KB ok`);
        }
        checked++;
      } catch (e) { problems.push(`${it.name}: ${(e as Error).message}`); }
    }
    const objs = Object.entries(m.buckets).flatMap(([b, list]) => list.map((o) => ({ b, ...o })));
    const pick = objs.length <= sample ? objs : [...objs].sort(() => Math.random() - 0.5).slice(0, sample);
    for (const o of pick) {
      try {
        const r = await getDecrypted(t, objKey(o.id), master, nullSink());
        if (o.sha && r.sha256 !== o.sha) throw new Error('hash differs');
        if (r.bytes !== o.size) throw new Error(`size ${r.bytes} instead of ${o.size}`);
        checked++;
      } catch (e) { problems.push(`${o.b}/${o.k}: ${(e as Error).message}`); }
    }
    if (objs.length) details.push(`${pick.length} of ${objs.length} bucket object(s) checked`);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  return { runId, at: Date.now(), ok: problems.length === 0, checked, problems, detail: details.join(' · ') };
}

// ------------------------------------------------------------------ restore to a folder (CLI; the owner swaps it in)
export async function restoreTo(t: Target, passphrase: string, runId: string, out: string, log: (s: string) => void): Promise<void> {
  const run = await readRunJson(t, runId);
  if (!run) throw new Error(`No finished run ${runId} in s3://${t.bucket}/${ROOT}/runs/.`);
  const master = await deriveKey(passphrase, run.kdf);
  if (!keyMatches(master, run.check)) throw new Error('Wrong passphrase for this run.');
  const m = await readManifest(t, runId, master);
  mkdirSync(out, { recursive: true });
  for (const it of m.items) {
    const file = join(out, it.kind === 'db' ? 'hc.db' : it.kind === 'kms' ? 'kms-data.tar' : join('volumes', `${it.name}.tar`));
    mkdirSync(dirname(file), { recursive: true });
    const r = await getDecrypted(t, it.key, master, createWriteStream(file));
    if (r.sha256 !== it.sha256) throw new Error(`${it.name}: hash differs`);
    log(`  ${it.kind.padEnd(6)} ${relative(out, file)} (${statSync(file).size} bytes) ✓`);
  }
  for (const [b, list] of Object.entries(m.buckets)) {
    const base = join(out, 'buckets', b);
    for (const o of list) {
      const file = normalize(join(base, o.k));
      if (!file.startsWith(base + sep)) { log(`  skipped odd object name ${JSON.stringify(o.k)}`); continue; } // no ../ escapes
      if (o.k.endsWith('/')) { // an empty folder (0-byte object); it can't be opened as a file
        if (o.size === 0) mkdirSync(file, { recursive: true }); else log(`  skipped ${JSON.stringify(o.k)}: a file can't have a name ending in "/"`);
        continue;
      }
      mkdirSync(dirname(file), { recursive: true });
      const r = await getDecrypted(t, objKey(o.id), master, createWriteStream(file));
      if (o.sha && r.sha256 !== o.sha) throw new Error(`${b}/${o.k}: hash differs`);
    }
    log(`  bucket ${b}: ${list.length} object(s) ✓`);
  }
}

export async function newKey(passphrase: string): Promise<{ key: Buffer; kdf: KdfParams; check: string }> {
  const kdf = newKdf();
  const key = await deriveKey(passphrase, kdf);
  return { key, kdf, check: checkValue(key) };
}
