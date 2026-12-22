/**
 * 运维：迁移核心到另一台主机 (`pnpm center:migrate`)
 *
 * PC-06 的迁移顺序：记录当前运行版本 / 路径与活动任务 → 停止旧核心写入 → 一致性备份数据库与执行资料 →
 * 在新主机恢复并启动 → 验证健康后再切换偃师。回退不能用旧数据库覆盖切换后新产生的任务与决定。
 *
 *   pnpm center:migrate record [--out <文件>]        记录当前状态（核心可以在运行，只读）
 *   pnpm center:migrate check-stopped                确认旧核心已停止写入（锁的持有进程已退出）；仍在运行时退出码 1
 *   pnpm center:migrate changes-since --at <时间>     列出某时间之后新增或变化的数据：回退时据此人工补回
 *
 * 数据库只能前向迁移：旧版本代码打不开新版本的数据库。回退的做法见 docs/deployment.md。
 */
import { execFileSync } from 'node:child_process';
import { realpathSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname } from 'node:path';
import { processAlive } from '../../src/task-center/process-identity.js';
import { loadConfig, openReadOnly, parseFlags } from './shared.js';

const { positional, flags } = parseFlags(process.argv.slice(2));
const [command] = positional;
const config = await loadConfig();
const db = openReadOnly(config);
const lock = db.prepare('SELECT owner, pid, hostname, heartbeat_at FROM core_lock WHERE id = 1').get() as { owner: string; pid: number; hostname: string; heartbeat_at: number } | undefined;
const hasTable = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const rows = (sql: string, ...params: string[]) => db.prepare(sql).all(...params) as Array<Record<string, unknown>>;

/** 正在运行的核心的代码目录与版本：按锁里的 pid 找进程命令行 */
function runningVersion(): { command?: string; codeDir?: string; gitHead?: string; label?: string } {
  if (!lock || lock.hostname !== hostname() || !processAlive(lock.pid)) return {};
  const commandLine = execFileSync('ps', ['-o', 'command=', '-p', String(lock.pid)], { encoding: 'utf8' }).trim();
  const codeDir = /(\S+?)\/src\/task-center\/main\.ts/.exec(commandLine)?.[1];
  if (!codeDir) return { command: commandLine };
  // 只有代码目录本身是 git 仓库的根时才读提交号：部署目录常是放在别的仓库工作区里的副本，
  // 向上找到的是外层仓库的 HEAD，不是正在运行的版本
  let gitHead: string | undefined;
  try {
    const top = execFileSync('git', ['-C', codeDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (realpathSync(top) === realpathSync(codeDir)) gitHead = execFileSync('git', ['-C', codeDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch { /* 不是 git 仓库 */ }
  // 部署目录的名字（例如 release-pr136-20261103）作为版本标识
  const label = basename(codeDir) === 'src' ? basename(dirname(codeDir)) : basename(codeDir);
  return { command: commandLine, codeDir, label, ...(gitHead ? { gitHead } : {}) };
}

if (command === 'record') {
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  const active = rows("SELECT id, project_id, title, status, updated_at FROM work_items WHERE status NOT IN ('completed', 'failed') ORDER BY updated_at")
    .map(item => ({ ...item, stages: rows('SELECT stage_key, status, attempts, owner FROM stage_tasks WHERE work_item_id = ? ORDER BY seq', String(item.id)) }));
  const record = {
    recordedAt: new Date().toISOString(), host: hostname(), dataDir: config.dataDir, schemaVersion: version,
    core: lock ? { owner: lock.owner, pid: lock.pid, hostname: lock.hostname, heartbeatAt: new Date(lock.heartbeat_at).toISOString(), ...runningVersion() } : '没有核心持有锁',
    activeWorkItems: active,
    lastEventSeq: (db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get() as { seq: number } | undefined)?.seq ?? 0,
  };
  const text = `${JSON.stringify(record, null, 2)}\n`;
  if (flags.get('out')) { writeFileSync(flags.get('out')!, text, { mode: 0o600 }); console.log(`已记录到 ${flags.get('out')}`); } else process.stdout.write(text);
  console.error(`活动会话 ${active.length} 个，数据库 v${version}`);
} else if (command === 'check-stopped') {
  const alive = lock && lock.hostname === hostname() && processAlive(lock.pid);
  if (alive) { console.error(`❌ 旧核心仍在运行（pid ${lock!.pid}）。先停止它（服务管理器或 Ctrl+C），再备份。`); process.exit(1); }
  if (lock && lock.hostname !== hostname()) { console.error(`⚠️  锁属于另一台主机 ${lock.hostname}，这里无法确认它已停止；请到那台主机上确认。`); process.exit(1); }
  console.log('✅ 旧核心已停止写入。');
} else if (command === 'changes-since') {
  const at = flags.get('at');
  if (!at) throw new Error('缺少 --at <切换时间>，例如 --at 2026-11-07T10:00:00Z');
  const section = (name: string, sql: string) => ({ name, rows: rows(sql, at) });
  const sections = [
    section('新创建的会话', 'SELECT id, project_id, title, status, created_at FROM work_items WHERE created_at >= ? ORDER BY created_at'),
    section('状态变化的会话', 'SELECT id, project_id, title, status, updated_at FROM work_items WHERE updated_at >= ? AND created_at < updated_at ORDER BY updated_at'),
  ];
  for (const { name, rows: list } of sections) {
    console.log(`\n## ${name}（${list.length}）`);
    for (const row of list) console.log(`- ${JSON.stringify(row)}`);
  }
} else {
  console.error('用法：pnpm center:migrate <record|check-stopped|changes-since> [--out 文件] [--at 时间]');
  process.exit(2);
}
db.close();
