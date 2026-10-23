/**
 * 需要我决定 (Decisions)
 *
 * 把核心返回的待定门禁审批、待作答澄清、待处理越界请求与建议区候选整理成界面直接渲染的条目：
 * 需要我决定的事项在前（按创建时间先后），建议区候选在后（按评分从高到低）。
 * 这里只有纯函数，不依赖界面，便于测试。
 */
import type { PendingDecisions } from './api.js';
import type { Board } from './board.js';
import type { GateAction, GateApproval } from './types.js';

/** 一条待处理事项 */
export type Decision =
  | { kind: 'clarification'; id: string; workItemId: string; workItemTitle: string; title: string; questions: string[]; createdAt: string }
  | { kind: 'gate'; id: string; workItemId: string; workItemTitle: string; title: string; body: string; actions: GateAction[]; createdAt: string }
  | { kind: 'escalation'; id: string; workItemId: string; workItemTitle: string; title: string; body: string; createdAt: string }
  | { kind: 'candidate'; id: string; projectId: string; title: string; body: string; url: string; score: number; createdAt: string };

/** 建议区的决定 */
export const CANDIDATE_ACTIONS = ['approve', 'reject', 'rescore'] as const;
export const CANDIDATE_ACTION_LABELS: Record<(typeof CANDIDATE_ACTIONS)[number], string> = { approve: '批准开发', reject: '拒绝', rescore: '要求重评' };

/** 各门禁可用的决定：发布门禁时代码已合并，不支持「要求修改」 */
export const GATE_ACTIONS: Record<GateApproval['gate'], GateAction[]> = {
  plan: ['approve', 'request-changes', 'reject'],
  merge: ['approve', 'request-changes', 'reject', 'stop'],
  release: ['approve', 'reject', 'stop'],
};

/** 决定按钮上的文字 */
export const ACTION_LABELS: Record<GateAction, string> = {
  approve: '批准', 'request-changes': '要求修改', reject: '拒绝', stop: '停止任务',
};

/** 越界请求种类的中文名 */
const ESCALATION_KINDS = { network: '网络访问', agent: 'Agent 申请', delivery: '交付检查', repair: '修复上限' } as const;

const short = (value: unknown) => (typeof value === 'string' ? value.slice(0, 8) : '');

/** 门禁审批的标题与正文 */
function describeGate(gate: GateApproval): { title: string; body: string } {
  const { subject, evidence } = gate;
  if (gate.gate === 'plan') return { title: `方案审核：第 ${subject.version} 版`, body: String(subject.content ?? '') };
  if (gate.gate === 'merge') {
    const ci = evidence.ci as { state?: string } | undefined;
    const testResult = evidence.test as { status?: string } | null | undefined;
    return {
      title: `合并审批：PR #${subject.prNumber}（提交 ${short(subject.headSha)}）`,
      body: [`CI：${ci?.state ?? '未知'}`, `测试：${testResult?.status ?? '无'}`, String(subject.prUrl ?? '')].join('\n'),
    };
  }
  return { title: `发布审批：${subject.environment ?? ''}（合并提交 ${short(subject.mergedSha)}）`, body: `流水线：${subject.workflow ?? ''}` };
}

/** 整理待处理事项；工作项标题取自看板，看板里还没有时显示工作项 id */
export function toDecisions(pending: PendingDecisions, board: Board): Decision[] {
  const titleOf = (id: string) => board.items.get(id)?.title ?? id;
  const decisions: Decision[] = [
    ...pending.clarifications.map(round => ({
      kind: 'clarification' as const, id: round.id, workItemId: round.workItemId, workItemTitle: titleOf(round.workItemId),
      title: `待澄清：第 ${round.version} 轮`, questions: round.questions ?? [], createdAt: round.createdAt,
    })),
    ...pending.gates.map(gate => ({
      kind: 'gate' as const, id: gate.id, workItemId: gate.workItemId, workItemTitle: titleOf(gate.workItemId),
      ...describeGate(gate), actions: GATE_ACTIONS[gate.gate], createdAt: gate.createdAt,
    })),
    ...pending.escalations.map(escalation => ({
      kind: 'escalation' as const, id: escalation.id, workItemId: escalation.workItemId, workItemTitle: titleOf(escalation.workItemId),
      title: `越界请求（${ESCALATION_KINDS[escalation.kind]}）：${escalation.subject}`, body: escalation.detail ?? '', createdAt: escalation.createdAt,
    })),
  ];
  decisions.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const suggestions: Decision[] = pending.candidates.map(candidate => {
    const verdict = candidate.latestScore?.verdict;
    return {
      kind: 'candidate' as const, id: candidate.id, projectId: candidate.projectId, url: candidate.url,
      score: candidate.latestScore?.score ?? 0, createdAt: candidate.createdAt,
      title: `建议区：${candidate.repo}#${candidate.number} ${candidate.title}（评分 ${candidate.latestScore?.score ?? '—'}）`,
      body: [
        `未自动准入：${candidate.reason ?? '—'}`,
        `来源：${candidate.authorizationReason}`,
        ...(verdict ? [`清晰度：${verdict.clarity === 'clear' ? '明确' : '含糊（批准后先进入产品阶段）'}；风险：${verdict.risk}`, `理由：${verdict.reasoning}`] : []),
      ].join('\n'),
    };
  }).sort((a, b) => (b as { score: number }).score - (a as { score: number }).score);
  return [...decisions, ...suggestions];
}
