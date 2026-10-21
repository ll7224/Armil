import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Append-only: an applied migration must never be edited, only followed by a new one.
export const MIGRATIONS: ReadonlyArray<{ version: number; sql: string }> = [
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
  {
    version: 3,
    sql: `
      -- SQLite cannot alter CHECK constraints, so both tables are rebuilt to add needs_attention.
      CREATE TABLE work_items_v3 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        template TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        background TEXT,
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'needs_attention', 'completed', 'failed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO work_items_v3 SELECT * FROM work_items;
      DROP TABLE work_items;
      ALTER TABLE work_items_v3 RENAME TO work_items;
      CREATE INDEX work_items_project ON work_items (project_id, created_at);

      CREATE TABLE stage_tasks_v3 (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL REFERENCES work_items (id),
        seq INTEGER NOT NULL,
        stage_key TEXT NOT NULL,
        capability TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('blocked', 'ready', 'claimed', 'needs_attention', 'completed', 'failed')),
        owner TEXT,
        lease_expires_at INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        result TEXT,
        error TEXT,
        attention_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (work_item_id, seq)
      );
      INSERT INTO stage_tasks_v3 (id, work_item_id, seq, stage_key, capability, status, owner, lease_expires_at,
                                  attempts, result, error, created_at, updated_at)
        SELECT id, work_item_id, seq, stage_key, capability, status, owner, lease_expires_at,
               attempts, result, error, created_at, updated_at FROM stage_tasks;
      DROP TABLE stage_tasks;
      ALTER TABLE stage_tasks_v3 RENAME TO stage_tasks;
      CREATE INDEX stage_tasks_claimable ON stage_tasks (status, lease_expires_at);

      CREATE TABLE core_lock (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        owner TEXT NOT NULL,
        pid INTEGER NOT NULL,
        hostname TEXT NOT NULL,
        heartbeat_at INTEGER NOT NULL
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
  // Table rebuilds need foreign keys off; the pragma is a no-op inside a transaction, so toggle it around them.
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    for (const migration of pending) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(migration.sql);
        const violations = db.prepare('PRAGMA foreign_key_check').all();
        if (violations.length > 0) throw new Error(`外键校验失败: ${JSON.stringify(violations.slice(0, 3))}`);
        db.exec(`PRAGMA user_version = ${migration.version}`);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw new Error(`数据库迁移 v${migration.version} 失败`, { cause: error });
      }
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
  return { db, backupPath };
}
