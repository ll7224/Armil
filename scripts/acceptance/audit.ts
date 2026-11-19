/**
 * 验收：事后审计 (`pnpm acceptance:audit`)
 *
 * 故障注入、重启之后运行，核对验收标准「没有重复推送、重复发布或双重认领」：
 * 1. 数据库：回放认领事件、核对外部操作与通知记录（见 invariants.ts）；
 *    以及个人研发协调代理：纠正（确认退出前不开始新尝试、载入带新控制版本）、远端停止回执、协调动作不重复派工；
 * 2. GitHub（需要已登录的 gh CLI，--no-github 跳过）：每个工作项分支 agent-os/<id> 只有一个 PR；
 *    发布工作流的手动触发运行数不多于核心记录的触发次数。
 * 有 error 时退出码为 1。只读，不改任何东西。
 * 用法：pnpm acceptance:audit [--since 2026-10-24T00:00:00Z] [--no-github]
 */
import { execFileSync } from 'node:child_process';
import type { ProjectConfig } from '../../src/task-center/config.js';
import { checkClaims, checkCoordinationActions, checkInstructions, checkNotifications, checkOperations, checkPlacements, checkRemoteStops, type ClaimEvent, type Finding, type NotificationRow, type OperationRow, type PlacementEvent, type VersionedClaim } from './invariants.js';
import { loadConfig, openReadOnly, parseFlags } from './shared.js';

const { flags } = parseFlags(process.argv.slice(2));
/** 只核对这个时间之后的工作项与发布运行，避免把以前的试验算进来 */
const since = flags.get('since');
const config = await loadConfig();
const db = openReadOnly(config);
const findings: Array<Finding & { section: string }> = [];
const add = (section: string, list: Finding[]) => findings.push(...list.map(finding => ({ ...finding, section })));

const items = new Map((db.prepare('SELECT id, project_id FROM work_items WHERE created_at >= ?').all(since ?? '') as Array<{ id: string; project_id: string }>)
  .map(row => [row.id, row.project_id]));

// 1. 认领：事件被清理过时，较早的认领无法回放
const oldest = (db.prepare('SELECT MIN(seq) AS seq FROM events').get() as { seq: number | null }).seq;
if (oldest !== null && oldest > 1) add('认领', [{ level: 'warn', message: `序号 ${oldest} 之前的事件已被清理，那部分认领无法回放` }]);
const claimEvents: ClaimEvent[] = (db.prepare(`SELECT seq, created_at, payload FROM events WHERE type = 'stage_task.updated' ORDER BY seq`).all() as Array<{ seq: number; created_at: string; payload: string }>)
  .map(row => ({ seq: row.seq, createdAt: row.created_at, stage: JSON.parse(row.payload).stageTask }))
  .filter(event => items.has(event.stage.workItemId));
add('认领', checkClaims(claimEvents));
// 远端机器（D24）：每次尝试最多派给一台机器，结果只从被指派的机器收下，作废后不再收结果
const placementEvents: PlacementEvent[] = (db.prepare(`SELECT seq, type, payload FROM events WHERE type = 'attempt.machine' ORDER BY seq`).all() as Array<{ seq: number; type: string; payload: string }>)
  .map(row => ({ seq: row.seq, type: row.type, payload: JSON.parse(row.payload) }))
  .filter(event => items.has(event.payload.workItemId));
add('远端执行', checkPlacements(placementEvents));

// 2. 外部操作
const operations: OperationRow[] = (db.prepare('SELECT key, work_item_id, kind, status, result FROM external_operations').all() as Array<Record<string, string | null>>)
  .filter(row => items.has(row.work_item_id!))
  .map(row => ({ key: row.key!, workItemId: row.work_item_id!, kind: row.kind as OperationRow['kind'], status: row.status as OperationRow['status'], ...(row.result ? { result: JSON.parse(row.result) } : {}) }));
add('外部操作', checkOperations(operations));

// 3. 通知
const notifications: NotificationRow[] = (db.prepare('SELECT key, status, attempts, last_error FROM notifications WHERE created_at >= ?').all(since ?? '') as Array<Record<string, string | number | null>>)
  .map(row => ({ key: String(row.key), status: row.status as NotificationRow['status'], attempts: Number(row.attempts), ...(row.last_error ? { lastError: String(row.last_error) } : {}) }));
add('通知', checkNotifications(notifications));

// 3b. 运行中纠正、远端停止回执与协调动作（迁移前的旧数据库没有这些表时跳过）
const hasTable = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const versionedClaims = claimEvents as unknown as VersionedClaim[];
if (hasTable('work_item_instructions')) {
  const instructions = (db.prepare('SELECT * FROM work_item_instructions').all() as Array<Record<string, string | number | null>>)
    .filter(row => items.has(String(row.target_work_item_id)))
    .map(row => ({ id: String(row.id), targetWorkItemId: String(row.target_work_item_id), status: String(row.status), controlVersion: Number(row.control_version), createdAt: String(row.created_at),
      ...(row.exit_confirmed_at ? { exitConfirmedAt: String(row.exit_confirmed_at) } : {}),
      ...(row.loaded_stage_id ? { loadedStageId: String(row.loaded_stage_id), loadedAttempt: Number(row.loaded_attempt) } : {}) }))
    // 修正任务没有旧执行，第一条不适用；只核对原任务上的要求
    .filter(row => row.targetWorkItemId === String((db.prepare('SELECT work_item_id FROM work_item_instructions WHERE id = ?').get(row.id) as { work_item_id: string }).work_item_id));
  add('运行中纠正', checkInstructions(instructions, versionedClaims));
  const stale = (db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'stage_task.stale_result'").get() as { n: number }).n;
  if (stale) console.log(`[运行中纠正] ${stale} 条迟到结果已作废（只留作记录）`);
}
if (hasTable('remote_stop_requests')) {
  const stops = (db.prepare('SELECT * FROM remote_stop_requests').all() as Array<Record<string, string | number | null>>)
    .filter(row => items.has(String(row.work_item_id)))
    .map(row => ({ attemptKey: String(row.attempt_key), stageId: String(row.stage_id), attempt: Number(row.attempt), machineId: String(row.machine_id), requestedAt: String(row.requested_at),
      ...(row.confirmed_at ? { confirmedAt: String(row.confirmed_at) } : {}) }));
  add('远端停止回执', checkRemoteStops(stops, versionedClaims));
}
if (hasTable('coordination_actions')) {
  const actions = (db.prepare('SELECT message_id, kind, status FROM coordination_actions').all() as Array<Record<string, string>>)
    .map(row => ({ messageId: row.message_id, kind: row.kind, status: row.status }));
  // 发布的工作项在背景首行记着来源消息：「总协调消息 <id>」
  const publishedFrom = (db.prepare("SELECT id, background FROM work_items WHERE background LIKE '总协调消息 %'").all() as Array<{ id: string; background: string }>)
    .filter(row => items.has(row.id))
    .map(row => ({ workItemId: row.id, messageId: /^总协调消息 (\S+)/.exec(row.background)?.[1] ?? '' }));
  add('协调动作', checkCoordinationActions(actions, publishedFrom));
}

// 4. GitHub 现状
if (!flags.has('no-github')) {
  const gh = (args: string[]) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8' })) as Array<Record<string, unknown>>;
  const projectOf = (id: string): ProjectConfig | undefined => config.projects.find(project => project.id === items.get(id));
  for (const workItemId of new Set(operations.filter(op => op.kind === 'pull_request').map(op => op.workItemId))) {
    const repo = projectOf(workItemId)?.repository;
    if (!repo) continue;
    const prs = gh(['pr', 'list', '-R', `${repo.owner}/${repo.repo}`, '--head', `agent-os/${workItemId}`, '--state', 'all', '--json', 'number']);
    if (prs.length > 1) add('GitHub', [{ level: 'error', message: `分支 agent-os/${workItemId} 有 ${prs.length} 个 PR：#${prs.map(pr => pr.number).join('、#')}` }]);
  }
  for (const project of config.projects) {
    if (!project.repository || !project.release) continue;
    const ownItems = new Set([...items].filter(([, projectId]) => projectId === project.id).map(([id]) => id));
    const triggered = operations.filter(op => op.kind === 'release' && ownItems.has(op.workItemId) && !op.result?.dispatchRejected).length;
    const runs = gh(['run', 'list', '-R', `${project.repository.owner}/${project.repository.repo}`, '--workflow', project.release.workflow,
      '--event', 'workflow_dispatch', '--limit', '100', '--json', 'databaseId,createdAt'])
      .filter(run => !since || String(run.createdAt) >= since);
    if (runs.length > triggered) add('GitHub', [{ level: 'error', message: `${project.id}：发布工作流手动运行 ${runs.length} 次，核心只记录了 ${triggered} 次触发（如有人在 GitHub 上手动触发过，请扣除后再判断）` }]);
    else console.log(`[GitHub] ${project.id}：发布工作流手动运行 ${runs.length} 次，核心记录触发 ${triggered} 次`);
  }
}
db.close();

const errors = findings.filter(finding => finding.level === 'error');
console.log(`审计范围：${since ? `${since} 之后创建的` : '全部'} ${items.size} 个工作项，${claimEvents.length} 条认领事件，${operations.length} 条外部操作，${notifications.length} 条通知`);
for (const finding of findings) console.log(`${finding.level === 'error' ? '❌' : '⚠️ '} [${finding.section}] ${finding.message}`);
console.log(errors.length ? `\n发现 ${errors.length} 处违反不变量` : '\n✅ 没有发现重复推送、重复发布或双重认领');
process.exit(errors.length ? 1 : 0);
