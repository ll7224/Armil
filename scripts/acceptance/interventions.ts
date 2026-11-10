/**
 * 验收：介入记录与协调开销 (`pnpm acceptance:interventions`)
 *
 * PC-06 要求记录「催办、人工转述、必要审批、失败介入」的次数与原始记录，另报协调调用开销。
 * 只读核心数据库，按类别列出每一条的出处（表、id、时间），不做「改善比例」——没有可比基线时不计算。
 * 迁移前的旧数据库缺少的表自动跳过。
 * 用法：pnpm acceptance:interventions [--since 2026-11-06T00:00:00Z] [--json]
 */
import { loadConfig, openReadOnly, parseFlags } from './shared.js';

interface Entry { source: string; id: string; at: string; detail: string }

const { flags } = parseFlags(process.argv.slice(2));
const since = flags.get('since') ?? '';
const config = await loadConfig();
const db = openReadOnly(config);
const hasTable = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const hasColumn = (table: string, column: string) => hasTable(table) && (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === column);
const rows = (sql: string, ...params: Array<string | number>) => db.prepare(sql).all(...params) as Array<Record<string, string | number | null>>;
/** 人作出的决定：桌面端为 admin，飞书为 feishu:<名字>；连带作废与系统动作没有决定人 */
const human = (by: unknown) => typeof by === 'string' && (by === 'admin' || by.startsWith('feishu:'));

const categories: Record<'urge' | 'context' | 'approval' | 'intervention', Entry[]> = { urge: [], context: [], approval: [], intervention: [] };

/** 已按标签计入的总协调消息 id：由它生成的追加要求（client_key 为 coordination:<消息 id>）不再重复计入 */
const countedMessages = new Set<string>();
// 总协调消息上的标签（PC-05）
if (hasColumn('coordination_messages', 'label')) {
  for (const row of rows("SELECT id, label, label_source, created_at, body FROM coordination_messages WHERE role = 'admin' AND label IS NOT NULL AND created_at >= ?", since)) {
    const key = row.label === 'approval' ? 'approval' : row.label === 'other' ? undefined : row.label as keyof typeof categories;
    if (key) countedMessages.add(String(row.id));
    if (key) categories[key].push({ source: `协调消息（${row.label_source === 'auto' ? '自动标注' : '你标注'}）`, id: String(row.id), at: String(row.created_at), detail: String(row.body).slice(0, 80) });
  }
}
// 人工转述：管理员亲自登记的关系（总协调登记的不算你转述）
if (hasTable('work_item_relations')) {
  for (const row of rows("SELECT id, kind, reason, origin, created_at FROM work_item_relations WHERE origin = 'admin' AND created_at >= ?", since))
    categories.context.push({ source: `你登记的${row.kind === 'depends_on' ? '前置依赖' : '资料关联'}`, id: String(row.id), at: String(row.created_at), detail: String(row.reason).slice(0, 80) });
}
// 必要审批：人作出的门禁、越界请求、澄清、项目方案、改变方案、关系安排决定
for (const row of rows('SELECT id, gate, status, decided_by, decided_at FROM gate_approvals WHERE decided_at >= ?', since))
  if (human(row.decided_by)) categories.approval.push({ source: `门禁审批（${row.gate}）`, id: String(row.id), at: String(row.decided_at), detail: String(row.status) });
if (hasColumn('escalations', 'decided_by')) for (const row of rows('SELECT id, kind, status, subject, decided_by, decided_at FROM escalations WHERE decided_at >= ?', since))
  if (human(row.decided_by)) categories.approval.push({ source: `越界请求（${row.kind}）`, id: String(row.id), at: String(row.decided_at), detail: `${row.status}：${String(row.subject).slice(0, 60)}` });
if (hasColumn('product_artifacts', 'answered_by')) for (const row of rows("SELECT id, version, answered_by, answered_at FROM product_artifacts WHERE kind = 'clarification' AND answered_at >= ?", since))
  if (human(row.answered_by)) categories.approval.push({ source: '回答澄清', id: String(row.id), at: String(row.answered_at), detail: `第 ${row.version} 轮` });
if (hasColumn('project_plans', 'decided_by')) for (const row of rows('SELECT id, version, status, decided_by, decided_at FROM project_plans WHERE decided_at >= ?', since))
  if (human(row.decided_by)) categories.approval.push({ source: '项目方案', id: String(row.id), at: String(row.decided_at), detail: `第 ${row.version} 版 ${row.status}` });
if (hasTable('work_item_instructions')) for (const row of rows('SELECT id, status, decided_by, updated_at FROM work_item_instructions WHERE decided_by IS NOT NULL AND updated_at >= ?', since))
  if (human(row.decided_by)) categories.approval.push({ source: '改变方案', id: String(row.id), at: String(row.updated_at), detail: String(row.status) });
if (hasTable('work_item_relations')) for (const row of rows('SELECT id, status, decided_by, updated_at FROM work_item_relations WHERE decided_by IS NOT NULL AND updated_at >= ?', since))
  if (human(row.decided_by)) categories.approval.push({ source: '关系安排', id: String(row.id), at: String(row.updated_at), detail: String(row.status) });
// 失败介入：受阻任务的重试 / 停止，以及你追加的执行要求
for (const row of rows("SELECT seq, created_at, payload FROM events WHERE type = 'work_item.controlled' AND created_at >= ?", since)) {
  const payload = JSON.parse(String(row.payload)) as { workItemId: string; action: string; actor: string; note?: string };
  if (human(payload.actor)) categories.intervention.push({ source: payload.action === 'retry' ? '重试受阻任务' : '停止任务', id: `事件 ${row.seq}`, at: String(row.created_at), detail: `${payload.workItemId}${payload.note ? `：${payload.note.slice(0, 60)}` : ''}` });
}
if (hasTable('work_item_instructions')) for (const row of rows("SELECT id, work_item_id, mode, body, actor, created_at, client_key FROM work_item_instructions WHERE created_at >= ?", since)) {
  // 由关系自动追加的（relation:<id>）不是你的介入；经总协调委托的已按那条消息计入
  const key = String(row.client_key);
  if (human(row.actor) && !key.startsWith('relation:') && !countedMessages.has(key.replace(/^coordination:/, '')))
    categories.intervention.push({ source: `追加要求（${row.mode === 'replan' ? '改变方案' : '补充约束'}）`, id: String(row.id), at: String(row.created_at), detail: String(row.body).slice(0, 80) });
}

// 协调调用开销（D21：只统计，费用未知单列）
const coordination = hasColumn('model_usage', 'scope')
  ? db.prepare(`SELECT COUNT(*) AS calls, COALESCE(SUM(cost_micros), 0) AS micros, SUM(CASE WHEN cost_micros IS NULL THEN 1 ELSE 0 END) AS unpriced,
      COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens), 0) AS tokens FROM model_usage WHERE scope = 'coordination' AND created_at >= ?`).get(since) as Record<string, number>
  : undefined;
const followups = hasTable('coordination_followups')
  ? Object.fromEntries(rows('SELECT status, COUNT(*) AS n FROM coordination_followups WHERE created_at >= ? GROUP BY status', since).map(r => [r.status, r.n]))
  : undefined;
db.close();

const report = {
  since: since || '全部',
  counts: { 催办: categories.urge.length, 人工转述: categories.context.length, 必要审批: categories.approval.length, 失败介入: categories.intervention.length },
  coordination: coordination ? { calls: coordination.calls, costUsd: coordination.micros / 1e6, unpricedCalls: coordination.unpriced ?? 0, tokens: coordination.tokens } : '数据库还没有协调用量记录（迁移前）',
  followups: followups ?? '数据库还没有后台跟进（迁移前）',
  entries: categories,
  note: '改善比例需要可比的历史或受控基线，这里不计算。',
};
if (flags.has('json')) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`统计范围：${report.since}`);
  for (const [name, list] of [['催办', categories.urge], ['人工转述', categories.context], ['必要审批', categories.approval], ['失败介入', categories.intervention]] as const) {
    console.log(`\n${name}：${list.length} 次`);
    for (const entry of list) console.log(`  ${entry.at}  ${entry.source}  ${entry.id}  ${entry.detail}`);
  }
  console.log(`\n协调调用：${typeof report.coordination === 'string' ? report.coordination : `${report.coordination.calls} 次，按官方价折算 $${report.coordination.costUsd.toFixed(6)}，费用未知 ${report.coordination.unpricedCalls} 次，token ${report.coordination.tokens}`}`);
  console.log(`后台跟进：${typeof report.followups === 'string' ? report.followups : JSON.stringify(report.followups)}`);
  console.log(`\n${report.note}`);
}
