/**
 * 任务详情：展开的进程单。
 *
 * 自上而下：字段格（呼号、标题、项目、来源、模板、状态、PR）→ 阶段轨道 → 批注时间线 → 放行板。
 * 放行板是整个界面唯一的反白区域，固定在底部，放的是这个任务当前等你决定的那件事；
 * 紧凑模式下只展示、不提供操作，避免在小窗口里误点。
 */
import { isEnded } from '../archive.js';
import { STAGE_LABELS } from '../board.js';
import { ACTION_LABELS, CANDIDATE_ACTION_LABELS, CANDIDATE_ACTIONS, type Decision } from '../decisions.js';
import { canInstruct, INSTRUCTION_MODE_LABELS, INSTRUCTION_STATUS_LABELS, instructionProgress, instructionTone, pausedNote, type InstructionDraft } from '../instructions.js';
import { otherEnd, RELATION_CHOICES, relationCandidates, relationDirection, relationLabel, relationTone } from '../relations.js';
import { actorOf, type TimelineEntry } from '../timeline.js';
import type { BoardItem, ProjectUsage, QuestionOptions, StageTask, WorkItemDetail } from '../types.js';
import { callsign, clock, esc, isLong, since } from './dom.js';
import { ICONS } from './icons.js';

export const TEMPLATE_NAMES: Record<string, string> = {
  development: '开发', 'product-analysis': '产品分析', 'standalone-test': '独立测试', triage: '待分类',
};
export const STATUS_NAMES: Record<WorkItemDetail['status'], string> = {
  pending: '待开始', running: '进行中', needs_attention: '待人处理', completed: '已完成', failed: '已失败',
};

/** 放行板的状态：正在提交、提交失败、刚刚放行（播放红笔落笔） */
export interface PlateState {
  busy?: boolean;
  error?: string;
  cleared?: string;
  confirmStop?: boolean;
  note?: string;
  retryAgentId?: string;
  /** 「关联原发布运行」的草稿与反馈：放行板重画（详情刷新、窗口宽窄变化）时保留 */
  receipt?: ReceiptDraft;
}

/** 「关联原发布运行」表单的界面状态；for 为所属的「操作键:尝试号」，换了就不再沿用 */
export interface ReceiptDraft {
  for?: string;
  runId?: string;
  note?: string;
  /** <details> 是否展开 */
  open?: boolean;
  error?: string;
  busy?: boolean;
  /** 「确认没有派发」已点过一次，等第二次确认 */
  confirmNone?: boolean;
}

/** 回执草稿所属的对象：同一操作键的同一次尝试 */
export const receiptFor = (receipt: { operationKey: string; attempt: number }) => `${receipt.operationKey}:${receipt.attempt}`;

/**
 * 校验「关联原发布运行」的输入。
 * @param none true 为「确认没有派发」（runId 为 null），只要求核对说明
 * @returns 要提交的运行编号与去掉首尾空白的说明；不合格时为界面上显示的原因
 */
export function receiptPayload(draft: ReceiptDraft, none: boolean): { runId: number | null; note: string } | { error: string } {
  const note = (draft.note ?? '').trim();
  if (!note) return { error: none ? '请写明核对说明：在 Actions 里怎么确认这次派发没有产生运行。' : '请写明核对说明。' };
  if (none) return { runId: null, note };
  const raw = (draft.runId ?? '').trim();
  if (!/^[0-9]+$/.test(raw)) return { error: '运行编号只能是数字（运行页地址里 /runs/ 后面那串）。' };
  const runId = Number(raw);
  // 超过 2^53 的数字转成 Number 会悄悄变成别的编号
  if (!Number.isSafeInteger(runId) || runId <= 0) return { error: '运行编号超出范围，请核对后重填。' };
  return { runId, note };
}

/** 红笔落笔：放行成功后在放行板上画一道 */
const GREASE_STROKE = '<svg class="stroke" viewBox="0 0 240 40" aria-hidden="true"><path d="M6 28c30-14 62-20 96-17 22 2 30 9 52 6 28-4 46-15 80-17" /></svg>';

function field(label: string, value: string, mono = false): string {
  return `<div class="field"><dt>${esc(label)}</dt><dd${mono ? ' class="mono"' : ''}>${value}</dd></div>`;
}

function stageCell(stage: StageTask, current?: StageTask): string {
  const state = stage.status === 'completed' ? 'done' : stage.status === 'failed' ? 'failed' : stage.status === 'needs_attention' ? 'attention' : stage === current ? 'current' : 'future';
  return `<li class="stage stage-${state}">
    <span class="stage-name">${esc(STAGE_LABELS[stage.stageKey] ?? stage.stageKey)}</span>
    <span class="stage-who">${stage.retryAgentId ? `等待 ${esc(stage.retryAgentId)}` : stage.agentId ? esc(actorOf(stage.agentId)) : '&nbsp;'}${stage.attempts > 1 ? `<span class="attempts">×${stage.attempts}</span>` : ''}${stage.waitingReason ? `<small> · ${esc(stage.waitingReason)}</small>` : ''}</span>
  </li>`;
}

function logEntry(entry: TimelineEntry): string {
  const detail = entry.detail
    ? (isLong(entry.detail)
      ? `<details class="log-detail" data-key="${entry.seq}"><summary>展开</summary><div class="prose">${esc(entry.detail)}</div></details>`
      : `<div class="prose">${esc(entry.detail)}</div>`)
    : '';
  return `<li class="log-row tone-${entry.tone}">
    <time class="log-time" datetime="${esc(entry.at)}">${esc(clock(entry.at))}</time>
    <span class="log-actor">${esc(entry.actor)}</span>
    <div class="log-text"><p>${esc(entry.text)}</p>${detail}</div>
  </li>`;
}

/**
 * 放行板：这个任务等你决定的事。
 * @param more 同一任务还在排队等你的其他事项数
 */
/** 刚刚放行：放行板上落一道红笔，随后收起 */
export function clearedPlate(message: string): string {
  return `<section class="plate is-cleared" aria-live="polite"><p class="plate-title">${esc(message)}</p>${GREASE_STROKE}</section>`;
}

/** 停止工作项的后果说明，受阻放行板与决定下方的停止区共用 */
const STOP_CONSEQUENCE = '停止后不能重试此任务。已推送、合并或触发的发布不会撤销；未合并的草稿 PR 将进入清理流程。';

/**
 * 决定下方的「停止工作项」：任务有待定决定时也能直接停止，不必绕道「拒绝」。
 * 资格由核心的 controls.stop 给出；两步确认，确认时一并撤销待定的决定。
 * 带 data-recovery，由 app.ts 的 controlTask 处理，与受阻放行板同一条路径。
 * @param state 受阻控制的状态（键为 control:<任务>），不是这条决定的状态
 */
function stopSection(controls: WorkItemDetail['controls'], state: PlateState): string {
  if (!controls?.stop) return '';
  const disabled = state.busy ? ' disabled' : '';
  const error = state.error ? `<p class="plate-error" role="alert">${esc(state.error)}</p>` : '';
  return `<div class="plate-stop" data-recovery>${state.confirmStop
    ? `<label class="plate-note"><span>停止说明（可选）</span><textarea name="note" rows="2"${disabled}>${esc(state.note ?? '')}</textarea></label>
      <p class="plate-hint">${STOP_CONSEQUENCE}待定的决定一并撤销。</p>${error}
      <div class="plate-actions"><button type="button" class="btn-grease" data-control="stop"${disabled}>确认停止工作项</button><button type="button" class="btn-plate" data-control="cancel-stop"${disabled}>返回</button></div>`
    : `${error}<div class="plate-actions"><button type="button" class="btn-ghost" data-control="confirm-stop"${disabled}>不再推进？停止工作项</button></div>`}</div>`;
}

/** 受阻阶段的手动控制；资格由核心返回，紧凑模式只读。 */
export function blockedPlate(reason: string, controls?: WorkItemDetail['controls'], state: PlateState = {}, compact = false,
  receipt?: WorkItemDetail['missingReleaseReceipt']): string {
  const disabled = state.busy ? ' disabled' : '';
  const actions = !compact && controls ? `<label class="plate-note"><span>处理说明（可选）</span><textarea name="note" rows="2"${disabled}>${esc(state.note ?? '')}</textarea></label>
    ${state.confirmStop ? `<p class="plate-hint">${STOP_CONSEQUENCE}</p>
      <div class="plate-actions"><button type="button" class="btn-grease" data-control="stop"${disabled}>确认停止工作项</button><button type="button" class="btn-plate" data-control="cancel-stop"${disabled}>返回</button></div>`
      : `${controls.agents?.length ? `<label class="plate-note"><span>执行 Agent</span><select name="retryAgentId"${disabled}><option value="">自动选择</option>${controls.agents.map(agent => `<option value="${esc(agent.id)}"${agent.id === state.retryAgentId ? ' selected' : ''}${agent.reason ? ' disabled' : ''}>${esc(`${agent.role} (${agent.id}) · ${agent.engine} · ${agent.provider} / ${agent.model} · ${agent.connectionId ?? '项目上游'}${agent.reason ? `（${agent.reason}）` : ''}`)}</option>`).join('')}</select></label>` : ''}<div class="plate-actions"><button type="button" class="btn-grease" data-control="retry"${disabled || (!controls.retry || receipt ? ' disabled' : '')}>重试当前阶段</button><button type="button" class="btn-plate" data-control="confirm-stop"${disabled || (!controls.stop ? ' disabled' : '')}>停止工作项</button><button type="button" class="btn-plate" data-control="refresh"${disabled}>刷新条件</button></div>`}` : '';
  return `<section class="plate${compact ? ' is-readonly' : ''}" aria-live="polite" data-recovery>
    <header class="plate-head"><h2 class="plate-title">需要你处理</h2></header>
    <div class="plate-body prose">${esc(reason)}</div>
    ${controls?.reason ? `<p class="plate-hint">${esc(controls.reason)}</p>` : ''}
    ${controls?.exitUnconfirmed ? `<p class="plate-hint">上次没能确认旧 Worker 已退出：${esc(controls.exitUnconfirmed)}。恢复 Docker 后再操作。</p>` : ''}
    ${state.error ? `<p class="plate-error" role="alert">${esc(state.error)}</p>` : ''}
    ${compact ? '<p class="plate-hint">拉宽窗口后在这里处理。</p>' : !controls ? '<p class="plate-hint">当前核心未提供可用操作，请刷新任务详情。</p>' : receipt ? '<p class="plate-hint">先关联原运行，再重试核验；确认没有派发时改为重新审批发布。都不会自动再次派发。</p>' : '<p class="plate-hint">重试保留历史与审批；已触发的发布只重新核验，不再次触发。</p>'}
    ${!compact && !state.confirmStop && receipt ? releaseReceiptForm(receipt, state.receipt?.for === receiptFor(receipt) ? state.receipt : {}) : ''}
    ${actions}
  </section>`;
}

/**
 * 未收到回执时由管理员核对：关联原运行，或确认这次派发没有产生运行（两步确认）。
 * 校验在 receiptPayload 里做、原因写在表单里，所以不用浏览器自带的校验（novalidate）。
 */
function releaseReceiptForm(receipt: NonNullable<WorkItemDetail['missingReleaseReceipt']>, draft: ReceiptDraft = {}): string {
  const repo = receipt.repo.split('/').map(encodeURIComponent).join('/');
  const disabled = draft.busy ? ' disabled' : '';
  // 有反馈或等第二次确认时总是展开；否则按你上次的展开状态，没记下时有草稿就展开
  const open = draft.error || draft.confirmNone || (draft.open ?? (draft.runId || draft.note));
  const actions = draft.confirmNone
    ? `<p class="plate-hint">确认这次派发没有产生运行后，之后需要重新审批发布，核心不会自动再次派发。</p>
      <div class="plate-actions"><button type="button" class="btn-grease" data-receipt-none-confirm${disabled}>确认没有派发</button><button type="button" class="btn-plate" data-receipt-none-cancel${disabled}>返回</button></div>`
    : `<div class="plate-actions"><button class="btn-grease" type="submit"${disabled}>关联并核对</button><button type="button" class="btn-plate" data-receipt-none${disabled}>确认没有派发</button></div>`;
  return `<details class="plate-fallback" data-receipt-details${open ? ' open' : ''}><summary>关联原发布运行</summary>
    <form data-release-receipt="${esc(receipt.operationKey)}" data-stage-id="${esc(receipt.stageId)}" data-attempt="${receipt.attempt}" novalidate>
      <p class="plate-hint">在 <a href="https://github.com/${esc(repo)}/actions" target="_blank" rel="noreferrer">${esc(receipt.repo)} 的 Actions</a> 找到原运行。确认 <code>${esc(receipt.workflow)}</code> 从 <code>${esc(receipt.ref)}</code> 发布到了 <strong>${esc(receipt.environment)}</strong>。找不到这次派发的运行时，写明核对说明后点「确认没有派发」。</p>
      <label class="plate-note"><span>Actions 运行编号</span><input name="runId" inputmode="numeric" autocomplete="off" value="${esc(draft.runId ?? '')}"${disabled}></label>
      <label class="plate-note"><span>核对说明</span><textarea name="receiptNote" rows="2" maxlength="2000"${disabled}>${esc(draft.note ?? '')}</textarea></label>
      <p class="plate-error" role="alert"${draft.error ? '' : ' hidden'}>${esc(draft.error ?? '')}</p>
      ${actions}
    </form></details>`;
}

/**
 * 澄清的一个问题：有选项时为单选（默认选中推荐项）加选填的「自己填写」，填了以填写为准；
 * 没有选项时为必填的回答框。提交时按 data-question 顺序读取（见 app.ts 的 clarificationAnswers）。
 */
function questionField(question: string, i: number, options: QuestionOptions | null | undefined, disabled: string): string {
  if (!options) {
    return `<li data-question="${i}"><label for="answer-${i}">${esc(question)}</label><textarea id="answer-${i}" name="answer-${i}" rows="2" required${disabled}></textarea></li>`;
  }
  const choices = options.choices.map((choice, at) => `<label class="plate-choice"><input type="radio" name="choice-${i}" value="${at}"${at === options.recommended ? ' checked' : ''}${disabled}><span>${esc(choice)}</span>${at === options.recommended ? '<em>推荐</em>' : ''}</label>`).join('');
  return `<li data-question="${i}"><span class="plate-question">${esc(question)}</span>
    <div class="plate-choices" role="radiogroup" aria-label="${esc(question)}">${choices}</div>
    ${options.reason ? `<p class="plate-reason">推荐理由：${esc(options.reason)}</p>` : ''}
    <textarea name="answer-${i}" rows="1" placeholder="都不合适？自己填写（填了以这里为准）" aria-label="自己填写：${esc(question)}"${disabled}></textarea></li>`;
}

/**
 * @param stop 任务详情里选中任务时传入：核心允许停止就在决定下方给出停止区（门禁自带「停止」时不重复）
 */
export function plate(decision: Decision, state: PlateState, compact: boolean, more: number, stop?: { controls: WorkItemDetail['controls']; state: PlateState }): string {
  const key = `${decision.kind}:${decision.id}`;
  const head = `<header class="plate-head">
    <h2 class="plate-title">${esc(decision.title)}</h2>
    ${more > 0 ? `<span class="plate-more">还有 ${more} 项等你</span>` : ''}
    <span class="plate-age">等了 ${esc(since(decision.createdAt))}</span>
  </header>`;
  const body = 'body' in decision && decision.body ? `<div class="plate-body prose">${esc(decision.body)}</div>` : '';
  if (compact) {
    return `<section class="plate is-readonly" data-plate="${esc(key)}">${head}${body}<p class="plate-hint">拉宽窗口后在这里处理。</p></section>`;
  }
  const disabled = state.busy ? ' disabled' : '';
  const error = state.error ? `<p class="plate-error" role="alert">${esc(state.error)}</p>` : '';
  const stopHtml = stop && !(decision.kind === 'gate' && decision.actions.includes('stop')) ? stopSection(stop.controls, stop.state) : '';
  if (decision.kind === 'clarification') {
    // 主路径是讨论区：产品经理会继续追问或直接给出方案；逐条作答后重新分析作为备用
    return `<form class="plate" data-plate="${esc(key)}">${head}
      <ol class="plate-list">${decision.questions.map(question => `<li>${esc(question)}</li>`).join('')}</ol>
      <p class="plate-hint">直接和产品经理对话回答；它会继续追问，或在对话里直接给出方案。</p>
      <div class="plate-actions"><button class="btn-grease" type="button" data-open-discussion>直接和它对话</button></div>
      <details class="plate-fallback"><summary>逐条回答，让产品阶段重新分析</summary>
        <ol class="plate-questions">${decision.questions.map((question, i) => questionField(question, i, decision.options?.[i], disabled)).join('')}</ol>
        ${error}<div class="plate-actions"><button class="btn-plate" type="submit"${disabled}>提交回答</button></div>
      </details>${stopHtml}
    </form>`;
  }
  const actions = decision.kind === 'gate' ? decision.actions
    : decision.kind === 'instruction' || decision.kind === 'relation' ? ['approve', 'reject']
    : decision.kind === 'escalation' ? (decision.loopback ? ['approve', 'reject', 'dismiss-loopback'] : ['approve', 'reject'])
    : decision.kind === 'candidate' ? CANDIDATE_ACTIONS : [];
  const label = (action: string) => action === 'dismiss-loopback' ? '标记误报并重试' : (decision.kind === 'candidate' ? CANDIDATE_ACTION_LABELS[action as 'approve'] : ACTION_LABELS[action as 'approve']);
  const extra = decision.kind === 'candidate' ? `<a class="plate-link" href="${esc(decision.url)}" target="_blank" rel="noreferrer">在 GitHub 查看 Issue ${ICONS.external}</a>` : '';
  return `<form class="plate" data-plate="${esc(key)}">${head}${body}${extra}
    <label class="plate-note"><span>说明</span><textarea name="note" rows="2" placeholder="可选；要求修改时必填，会交给 Agent"${disabled}></textarea></label>
    ${decision.kind === 'escalation' && decision.loopback ? '<p class="plate-hint">仅在回环路由已修复时标记误报；请填写原因。此操作不会授予网络权限。</p>' : ''}
    ${error}
    <div class="plate-actions">${actions.map(action => `<button type="button" data-act="${action}" class="${action === 'approve' ? 'btn-grease' : 'btn-plate'}"${disabled}>${esc(label(action))}</button>`).join('')}</div>${stopHtml}
  </form>`;
}

/** 追加要求区的状态：草稿（含幂等键）、正在提交、错误与刚刚发送的说明 */
export interface InstructionFormState {
  draft: InstructionDraft;
  busy?: boolean;
  error?: string;
  sent?: string;
}

/**
 * 运行中追加的要求（PC-02）：每条要求按核心记录的状态显示进展，下方是追加表单。
 * 紧凑模式只读；已停止的任务、等待来源要求审批的修正任务不显示表单。没有要求也不能追加时返回空串。
 */
export function instructionSection(detail: WorkItemDetail, form: InstructionFormState, compact: boolean): string {
  const list = detail.instructions ?? [];
  const paused = pausedNote(detail, list);
  const rows = list.map(i => `<li class="instruction tone-${instructionTone(i)}">
    <div class="instruction-head"><span class="flag">${esc(INSTRUCTION_MODE_LABELS[i.mode])}</span><span class="instruction-status">${esc(INSTRUCTION_STATUS_LABELS[i.status])}</span>${i.inputRevision ? `<span class="mono">第 ${i.inputRevision} 版</span>` : ''}<time datetime="${esc(i.createdAt)}">${esc(clock(i.createdAt))}</time></div>
    <div class="prose">${esc(i.body)}</div>
    <p class="instruction-progress">${esc(instructionProgress(i, detail.id))}</p>
    ${i.targetWorkItemId !== detail.id ? `<button type="button" class="btn-ghost" data-jump="task:${esc(i.targetWorkItemId)}">打开修正任务</button>` : ''}
  </li>`).join('');
  const disabled = form.busy ? ' disabled' : '';
  const composer = !canInstruct(detail, list) ? ''
    : compact ? '<p class="plate-hint">拉宽窗口后可以追加执行要求。</p>'
    : `<form class="instruction-form" data-instruction-form="${esc(detail.id)}">
      <label for="instruction-body">追加执行要求</label>
      <textarea id="instruction-body" name="instruction" rows="3" maxlength="20000" required placeholder="例如：不要改数据库结构"${disabled}>${esc(form.draft.body)}</textarea>
      <div class="instruction-send"><select name="mode" aria-label="方式"${disabled}>
        <option value="constraint"${form.draft.mode === 'constraint' ? ' selected' : ''}>补充约束：旧执行退出后直接载入</option>
        <option value="replan"${form.draft.mode === 'replan' ? ' selected' : ''}>改变方案：旧执行退出后等你批准</option>
      </select><button type="submit" class="btn-ink"${disabled}>发送</button></div>
      <p class="setup-note">发送后先暂停旧执行，确认它已退出再按新要求重新开始；未提交的改动不会带进新尝试。已合并或已完成的任务不倒退，另建修正任务。</p>
      ${form.error ? `<p class="form-error" role="alert">${esc(form.error)}</p>` : ''}
      ${form.sent ? `<p class="setup-note" role="status">${esc(form.sent)}</p>` : ''}
    </form>`;
  if (!list.length && !composer) return '';
  return `<section class="sheet-instructions" aria-label="追加要求">${paused ? `<p class="sheet-paused">${esc(paused)}</p>` : ''}${list.length ? `<ol class="instructions">${rows}</ol>` : ''}${composer}</section>`;
}

/** 关联区的状态：新建表单的草稿（含幂等键）、提交状态，以及正在确认移除的关系 */
export interface RelationFormState {
  choice: string;
  other: string;
  reason: string;
  affects: boolean;
  clientKey: string;
  busy?: boolean;
  error?: string;
  sent?: string;
  /** 正在确认移除的关系与理由：第一次点击只展开确认，不直接移除 */
  confirmRemove?: string;
  removeReason?: string;
}

/**
 * 任务之间的关系（PC-03）：每条关系的方向与状态（送达与采用分开），另一端可跳转；下方是新建表单。
 * 紧凑模式只读；已停止的任务不显示表单。没有关系也不能新建时返回空串。
 */
export function relationSection(detail: WorkItemDetail, items: Map<string, BoardItem>, form: RelationFormState, compact: boolean): string {
  const relations = detail.relations ?? [];
  const disabled = form.busy ? ' disabled' : '';
  const rows = relations.map(relation => {
    const other = items.get(otherEnd(relation, detail.id));
    const source = items.get(relation.sourceWorkItemId);
    const removable = !compact && (relation.status === 'active' || relation.status === 'awaiting_decision');
    const confirming = form.confirmRemove === relation.id;
    const facts = [
      `原因：${relation.reason}`,
      ...(relation.evidence ? [`依据：${relation.evidence}`] : []),
      ...(relation.origin === 'coordination' ? ['由总协调登记'] : []),
      ...(relation.pinned ? [`结论版本 ${relation.pinned.digest}（来源第 ${relation.pinned.attempt} 次尝试）`] : []),
      ...(relation.adopted ? [`采用声明：${relation.adopted.evidence}`] : []),
      ...(relation.sourceChangedAt ? ['来源之后有了新结论，已载入的版本没有被替换；需要时给目标追加要求'] : []),
    ];
    return `<li class="instruction tone-${relationTone(relation, source)}">
      <div class="instruction-head"><span class="flag">${relation.kind === 'depends_on' ? '前置依赖' : '资料'}</span><span class="instruction-status">${esc(relationLabel(relation, source))}</span><time datetime="${esc(relation.createdAt)}">${esc(clock(relation.createdAt))}</time></div>
      <div class="prose">${esc(relationDirection(relation, detail.id, other))}</div>
      <p class="instruction-progress">${esc(facts.join('\n'))}</p>
      ${relation.pinned && relation.sourceWorkItemId !== detail.id ? `<details class="log-detail" data-key="relation-${esc(relation.id)}"><summary>查看交来的结论</summary><div class="prose">${esc(relation.pinned.summary)}</div></details>` : ''}
      <div class="relation-actions">
        ${other ? `<button type="button" class="btn-ghost" data-jump="task:${esc(other.id)}">打开另一端</button>` : ''}
        ${removable && !confirming ? `<button type="button" class="btn-ghost" data-relation-remove="${esc(relation.id)}"${disabled}>移除</button>` : ''}
      </div>
      ${confirming ? `<div class="relation-confirm"><label>移除原因<input name="relationRemoveReason" value="${esc(form.removeReason ?? '')}" maxlength="2000"${disabled}></label>
        <p class="setup-note">${relation.kind === 'depends_on' ? '移除后目标不再等它。' : '已经送达的资料不会从已执行的尝试里撤回。'}</p>
        <div class="relation-actions"><button type="button" class="btn-ink" data-relation-remove-confirm="${esc(relation.id)}"${disabled}>确认移除</button><button type="button" class="btn-ghost" data-relation-remove-cancel${disabled}>取消</button></div></div>` : ''}
    </li>`;
  }).join('');
  const candidates = relationCandidates([...items.values()], detail.id);
  const composer = compact ? (relations.length ? '<p class="plate-hint">拉宽窗口后可以登记或移除关系。</p>' : '')
    : detail.stoppedAt || !candidates.length ? ''
    : `<form class="instruction-form" data-relation-form="${esc(detail.id)}">
      <label for="relation-choice">登记关系</label>
      <div class="instruction-send"><select id="relation-choice" name="relationChoice"${disabled}>${RELATION_CHOICES.map(choice => `<option value="${choice.value}"${choice.value === form.choice ? ' selected' : ''}>${esc(choice.label)}</option>`).join('')}</select>
        <select name="relationOther" aria-label="另一端的任务" required${disabled}><option value="">选择任务…</option>${candidates.map(item => `<option value="${esc(item.id)}"${item.id === form.other ? ' selected' : ''}>${esc(`${item.projectId} · ${item.title}`)}</option>`).join('')}</select></div>
      <textarea name="relationReason" rows="2" maxlength="2000" required placeholder="为什么：例如 B 要读 A 新增的表"${disabled}>${esc(form.reason)}</textarea>
      <label class="plate-choice"><input type="checkbox" name="relationAffects"${form.affects ? ' checked' : ''}${disabled}><span>会改变目标、优先级或交付承诺（先等批准）</span></label>
      <div class="instruction-send"><button type="submit" class="btn-ink"${disabled}>登记</button></div>
      <p class="setup-note">资料只交来源完成后固定版本的结论摘要，不给来源仓库的访问；前置依赖只认对方完整完成。可以跨项目。</p>
      ${form.error ? `<p class="form-error" role="alert">${esc(form.error)}</p>` : ''}
      ${form.sent ? `<p class="setup-note" role="status">${esc(form.sent)}</p>` : ''}
    </form>`;
  if (!relations.length && !composer) return '';
  return `<section class="sheet-instructions sheet-relations" aria-label="任务关系">${relations.length ? `<ol class="instructions">${rows}</ol>` : ''}${composer}</section>`;
}

/** 影子模式：校准表与确认 / 跳过 */
export function intakePlate(decision: Extract<Decision, { kind: 'intake' }>, state: PlateState, compact: boolean): string {
  const key = `intake:${decision.id}`;
  const table = decision.rows.some(row => row.wouldAdmit + row.misses > 0)
    ? `<table class="calibration"><thead><tr><th>阈值</th><th>会自动准入</th><th>误放</th><th>漏放</th></tr></thead><tbody>${
      decision.rows.map(row => `<tr${row.threshold === decision.suggested ? ' class="is-suggested"' : ''}><td>${row.threshold}</td><td>${row.wouldAdmit}</td><td>${row.falseAdmits}</td><td>${row.misses}</td></tr>`).join('')
    }</tbody></table>`
    : '<p class="plate-hint">还没有足够的批准 / 拒绝记录，先在建议区处理几个候选。</p>';
  if (compact) return `<section class="plate is-readonly" data-plate="${esc(key)}"><h2 class="plate-title">${esc(decision.title)}</h2>${table}<p class="plate-hint">拉宽窗口后在这里处理。</p></section>`;
  const disabled = state.busy ? ' disabled' : '';
  return `<form class="plate" data-plate="${esc(key)}">
    <header class="plate-head"><h2 class="plate-title">${esc(decision.title)}</h2></header>
    <div class="plate-body prose">${esc(decision.body)}</div>${table}
    <label class="plate-note is-inline"><span>自动准入阈值</span><input name="threshold" type="number" min="0" max="100" value="${decision.suggested}"${disabled}></label>
    ${state.error ? `<p class="plate-error" role="alert">${esc(state.error)}</p>` : ''}
    <div class="plate-actions">
      <button type="button" data-act="confirm" class="btn-grease"${decision.complete ? disabled : ' disabled title="影子模式尚未结束"'}>确认阈值并开启自动准入</button>
      <button type="button" data-act="skip" class="btn-plate"${disabled}>跳过影子模式（用 ${decision.configThreshold} 分）</button>
    </div>
  </form>`;
}

/** 任务详情 */
export function taskSheet(
  detail: WorkItemDetail,
  timeline: { entries: TimelineEntry[]; truncated: boolean } | undefined,
  projectName: string,
  options: { compact: boolean; back: boolean; discussion?: string; usage?: ProjectUsage; instructions?: string; relations?: string; machine?: string },
): string {
  const stages = [...detail.stages].sort((a, b) => a.seq - b.seq);
  const current = stages.find(stage => stage.status !== 'completed');
  const paper = detail.source ? 'paper-blue' : 'paper-buff';
  const source = detail.source
    ? `<a href="${esc(detail.source.url)}" target="_blank" rel="noreferrer">${esc(`${detail.source.repo}#${detail.source.number}`)} ${ICONS.external}</a>${detail.sourceUpdatedAt ? '<span class="flag">来源已更新</span>' : ''}`
    : '手动发布';
  const pr = detail.pullRequest
    ? `<a href="${esc(detail.pullRequest.url)}" target="_blank" rel="noreferrer">#${detail.pullRequest.number} ${ICONS.external}</a>${detail.pullRequest.mergedSha ? ` <span class="mono">→ ${esc(detail.pullRequest.mergedSha.slice(0, 8))}</span>` : ''}`
    : '—';
  const log = timeline
    ? `${timeline.truncated ? '<p class="log-note">仅显示最近的记录；更早的记录未包含在本次加载中或已清理。</p>' : ''}<ol class="log">${timeline.entries.map(logEntry).join('')}</ol>`
    : '<ol class="log is-loading" aria-busy="true"><li class="log-skeleton"></li><li class="log-skeleton"></li><li class="log-skeleton"></li></ol>';
  const usage = options.usage;
  const calls = usage?.recent.filter(call => call.workItemId === detail.id) ?? [];
  const usageSection = usage ? `<details class="goal" data-key="usage"><summary>项目用量与本任务调用</summary><div class="prose">项目累计按官方价折算 $${usage.costUsd.toFixed(6)}（只统计，不设上限）${usage.unpriced.calls ? ` · ${usage.unpriced.calls} 次调用的模型不在官方价格表中，费用未知` : ''}${usage.unmeterableCalls ? ` · ${usage.unmeterableCalls} 次无法计量` : ''}。<p>以下仅显示项目最近 20 次调用中属于本任务的记录。</p>${calls.length ? `<ul>${calls.map(call => `<li>${esc(call.provider)} / ${esc(call.model)} · 供应商 ${esc(call.connectionId ?? '未知')} · 阶段 ${esc(call.stageId ?? '未知')} · 尝试 ${esc(call.attempt ?? '未知')} · ${call.costUsd === null ? '费用未知' : `$${call.costUsd.toFixed(6)}`}（${call.metering === 'metered' ? '按用量' : call.metering === 'estimated' ? '预估' : '无法计量'}）</li>`).join('')}</ul>` : '<p>最近记录中没有本任务的调用。</p>'}</div></details>` : '';
  return `<article class="sheet" data-sheet="${esc(detail.id)}">
    <header class="sheet-head ${paper}">
      ${options.back ? `<button type="button" class="btn-ghost back" data-back>${ICONS.back}<span>返回</span></button>` : ''}
      <div class="sheet-call mono">${esc(callsign(detail.id))}</div>
      <h1 class="sheet-title">${esc(detail.title)}</h1>
      <dl class="fields">
        ${field('项目', esc(projectName))}
        ${field('来源', source)}
        ${field('类型', esc(TEMPLATE_NAMES[detail.template] ?? detail.template))}
        ${field('状态', `<span class="status status-${detail.status}">${esc(STATUS_NAMES[detail.status])}</span>`)}
        ${field('PR', pr)}
        ${detail.machineId ? field('执行机器', esc(options.machine ?? detail.machineId)) : ''}
        ${field('更新', esc(clock(detail.updatedAt)), true)}
      </dl>
      ${detail.stopReason ? `<p class="sheet-stop">${esc(detail.stopReason)}</p>` : ''}
      <div class="sheet-tools"><button type="button" class="btn-line" data-hand-off="${esc(detail.id)}" title="把总管的范围切到这个项目，并在输入框里预填这个任务的编号">交给总管</button>${isEnded(detail) ? `${detail.archivedAt ? `<span class="flag">已归档 · ${esc(clock(detail.archivedAt))}</span>` : ''}<button type="button" class="btn-ghost" data-archive="${esc(detail.id)}" data-archived="${detail.archivedAt ? 'false' : 'true'}">${detail.archivedAt ? '取消归档' : '归档'}</button><span class="sheet-tools-note" role="status" hidden></span>` : ''}</div>
    </header>
    <ol class="rail" aria-label="阶段">${stages.map(stage => stageCell(stage, current)).join('')}</ol>
    ${options.instructions ?? ''}
    ${options.relations ?? ''}
    ${options.discussion ?? ''}
    <section class="sheet-log" aria-label="记录">
      <details class="goal"${timeline ? '' : ' open'}><summary>目标${detail.background ? '与背景' : ''}</summary><div class="prose">${esc(detail.goal)}${detail.background ? `\n\n${esc(detail.background)}` : ''}</div></details>
      ${usageSection}
      ${log}
    </section>
  </article>`;
}

/** 与任务无关的条目（建议区候选、影子模式项目）的详情页头 */
export function looseSheet(title: string, subtitle: string, back: boolean): string {
  return `<article class="sheet">
    <header class="sheet-head paper-blue">
      ${back ? `<button type="button" class="btn-ghost back" data-back>${ICONS.back}<span>返回</span></button>` : ''}
      <h1 class="sheet-title">${esc(title)}</h1>
      <p class="sheet-sub">${esc(subtitle)}</p>
    </header>
  </article>`;
}
