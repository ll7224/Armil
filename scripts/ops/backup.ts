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
import { chmodSync, createReadStream, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { processAlive } from '../../src/core/process-identity.js';
import { loadConfig, openReadOnly, parseFlags } from '../acceptance/shared.js';

const sha256 = (path: string) => new Promise<string>((ok, fail) => {
  const hash = createHash('sha256');
  createReadStream(path).on('data', chunk => hash.update(chunk)).on('end', () => ok(hash.digest('hex'))).on('error', fail);
});

const { flags } = parseFlags(process.argv.slice(2));
const config = await loadConfig();
const dataDir = resolve(config.dataDir);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const root = flags.get('root') ? resolve(flags.get('root')!) : undefined;
const out = resolve(flags.get('out') ?? join(root ?? join(dataDir, '..', 'backups'), stamp));
// VACUUM INTO 不覆盖已有文件：每次备份都写进一个新目录
if (existsSync(join(out, 'task-center.db'))) throw new Error(`${out} 里已有备份，请换一个目录`);
mkdirSync(out, { recursive: true, mode: 0o700 });

const db = openReadOnly(config);
const lock = db.prepare('SELECT owner, pid, hostname, heartbeat_at FROM core_lock WHERE id = 1').get() as { owner: string; pid: number; hostname: string; heartbeat_at: number } | undefined;
const coreRunning = Boolean(lock && lock.hostname === hostname() && processAlive(lock.pid));
const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
const dbCopy = join(out, 'task-center.db');
db.prepare('VACUUM INTO ?').run(dbCopy);
db.close();
// 库里有令牌哈希与用量记录：备份只给当前用户读
chmodSync(dbCopy, 0o600);
const copy = new DatabaseSync(dbCopy, { readOnly: true });
const integrity = (copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check;
copy.close();

let data: { path: string; bytes: number } | undefined;
if (flags.has('with-data')) {
  if (coreRunning) console.warn('⚠️  核心仍在运行：执行资料与数据库副本不是同一时刻。迁移前请先停止核心再备份。');
  const archive = join(out, 'data.tar.gz');
  // 数据库另有一致的副本；以前的快照与迁移前备份不再重复打包
  execFileSync('tar', ['-czf', archive, '-C', dataDir, '--exclude=*.db', '--exclude=*.db-wal', '--exclude=*.db-shm', '--exclude=snapshots', '.']);
  chmodSync(archive, 0o600);
  data = { path: archive, bytes: statSync(archive).size };
}
const manifest = {
  createdAt: new Date().toISOString(), host: hostname(), dataDir, schemaVersion: version,
  core: lock ? { owner: lock.owner, pid: lock.pid, hostname: lock.hostname, heartbeatAt: new Date(lock.heartbeat_at).toISOString(), running: coreRunning } : undefined,
  db: { path: dbCopy, bytes: statSync(dbCopy).size, sha256: await sha256(dbCopy), integrity },
  ...(data ? { data } : {}),
  desktopSetup: existsSync(join(dataDir, 'desktop-setup.json')) ? '包含在 data.tar.gz（含桌面填写的 Key，注意保管，权限 0600）' : '没有',
};
writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
// 定时备份只保留最近几份：按时间戳目录名排序，删掉更早的
const keep = Number(flags.get('keep') ?? 0);
if (root && keep > 0) {
  const backups = readdirSync(root).filter(name => /^\d{4}-\d{2}-\d{2}T/.test(name)).sort().reverse();
  for (const old of backups.slice(keep)) rmSync(join(root, old), { recursive: true, force: true });
}
console.log(`备份完成：${out}`);
console.log(`数据库 v${version}，${manifest.db.bytes} 字节，完整性 ${integrity}${data ? `；执行资料 ${data.bytes} 字节` : ''}`);
if (integrity !== 'ok') process.exit(1);
