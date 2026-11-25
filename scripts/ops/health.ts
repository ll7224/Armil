/**
 * 运维：健康检查 (`pnpm center:health`)
 *
 * 分开报告三件事，不用有管理员权限的自修复 Agent 代替确定性恢复：
 * 1. 核心健康：接口可达、单核心锁的心跳、数据库快速检查、磁盘余量、最近一次每日快照；
 * 2. 任务进展：执行中的阶段、租约已过期还没被核对的认领；
 * 3. 待人工决定：门禁、越界请求、澄清、改变方案、关系安排、待人处理的任务。
 * 核心健康有 error 时退出码为 1（交给服务管理器或监控）；任务进展与待决定只报告。
 * 用法：pnpm center:health [--url http://127.0.0.1:7420] [--ca <CA 文件>] [--json]
 */
import { readFileSync, readdirSync, statSync, statfsSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { Agent, request } from 'node:https';
import { request as httpRequest } from 'node:http';
import { processAlive } from '../../src/core/process-identity.js';
import { SNAPSHOT_PATTERN } from '../../src/task-center/retention.js';
import { loadConfig, openReadOnly, parseFlags } from '../acceptance/shared.js';

interface Check { area: '核心健康' | '任务进展' | '待人工决定'; level: 'ok' | 'warn' | 'error' | 'info'; name: string; detail: string }

const { flags } = parseFlags(process.argv.slice(2));
const config = await loadConfig();
const checks: Check[] = [];
const add = (check: Check) => checks.push(check);
const url = flags.get('url') ?? `${config.listen.tls ? 'https' : 'http'}://${config.listen.host === '0.0.0.0' ? '127.0.0.1' : config.listen.host}:${config.listen.port}`;

// 1. 核心接口
const reachable = await new Promise<string | undefined>(done => {
  const target = new URL('/api/v1/health', url);
  const options = { timeout: 5_000, ...(target.protocol === 'https:' && flags.get('ca') ? { agent: new Agent({ ca: readFileSync(flags.get('ca')!) }) } : {}) };
  const req = (target.protocol === 'https:' ? request : httpRequest)(target, options, res => { res.resume(); done(res.statusCode === 200 ? undefined : `返回 ${res.statusCode}`); });
  req.on('timeout', () => req.destroy(new Error('5 秒内没有响应')));
  req.on('error', error => done(error.message));
  req.end();
});
add({ area: '核心健康', level: reachable ? 'error' : 'ok', name: '接口', detail: reachable ? `${url} 不可达：${reachable}` : `${url} 正常` });

const db = openReadOnly(config);
const lock = db.prepare('SELECT owner, pid, hostname, heartbeat_at FROM core_lock WHERE id = 1').get() as { owner: string; pid: number; hostname: string; heartbeat_at: number } | undefined;
if (!lock) add({ area: '核心健康', level: 'error', name: '核心锁', detail: '没有核心持有数据库锁：核心没有运行' });
else {
  const age = Date.now() - lock.heartbeat_at;
  const alive = lock.hostname === hostname() ? processAlive(lock.pid) : undefined;
  add({ area: '核心健康', level: age > config.leaseMs * 2 || alive === false ? 'error' : 'ok', name: '核心锁',
    detail: `${lock.owner}（pid ${lock.pid}，${lock.hostname}）心跳 ${Math.round(age / 1000)} 秒前${alive === false ? '，进程已退出' : ''}` });
}
const quick = (db.prepare('PRAGMA quick_check').get() as { quick_check: string }).quick_check;
add({ area: '核心健康', level: quick === 'ok' ? 'ok' : 'error', name: '数据库', detail: `quick_check：${quick}` });
const dataDir = resolve(config.dataDir);
const fs = statfsSync(dataDir);
const free = fs.bavail * fs.bsize, total = fs.blocks * fs.bsize;
add({ area: '核心健康', level: free / total < 0.02 ? 'error' : free / total < 0.1 || free < 5e9 ? 'warn' : 'ok', name: '磁盘',
  detail: `${dataDir} 所在磁盘剩余 ${(free / 1e9).toFixed(1)} GB（${Math.round((free / total) * 100)}%）` });
try {
  const snapshots = readdirSync(join(dataDir, 'snapshots'))
    .filter(file => SNAPSHOT_PATTERN.test(file))
    .map(file => statSync(join(dataDir, 'snapshots', file)).mtimeMs)
    .sort((a, b) => b - a);
  const age = snapshots[0] ? (Date.now() - snapshots[0]) / 3_600_000 : Infinity;
  add({ area: '核心健康', level: age > 36 ? 'warn' : 'ok', name: '每日快照', detail: snapshots[0] ? `最近一份 ${age.toFixed(1)} 小时前，共 ${snapshots.length} 份` : '还没有快照' });
} catch { add({ area: '核心健康', level: 'warn', name: '每日快照', detail: '还没有快照目录' }); }

// 2. 任务进展
const count = (sql: string, ...params: Array<string | number>) => (db.prepare(sql).get(...params) as { n: number }).n;
const hasTable = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
add({ area: '任务进展', level: 'info', name: '执行中', detail: `${count("SELECT COUNT(*) AS n FROM stage_tasks WHERE status = 'claimed'")} 个阶段` });
const expired = count("SELECT COUNT(*) AS n FROM stage_tasks WHERE status = 'claimed' AND lease_expires_at < ?", Date.now() - config.leaseMs);
add({ area: '任务进展', level: expired ? 'warn' : 'ok', name: '过期认领', detail: expired ? `${expired} 个认领的租约已过期一个周期仍未核对，核心可能卡住` : '没有' });

// 3. 待人工决定
const pending = {
  门禁: count("SELECT COUNT(*) AS n FROM gate_approvals WHERE status = 'pending'"),
  越界请求: count("SELECT COUNT(*) AS n FROM escalations WHERE status = 'pending'"),
  澄清: count("SELECT COUNT(*) AS n FROM product_artifacts WHERE kind = 'clarification' AND status = 'pending'"),
  改变方案: hasTable('work_item_instructions') ? count("SELECT COUNT(*) AS n FROM work_item_instructions WHERE status = 'awaiting_approval'") : 0,
  关系安排: hasTable('work_item_relations') ? count("SELECT COUNT(*) AS n FROM work_item_relations WHERE status = 'awaiting_decision'") : 0,
  待人处理: count("SELECT COUNT(*) AS n FROM work_items WHERE status = 'needs_attention'"),
};
add({ area: '待人工决定', level: 'info', name: '待决定', detail: Object.entries(pending).map(([k, v]) => `${k} ${v}`).join('，') });
db.close();

if (flags.has('json')) console.log(JSON.stringify(checks, null, 2));
else for (const area of ['核心健康', '任务进展', '待人工决定'] as const) {
  console.log(`\n${area}`);
  for (const c of checks.filter(c => c.area === area)) console.log(`  ${{ ok: '✅', warn: '⚠️ ', error: '❌', info: '·' }[c.level]} ${c.name}：${c.detail}`);
}
process.exit(checks.some(c => c.area === '核心健康' && c.level === 'error') ? 1 : 0);
