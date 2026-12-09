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

  // Phase 2: networks. IDs look like AWS (vpc-1a2b3c4d). Subnets are realised as Docker bridges by the reconciler.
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
];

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
