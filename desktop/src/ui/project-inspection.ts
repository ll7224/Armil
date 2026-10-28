/** 主动巡检和挑选建议，沿用项目对话，不建立自动巡检队列。 */
import type {ProjectSuggestion} from '../types.js';
import {esc} from './dom.js';

export function inspectionForm(projectId:string, pending=false):string {
  return `<details class="project-inspection"><summary>巡检项目</summary>
    <form data-inspection-form data-project-id="${esc(projectId)}">
      <label class="input"><span>检查范围</span><textarea name="scope" rows="2" maxlength="4000" required placeholder="例如：检查登录流程中的错误恢复和遗漏测试"></textarea></label>
      <p class="setup-note">只读查看当前研发起点的已提交代码，费用计入项目预算；建议经你挑选才转成需求。</p>
      <button type="submit" class="btn-ink"${pending?' disabled':''}>开始巡检（可能计费）</button>
      <p class="discussion-error" role="alert" hidden></p>
    </form></details>`;
}

export function projectSuggestions(suggestions:ProjectSuggestion[]=[]):string {
  if (!suggestions.length) return '';
  return `<section class="project-suggestions" data-project-suggestions><h2 class="discussion-title">巡检建议</h2>
    ${suggestions.map(s=>`<article class="project-suggestion" data-suggestion="${esc(s.id)}">
      <label class="suggestion-choice">${s.status==='proposed'?`<input type="checkbox" name="suggestion" value="${esc(s.id)}">`:''}<strong>${esc(s.title)}</strong></label>
      <p>${esc(s.goal)}</p><p class="setup-note">依据：${esc(s.reason)}</p><p class="setup-note">验收：${esc(s.acceptance)}</p>
      <p class="setup-note">查看提交 <span class="mono">${esc(s.commit)}</span> · ${s.status==='proposed'?'待挑选':s.status==='accepted'?'已转为需求':'已拒绝'}</p>
      ${s.workItemId?`<button class="btn-ghost" type="button" data-task="${esc(s.workItemId)}">打开需求</button>`:''}
    </article>`).join('')}
    ${suggestions.some(s=>s.status==='proposed')?`<div class="setup-diagnostic-actions project-review-actions"><button class="btn-ink" type="button" data-suggestions-decision="accepted">将所选转为需求</button><button class="btn-ghost" type="button" data-suggestions-decision="rejected">拒绝所选</button></div><p class="compact-review-hint">拉宽窗口后在这里处理建议。</p>`:''}
    <p class="discussion-error" data-suggestions-error role="alert" hidden></p></section>`;
}
