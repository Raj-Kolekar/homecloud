// App service data: Parameter Store, Secrets Manager, SNS topics, AppConfig, API keys. Secure values go through KMS
// (kms.ts) before they reach the database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  checkParamName, checkSecretName, checkSimpleName, API_SCOPES,
  type ApiKeyView, type AppConfigView, type DeploymentView, type ParamType, type ParamVersionView, type ParamView, type SecretView,
  type SubProtocol, type TopicView,
} from '@homecloud/shared';
import type { Db } from '../db.ts';
import { HttpError } from '../net/store.ts';
import { DEFAULT_ALIAS, type Kms } from './kms.ts';

const rid = (p: string) => `${p}-${randomBytes(4).toString('hex')}`;
interface ParamRow { name: string; type: ParamType; value: string; kms_key: string | null; version: number; description: string; updated_at: number; updated_by: string }
interface SecretRow { name: string; description: string; kms_key: string; created_at: number; updated_at: number; last_rotated_at: number | null }
interface SecretVersionRow { secret: string; version_id: string; value_enc: string; stages: string; created_at: number }

/** A random password with letters, digits and a few symbols that are safe in URLs and shells. */
export function generatePassword(length = 24): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_.';
  const bytes = randomBytes(length);
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}

// ================================================================== Parameter Store
export class ParamStore {
  private db: Db;
  private kms: () => Kms;
  constructor(db: Db, kms: () => Kms) { this.db = db; this.kms = kms; }

  private row(name: string): ParamRow {
    const r = this.db.prepare('SELECT * FROM parameters WHERE name = ?').get(name) as unknown as ParamRow | undefined;
    if (!r) throw new HttpError(404, `Parameter ${name} does not exist.`);
    return r;
  }
  exists(name: string): boolean { return !!this.db.prepare('SELECT 1 FROM parameters WHERE name = ?').get(name); }
  version(name: string): number | null { return (this.db.prepare('SELECT version FROM parameters WHERE name = ?').get(name) as { version: number } | undefined)?.version ?? null; }

  async view(r: ParamRow, decrypt: boolean): Promise<ParamView> {
    const value = r.type !== 'SecureString' ? r.value : decrypt ? await this.kms().open(r.value) : null;
    return { name: r.name, type: r.type, value, version: r.version, description: r.description, kmsKey: r.kms_key, updatedAt: r.updated_at, updatedBy: r.updated_by };
  }

  list(prefix = '/'): ParamRow[] {
    return this.db.prepare("SELECT * FROM parameters WHERE name = ? OR name LIKE ? ESCAPE '!' ORDER BY name").all(prefix, `${prefix.replace(/\/$/, '').replace(/[%_!]/g, (c) => `!${c}`)}/%`) as unknown as ParamRow[];
  }

  /** A SecureString as it's stored, still encrypted: what AWS returns without WithDecryption. An empty value looked like an
   *  empty parameter. Only the aws door uses it, for callers that may decrypt it anyway. */
  encrypted(name: string): string { return Buffer.from(this.row(name).value, 'utf8').toString('base64'); }

  async get(name: string, decrypt: boolean): Promise<ParamView> { return this.view(this.row(name), decrypt); }

  async put(b: { name: string; type: ParamType; value: string; description?: string; kmsKey?: string | null; overwrite: boolean }, by: string): Promise<ParamView> {
    const c = checkParamName(b.name);
    if (!c.ok) throw new HttpError(400, `Name: ${c.error}`);
    if (b.value.length > 4096) throw new HttpError(400, 'Value: up to 4 KB (use Secrets Manager or a bucket for bigger things).');
    if (b.type === 'StringList' && /,\s*,|^,|,$/.test(b.value)) throw new HttpError(400, 'Value: a StringList is comma-separated, with no empty items.');
    const cur = this.db.prepare('SELECT * FROM parameters WHERE name = ?').get(b.name) as unknown as ParamRow | undefined;
    if (cur && !b.overwrite) throw new HttpError(409, `Parameter ${b.name} already exists. Choose "overwrite" to make a new version.`);
    // A new version keeps the key it had unless another is chosen (it used to fall back to the default).
    const key = b.type === 'SecureString' ? (b.kmsKey || (cur?.type === 'SecureString' ? cur.kms_key : null) || DEFAULT_ALIAS) : null;
    const stored = key ? await this.kms().seal(key, b.value) : b.value;
    const version = (cur?.version ?? 0) + 1;
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      if (cur) this.db.prepare('UPDATE parameters SET type = ?, value = ?, kms_key = ?, version = ?, description = ?, updated_at = ?, updated_by = ? WHERE name = ?').run(b.type, stored, key, version, b.description ?? cur.description, now, by, b.name);
      else this.db.prepare('INSERT INTO parameters (name, type, value, kms_key, version, description, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(b.name, b.type, stored, key, version, b.description ?? '', now, by);
      this.db.prepare('INSERT INTO parameter_versions (name, version, value, created_at, created_by) VALUES (?, ?, ?, ?, ?)').run(b.name, version, stored, now, by);
      this.db.prepare('DELETE FROM parameter_versions WHERE name = ? AND version <= ?').run(b.name, version - 20); // keep 20 versions
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return this.get(b.name, false);
  }

  history(name: string): ParamVersionView[] {
    const r = this.row(name);
    return (this.db.prepare('SELECT * FROM parameter_versions WHERE name = ? ORDER BY version DESC').all(name) as { version: number; value: string; created_at: number; created_by: string }[])
      .map((v) => ({ version: v.version, value: r.type === 'SecureString' ? null : v.value, createdAt: v.created_at, by: v.created_by }));
  }

  remove(name: string): void { this.row(name); this.db.prepare('DELETE FROM parameters WHERE name = ?').run(name); }
}

// ================================================================== Secrets Manager
export class SecretStore {
  private db: Db;
  private kms: () => Kms;
  constructor(db: Db, kms: () => Kms) { this.db = db; this.kms = kms; }

  private row(name: string): SecretRow {
    const r = this.db.prepare('SELECT * FROM secrets WHERE name = ?').get(name) as unknown as SecretRow | undefined;
    if (!r) throw new HttpError(404, `Secret ${name} does not exist.`);
    return r;
  }
  exists(name: string): boolean { return !!this.db.prepare('SELECT 1 FROM secrets WHERE name = ?').get(name); }

  private versions(name: string): SecretVersionRow[] {
    return this.db.prepare('SELECT * FROM secret_versions WHERE secret = ? ORDER BY created_at DESC, rowid DESC').all(name) as unknown as SecretVersionRow[];
  }
  /** Id of the AWSCURRENT version (changes on every new value; used to know when workloads must restart). */
  currentId(name: string): string | null { return this.versions(name).find((v) => (JSON.parse(v.stages) as string[]).includes('AWSCURRENT'))?.version_id ?? null; }

  view(r: SecretRow, usedBy: string[]): SecretView {
    return {
      name: r.name, description: r.description, kmsKey: r.kms_key, updatedAt: r.updated_at, lastRotatedAt: r.last_rotated_at, usedBy,
      versions: this.versions(r.name).slice(0, 10).map((v) => ({ id: v.version_id, stages: JSON.parse(v.stages) as string[], createdAt: v.created_at })),
    };
  }
  list(): SecretRow[] { return this.db.prepare('SELECT * FROM secrets ORDER BY name').all() as unknown as SecretRow[]; }
  get(name: string): SecretRow { return this.row(name); }

  async create(b: { name: string; value?: string; generate?: number; description?: string; kmsKey?: string | null }): Promise<SecretRow> {
    const c = checkSecretName(b.name);
    if (!c.ok) throw new HttpError(400, `Name: ${c.error}`);
    if (this.exists(b.name)) throw new HttpError(409, `Secret ${b.name} already exists. Put a new value instead.`);
    const value = b.value ?? generatePassword(b.generate ?? 24);
    if (!value) throw new HttpError(400, 'Value: enter one, or let HomeCloud generate a password.');
    const now = Date.now();
    this.db.prepare('INSERT INTO secrets (name, description, kms_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(b.name, b.description ?? '', b.kmsKey || DEFAULT_ALIAS, now, now);
    await this.putValue(b.name, value, false);
    return this.row(b.name);
  }

  /** New AWSCURRENT version; the previous one becomes AWSPREVIOUS (older ones keep no stage). */
  async putValue(name: string, value: string, rotated: boolean): Promise<string> {
    const r = this.row(name);
    if (value.length > 16_384) throw new HttpError(400, 'Value: up to 16 KB.');
    const enc = await this.kms().seal(r.kms_key, value);
    const id = randomUUID();
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      for (const v of this.versions(name)) {
        const st = JSON.parse(v.stages) as string[];
        const next = st.includes('AWSCURRENT') ? ['AWSPREVIOUS'] : [];
        this.db.prepare('UPDATE secret_versions SET stages = ? WHERE secret = ? AND version_id = ?').run(JSON.stringify(next), name, v.version_id);
      }
      this.db.prepare("INSERT INTO secret_versions (secret, version_id, value_enc, stages, created_at) VALUES (?, ?, ?, '[\"AWSCURRENT\"]', ?)").run(name, id, enc, now);
      this.db.prepare(`UPDATE secrets SET updated_at = ?${rotated ? ', last_rotated_at = ?' : ''} WHERE name = ?`).run(...(rotated ? [now, now, name] : [now, name]));
      const old = this.versions(name).slice(10).map((v) => v.version_id);
      for (const o of old) this.db.prepare('DELETE FROM secret_versions WHERE secret = ? AND version_id = ?').run(name, o);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return id;
  }

  async rotate(name: string): Promise<string> { return this.putValue(name, generatePassword(24), true); }

  async value(name: string, stage: 'AWSCURRENT' | 'AWSPREVIOUS' = 'AWSCURRENT'): Promise<string> {
    this.row(name);
    const v = this.versions(name).find((x) => (JSON.parse(x.stages) as string[]).includes(stage));
    if (!v) throw new HttpError(404, `Secret ${name} has no ${stage} version.`);
    return this.kms().open(v.value_enc);
  }

  /** One field of a JSON secret (secret:name#field), or the whole value. */
  async field(name: string, key: string | null): Promise<string> {
    const v = await this.value(name);
    if (!key) return v;
    let j: Record<string, unknown>;
    try { j = JSON.parse(v) as Record<string, unknown>; } catch { throw new HttpError(400, `Secret ${name} isn't JSON, so it has no field "${key}".`); }
    if (!(key in j)) throw new HttpError(404, `Secret ${name} has no field "${key}".`);
    return String(j[key]);
  }

  remove(name: string): void { this.row(name); this.db.prepare('DELETE FROM secrets WHERE name = ?').run(name); }
}

// ================================================================== SNS topics
export class TopicStore {
  private db: Db;
  constructor(db: Db) { this.db = db; }

  list(): TopicView[] {
    const topics = this.db.prepare('SELECT * FROM topics ORDER BY name').all() as { id: string; name: string; created_at: number }[];
    return topics.map((t) => this.view(t));
  }
  private view(t: { id: string; name: string; created_at: number }): TopicView {
    return {
      id: t.id, name: t.name, createdAt: t.created_at,
      subscriptions: (this.db.prepare('SELECT * FROM subscriptions WHERE topic_id = ?').all(t.id) as { id: string; protocol: SubProtocol; endpoint: string }[]).map((s) => ({ id: s.id, protocol: s.protocol, endpoint: s.endpoint })),
      deliveries: (this.db.prepare('SELECT * FROM deliveries WHERE topic_id = ? ORDER BY ts DESC, rowid DESC LIMIT 20').all(t.id) as { ts: number; to_endpoint: string; ok: number; detail: string }[]).map((x) => ({ ts: x.ts, to: x.to_endpoint, ok: !!x.ok, detail: x.detail })),
    };
  }
  get(idOrName: string): TopicView {
    const t = this.db.prepare('SELECT * FROM topics WHERE id = ? OR name = ?').get(idOrName, idOrName) as { id: string; name: string; created_at: number } | undefined;
    if (!t) throw new HttpError(404, `Topic ${idOrName} does not exist.`);
    return this.view(t);
  }
  create(name: string): TopicView {
    const c = checkSimpleName(name, 'topic');
    if (!c.ok) throw new HttpError(400, `Name: ${c.error}`);
    if (this.db.prepare('SELECT 1 FROM topics WHERE name = ?').get(name)) throw new HttpError(409, `Topic ${name} already exists.`);
    const id = rid('topic');
    this.db.prepare('INSERT INTO topics (id, name, created_at) VALUES (?, ?, ?)').run(id, name, Date.now());
    return this.get(id);
  }
  subscribe(topicId: string, protocol: SubProtocol, endpoint: string): TopicView {
    const t = this.get(topicId);
    if (protocol === 'http' && !/^https?:\/\/\S+$/.test(endpoint)) throw new HttpError(400, 'Endpoint: an http(s):// URL.');
    if (protocol === 'phone') endpoint = 'your ntfy topic';
    if (t.subscriptions.some((s) => s.protocol === protocol && s.endpoint === endpoint)) throw new HttpError(409, 'That subscription already exists.');
    this.db.prepare('INSERT INTO subscriptions (id, topic_id, protocol, endpoint) VALUES (?, ?, ?, ?)').run(rid('sub'), t.id, protocol, endpoint);
    return this.get(t.id);
  }
  unsubscribe(subId: string): void { this.db.prepare('DELETE FROM subscriptions WHERE id = ?').run(subId); }
  logDelivery(topicId: string, to: string, ok: boolean, detail: string): void {
    this.db.prepare('INSERT INTO deliveries (topic_id, ts, to_endpoint, ok, detail) VALUES (?, ?, ?, ?, ?)').run(topicId, Date.now(), to, ok ? 1 : 0, detail.slice(0, 200));
    this.db.prepare('DELETE FROM deliveries WHERE topic_id = ? AND ts < ?').run(topicId, Date.now() - 7 * 86_400_000);
  }
  remove(id: string): void { this.get(id); this.db.prepare('DELETE FROM topics WHERE id = ?').run(id); }
}

// ================================================================== AppConfig
export class AppConfigStore {
  private db: Db;
  constructor(db: Db) { this.db = db; }

  list(): AppConfigView[] {
    const apps = this.db.prepare('SELECT * FROM appconfig_apps ORDER BY name').all() as { id: string; name: string }[];
    return apps.map((a) => this.view(a.id));
  }
  view(appId: string): AppConfigView {
    const a = this.db.prepare('SELECT * FROM appconfig_apps WHERE id = ? OR name = ?').get(appId, appId) as { id: string; name: string } | undefined;
    if (!a) throw new HttpError(404, `Application ${appId} does not exist.`);
    const envs = this.db.prepare('SELECT * FROM appconfig_envs WHERE app_id = ? ORDER BY name').all(a.id) as { id: string; name: string }[];
    const profiles = this.db.prepare('SELECT * FROM appconfig_profiles WHERE app_id = ? ORDER BY name').all(a.id) as { id: string; name: string; type: 'json' | 'flags' }[];
    return {
      id: a.id, name: a.name,
      environments: envs.map((e) => ({ id: e.id, name: e.name, deployment: this.deployment(e.id) })),
      profiles: profiles.map((p) => {
        const vs = this.db.prepare('SELECT number, created_at FROM appconfig_versions WHERE profile_id = ? ORDER BY number DESC').all(p.id) as { number: number; created_at: number }[];
        return { id: p.id, name: p.name, type: p.type, latest: vs[0]?.number ?? 0, versions: vs.map((v) => ({ number: v.number, createdAt: v.created_at })) };
      }),
    };
  }
  createApp(name: string, envs: string[]): AppConfigView {
    const c = checkSimpleName(name, 'application');
    if (!c.ok) throw new HttpError(400, `Name: ${c.error}`);
    if (this.db.prepare('SELECT 1 FROM appconfig_apps WHERE name = ?').get(name)) throw new HttpError(409, `Application ${name} already exists.`);
    const id = rid('app');
    this.db.prepare('INSERT INTO appconfig_apps (id, name, created_at) VALUES (?, ?, ?)').run(id, name, Date.now());
    for (const e of envs.length ? envs : ['production']) this.addEnv(id, e);
    return this.view(id);
  }
  addEnv(appId: string, name: string): void {
    const c = checkSimpleName(name, 'environment');
    if (!c.ok) throw new HttpError(400, `Environment: ${c.error}`);
    this.db.prepare('INSERT INTO appconfig_envs (id, app_id, name) VALUES (?, ?, ?)').run(rid('env'), appId, name);
  }
  addProfile(appId: string, name: string, type: 'json' | 'flags', content: string): AppConfigView {
    const c = checkSimpleName(name, 'profile');
    if (!c.ok) throw new HttpError(400, `Profile: ${c.error}`);
    const id = rid('prof');
    this.db.exec('BEGIN'); // an invalid first version must not leave an empty profile behind
    try {
      this.db.prepare('INSERT INTO appconfig_profiles (id, app_id, name, type) VALUES (?, ?, ?, ?)').run(id, appId, name, type);
      this.newVersion(id, content);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    return this.view(appId);
  }
  /** Validates the content (JSON; flags = { name: { enabled: bool, ... } }) and stores it as the next version. */
  newVersion(profileId: string, content: string): number {
    const p = this.db.prepare('SELECT * FROM appconfig_profiles WHERE id = ?').get(profileId) as { id: string; type: 'json' | 'flags' } | undefined;
    if (!p) throw new HttpError(404, 'That configuration profile does not exist.');
    let j: unknown;
    try { j = JSON.parse(content); } catch (e) { throw new HttpError(400, `Content isn't valid JSON: ${(e as Error).message.slice(0, 100)}`); }
    if (p.type === 'flags') {
      if (typeof j !== 'object' || j === null || Array.isArray(j)) throw new HttpError(400, 'Feature flags: an object like {"new-checkout": {"enabled": true}}.');
      for (const [k, v] of Object.entries(j as Record<string, unknown>)) {
        if (typeof v !== 'object' || v === null || typeof (v as { enabled?: unknown }).enabled !== 'boolean') throw new HttpError(400, `Flag "${k}" needs "enabled": true or false.`);
      }
    }
    if (content.length > 65_536) throw new HttpError(400, 'Content: up to 64 KB.');
    const n = ((this.db.prepare('SELECT MAX(number) AS n FROM appconfig_versions WHERE profile_id = ?').get(profileId) as { n: number | null }).n ?? 0) + 1;
    this.db.prepare('INSERT INTO appconfig_versions (profile_id, number, content, created_at) VALUES (?, ?, ?, ?)').run(profileId, n, content, Date.now());
    return n;
  }
  deployment(envId: string): DeploymentView | null {
    const d = this.db.prepare('SELECT * FROM appconfig_deployments WHERE env_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(envId) as
      { id: string; profile_id: string; version: number; previous: number | null; strategy: DeploymentView['strategy']; percent: number; state: DeploymentView['state']; started_at: number } | undefined;
    return d ? { id: d.id, profileId: d.profile_id, version: d.version, previous: d.previous, strategy: d.strategy, percent: d.percent, state: d.state, startedAt: d.started_at } : null;
  }
  /** Start a deployment. linear-25: 25 % more clients every step (advance() runs every 10 s). */
  deploy(envId: string, profileId: string, version: number, strategy: DeploymentView['strategy']): DeploymentView {
    const cur = this.served(envId, profileId);
    if (!this.db.prepare('SELECT 1 FROM appconfig_versions WHERE profile_id = ? AND number = ?').get(profileId, version)) throw new HttpError(404, `Version ${version} does not exist.`);
    const live = this.deployment(envId);
    if (live && live.state === 'rolling') throw new HttpError(409, 'A deployment is still rolling out in this environment. Wait for it, or roll it back.');
    const id = rid('dep');
    const now = Date.now();
    this.db.prepare('INSERT INTO appconfig_deployments (id, env_id, profile_id, version, previous, strategy, percent, state, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, envId, profileId, version, cur, strategy, strategy === 'all-at-once' ? 100 : 25, strategy === 'all-at-once' ? 'complete' : 'rolling', now, now);
    return this.deployment(envId)!;
  }
  advance(stepMs = 10_000): void {
    const rows = this.db.prepare("SELECT * FROM appconfig_deployments WHERE state = 'rolling'").all() as { id: string; percent: number; updated_at: number }[];
    for (const r of rows) {
      if (Date.now() - r.updated_at < stepMs) continue;
      const p = Math.min(100, r.percent + 25);
      this.db.prepare('UPDATE appconfig_deployments SET percent = ?, state = ?, updated_at = ? WHERE id = ?').run(p, p >= 100 ? 'complete' : 'rolling', Date.now(), r.id);
    }
  }
  rollback(envId: string): DeploymentView {
    const d = this.deployment(envId);
    if (!d) throw new HttpError(409, 'Nothing has been deployed here yet.');
    this.db.prepare("UPDATE appconfig_deployments SET state = 'rolled-back', updated_at = ? WHERE id = ?").run(Date.now(), d.id);
    return this.deployment(envId)!;
  }
  /** Version a profile is served at in an environment (before the latest deployment), or null. */
  private served(envId: string, profileId: string): number | null {
    const d = this.db.prepare("SELECT * FROM appconfig_deployments WHERE env_id = ? AND profile_id = ? AND state != 'rolled-back' ORDER BY started_at DESC, rowid DESC LIMIT 1").get(envId, profileId) as { version: number } | undefined;
    return d?.version ?? null;
  }
  /** What a client gets: during a gradual deployment, a stable share of clients (by id) sees the new version. */
  resolve(app: string, env: string, profile: string, clientId: string): { version: number; content: string; type: string } {
    const a = this.db.prepare('SELECT id FROM appconfig_apps WHERE name = ? OR id = ?').get(app, app) as { id: string } | undefined;
    if (!a) throw new HttpError(404, `Application ${app} does not exist.`);
    const e = this.db.prepare('SELECT id FROM appconfig_envs WHERE app_id = ? AND name = ?').get(a.id, env) as { id: string } | undefined;
    const p = this.db.prepare('SELECT id, type FROM appconfig_profiles WHERE app_id = ? AND name = ?').get(a.id, profile) as { id: string; type: string } | undefined;
    if (!e || !p) throw new HttpError(404, `No ${!e ? `environment ${env}` : `profile ${profile}`} in ${app}.`);
    const d = this.db.prepare('SELECT * FROM appconfig_deployments WHERE env_id = ? AND profile_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(e.id, p.id) as
      { version: number; previous: number | null; percent: number; state: string } | undefined;
    if (!d) throw new HttpError(404, `Nothing deployed for ${app}/${env}/${profile} yet.`);
    const bucket = parseInt(createHash('sha256').update(clientId).digest('hex').slice(0, 8), 16) % 100;
    const v = d.state === 'rolled-back' ? d.previous : d.state === 'complete' || bucket < d.percent ? d.version : d.previous;
    if (v === null) throw new HttpError(404, 'This deployment was rolled back and there is no earlier version.');
    const row = this.db.prepare('SELECT content FROM appconfig_versions WHERE profile_id = ? AND number = ?').get(p.id, v) as { content: string };
    return { version: v, content: row.content, type: p.type };
  }
  removeApp(id: string): void { this.view(id); this.db.prepare('DELETE FROM appconfig_apps WHERE id = ?').run(id); }
}

// ================================================================== API keys (IAM-lite)
export class ApiKeyStore {
  private db: Db;
  private kms: () => Kms;
  private cache = new Map<string, { secret: string; scopes: string[]; owner: string; at: number }>();
  constructor(db: Db, kms: () => Kms) { this.db = db; this.kms = kms; }

  list(owner: string): ApiKeyView[] {
    return (this.db.prepare('SELECT * FROM api_keys WHERE owner = ? ORDER BY created_at').all(owner) as { id: string; label: string; scopes: string; created_at: number; last_used_at: number | null }[])
      .map((k) => ({ id: k.id, label: k.label, scopes: JSON.parse(k.scopes) as string[], createdAt: k.created_at, lastUsedAt: k.last_used_at }));
  }
  /** The secret is returned once. It is stored KMS-encrypted (SigV4 needs the server to know it, like AWS IAM). */
  async create(owner: string, label: string, scopes: string[]): Promise<{ id: string; secret: string }> {
    if (!label.trim() || label.length > 40) throw new HttpError(400, 'Label: 1–40 characters.');
    const bad = scopes.filter((s) => !(API_SCOPES as readonly string[]).includes(s));
    if (bad.length || scopes.length === 0) throw new HttpError(400, `Scopes: pick from ${API_SCOPES.join(', ')}.`);
    const id = `HCAK${randomBytes(8).toString('hex').toUpperCase()}`;
    // Never starting with "-": command lines (hc, aws) take that for an option.
    let secret = '';
    do secret = randomBytes(30).toString('base64url'); while (secret.startsWith('-'));
    const enc = await this.kms().seal(DEFAULT_ALIAS, secret);
    this.db.prepare('INSERT INTO api_keys (id, label, secret_enc, scopes, owner, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, label.trim(), enc, JSON.stringify(scopes), owner, Date.now());
    return { id, secret };
  }
  /** For signature checks. Cached for 60 s so each request doesn't need KMS. */
  async lookup(id: string): Promise<{ secret: string; scopes: string[]; owner: string } | null> {
    const c = this.cache.get(id);
    if (c && Date.now() - c.at < 60_000) return c;
    const r = this.db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as { secret_enc: string; scopes: string; owner: string } | undefined;
    if (!r) return null;
    const v = { secret: await this.kms().open(r.secret_enc), scopes: JSON.parse(r.scopes) as string[], owner: r.owner, at: Date.now() };
    this.cache.set(id, v);
    return v;
  }
  touch(id: string): void { this.db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(Date.now(), id); }
  remove(owner: string, id: string): void {
    if (!this.db.prepare('SELECT 1 FROM api_keys WHERE id = ? AND owner = ?').get(id, owner)) throw new HttpError(404, 'That key does not exist.');
    this.db.prepare('DELETE FROM api_keys WHERE id = ?').run(id);
    this.cache.delete(id);
  }
}
