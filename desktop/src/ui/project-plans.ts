/** 项目方案审核：版本与依赖完整展示，批准才创建工作项。 */
import type { ProjectPlan } from '../types.js';
import {esc} from './dom.js';
const statuses:Record<ProjectPlan['status'],string>={pending:'待方案审核',approved:'已批准',rejected:'已拒绝',changes_requested:'要求修改',superseded:'已被新版本取代'};
export function projectPlans(plans: ProjectPlan[] = []): string {
 return [...plans].reverse().map(plan=>`<section class="project-plan" data-project-plan="${esc(plan.id)}" data-project-id="${esc(plan.projectId)}" data-version="${plan.version}">
 <h2 class="discussion-title">方案第 ${plan.version} 版 · ${statuses[plan.status]}</h2>
 <details${plan.status==='pending'?' open':''}><summary>方案与 ${plan.tasks.length} 个工作项</summary><div class="prose">${esc(plan.content)}</div>
 <ol>${plan.tasks.map(task=>`<li><strong>${esc(task.key)} · ${esc(task.title)}</strong><p>${esc(task.goal)}</p><p class="setup-note">验收：${esc(task.acceptance)}</p><p class="setup-note">${task.dependsOn.length?`前置：${esc(task.dependsOn.join('、'))}`:'无前置，可独立开始'}</p>${plan.workItems[task.key]?`<button type="button" class="btn-ghost" data-task="${esc(plan.workItems[task.key])}">打开工作项</button>`:''}</li>`).join('')}</ol></details>
 ${plan.decisionNote?`<p class="setup-note">管理员意见：${esc(plan.decisionNote)}</p>`:''}
 ${plan.status==='pending'?`<label class="input"><span>审核意见（要求修改时必填）</span><textarea name="planNote" rows="2" maxlength="4000"></textarea></label><div class="setup-diagnostic-actions project-review-actions"><button type="button" class="btn-ink" data-plan-decision="approved">批准并创建 ${plan.tasks.length} 个工作项</button><button type="button" class="btn-ghost" data-plan-decision="changes_requested">要求修改</button><button type="button" class="btn-ghost" data-plan-decision="rejected">拒绝</button></div><p class="compact-review-hint">拉宽窗口后在这里审核方案。</p><p class="setup-note">批准后按依赖自动排队；合并与发布仍需各自审批。</p>`:''}
 <p class="discussion-error" data-plan-error role="alert" hidden></p></section>`).join('');
}
