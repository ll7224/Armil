/**
 * 运维：一致性备份 (`pnpm center:backup`)
 *
 * 数据库用 VACUUM INTO 导出一份一致的副本（核心运行中也可以，只读连接不阻塞核心写入），
 * 再对副本做完整性检查。--with-data 时把执行资料（日志、尝试记录、恢复现场、仓库镜像、worktree、桌面接入覆盖）
 * 一起打包；迁移时请先停止旧核心再带 --with-data 备份，否则资料与数据库不是同一时刻。
 * 用法：pnpm center:backup [--out <目录> | --root <目录> [--keep <份数>]] [--with-data]
 *   --out 写到指定目录（必须是新目录）；--root 在根目录下按时间戳新建子目录，--keep 只保留最近几份（定时备份用）
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, mkdtempSync, renameSync, lstatSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { processAlive } from '../../src/core/process-identity.js';
import { loadConfig, openReadOnly, parseFlags } from '../acceptance/shared.js';

const sha256 = (path: string) => new Promise<string>((ok, fail) => {
  const hash = createHash('sha256');
  createReadStream(path).on('data', chunk => hash.update(chunk)).on('end', () => ok(hash.digest('hex'))).on('error', fail);
});

const { flags } = parseFlags(process.argv.slice(2));
const config = await loadConfig();
const dataDir = realpathSync(config.dataDir);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const root = flags.get('root') ? resolve(flags.get('root')!) : undefined;
if (flags.has('out') && root) throw new Error('--out 与 --root 不能同时使用');
const requested = resolve(flags.get('out') ?? join(root ?? join(dataDir, '..', 'backups'), stamp));
const insideData = (path: string) => path === dataDir || path.startsWith(dataDir + sep);
if (insideData(requested)) throw new Error('备份目录须在数据目录之外');
const keep = Number(flags.get('keep') ?? 0);
if (!Number.isSafeInteger(keep) || keep < 0) throw new Error('--keep 需要非负整数');
mkdirSync(dirname(requested), { recursive: true, mode: 0o700 });
const parent = realpathSync(dirname(requested));
const out = join(parent, basename(requested));
if (insideData(out)) throw new Error('备份目录须在数据目录之外');
if (existsSync(out)) throw new Error(`备份目录已存在：${out}`);
const format = 'agent-os-backup-v1';

function rotate(): void {
  const fileMatches = (dir: string, name: string, meta: { path?: string; bytes?: number }) => {
    const path = join(dir, name);
    const file = lstatSync(path);
    return meta.path === path && file.isFile() && file.size === meta.bytes;
  };
  const completed = readdirSync(parent, { withFileTypes: true }).filter(entry => {
    if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(entry.name)) return false;
    const dir = join(parent, entry.name);
    try {
      const manifestPath = join(dir, 'manifest.json');
      if (!lstatSync(manifestPath).isFile()) return false;
      const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
      return m.format === format && m.dataDir === dataDir && m.db?.integrity === 'ok' && fileMatches(dir, 'task-center.db', m.db)
        && (!m.data || fileMatches(dir, 'data.tar.gz', m.data));
    } catch { return false; }
  }).map(entry => entry.name).sort().reverse();
  for (const name of completed.slice(keep)) rmSync(join(parent, name), { recursive: true, force: true });
}

const staging = mkdtempSync(join(parent, '.backup-'));
try {
  const dbCopy = join(staging, 'task-center.db');
  const db = openReadOnly(config);
  let core;
  try {
    const lock = db.prepare('SELECT owner, pid, hostname, heartbeat_at FROM core_lock WHERE id = 1').get() as { owner: string; pid: number; hostname: string; heartbeat_at: number } | undefined;
    if (lock) core = { owner: lock.owner, pid: lock.pid, hostname: lock.hostname, heartbeatAt: new Date(lock.heartbeat_at).toISOString(), running: lock.hostname === hostname() && processAlive(lock.pid) };
    db.prepare('VACUUM INTO ?').run(dbCopy);
  } finally { db.close(); }
  chmodSync(dbCopy, 0o600);
  const copy = new DatabaseSync(dbCopy, { readOnly: true });
  let version: number;
  try {
    const integrity = String(copy.prepare('PRAGMA integrity_check').get()?.integrity_check);
    if (integrity !== 'ok') throw new Error(`数据库完整性检查失败：${integrity}`);
    version = Number(copy.prepare('PRAGMA user_version').get()?.user_version);
  } finally { copy.close(); }

  let data: { path: string; bytes: number } | undefined;
  if (flags.has('with-data')) {
    if (core?.running) console.warn('核心仍在运行：执行资料与数据库副本不是同一时刻。迁移前请先停止核心再备份。');
    const archive = join(staging, 'data.tar.gz');
    // 只过滤根目录自有文件。工作区、恢复现场内的普通数据库和 snapshots 目录必须保留。
    const entries = readdirSync(dataDir, { encoding: 'buffer' }).filter(entry => {
      const name = entry.toString('utf8');
      return !['task-center.db', 'task-center.db-wal', 'task-center.db-shm', 'snapshots'].includes(name) && !/^backup-v\d+-\d+\.db$/.test(name);
    });
    const paths = Buffer.concat(entries.flatMap(name => [Buffer.from('./'), name, Buffer.from('\0')]));
    execFileSync('tar', ['-czf', archive, '--null', '-T', '-'], { cwd: dataDir, input: paths });
    chmodSync(archive, 0o600);
    data = { path: join(out, 'data.tar.gz'), bytes: statSync(archive).size };
  }

  const manifest = {
    format, createdAt: new Date().toISOString(), host: hostname(), dataDir, schemaVersion: version, core,
    db: { path: join(out, 'task-center.db'), bytes: statSync(dbCopy).size, sha256: await sha256(dbCopy), integrity: 'ok' },
    ...(data ? { data } : {}),
    desktopSetup: existsSync(join(dataDir, 'desktop-setup.json')) ? (data ? '已包含在 data.tar.gz' : '仅备份数据库，未包含') : '没有',
  };
  writeFileSync(join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  renameSync(staging, out);
  if (root && keep > 0) rotate();
  console.log(`备份完成：${out}`);
  console.log(`数据库 v${version}，${manifest.db.bytes} 字节，完整性 ok${data ? `；执行资料 ${data.bytes} 字节` : ''}`);
} finally { rmSync(staging, { recursive: true, force: true }); }
