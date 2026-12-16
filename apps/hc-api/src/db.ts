// SQLite through Node's built-in driver (node:sqlite), so there's no native module to compile.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const MIGRATIONS: string[] = [
  `CREATE TABLE users (
     id INTEGER PRIMARY KEY,
     username TEXT NOT NULL UNIQUE,
     pass_hash TEXT NOT NULL,
     totp_secret TEXT,
     totp_enrolled INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL
   );
   CREATE TABLE sessions (
     id_hash TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     totp_ok INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     last_seen INTEGER NOT NULL
   );
   CREATE TABLE audit_log (
     id INTEGER PRIMARY KEY,
     ts INTEGER NOT NULL,
     actor TEXT NOT NULL,
     action TEXT NOT NULL,
     resource TEXT,
     result TEXT NOT NULL,
     source TEXT,
     detail TEXT
   );
   CREATE INDEX audit_ts ON audit_log (ts DESC);
   CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,

  // Networks. IDs look like AWS (vpc-1a2b3c4d). Subnets are realised as Docker bridges by the reconciler.
  `CREATE TABLE vpcs (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL UNIQUE,
     cidr TEXT NOT NULL,
     tags TEXT NOT NULL DEFAULT '{}',
     created_at INTEGER NOT NULL
   );
   CREATE TABLE subnets (
     id TEXT PRIMARY KEY,
     vpc_id TEXT NOT NULL REFERENCES vpcs(id) ON DELETE RESTRICT,
     name TEXT NOT NULL,
     cidr TEXT NOT NULL,
     type TEXT NOT NULL CHECK (type IN ('public', 'private', 'data')),
     state TEXT NOT NULL DEFAULT 'pending',
     state_detail TEXT,
     docker_network_id TEXT,
     tags TEXT NOT NULL DEFAULT '{}',
     created_at INTEGER NOT NULL,
     UNIQUE (vpc_id, name)
   );
   CREATE TABLE security_groups (
     id TEXT PRIMARY KEY,
     vpc_id TEXT NOT NULL REFERENCES vpcs(id) ON DELETE RESTRICT,
     name TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL,
     UNIQUE (vpc_id, name)
   );
   CREATE TABLE sg_rules (
     id TEXT PRIMARY KEY,
     sg_id TEXT NOT NULL REFERENCES security_groups(id) ON DELETE CASCADE,
     protocol TEXT NOT NULL CHECK (protocol IN ('tcp', 'udp', 'icmp', 'all')),
     port_from INTEGER,
     port_to INTEGER,
     source TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT ''
   );
   CREATE TABLE sg_attachments (
     sg_id TEXT NOT NULL REFERENCES security_groups(id) ON DELETE CASCADE,
     subnet_id TEXT NOT NULL REFERENCES subnets(id) ON DELETE CASCADE,
     PRIMARY KEY (sg_id, subnet_id)
   );`,

  // Compute. Instances and service copies are containers kept in line by the compute reconciler.
  `CREATE TABLE instances (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     image TEXT NOT NULL,
     size TEXT NOT NULL,
     subnet_id TEXT NOT NULL REFERENCES subnets(id) ON DELETE RESTRICT,
     port INTEGER,
     cmd TEXT,
     desired TEXT NOT NULL DEFAULT 'running' CHECK (desired IN ('running', 'stopped', 'terminated')),
     state TEXT NOT NULL DEFAULT 'pending',
     state_detail TEXT,
     container_id TEXT,
     ip TEXT,
     restarts TEXT NOT NULL DEFAULT '[]',
     restart_count INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     started_at INTEGER,
     terminated_at INTEGER
   );
   CREATE UNIQUE INDEX instances_live_name ON instances (name) WHERE desired != 'terminated';
   CREATE TABLE services (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL UNIQUE,
     subnet_id TEXT NOT NULL REFERENCES subnets(id) ON DELETE RESTRICT,
     port INTEGER,
     health_path TEXT NOT NULL DEFAULT '/',
     desired_count INTEGER NOT NULL,
     revision INTEGER NOT NULL DEFAULT 1,
     state TEXT NOT NULL DEFAULT 'scaling',
     state_detail TEXT,
     replacements TEXT NOT NULL DEFAULT '[]',
     deleting INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL
   );
   CREATE TABLE service_revisions (
     service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
     rev INTEGER NOT NULL,
     image TEXT NOT NULL,
     size TEXT NOT NULL,
     cmd TEXT,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (service_id, rev)
   );`,

  // Storage. Buckets live in Garage; HomeCloud keeps share links and volumes.
  `CREATE TABLE share_links (
     id TEXT PRIMARY KEY,
     token_hash TEXT NOT NULL UNIQUE,
     bucket TEXT NOT NULL,
     object_key TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     created_by TEXT NOT NULL,
     downloads INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE volumes (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL UNIQUE,
     quota_bytes INTEGER NOT NULL,
     used_bytes INTEGER,
     used_at INTEGER,
     instance_id TEXT REFERENCES instances(id) ON DELETE SET NULL,
     mount_path TEXT,
     state TEXT NOT NULL DEFAULT 'available',
     created_at INTEGER NOT NULL
   );`,

  // Alarms, evaluated by hc-api every 30 s against VictoriaMetrics.
  `CREATE TABLE alarms (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     kind TEXT NOT NULL,
     target TEXT,
     query TEXT NOT NULL,
     comparison TEXT NOT NULL CHECK (comparison IN ('>', '>=', '<', '<=')),
     threshold REAL NOT NULL,
     for_minutes INTEGER NOT NULL,
     enabled INTEGER NOT NULL DEFAULT 1,
     state TEXT NOT NULL DEFAULT 'NO DATA',
     state_since INTEGER NOT NULL,
     breach_since INTEGER,
     last_value REAL,
     last_eval_at INTEGER,
     created_at INTEGER NOT NULL
   );
   CREATE TABLE alarm_history (
     alarm_id TEXT NOT NULL REFERENCES alarms(id) ON DELETE CASCADE,
     ts INTEGER NOT NULL,
     from_state TEXT NOT NULL,
     to_state TEXT NOT NULL,
     value REAL,
     note TEXT NOT NULL DEFAULT ''
   );
   CREATE INDEX alarm_history_ts ON alarm_history (alarm_id, ts DESC);`,

  // App services. Values of SecureString parameters, secrets and API key secrets are envelope-encrypted
  // with KMS (local-kms); only ciphertext is stored here.
  `ALTER TABLE instances ADD COLUMN env TEXT NOT NULL DEFAULT '{}';
   ALTER TABLE service_revisions ADD COLUMN env TEXT NOT NULL DEFAULT '{}';
   ALTER TABLE vpcs ADD COLUMN endpoints INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE alarms ADD COLUMN topic_id TEXT;
   CREATE TABLE parameters (
     name TEXT PRIMARY KEY, type TEXT NOT NULL CHECK (type IN ('String', 'StringList', 'SecureString')),
     value TEXT NOT NULL, kms_key TEXT, version INTEGER NOT NULL, description TEXT NOT NULL DEFAULT '',
     updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL
   );
   CREATE TABLE parameter_versions (
     name TEXT NOT NULL REFERENCES parameters(name) ON DELETE CASCADE, version INTEGER NOT NULL,
     value TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL, PRIMARY KEY (name, version)
   );
   CREATE TABLE secrets (
     name TEXT PRIMARY KEY, description TEXT NOT NULL DEFAULT '', kms_key TEXT NOT NULL,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_rotated_at INTEGER
   );
   CREATE TABLE secret_versions (
     secret TEXT NOT NULL REFERENCES secrets(name) ON DELETE CASCADE, version_id TEXT NOT NULL,
     value_enc TEXT NOT NULL, stages TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, PRIMARY KEY (secret, version_id)
   );
   CREATE TABLE topics (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
   CREATE TABLE subscriptions (
     id TEXT PRIMARY KEY, topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
     protocol TEXT NOT NULL CHECK (protocol IN ('phone', 'sqs', 'http')), endpoint TEXT NOT NULL
   );
   CREATE TABLE deliveries (topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE, ts INTEGER NOT NULL, to_endpoint TEXT NOT NULL, ok INTEGER NOT NULL, detail TEXT NOT NULL);
   CREATE TABLE appconfig_apps (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
   CREATE TABLE appconfig_envs (id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES appconfig_apps(id) ON DELETE CASCADE, name TEXT NOT NULL, UNIQUE (app_id, name));
   CREATE TABLE appconfig_profiles (
     id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES appconfig_apps(id) ON DELETE CASCADE, name TEXT NOT NULL,
     type TEXT NOT NULL CHECK (type IN ('json', 'flags')), UNIQUE (app_id, name)
   );
   CREATE TABLE appconfig_versions (
     profile_id TEXT NOT NULL REFERENCES appconfig_profiles(id) ON DELETE CASCADE, number INTEGER NOT NULL,
     content TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (profile_id, number)
   );
   CREATE TABLE appconfig_deployments (
     id TEXT PRIMARY KEY, env_id TEXT NOT NULL REFERENCES appconfig_envs(id) ON DELETE CASCADE,
     profile_id TEXT NOT NULL REFERENCES appconfig_profiles(id) ON DELETE CASCADE, version INTEGER NOT NULL, previous INTEGER,
     strategy TEXT NOT NULL, percent INTEGER NOT NULL, state TEXT NOT NULL, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
   );
   CREATE TABLE api_keys (
     id TEXT PRIMARY KEY, label TEXT NOT NULL, secret_enc TEXT NOT NULL, scopes TEXT NOT NULL,
     owner TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER
   );`,

  // Stacks (our CloudFormation).
  `CREATE TABLE stacks (
     id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, template TEXT NOT NULL, parameters TEXT NOT NULL DEFAULT '{}',
     status TEXT NOT NULL, status_reason TEXT, outputs TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
   );
   CREATE TABLE stack_resources (
     stack_id TEXT NOT NULL REFERENCES stacks(id) ON DELETE CASCADE, logical_id TEXT NOT NULL, type TEXT NOT NULL,
     physical_id TEXT, props TEXT NOT NULL, attrs TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL,
     reason TEXT NOT NULL DEFAULT '', seq INTEGER NOT NULL, PRIMARY KEY (stack_id, logical_id)
   );
   CREATE TABLE stack_events (
     stack_id TEXT NOT NULL REFERENCES stacks(id) ON DELETE CASCADE, ts INTEGER NOT NULL, logical_id TEXT NOT NULL,
     type TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT ''
   );`,
  // 8 · Indexes for the lists the Console polls (performance review 2026-12-12): an instance's/service's Events tab
  // (every 5 s), a stack's events (every 1.5–10 s) and a topic's deliveries scanned whole tables before.
  `CREATE INDEX IF NOT EXISTS audit_resource ON audit_log (resource, id DESC);
   CREATE INDEX IF NOT EXISTS stack_events_stack ON stack_events (stack_id, ts DESC);
   CREATE INDEX IF NOT EXISTS deliveries_topic ON deliveries (topic_id, ts DESC);`,
  // 9 · Assistant (ADR-0010): doc chunks and their embeddings (float32 BLOB). Rebuilt from the docs any time.
  `CREATE TABLE assistant_chunks (
     id INTEGER PRIMARY KEY, source TEXT NOT NULL, heading TEXT NOT NULL, text TEXT NOT NULL,
     hash TEXT NOT NULL UNIQUE, model TEXT NOT NULL, embedding BLOB NOT NULL
   );`,
  // 10 · Users, DNS records, Auto Scaling (ADR-0011/0012). New tables only, no ALTER: a user without a user_access row is an admin (everyone
  // before this). Invites store only the token's hash. DNS records you add; Auto Scaling groups for services.
  `CREATE TABLE user_access (
     user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
     role TEXT NOT NULL CHECK (role IN ('admin', 'viewer')), disabled INTEGER NOT NULL DEFAULT 0,
     invited_by TEXT, updated_at INTEGER NOT NULL
   );
   CREATE TABLE invites (
     id_hash TEXT PRIMARY KEY, username TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin', 'viewer')),
     created_by TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER
   );
   CREATE TABLE dns_records (
     id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, type TEXT NOT NULL CHECK (type IN ('ALIAS', 'CNAME', 'A')),
     target TEXT NOT NULL, vpc_id TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL
   );
   CREATE TABLE scaling_groups (
     id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, service_id TEXT NOT NULL UNIQUE, min_count INTEGER NOT NULL,
     max_count INTEGER NOT NULL, target_cpu INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
     last_scale_at INTEGER, last_reason TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL
   );`,
  // 11 · Signed-in devices: one row per browser and user (key_hash = hash of its hc_device cookie), and which session
  // runs on which. New tables only, so the previous version still works on this database after a rollback.
  `CREATE TABLE devices (
     id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, key_hash TEXT NOT NULL,
     label TEXT NOT NULL, name TEXT, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL,
     UNIQUE (user_id, key_hash)
   );
   CREATE TABLE session_devices (
     session_hash TEXT PRIMARY KEY REFERENCES sessions(id_hash) ON DELETE CASCADE,
     device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE
   );
   CREATE INDEX session_devices_device ON session_devices (device_id);`,
];
/** How many migrations this version has (CI labels images with it; the updater compares it with the live DB). */
export const MIGRATION_COUNT = MIGRATIONS.length;

export type Db = DatabaseSync;

export function openDb(dataDir: string, file = 'hc.db'): Db {
  let path = ':memory:';
  if (dataDir !== ':memory:') {
    mkdirSync(dataDir, { recursive: true });
    path = join(dataDir, file);
  }
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (v INTEGER NOT NULL)');
  const row = db.prepare('SELECT v FROM schema_version').get() as { v: number } | undefined;
  let v = row?.v ?? 0;
  if (!row) db.prepare('INSERT INTO schema_version (v) VALUES (0)').run();
  for (; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]!);
      db.prepare('UPDATE schema_version SET v = ?').run(v + 1);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return db;
}

export function getSetting<T>(db: Db, key: string, fallback: T): T {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as T) : fallback;
}

export function setSetting(db: Db, key: string, value: unknown): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}
