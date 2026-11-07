/**
 * PC-03（#144）任务关系：把一个任务固定版本的结论交给另一个任务（context），或让它等另一个任务完整完成（depends_on），可以跨项目。
 * 这里只有类型与纯函数：结论摘要、采用声明的解析、给人看的状态。存储与校验见 TaskStore 的 relation 方法。
 */
import { createHash } from 'node:crypto';
import { CORE_CAPABILITIES } from './config.js';
import { maskCodeSecrets } from './delivery-checks.js';

export type RelationKind = 'context' | 'depends_on';
export type RelationOrigin = 'admin' | 'coordination';
export type RelationStatus = 'awaiting_decision' | 'active' | 'rejected' | 'removed';

export interface WorkItemRelation {
  id: string;
  kind: RelationKind;
  sourceWorkItemId: string;
  targetWorkItemId: string;
  reason: string;
  origin: RelationOrigin;
  /** 总协调识别的技术依赖必须附依据 */
  evidence?: string;
  actor: string;
  clientKey?: string;
  status: RelationStatus;
  decidedBy?: string;
  decisionNote?: string;
  /** context：来源结论的固定版本 */
  pinned?: { stageId: string; attempt: number; digest: string; summary: string; at: string };
  /** 目标载入后来源又产生了不同的结论（只标记，不替换已载入的版本） */
  sourceChangedAt?: string;
  /** 已送达：目标的哪次尝试载入了哪个版本 */
  delivered?: { stageId: string; attempt: number; inputRevision: number; digest: string; at: string };
  /** 已采用：目标在结果里声明 CONTEXT_USED 的那次尝试 */
  adopted?: { stageId: string; attempt: number; evidence: string; at: string };
  removedReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface NewRelation {
  kind: RelationKind;
  sourceWorkItemId: string;
  targetWorkItemId: string;
  reason: string;
  evidence?: string;
  /** 会改变目标、业务优先级或交付承诺：先等管理员批准（由提出方标明，核心不做语义判断） */
  affectsCommitments?: boolean;
  clientKey?: string;
}

/** 摘要里结论正文的上限：只给相关摘要，不复制整段会话 */
export const MAX_CONCLUSION_CHARS = 6_000;

/**
 * 来源任务结论的固定版本：最后完成的阶段结果 + 交付信息与出处，打码密钥后截断；摘要哈希标识版本。
 * 不含讨论记录、方案全文之外的会话内容，也不给目标任何访问来源仓库的手段。
 */
/**
 * 结论取自哪个阶段：最后一个由 Agent 完成且有结果的阶段。
 * 交付、CI、合并、发布是核心的确定性步骤，结果只有「已推送」「已合并」「发布成功」这类记录，
 * 拿它当结论，消费方就拿不到真正的产出（例如接口格式）；交付信息另由「交付」一行给出。
 * 没有 Agent 阶段的结果时退回最后一个完成的阶段。
 */
export function conclusionStage<T extends { capability: string; status: string; result?: string | null }>(stages: T[]): T | undefined {
  const done = stages.filter(stage => stage.status === 'completed' && stage.result);
  return done.filter(stage => !CORE_CAPABILITIES.has(stage.capability) && stage.capability !== 'classify').at(-1) ?? done.at(-1);
}

export function sourceConclusion(input: {
  projectId: string; projectName?: string; title: string;
  stage: { id: string; stageKey: string; attempts: number; result: string };
  pullRequest?: { url: string; headSha: string; mergedSha?: string };
}): { summary: string; digest: string } {
  const body = maskCodeSecrets(input.stage.result);
  const truncated = body.length > MAX_CONCLUSION_CHARS;
  const summary = [
    `出处：项目 ${input.projectName ?? input.projectId}（${input.projectId}）的任务「${input.title}」，${input.stage.stageKey} 阶段第 ${input.stage.attempts} 次尝试`,
    ...(input.pullRequest ? [`交付：${input.pullRequest.url}（提交 ${(input.pullRequest.mergedSha ?? input.pullRequest.headSha).slice(0, 12)}）`] : []),
    '结论：',
    truncated ? `${body.slice(0, MAX_CONCLUSION_CHARS)}\n…（结论较长，已截断）` : body,
  ].join('\n');
  return { summary, digest: createHash('sha256').update(summary).digest('hex').slice(0, 16) };
}

/** 采用声明：结果里单独一行 CONTEXT_USED: <关系 id>，可以有多行 */
const CONTEXT_USED = /^\s*CONTEXT_USED:\s*([0-9a-f-]{8,})\s*$/gim;

/** 解析阶段结果里的采用声明；返回关系 id → 原文那一行 */
export function adoptedRelations(result: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of result.matchAll(CONTEXT_USED)) found.set(match[1].toLowerCase(), match[0].trim());
  return found;
}

/** 给人看的状态：送达与采用分开说 */
export function relationState(relation: WorkItemRelation, source?: { status: string; stoppedAt?: string }): string {
  if (relation.status === 'awaiting_decision') return '等你批准';
  if (relation.status === 'rejected') return '已拒绝';
  if (relation.status === 'removed') return `已移除${relation.removedReason ? `：${relation.removedReason}` : ''}`;
  if (relation.kind === 'depends_on') {
    if (source?.status === 'completed') return '前置已完成';
    if (source?.stoppedAt) return '前置已停止，后置不会启动';
    if (source?.status === 'failed') return '前置已失败，后置不会启动';
    return '等待前置完成';
  }
  if (relation.adopted) return `已采用（第 ${relation.adopted.attempt} 次尝试）${relation.sourceChangedAt ? '；来源之后已更新' : ''}`;
  if (relation.delivered) return `已送达第 ${relation.delivered.attempt} 次尝试，尚未声明采用${relation.sourceChangedAt ? '；来源之后已更新' : ''}`;
  if (relation.pinned) return '结论已固定，等目标下一次尝试载入';
  if (source?.stoppedAt || source?.status === 'failed') return '来源任务没有完成，没有可送达的结论';
  return '等待来源任务完成';
}
