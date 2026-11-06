/**
 * 验收：故障注入 (`pnpm acceptance:fault`)
 *
 * 在指定节点杀掉核心或 Worker 容器，验证接续行为。用法：
 *   pnpm acceptance:fault kill-core      --when <条件> [--item <工作项 id>] [--delay-ms <毫秒>]
 *   pnpm acceptance:fault kill-container --when stage-claimed:<阶段> [--item <工作项 id>] [--delay-ms <毫秒>]
 *   pnpm acceptance:fault watch          [--interval-ms 500]
 * 条件（只认脚本启动之后才出现的匹配，避免误伤已经过了这一步的任务）：
 *   stage-claimed:<阶段>   某阶段被认领执行中，例如 stage-claimed:develop
 *   op-pending:<种类>      外部操作已落「准备」记录、结果未确认（push / pull_request / merge / release）
 *   op-done:<种类>         外部操作已确认完成
 *   gate-pending:<门禁>    门禁审批待定（plan / merge / release）
 *   gate-approved:<门禁>   门禁审批已批准、尚未执行
 *   instruction:<状态>     运行中纠正的要求到了某状态：pausing（已阻挡、等旧执行退出）/ applied（已应用、新尝试未开始）
 *   coordination-action:done  总协调的动作已执行、回复还没写回对话（持久动作与回复之间）
 *   remote-stop:requested  远端停止命令已发出、还没收到回执
 * watch 持续监视：同一阶段同时有两个运行中的容器（双重认领）即报警，Ctrl+C 结束时汇总。
 * kill-core 用 SIGKILL 模拟崩溃（不走正常停机），之后由你手动重新运行 pnpm start:center 观察接续。
 */
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { DockerCli } from '../../src/task-center/docker.js';
import { loadConfig, openReadOnly, parseFlags, sleep } from './shared.js';

/** 一次匹配：命中的行的唯一键，以及（阶段类条件）对应的阶段 id */
interface Match {
  key: string;
  workItemId: string;
  stageId?: string;
}

/**
 * 把条件翻译成查询；返回当前所有匹配。
 * @throws 条件格式不认识时
 */
function matcher(condition: string): (db: DatabaseSync, item?: string) => Match[] {
  const [kind, arg] = condition.split(':');
  if (!arg) throw new Error(`条件 ${condition} 缺少参数，例如 stage-claimed:develop`);
  const filterItem = (rows: Match[], item?: string) => rows.filter(row => !item || row.workItemId === item);
  switch (kind) {
    case 'stage-claimed':
      // 每次认领 attempts +1，键带上尝试次数：同一阶段下一次认领算新的匹配
      return (db, item) => filterItem((db.prepare(`
        SELECT id || ':' || attempts AS key, work_item_id AS workItemId, id AS stageId FROM stage_tasks WHERE status = 'claimed' AND stage_key = ?
      `).all(arg) as unknown as Match[]), item);
    case 'op-pending':
    case 'op-done':
      return (db, item) => filterItem((db.prepare(`
        SELECT key || ':' || status AS key, work_item_id AS workItemId FROM external_operations WHERE kind = ? AND status = ?
      `).all(arg, kind === 'op-pending' ? 'pending' : 'done') as unknown as Match[]), item);
    case 'gate-pending':
    case 'gate-approved':
      return (db, item) => filterItem((db.prepare(`
        SELECT id || ':' || status AS key, work_item_id AS workItemId, stage_id AS stageId FROM gate_approvals WHERE gate = ? AND status = ?
      `).all(arg, kind === 'gate-pending' ? 'pending' : 'approved') as unknown as Match[]), item);
    case 'instruction':
      return (db, item) => filterItem((db.prepare(`
        SELECT id || ':' || status AS key, target_work_item_id AS workItemId, stopped_stage_id AS stageId FROM work_item_instructions WHERE status = ?
      `).all(arg) as unknown as Match[]), item);
    case 'coordination-action':
      if (arg !== 'done') throw new Error('coordination-action 只支持 done');
      return (db, item) => filterItem((db.prepare(`
        SELECT a.message_id AS key, COALESCE(json_extract(a.result, '$.workItemId'), '') AS workItemId FROM coordination_actions a
        JOIN coordination_messages m ON m.id = a.message_id WHERE a.status = 'done' AND m.status = 'processing'
      `).all() as unknown as Match[]), item);
    case 'remote-stop':
      if (arg !== 'requested') throw new Error('remote-stop 只支持 requested');
      return (db, item) => filterItem((db.prepare(`
        SELECT attempt_key AS key, work_item_id AS workItemId, stage_id AS stageId FROM remote_stop_requests WHERE confirmed_at IS NULL
      `).all() as unknown as Match[]), item);
    default:
      throw new Error(`不认识的条件 ${condition}`);
  }
}

/** 轮询直到出现一个脚本启动后才有的匹配 */
async function waitFor(db: DatabaseSync, condition: string, item: string | undefined, intervalMs: number): Promise<Match> {
  const query = matcher(condition);
  const baseline = new Set(query(db, item).map(match => match.key));
  console.log(`[fault] 等待 ${condition}${item ? `（工作项 ${item}）` : ''}；已存在的 ${baseline.size} 个匹配忽略`);
  for (;;) {
    const fresh = query(db, item).find(match => !baseline.has(match.key));
    if (fresh) return fresh;
    await sleep(intervalMs);
  }
}

/** SIGKILL 当前持有数据库锁的核心进程；锁不在本机时拒绝 */
function killCore(db: DatabaseSync): void {
  const lock = db.prepare('SELECT owner, pid, hostname FROM core_lock WHERE id = 1').get() as { owner: string; pid: number; hostname: string } | undefined;
  if (!lock) throw new Error('数据库里没有核心锁：核心没有在运行');
  if (lock.hostname !== hostname()) throw new Error(`核心运行在另一台机器 ${lock.hostname} 上，不能从这里杀掉`);
  process.kill(lock.pid, 'SIGKILL');
  console.log(`[fault] 已 SIGKILL 核心 pid ${lock.pid}（${lock.owner}）`);
}

/** 强制停止某阶段（或某工作项）当前运行中的 Worker 容器 */
async function killContainers(match: Match): Promise<void> {
  const docker = new DockerCli();
  const labels: Record<string, string> = match.stageId ? { 'agent-os.stage': match.stageId } : { 'agent-os.work-item': match.workItemId };
  const running = (await docker.findByLabel(labels)).filter(container => container.state === 'running');
  if (running.length === 0) {
    console.log('[fault] 没有找到运行中的容器（可能是 core / direct 引擎的阶段，或容器尚未启动）');
    return;
  }
  for (const container of running) {
    await docker.kill(container.name);
    console.log(`[fault] 已 kill 容器 ${container.name}`);
  }
}

/** 持续监视同一阶段是否同时有两个运行中的容器 */
async function watch(intervalMs: number): Promise<void> {
  const violations: string[] = [];
  let polls = 0;
  process.on('SIGINT', () => {
    console.log(`\n[watch] 共检查 ${polls} 次，发现 ${violations.length} 次双重执行${violations.length ? `：\n${violations.join('\n')}` : ''}`);
    process.exit(violations.length ? 1 : 0);
  });
  console.log('[watch] 开始监视同一阶段的并发容器，Ctrl+C 结束并汇总');
  for (;;) {
    const output = execFileSync('docker', ['ps', '--filter', 'label=agent-os.managed=true', '--format', '{{.Label "agent-os.stage"}}\t{{.Names}}'], { encoding: 'utf8' });
    const byStage = new Map<string, string[]>();
    for (const line of output.trim().split('\n').filter(Boolean)) {
      const [stage, name] = line.split('\t') as [string, string];
      byStage.set(stage, [...(byStage.get(stage) ?? []), name]);
    }
    for (const [stage, names] of byStage) {
      if (names.length < 2) continue;
      const message = `${new Date().toISOString()} 阶段 ${stage} 同时运行 ${names.join('、')}`;
      violations.push(message);
      console.error(`[watch] ❌ ${message}`);
    }
    polls++;
    await sleep(intervalMs);
  }
}

const { positional, flags } = parseFlags(process.argv.slice(2));
const [command] = positional;
const intervalMs = Number(flags.get('interval-ms') ?? 100);

if (command === 'watch') {
  await watch(Number(flags.get('interval-ms') ?? 500));
} else if (command === 'kill-core' || command === 'kill-container') {
  const condition = flags.get('when');
  if (!condition) throw new Error('缺少 --when <条件>');
  const config = await loadConfig();
  const db = openReadOnly(config);
  const match = await waitFor(db, condition, flags.get('item'), intervalMs);
  console.log(`[fault] 命中：工作项 ${match.workItemId}${match.stageId ? `，阶段 ${match.stageId}` : ''}`);
  const delay = Number(flags.get('delay-ms') ?? 0);
  if (delay > 0) await sleep(delay);
  if (command === 'kill-core') killCore(db);
  else await killContainers(match);
  db.close();
} else {
  console.error('用法：pnpm acceptance:fault <kill-core|kill-container|watch> [--when 条件] [--item 工作项] [--delay-ms 毫秒]');
  process.exit(2);
}
