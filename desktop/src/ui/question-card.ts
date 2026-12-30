/**
 * Agent 向你提问（Codex `item/tool/requestUserInput`）的表单卡片：驾驶舱会话页与工厂的接管视图共用。
 * 每题一组单选，允许自己填写时另给输入框（isSecret 按密码输入）；不是权限问题，所以不用审批的红色。
 * 「提交回答」即 allow，「跳过」即 deny（不必写说明）；两个按钮的 data 属性由调用方给，接到各自的点击处理。
 */
import type { StageApproval, StageApprovalQuestion } from '../types.js';
import { esc } from './dom.js';

/** 提问卡片里一道题的草稿：选中的选项与自己填写的内容，重画时保留 */
export interface QuestionDraft { choice?: string; other?: string }

/** 主会话刷新可能更新 at；仅子请求与父流投影用同一创建时间区分同号请求。 */
export function requestKey(stage: string, attempt: number, request: Pick<StageApproval, 'id' | 'at' | 'questions'>, owner: 'main' | 'child'): string {
  const identity = [request.questions?.length ? 'question' : 'approval', stage, attempt, request.id];
  if (owner === 'child') identity.push(request.at);
  return encodeURIComponent(JSON.stringify(identity));
}

/** 卡片按钮与禁用状态：submitAttrs / skipAttrs 是写进按钮的 data 属性（调用方负责转义），disabledAttr 为 '' 或 ' disabled' */
export interface QuestionCardControls { requestKey?: string; decisionKey?: string; surface?: string; submitAttrs: string; skipAttrs: string; disabledAttr: string }

/**
 * @param drafts 重画前读出的草稿，按「题 id」保留
 */
export function questionCardHtml(approval: StageApproval, agentName: string, drafts: ReadonlyMap<string, QuestionDraft>, controls: QuestionCardControls): string {
  const { disabledAttr } = controls;
  const items = (approval.questions ?? []).map(question => {
    const draft = drafts.get(question.id) ?? {};
    const name = `question-${controls.surface ?? "main"}-${controls.requestKey ?? approval.id}-${question.id}`;
    const options = (question.options ?? []).map(option => `<label class="question-option"><input type="radio" name="${esc(name)}" value="${esc(option.label)}" data-question-choice${draft.choice === option.label ? ' checked' : ''}${disabledAttr}><span class="question-option-label">${esc(option.label)}</span>${option.description ? `<span class="question-option-desc">${esc(option.description)}</span>` : ''}</label>`).join('');
    const freeform = question.isOther || !question.options?.length;
    const other = freeform
      ? `<input class="question-other" type="${question.isSecret ? 'password' : 'text'}" data-question-other maxlength="4000" autocomplete="off" placeholder="${question.options?.length ? '或者自己填写' : '填写回答'}" aria-label="${esc(question.header || question.question)}" value="${esc(draft.other ?? '')}"${disabledAttr}>`
      : '';
    return `<fieldset class="question-item" data-question="${esc(question.id)}">${question.header ? `<legend>${esc(question.header)}</legend>` : ''}<p class="question-text">${esc(question.question)}</p>${options ? `<div class="question-options" role="radiogroup">${options}</div>` : ''}${other}</fieldset>`;
  }).join('');
  return `<section class="watch-approval watch-question" data-approval-card="${esc(approval.id)}" data-request-key="${esc(controls.requestKey ?? approval.id)}"${controls.decisionKey ? ` data-decision-key="${esc(controls.decisionKey)}"` : ''} data-question-card><p class="watch-approval-title">${esc(agentName)} 在问你</p>${items}<div class="plate-actions"><button type="button" class="btn-grease" ${controls.submitAttrs}${disabledAttr}>提交回答</button><button type="button" class="btn-line" ${controls.skipAttrs}${disabledAttr}>跳过</button></div></section>`;
}

/** 从提问卡片读出各题草稿 */
export function readQuestionDrafts(card: Element): Map<string, QuestionDraft> {
  return new Map([...card.querySelectorAll<HTMLElement>('[data-question]')].map(field => [field.dataset.question!, {
    choice: field.querySelector<HTMLInputElement>('[data-question-choice]:checked')?.value,
    other: field.querySelector<HTMLInputElement>('[data-question-other]')?.value,
  }]));
}

/** 一个容器里所有提问卡片的草稿：按「请求身份 → 题 id」保留，重画整块审批区之前读出 */
export function readAllQuestionDrafts(container: Element): Map<string, Map<string, QuestionDraft>> {
  return new Map([...container.querySelectorAll<HTMLElement>('[data-question-card]')].map(card => [card.dataset.requestKey ?? card.dataset.approvalCard!, readQuestionDrafts(card)]));
}

/**
 * 按题整理回答：自己填写的优先，其次选中的选项。
 * isSecret 的题原样提交（口令首尾的空白也是口令的一部分），其余去掉首尾空白。
 * @returns answers 可直接提交；missing 是还没回答的题（给人看的名字）
 */
export function readQuestionAnswers(card: Element, questions: readonly StageApprovalQuestion[]): { answers: Record<string, string[]>; missing: string[] } {
  const drafts = readQuestionDrafts(card);
  const answers: Record<string, string[]> = {};
  const missing: string[] = [];
  for (const question of questions) {
    const draft = drafts.get(question.id) ?? {};
    const typed = question.isSecret ? draft.other : draft.other?.trim();
    const value = typed || draft.choice;
    if (value) answers[question.id] = [value];
    else missing.push(question.header || question.question);
  }
  return { answers, missing };
}
