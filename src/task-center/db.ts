import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Append-only: an applied migration must never be edited, only followed by a new one.
const MIGRATIONS: ReadonlyArray<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `
      CREATE TABLE work_items (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        template TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        background TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX work_items_project ON work_items (project_id, created_at);

      CREATE TABLE stage_tasks (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        seq INTEGER NOT NULL,
        stage_key TEXT NOT NULL,
        capability TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('blocked', 'ready', 'claimed', 'completed', 'failed')),
        owner TEXT,
        lease_expires_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        result TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (work_item_id, seq)
      );
      CREATE INDEX stage_tasks_claimable ON stage_tasks (status, lease_expires_at);
    `,
  },
  {
    version: 2,
    sql: `
      -- AUTOINCREMENT keeps seq monotonic even after old events are pruned.
      CREATE TABLE events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE admin_tokens (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
    `,
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS.at(-1)!.version;

export interface OpenDatabaseResult {
  db: DatabaseSync;
  backupPath?: string;
}

export function openDatabase(path: string): OpenDatabaseResult {
  mkdirSync(dirname(path), { recursive: true });
  const hadData = existsSync(path) && statSync(path).size > 0;
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

  const current = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  const pending = MIGRATIONS.filter(migration => migration.version > current);
  if (pending.length === 0) return { db };

  let backupPath: string | undefined;
  if (hadData) {
    backupPath = join(dirname(path), `backup-v${current}-${Date.now()}.db`);
    db.prepare('VACUUM INTO ?').run(backupPath);
  }
  for (const migration of pending) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migration.sql);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw new Error(`数据库迁移 v${migration.version} 失败`, { cause: error });
    }
  }
  return { db, backupPath };
}
