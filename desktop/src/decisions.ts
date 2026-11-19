/**
 * 需要我决定 (Decisions)
 *
 * 把核心返回的待定门禁审批、待作答澄清、待处理越界请求与建议区候选整理成界面直接渲染的条目：
 * 需要我决定的事项在前（按创建时间先后），建议区候选在后（按评分从高到低）。
 * 这里只有纯函数，不依赖界面，便于测试。
 */
import type { PendingDecisions } from './api.js';
import type { Board } from './board.js';
import type { GateAction, GateApproval, IntakeReport, QuestionOptions } from './types.js';

/** 一条待处理事项 */
export type Decision =
  | { kind: 'clarification'; id: string; workItemId: string; workItemTitle: string; title: string; questions: string[]; options: Array<QuestionOptions | null>; createdAt: string }
  | {
    kind: 'gate'; id: string; workItemId: string; workItemTitle: string; title: string; body: string; actions: GateAction[]; createdAt: string;
    /** 哪道门禁；旧数据没有时按方案审核处理 */
    gate?: GateApproval['gate'];
    /** 合并门禁的 CI 与测试都已通过、上次合并也没有被平台拒绝：大厅里可以和同类一起合并 */
    ready?: boolean;
    /** 上次合并被平台拒绝的原因（冲突、分支保护）：核心已作废批准、按同一提交重开了审批 */
    mergeError?: string;
  }
  | { kind: 'escalation'; id: string; workItemId: string; workItemTitle: string; title: string; body: string; loopback: boolean; createdAt: string }
  /** 待批准的改变方案（运行中纠正，PC-02）：批准后载入，拒绝则按原要求继续 */
  | { kind: 'instruction'; id: string; workItemId: string; workItemTitle: string; title: string; body: string; createdAt: string }
  /** 等批准的任务关系（PC-03）：会改变目标、优先级或交付承诺，批准前不阻止也不送达 */
  | { kind: 'relation'; id: string; workItemId: string; workItemTitle: string; title: string; body: string; createdAt: string }
  | { kind: 'candidate'; id: string; projectId: string; title: string; body: string; url: string; score: number; createdAt: string }
  | {
    kind: 'intake'; id: string; projectId: string; title: string; body: string; createdAt: string;
    /** 达到天数或候选数后才能确认阈值 */
    complete: boolean;
    /** 输入框的默认值：推荐阈值，没有时用配置阈值 */
    suggested: number;
    configThreshold: number;
    rows: IntakeReport['calibration']['rows'];
  };

/** 校准表只展示这个分数以上的档位（更低的阈值几乎不会被采用） */
const MIN_SHOWN_THRESHOLD = 40;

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

/** 改变方案的决定 */
export const INSTRUCTION_ACTIONS = ['approve', 'reject'] as const;

/** 与工作项绑定的决定才有 workItemId */
export function decisionWorkItem(decision: Decision): string | undefined {
  return 'workItemId' in decision ? decision.workItemId : undefined;
}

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
      title: `合并审批：PR #${subject.prNumber}${subject.baseBranch ? ` → ${subject.baseBranch}` : ''}（提交 ${short(subject.headSha)}）`,
      body: [`CI：${ci?.state ?? '未知'}`, `测试：${testResult?.status ?? '无'}`, String(subject.prUrl ?? '')].join('\n'),
    };
  }
  return { title: `发布审批：${subject.environment ?? ''}（合并提交 ${short(subject.mergedSha)}）`, body: `流水线：${subject.workflow ?? ''}` };
}

/**
 * 合并门禁是否可以直接合并：证据里 CI 为 success、测试阶段已完成，且没有上次合并失败的记录。
 * 只用于界面分组（「N 个 PR 可以合并」）；批准仍走门禁接口，头提交变了核心会拒绝。
 */
export function mergeReady(gate: GateApproval): boolean {
  if (gate.gate !== 'merge') return false;
  const ci = gate.evidence.ci as { state?: string } | undefined;
  const testResult = gate.evidence.test as { status?: string } | null | undefined;
  return ci?.state === 'success' && testResult?.status === 'completed' && !gate.evidence.mergeError;
}

/** 整理待处理事项；工作项标题取自看板，看板里还没有时显示工作项 id */
export function toDecisions(pending: PendingDecisions, board: Board, projectName: (id: string) => string = id => id): Decision[] {
  const titleOf = (id: string) => board.items.get(id)?.title ?? id;
  const decisions: Decision[] = [
    ...pending.clarifications.map(round => ({
      kind: 'clarification' as const, id: round.id, workItemId: round.workItemId, workItemTitle: titleOf(round.workItemId),
      title: `待澄清：第 ${round.version} 轮`, questions: round.questions ?? [], options: round.questionOptions ?? [], createdAt: round.createdAt,
    })),
    ...pending.gates.map(gate => ({
      kind: 'gate' as const, id: gate.id, workItemId: gate.workItemId, workItemTitle: titleOf(gate.workItemId),
      ...describeGate(gate), actions: GATE_ACTIONS[gate.gate], createdAt: gate.createdAt, gate: gate.gate, ready: mergeReady(gate),
      ...(typeof gate.evidence.mergeError === 'string' ? { mergeError: gate.evidence.mergeError } : {}),
    })),
    ...pending.escalations.map(escalation => ({
      kind: 'escalation' as const, id: escalation.id, workItemId: escalation.workItemId, workItemTitle: titleOf(escalation.workItemId),
      title: `越界请求（${ESCALATION_KINDS[escalation.kind]}）：${escalation.subject}`, body: escalation.detail ?? '', loopback: escalation.kind === 'network' && ['localhost', '127.0.0.1', '::1'].includes(escalation.subject.toLowerCase()), createdAt: escalation.createdAt,
    })),
    ...(pending.relations ?? []).map(relation => ({
      kind: 'relation' as const, id: relation.id, workItemId: relation.targetWorkItemId, workItemTitle: titleOf(relation.targetWorkItemId),
      title: `关系安排：${relation.kind === 'depends_on' ? `「${titleOf(relation.targetWorkItemId)}」等「${titleOf(relation.sourceWorkItemId)}」完成` : `把「${titleOf(relation.sourceWorkItemId)}」的结论交给「${titleOf(relation.targetWorkItemId)}」`}`,
      body: [`原因：${relation.reason}`, ...(relation.evidence ? [`依据：${relation.evidence}`] : []),
        `提出方：${relation.origin === 'coordination' ? '总协调' : relation.actor}`, '', '提出方标明会改变目标、优先级或交付承诺。批准后生效；拒绝则不登记。'].join('\n'),
      createdAt: relation.createdAt,
    })),
    ...(pending.instructions ?? []).map(instruction => ({
      kind: 'instruction' as const, id: instruction.id, workItemId: instruction.workItemId, workItemTitle: titleOf(instruction.workItemId),
      title: `改变方案：${instruction.body.split('\n')[0].slice(0, 60)}`,
      body: [
        instruction.body,
        '',
        instruction.targetWorkItemId === instruction.workItemId
          ? '旧执行已停止，任务暂停中。批准后按新方案重新执行；拒绝则按原要求继续。'
          : '原任务已合并或完成，不会倒退。批准后执行修正任务；拒绝则不执行修正任务，原任务的发布照常。',
      ].join('\n'),
      createdAt: instruction.createdAt,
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
  return [...decisions, ...pending.intakes.map(report => intakeDecision(report, projectName)), ...suggestions];
}

/** 影子模式中的项目：进度、校准表与确认 / 跳过 */
function intakeDecision(report: IntakeReport, projectName: (id: string) => string): Decision {
  const { shadow, calibration } = report;
  const progress = shadow ? `已评分 ${shadow.scoredCandidates}/${shadow.targetCandidates} 个候选，按天数在 ${shadow.endsAt.slice(0, 10)} 结束` : '';
  return {
    kind: 'intake', id: report.projectId, projectId: report.projectId, createdAt: report.state?.startedAt ?? '',
    title: `影子模式：${projectName(report.projectId)}${shadow?.complete ? '（已可确认阈值）' : ''}`,
    body: [
      '影子模式只评分、不自动准入。你在建议区的批准 / 拒绝会作为标准答案，统计不同阈值下的误放与漏放。',
      progress,
      `已有决定：批准 ${calibration.approved}、拒绝 ${calibration.rejected}${calibration.approvedUnauthorized ? `（其中 ${calibration.approvedUnauthorized} 个批准的来源未授权，任何阈值都不会自动准入）` : ''}`,
    ].filter(Boolean).join('\n'),
    complete: Boolean(shadow?.complete),
    suggested: calibration.recommended ?? report.configThreshold,
    configThreshold: report.configThreshold,
    rows: calibration.rows.filter(row => row.threshold >= MIN_SHOWN_THRESHOLD),
  };
}
