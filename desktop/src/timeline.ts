/**
 * 任务时间线 (Timeline)
 *
 * 把一个工作项的事件历史整理成时间线条目。事件里带的是变更后的完整实体，
 * 所以要对比同一实体的前一个版本，才知道这一刻「发生了什么」：阶段被认领、完成、失败、转待人处理，
 * 门禁开出与被决定，越界请求开出与被决定，产品经理提交方案或澄清、管理员作答。
 * 没有可读变化的事件（例如只改了等待原因）不生成条目。纯函数，不依赖界面，便于测试。
 */
import { CAPABILITY_LABELS } from './agent-choice.js';
import { STAGE_LABELS } from './board.js';
import type { Escalation, GateApproval, ProductArtifact, StageTask, WorkItem } from './types.js';

/** 时间线里的一个事件（核心 /work-items/{id}/events 返回的完整事件） */
export type HistoryEvent =
  | { seq: number; createdAt: string; type: 'work_item.created'; payload: { workItem: WorkItem; stages: StageTask[] } }
  | { seq: number; createdAt: string; type: 'work_item.updated'; payload: { workItem: WorkItem & { stopReason?: string } } }
  | { seq: number; createdAt: string; type: 'stage_task.updated'; payload: { stageTask: StageTask; route?: { provider: string; model: string; engine: string; connectionId?: string } } }
  | { seq: number; createdAt: string; type: 'escalation.updated'; payload: { escalation: Escalation & { decisionNote?: string } } }
  | { seq: number; createdAt: string; type: 'gate.updated'; payload: { gate: GateApproval & { decidedBy?: string; decisionNote?: string } } }
  | { seq: number; createdAt: string; type: 'artifact.updated'; payload: { artifact: ProductArtifact } }
  | { seq: number; createdAt: string; type: 'attempt.usage_alert'; payload: { workItemId?: string; stageId: string; attempt: number; costUsd: number; tokens: number; unpricedCalls: number; reason: string } }
  | { seq: number; createdAt: string; type: 'work_item.controlled'; payload: { workItemId: string; stageId: string; attempt: number; action: 'retry' | 'stop'; actor: string; note?: string; oldAgentId?: string; newAgentId?: string; route?: { provider: string; model: string; engine: string; connectionId?: string } } }
  | { seq: number; createdAt: string; type: 'candidate.updated'; payload: { candidate: { repo: string; number: number; status: string } } }
  | { seq: number; createdAt: string; type: 'work_item.archived'; payload: { workItemId: string; archived: boolean; actor: string } }
  | { seq: number; createdAt: string; type: 'attempt.machine'; payload: { workItemId: string; stageId: string; attempt: number; machineId: string; machineName: string; action: 'assigned' | 'result' | 'voided'; reason?: string } };

/**
 * 时间线条目：
 * - actor 为说话或动手的一方：Agent id、「核心」或「你」（管理员的决定）；
 * - tone 决定条目的标记：human 为人的决定，attention 为需要人处理，failure 为失败，quiet 为例行的系统动作；
 * - detail 为可展开的长文本（执行摘要、方案正文、错误）。
 */
export interface TimelineEntry {
  seq: number;
  at: string;
  actor: string;
  tone: 'agent' | 'human' | 'attention' | 'failure' | 'quiet' | 'success';
  text: string;
  detail?: string;
}

/** 门禁的中文名 */
export const GATE_NAMES: Record<GateApproval['gate'], string> = { plan: '方案审核', merge: '合并审批', release: '发布审批' };

/** 管理员的决定在时间线里的说法 */
const GATE_DECISIONS: Partial<Record<GateApproval['status'], string>> = {
  approved: '批准了', rejected: '拒绝了', changes_requested: '要求修改', stopped: '停止了任务于',
};

const stageName = (stage: Pick<StageTask, 'stageKey'>) => STAGE_LABELS[stage.stageKey] ?? stage.stageKey;
/** 「开始」等中文动词后接拉丁字母开头的阶段名时加空格，例如「开始 CI 核对」 */
const joinZh = (verb: string, name: string) => (/^[A-Za-z0-9]/.test(name) ? `${verb} ${name}` : `${verb}${name}`);
/** 执行者：核心内置步骤（core-*）显示为「核心」，其余显示 Agent id */
export const actorOf = (agentId?: string) => (!agentId || agentId.startsWith('core-') ? '核心' : agentId);
/** 管理员显示为「你」；以后多人使用时这里改成成员名 */
/** 带选项的澄清回答的来源标注 */
const ANSWER_KIND_LABELS = { recommended: '（采纳推荐）', option: '（选项）', custom: '（自己填写）' } as const;

/** 操作者的显示：桌面端的管理员为「你」，飞书操作者为「<名字>（飞书）」 */
const person = (decidedBy?: string) => (!decidedBy || decidedBy === 'admin' ? '你'
  : decidedBy.startsWith('feishu:') ? `${decidedBy.slice('feishu:'.length)}（飞书）` : decidedBy);

export function buildTimeline(events: HistoryEvent[]): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  const stages = new Map<string, StageTask>();
  const gates = new Map<string, GateApproval>();
  const escalations = new Map<string, Escalation>();
  const artifacts = new Map<string, ProductArtifact>();
  let item: WorkItem | undefined;
  const push = (event: HistoryEvent, entry: Omit<TimelineEntry, 'seq' | 'at'>) => entries.push({ seq: event.seq, at: event.createdAt, ...entry });
  /** 同一事务里刚记过一条待处理（门禁、越界请求或澄清），阶段随之转待人处理时不再重复记一条 */
  const justAsked = (event: HistoryEvent) => {
    const last = entries.at(-1);
    return last?.tone === 'attention' && last.at === event.createdAt;
  };

  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    switch (event.type) {
      case 'work_item.created': {
        item = event.payload.workItem;
        for (const stage of event.payload.stages) stages.set(stage.id, stage);
        const source = item.source ? `由 Issue ${item.source.repo}#${item.source.number} 准入`
          : item.publishedBy?.startsWith('feishu:') ? `${item.publishedBy.slice('feishu:'.length)}在飞书发布` : '手动发布';
        const requested = Object.entries(item.requestedAgents ?? {}).map(([capability, agent]) => `${CAPABILITY_LABELS[capability] ?? capability} → ${agent}`);
        push(event, { actor: '核心', tone: 'quiet', text: `任务创建（${source}）`,
          detail: [item.goal, requested.length ? `指定执行（仅首次）：${requested.join('，')}` : ''].filter(Boolean).join('\n') });
        break;
      }
      case 'work_item.updated': {
        const next = event.payload.workItem;
        const previous = item;
        item = next;
        if (previous?.status === next.status) break;
        if (next.status === 'completed') push(event, { actor: '核心', tone: 'success', text: '任务完成' });
        if (next.status === 'failed') push(event, { actor: '核心', tone: 'failure', text: next.stopReason ? `任务已停止：${next.stopReason}` : '任务失败' });
        break;
      }
      case 'stage_task.updated': {
        const next = event.payload.stageTask;
        const previous = stages.get(next.id);
        stages.set(next.id, next);
        const name = stageName(next);
        const agent = actorOf(next.agentId);
        if (next.status === 'claimed' && (previous?.status !== 'claimed' || previous.attempts !== next.attempts)) {
          const start = joinZh('开始', name);
          const route = event.payload.route;
          push(event, { actor: agent, tone: 'quiet', text: next.attempts > 1 ? `${start}（第 ${next.attempts} 次）` : start,
            ...(route ? { detail: `实际路由：${route.engine} · ${route.provider} / ${route.model} · ${route.connectionId ?? '项目上游'}` } : {}) });
        } else if (next.status === 'completed' && previous?.status !== 'completed') {
          push(event, { actor: agent, tone: 'agent', text: `${name}完成`, ...(next.result ? { detail: next.result } : {}) });
        } else if (next.status === 'failed' && previous?.status !== 'failed') {
          push(event, { actor: agent, tone: 'failure', text: `${name}失败`, ...(next.error ? { detail: next.error } : {}) });
        } else if (next.status === 'needs_attention' && previous?.status !== 'needs_attention' && !justAsked(event)) {
          push(event, { actor: agent, tone: 'attention', text: `${name}等待处理`, ...(next.attentionReason ? { detail: next.attentionReason } : {}) });
        } else if (next.status === 'ready' && previous && previous.status !== 'blocked' && previous.status !== 'ready') {
          push(event, { actor: '核心', tone: 'quiet', text: `${name}重新排队` });
        }
        break;
      }
      case 'gate.updated': {
        const next = event.payload.gate;
        const previous = gates.get(next.id);
        gates.set(next.id, next);
        if (previous?.status === next.status) break;
        const name = GATE_NAMES[next.gate];
        if (next.status === 'pending') push(event, { actor: '核心', tone: 'attention', text: `等待${name}` });
        else if (next.status === 'superseded') push(event, { actor: '核心', tone: 'quiet', text: `${name}作废`, ...(next.decisionNote ? { detail: next.decisionNote } : {}) });
        else if (GATE_DECISIONS[next.status]) {
          push(event, {
            actor: person(next.decidedBy), tone: 'human', text: `${GATE_DECISIONS[next.status]}${name}`,
            ...(next.decisionNote ? { detail: next.decisionNote } : {}),
          });
        }
        break;
      }
      case 'escalation.updated': {
        const next = event.payload.escalation;
        const previous = escalations.get(next.id);
        escalations.set(next.id, next);
        if (previous?.status === next.status) break;
        if (next.status === 'pending') push(event, { actor: '核心', tone: 'attention', text: `越界请求：${next.subject}`, ...(next.detail ? { detail: next.detail } : {}) });
        else push(event, {
          actor: person(next.decidedBy), tone: 'human', text: `${next.status === 'approved' ? '批准了' : next.status === 'dismissed' ? '标记误报并重试' : '拒绝了'}越界请求：${next.subject}`,
          ...(next.decisionNote ? { detail: next.decisionNote } : {}),
        });
        break;
      }
      case 'artifact.updated': {
        const next = event.payload.artifact;
        const previous = artifacts.get(next.id);
        artifacts.set(next.id, next);
        if (previous?.status === next.status) break;
        const author = actorOf(stages.get(next.stageId)?.agentId);
        if (next.kind === 'plan' && next.status === 'submitted') {
          push(event, { actor: author, tone: 'agent', text: `提交第 ${next.version} 版方案`, detail: next.content });
        } else if (next.kind === 'clarification' && next.status === 'pending') {
          push(event, {
            actor: author, tone: 'attention', text: `提出 ${next.questions?.length ?? 0} 个澄清问题`,
            detail: (next.questions ?? []).map((question, i) => `${i + 1}. ${question}`).join('\n'),
          });
        } else if (next.kind === 'clarification' && next.status === 'answered') {
          push(event, {
            actor: person(next.answeredBy), tone: 'human', text: '回答了澄清问题',
            detail: (next.questions ?? []).map((question, i) => `${i + 1}. ${question}\n   ${next.answers?.[i] ?? ''}${next.questionOptions?.[i] && next.answerKinds?.[i] ? ANSWER_KIND_LABELS[next.answerKinds[i]] : ''}`).join('\n'),
          });
        }
        break;
      }
      case 'work_item.controlled':
        push(event, { actor: person(event.payload.actor), tone: 'human', text: event.payload.action === 'retry' ? event.payload.newAgentId ? `指定 ${event.payload.newAgentId} 重试当前阶段` : '要求重试当前阶段' : '停止了工作项', detail: [event.payload.note, event.payload.route ? `选择时：${event.payload.oldAgentId ?? '未知'} → ${event.payload.newAgentId} · ${event.payload.route.engine} · ${event.payload.route.provider} / ${event.payload.route.model}${event.payload.route.connectionId ? ` · ${event.payload.route.connectionId}` : ''}` : ''].filter(Boolean).join('\n') || undefined });
        break;
      case 'attempt.usage_alert': {
        // 执行异常提醒（D21）：只提示这次执行可能有问题，不中止执行
        const stage = stages.get(event.payload.stageId);
        push(event, { actor: '核心', tone: 'attention', text: `执行用量异常：${stage ? `阶段 ${stage.stageKey} ` : ''}第 ${event.payload.attempt} 次执行`,
          detail: `${event.payload.reason}。执行未中止，可能卡在循环里，请查看日志。` });
        break;
      }
      case 'work_item.archived':
        push(event, { actor: person(event.payload.actor), tone: 'quiet', text: event.payload.archived ? '归档了任务' : '取消了归档' });
        break;
      case 'attempt.machine': {
        // 远端机器（D24）：派给哪台机器、何时交回结果、为什么作废
        const stage = stages.get(event.payload.stageId);
        const what = `${stage ? `阶段 ${stage.stageKey} ` : ''}第 ${event.payload.attempt} 次执行`;
        const { action, machineName, reason } = event.payload;
        if (action === 'assigned') push(event, { actor: '核心', tone: 'quiet', text: `${what}派给远端机器「${machineName}」` });
        else if (action === 'result') push(event, { actor: machineName, tone: 'quiet', text: `远端机器交回${what}的结果` });
        else push(event, { actor: '核心', tone: 'attention', text: `${what}在远端机器「${machineName}」上作废`, detail: `${reason ?? ''}${reason ? '。' : ''}之后它的上传一律拒收，阶段按中断重试上限重新指派。` });
        break;
      }
      case 'candidate.updated':
        if (event.payload.candidate.status === 'admitted') {
          push(event, { actor: '核心', tone: 'quiet', text: `Issue ${event.payload.candidate.repo}#${event.payload.candidate.number} 准入` });
        }
        break;
    }
  }
  return entries;
}
