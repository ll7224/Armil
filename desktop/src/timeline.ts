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
import { INSTRUCTION_MODE_LABELS } from './instructions.js';
import type { Escalation, GateApproval, PolicyAction, ProductArtifact, StageTask, WorkItem, WorkItemInstruction, WorkItemRelation } from './types.js';

/** 时间线里的一个事件（核心 /work-items/{id}/events 返回的完整事件） */
export type HistoryEvent =
  | { seq: number; createdAt: string; type: 'work_item.created'; payload: { workItem: WorkItem; stages: StageTask[] } }
  | { seq: number; createdAt: string; type: 'work_item.updated'; payload: { workItem: WorkItem & { stopReason?: string } } }
  | { seq: number; createdAt: string; type: 'stage_task.updated'; payload: { stageTask: StageTask; route?: { provider: string; model: string; engine: string; connectionId?: string } } }
  | { seq: number; createdAt: string; type: 'escalation.updated'; payload: { escalation: Escalation & { decisionNote?: string } } }
  | { seq: number; createdAt: string; type: 'gate.updated'; payload: { gate: GateApproval & { decidedBy?: string; decisionNote?: string } } }
  | { seq: number; createdAt: string; type: 'artifact.updated'; payload: { artifact: ProductArtifact } }
  | { seq: number; createdAt: string; type: 'attempt.usage_alert'; payload: { workItemId?: string; stageId: string; attempt: number; costUsd: number; tokens: number; unpricedCalls: number; reason: string } }
  | { seq: number; createdAt: string; type: 'work_item.controlled'; payload: { workItemId: string; stageId: string; attempt: number; action: 'retry' | 'stop' | 'resume' | 'switch'; actor: string; note?: string; oldAgentId?: string; newAgentId?: string; route?: { provider: string; model: string; engine: string; connectionId?: string } } }
  | { seq: number; createdAt: string; type: 'candidate.updated'; payload: { candidate: { repo: string; number: number; status: string } } }
  | { seq: number; createdAt: string; type: 'work_item.archived'; payload: { workItemId: string; archived: boolean; actor: string } }
  | { seq: number; createdAt: string; type: 'attempt.machine'; payload: { workItemId: string; stageId: string; attempt: number; machineId: string; machineName: string; action: 'assigned' | 'result' | 'voided'; reason?: string } }
  | { seq: number; createdAt: string; type: 'work_item.instruction'; payload: { instruction: WorkItemInstruction } }
  | { seq: number; createdAt: string; type: 'work_item.relation'; payload: { relation: WorkItemRelation } }
  | { seq: number; createdAt: string; type: 'policy_action.updated'; payload: { action: PolicyAction } }
  | { seq: number; createdAt: string; type: 'stage_task.input'; payload: { workItemId: string; stageId: string; attempt: number; inputSeq: number; body: string; actor: string } }
  | { seq: number; createdAt: string; type: 'stage_task.takeover'; payload: { workItemId: string; stageId: string; attempt: number; action: 'taken' | 'interrupted' | 'handed_back' | 'cancelled'; actor: string; inputSeq?: number;
      snapshot?: { head: string; commits: Array<{ sha: string; subject: string }>; modified: string[] }; reason?: string; resumedFrom?: number } }
  | { seq: number; createdAt: string; type: 'stage_task.approval'; payload: { workItemId: string; stageId: string; attempt: number; requestId: string; tool: string; detail: string; allowed: boolean; actor: string; inputSeq: number } }
  | { seq: number; createdAt: string; type: 'stage_task.stale_result'; payload: { workItemId: string; stageId: string; attempt: number; outcome: 'completed' | 'failed' | 'needs_attention' | 'rework' | 'released'; detail?: string } };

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

/** 审批规则的名字（大厅 L7） */
export const POLICY_RULE_NAMES: Record<PolicyAction['rule'], string> = {
  clarification: '澄清问题', 'merge-low-risk': '低风险合并', 'escalation-known-host': '以前批准过的主机', 'blocked-retry': '可重试的受阻',
};

/** 代办要做的事 */
export const POLICY_ACTION_TEXT: Record<PolicyAction['action'], string> = {
  'approve-gate': '批准合并', 'approve-escalation': '批准越界请求', retry: '重试当前阶段', answer: '回答澄清问题',
};

/** 将 `mobile:<deviceId>` 或 `desktop:<deviceId>` 映射为设备名（「来自 iPhone 16 Pro」/「来自 公司 Mac」），找不到时回退短 ID。 */
export function formatMobileActor(actor: string, deviceNames?: ReadonlyMap<string, string>): string {
  const prefix = actor.startsWith('mobile:')
    ? 'mobile:'
    : actor.startsWith('desktop:')
      ? 'desktop:'
      : null;
  if (!prefix) return actor;
  const deviceId = actor.slice(prefix.length);
  const name = deviceNames?.get(actor) ?? deviceNames?.get(deviceId);
  if (name) return `来自 ${name}`;
  const shortId = deviceId.length > 12 ? `${deviceId.slice(0, 12)}…` : deviceId;
  return `${prefix}${shortId}`;
}

/** 检测事件序列里是否出现过移动端或远端 Mac 设备操作者（用于按需懒加载设备名表）。 */
export function hasMobileActor(events: readonly HistoryEvent[]): boolean {
  for (const event of events) {
    const p = event.payload as Record<string, unknown>;
    const candidates: unknown[] = [p.actor];
    if (p.gate && typeof p.gate === 'object') candidates.push((p.gate as { decidedBy?: unknown }).decidedBy);
    if (p.escalation && typeof p.escalation === 'object') candidates.push((p.escalation as { decidedBy?: unknown }).decidedBy);
    if (p.artifact && typeof p.artifact === 'object') candidates.push((p.artifact as { answeredBy?: unknown }).answeredBy);
    if (p.instruction && typeof p.instruction === 'object') {
      const inst = p.instruction as { actor?: unknown; decidedBy?: unknown };
      candidates.push(inst.actor, inst.decidedBy);
    }
    if (p.relation && typeof p.relation === 'object') {
      const rel = p.relation as { actor?: unknown; decidedBy?: unknown };
      candidates.push(rel.actor, rel.decidedBy);
    }
    if (p.action && typeof p.action === 'object') candidates.push((p.action as { decidedBy?: unknown }).decidedBy);
    if (candidates.some(v => typeof v === 'string' && (v.startsWith('mobile:') || v.startsWith('desktop:')))) return true;
  }
  return false;
}

/** 操作者的显示：桌面端的管理员为「你」，移动端/远端 Mac 为设备名或短 ID，飞书操作者为「<名字>（飞书）」，审批规则为「总管（规则：…）」 */
function formatPerson(decidedBy?: string, deviceNames?: ReadonlyMap<string, string>): string {
  if (!decidedBy || decidedBy === 'admin') return '你';
  if (decidedBy.startsWith('mobile:') || decidedBy.startsWith('desktop:')) return formatMobileActor(decidedBy, deviceNames);
  if (decidedBy.startsWith('feishu:')) return `${decidedBy.slice('feishu:'.length)}（飞书）`;
  if (decidedBy.startsWith('policy:')) {
    const rule = decidedBy.slice('policy:'.length);
    return `总管（规则：${POLICY_RULE_NAMES[rule as PolicyAction['rule']] ?? rule}）`;
  }
  return decidedBy;
}

export function buildTimeline(events: HistoryEvent[], options?: { deviceNames?: ReadonlyMap<string, string> }): TimelineEntry[] {
  const person = (decidedBy?: string) => formatPerson(decidedBy, options?.deviceNames);
  const entries: TimelineEntry[] = [];
  const stages = new Map<string, StageTask>();
  const gates = new Map<string, GateApproval>();
  const escalations = new Map<string, Escalation>();
  const artifacts = new Map<string, ProductArtifact>();
  const instructions = new Map<string, WorkItemInstruction>();
  const relations = new Map<string, WorkItemRelation>();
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
        push(event, { actor: person(event.payload.actor), tone: 'human', text: event.payload.action === 'resume' ? `要求接着第 ${event.payload.attempt} 次执行的会话重新执行，开始后直接接管`
          : event.payload.action === 'switch' ? `在本会话里把对话从 ${event.payload.oldAgentId ?? '原 Agent'} 交给 ${event.payload.newAgentId}`
          : event.payload.action === 'retry' ? event.payload.newAgentId ? `指定 ${event.payload.newAgentId} 重试当前阶段` : '要求重试当前阶段' : '停止了工作项', detail: [event.payload.note, event.payload.route ? `选择时：${event.payload.oldAgentId ?? '未知'} → ${event.payload.newAgentId} · ${event.payload.route.engine} · ${event.payload.route.provider} / ${event.payload.route.model}${event.payload.route.connectionId ? ` · ${event.payload.route.connectionId}` : ''}` : ''].filter(Boolean).join('\n') || undefined });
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
      case 'work_item.instruction': {
        // 运行中纠正（PC-02）：每条要求的每一步都按核心记录写一条；同一状态只在原因变化时再写
        const next = event.payload.instruction;
        const previous = instructions.get(next.id);
        instructions.set(next.id, next);
        if (previous?.status === next.status && previous.exitError === next.exitError) break;
        const mode = INSTRUCTION_MODE_LABELS[next.mode];
        if (next.status === 'pausing' && !previous) push(event, { actor: person(next.actor), tone: 'human', text: `追加了要求（${mode}），旧方向已挡住`, detail: next.body });
        else if (next.status === 'pausing' && next.exitError) push(event, { actor: '核心', tone: 'attention', text: '没能确认旧执行已退出，任务保持暂停', detail: `${next.exitError}。核心会自动再试，确认退出前不会开始新的尝试。` });
        else if (next.status === 'awaiting_approval') push(event, { actor: '核心', tone: 'attention', text: !previous ? `收到改变方案，等你批准（${mode}）` : '旧执行已停止，改变方案等你批准', ...(!previous ? { detail: next.body } : {}) });
        else if (next.status === 'applied' && next.targetWorkItemId !== next.workItemId) push(event, { actor: '核心', tone: 'quiet', text: '任务已合并或完成，不倒退；要求转为修正任务', detail: next.body });
        else if (next.status === 'applied') push(event, { actor: next.decidedBy ? person(next.decidedBy) : '核心', tone: next.decidedBy ? 'human' : 'quiet', text: next.decidedBy ? `批准了改变方案，载入第 ${next.inputRevision} 版输入` : `旧执行已退出，载入第 ${next.inputRevision} 版输入` });
        else if (next.status === 'loaded') push(event, { actor: '核心', tone: 'quiet', text: `第 ${next.loadedAttempt} 次尝试带着第 ${next.inputRevision} 版要求开始（尚未完成）` });
        else if (next.status === 'verified') push(event, { actor: '核心', tone: 'success', text: `第 ${next.inputRevision} 版要求已核验`, ...(next.verifiedNote ? { detail: next.verifiedNote } : {}) });
        else if (next.status === 'rejected') push(event, { actor: person(next.decidedBy), tone: 'human', text: '拒绝了改变方案，按原要求继续', ...(next.decisionNote ? { detail: next.decisionNote } : {}) });
        else if (next.status === 'superseded') push(event, { actor: '核心', tone: 'quiet', text: '任务已停止，追加的要求不再生效' });
        break;
      }
      case 'work_item.relation': {
        // 任务关系（PC-03）：登记与决定是人的动作，固定、送达、采用与来源更新是核心记下的事实
        const next = event.payload.relation;
        const previous = relations.get(next.id);
        relations.set(next.id, next);
        const what = next.kind === 'depends_on' ? '前置依赖' : '资料关联';
        const who = next.origin === 'coordination' ? '总协调' : person(next.actor);
        if (!previous) {
          push(event, next.status === 'awaiting_decision'
            ? { actor: who, tone: 'attention', text: `提出${what}，会改变目标、优先级或交付承诺，等你批准`, detail: [next.reason, next.evidence].filter(Boolean).join('\n') }
            : { actor: who, tone: 'human', text: `登记了${what}`, detail: [next.reason, next.evidence].filter(Boolean).join('\n') });
        } else if (previous.status !== next.status) {
          if (next.status === 'active') push(event, { actor: person(next.decidedBy), tone: 'human', text: `批准了${what}` });
          else if (next.status === 'rejected') push(event, { actor: person(next.decidedBy), tone: 'human', text: `拒绝了${what}`, ...(next.decisionNote ? { detail: next.decisionNote } : {}) });
          else if (next.status === 'removed') push(event, { actor: '你', tone: 'human', text: `移除了${what}`, ...(next.removedReason ? { detail: next.removedReason } : {}) });
        } else if (next.adopted && !previous.adopted) {
          push(event, { actor: '核心', tone: 'success', text: `交来的资料已被采用（第 ${next.adopted.attempt} 次尝试）`, detail: next.adopted.evidence });
        } else if (next.delivered && !previous.delivered) {
          push(event, { actor: '核心', tone: 'quiet', text: `资料已送达第 ${next.delivered.attempt} 次尝试（版本 ${next.delivered.digest}）` });
        } else if (next.sourceChangedAt && !previous.sourceChangedAt) {
          push(event, { actor: '核心', tone: 'attention', text: '来源有了新结论，已载入的版本没有被替换', detail: '需要时给目标追加要求。' });
        } else if (next.pinned && next.pinned.digest !== previous.pinned?.digest) {
          push(event, { actor: '核心', tone: 'quiet', text: `来源结论已固定（版本 ${next.pinned.digest}）`, detail: next.pinned.summary });
        }
        break;
      }
      case 'policy_action.updated': {
        // 审批规则的代办（大厅 L7）：登记、执行、撤销、跳过各记一条；执行本身由对应的门禁 / 越界 / 澄清 / 重试事件记下
        const action = event.payload.action;
        const rule = POLICY_RULE_NAMES[action.rule] ?? action.rule;
        const what = POLICY_ACTION_TEXT[action.action];
        if (action.status === 'scheduled') push(event, { actor: '总管', tone: 'quiet', text: `按规则「${rule}」准备代办：${what}（到期前可撤销）`, detail: action.conditions.join('\n') });
        else if (action.status === 'revoked') push(event, { actor: person(action.decidedBy), tone: 'human', text: `撤销了规则「${rule}」的代办${action.reason ? `：${action.reason}` : ''}` });
        else if (action.status === 'skipped') push(event, { actor: '总管', tone: 'quiet', text: `规则「${rule}」没有代办：${action.reason ?? '条件不再满足'}` });
        break;
      }
      case 'stage_task.input': {
        // 运行中输入（PC-07 第一片）：人在执行中补充的消息；是否送达看旁观视图
        const stage = stages.get(event.payload.stageId);
        push(event, { actor: person(event.payload.actor), tone: 'human', text: `在${stage ? `${stageName(stage)}` : ''}第 ${event.payload.attempt} 次执行中补充：${event.payload.body.replace(/\s+/g, ' ').slice(0, 60)}${event.payload.body.length > 60 ? '…' : ''}`, detail: event.payload.body });
        break;
      }
      case 'stage_task.approval': {
        // 接管期间的工具审批（PC-07 第三片）：只记人的决定；无人接管时核心按白名单拒绝的不进时间线
        const { tool, detail, allowed } = event.payload;
        push(event, { actor: person(event.payload.actor), tone: 'human', text: `${allowed ? '允许了这一次' : '拒绝了'} ${tool}：${detail.replace(/\s+/g, ' ').slice(0, 60)}${detail.length > 60 ? '…' : ''}`, detail });
        break;
      }
      case 'stage_task.takeover': {
        // 直接接管（PC-07 第二片）：接管、打断、交还各记一条；交还时附核对过的现场
        const { action, attempt, snapshot, reason } = event.payload;
        const stage = stages.get(event.payload.stageId);
        const where = `${stage ? stageName(stage) : ''}第 ${attempt} 次执行`;
        if (action === 'taken') push(event, { actor: person(event.payload.actor), tone: 'human',
          text: event.payload.resumedFrom ? `接着第 ${event.payload.resumedFrom} 次的会话开始${where}，直接接管，总管只旁观` : `直接接管了${where}，总管只旁观` });
        else if (action === 'interrupted') push(event, { actor: person(event.payload.actor), tone: 'human', text: `打断了${where}的当前这一步` });
        else if (action === 'cancelled') push(event, { actor: '核心', tone: 'quiet', text: `接管${where}没有生效：${reason ?? '执行已结束输入'}` });
        else push(event, { actor: person(event.payload.actor), tone: 'human',
          text: `把${where}交还总管${snapshot ? `：${snapshot.commits.length} 个新提交、${snapshot.modified.length} 个未提交的文件（头提交 ${snapshot.head.slice(0, 7)}）` : ''}`,
          ...(snapshot && (snapshot.commits.length || snapshot.modified.length)
            ? { detail: [...snapshot.commits.map(c => `${c.sha.slice(0, 7)} ${c.subject}`), ...snapshot.modified.map(file => `未提交：${file}`)].join('\n') } : {}) });
        break;
      }
      case 'stage_task.stale_result': {
        const stage = stages.get(event.payload.stageId);
        push(event, { actor: '核心', tone: 'quiet', text: `${stage ? `阶段 ${stageName(stage)} ` : ''}第 ${event.payload.attempt} 次执行的迟到结果已作废（只留作记录）`,
          ...(event.payload.detail ? { detail: event.payload.detail } : {}) });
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
