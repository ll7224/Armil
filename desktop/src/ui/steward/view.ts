import type { StewardEntry, StewardOverview, StewardSettings } from '../../../../src/task-center/steward/contract.js';
import { disambiguateProjectNames, type CockpitProject } from '../../cockpit.js';
import { clock, esc } from '../dom.js';
import { scopeHtml } from './scope.js';
import { choices, mark } from './marks.js';

const arrow = '<svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 9h11M10 4.5l4.5 4.5-4.5 4.5"/></svg>';
export const backIcon = `<span class="steward-back">${arrow}</span>`;
export const layout = `<div class="steward-shell" data-steward-shell>
  <div class="steward-main">
    <header>
      <button type="button" data-steward-close aria-label="返回会话" title="返回会话 (Esc)">${backIcon}</button>
      <span class="steward-host">本机<span aria-hidden="true"> / </span></span>
      <button type="button" data-steward-profile aria-haspopup="dialog" aria-expanded="false" disabled>
        <span data-heading-mark></span><span data-steward-name></span>
        <svg viewBox="0 0 18 18" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 7 4 4 4-4"/></svg>
      </button>
      <button type="button" data-steward-scope aria-haspopup="dialog" aria-expanded="false" disabled>读取范围</button>
    </header>
    <section class="steward-health" data-steward-health hidden></section>
    <div class="steward-reader" tabindex="0" aria-label="项目近况"><div data-steward-list></div>
      <section data-results hidden></section><section data-dispatch-log hidden></section><section data-tracking hidden></section><section data-acceptances hidden></section><section data-memories hidden></section><section data-governance hidden></section><section data-history hidden></section>
    </div>
    <section class="steward-decision-dock" data-steward-decisions aria-label="当前待处理决定" hidden></section>
    <form class="steward-compose" hidden>
      <div data-steward-warning role="status"></div>
      <div class="steward-field">
        <textarea rows="2" aria-label="给管家留言" placeholder="想讨论什么，或交付什么？" maxlength="6000"></textarea>
        <div class="steward-tools"><select name="target" aria-label="指定项目"></select>
          <label data-direct-dispatch hidden><input type="checkbox" name="directDispatch">直接派发</label>
          <label data-ask hidden><input type="checkbox" name="askModel">请模型建议</label>
          <span data-route-hint></span>
          <button type="submit" class="steward-primary" aria-label="发送给管家" title="发送（Enter）" disabled>
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 15V3m-5 5 5-5 5 5"/></svg>
          </button>
        </div>
      </div>
    </form>
  </div>
  <aside class="steward-evidence-pane" data-steward-evidence-pane aria-label="验收依据" hidden></aside>
</div>
<dialog class="steward-editor" aria-labelledby="steward-editor-title"></dialog>`;

export type Editor = 'profile' | 'scope';
export function editorHtml(mode: Editor, s: StewardSettings, projects: CockpitProject[], advanced = false, dispatch = false, accept = false): string {
  const labels = disambiguateProjectNames(projects);
  const profile = mode === 'profile';
  const enabled = s.enabled && s.projectIds.length > 0;
  const content = profile
    ? `<div class="steward-name-field"><span data-preview>${mark(s.iconId)}</span>
        <input type="text" name="displayName" aria-label="名称" autocomplete="off" value="${esc(s.displayName)}" autofocus></div>
       <div class="steward-options" role="radiogroup" aria-label="图标">${choices(s.iconId)}</div>`
    : advanced ? scopeHtml(s,projects,labels,dispatch,accept) : `<p>只看所选项目的会话状态和待办，不替你回复或批准。</p>
       <div class="steward-projects">${projects.map(p =>
         `<label><input type="checkbox" name="projectIds" value="${esc(p.id)}"${s.projectIds.includes(p.id) ? ' checked' : ''}>
           <span>${esc(labels.get(p.id))}</span></label>`).join('') || '<p>先在侧栏添加一个项目。</p>'}</div>`;
  return `<form><fieldset>
    <h2 id="steward-editor-title">${profile ? '名称与图标' : advanced ? '托管范围' : '读取范围'}</h2>
    ${content}
    <div class="steward-error" role="alert"></div>
    <footer>${profile ? '<button type="button" data-reset>恢复默认</button>' : enabled ? '<button type="button" data-disable>停用管家</button>' : ''}
     <button type="button" data-cancel>取消</button><button type="submit" class="steward-primary">${profile || enabled ? '保存' : '开始查看'}</button>
    </footer>
  </fieldset></form>`;
}

const labels: Record<Exclude<StewardEntry['kind'], 'unavailable'>, string> = {
  question: '等你回答', approval: '待批准', plan: '方案待批', blocked: '遇到阻碍',
  review: '待核验', running: '进行中', waiting: '等待继续', elsewhere: '已交给终端',
};

export function listHtml(data: StewardOverview | undefined, stale: string, checkedAt: string | undefined, expanded: boolean,
  projects: CockpitProject[]): string {
  if (stale) return `<div class="steward-blank" data-steward-degraded="${stale === '已离线' ? 'core_unreachable' : 'stale'}"><h2>${esc(stale)}</h2>
    ${checkedAt ? `<p data-steward-last-checked>上次核对：${esc(clock(checkedAt))}</p>` : ''}
    ${stale === '已离线' ? '<p>核心暂不可达，已停止管家自动判断；重新连接后会自动追平游标，也可直接返回原会话处理。</p>' : '<p>当前状态未能核对，已停止静默推进，请重新核对或回到原会话接手。</p>'}
    <div class="steward-blank-actions">${stale === '已离线' ? '' : '<button type="button" data-retry>重新核对</button>'}<button type="button" data-steward-close>返回原会话接手</button></div></div>`;
  if (!data) return '<p>正在核对…</p>';
  const { settings, pending, items, checking } = data;
  if (!settings.enabled || !settings.projectIds.length) return `<div class="steward-blank">
    <h2>${settings.projectIds.length ? '已停用' : '想一起看哪些项目？'}</h2>
    <p>${settings.projectIds.length ? '已停止读取项目。' : '选好项目后，需要你决定的事会出现在这里。'}</p>
    <button data-choose class="steward-primary">${settings.projectIds.length ? '重新选择并启用' : '选择项目'}</button></div>`;

  const names = disambiguateProjectNames(projects);
  function row(item: StewardEntry, decision = false) {
    // 仅移除协议尾行，保留提问原文。交付不是验收。
    const detail = item.detail.replace(/\n状态：[ \t]*(等你回答|完成|进行中)\s*$/, '').trim();
    return `<article data-patch-key="${esc(item.key)}" data-kind="${item.kind}">
        <div class="steward-source"><span>${esc(names.get(item.projectId) ?? item.project)} · ${esc(item.title)}</span>
          <span>${item.kind === 'unavailable' ? esc(item.detail) : labels[item.kind]}</span></div>
        ${decision ? `<p>${esc(detail)}</p>` : ''}
        <button type="button" data-steward-source="${esc(item.workItemId)}" aria-label="到原会话：${esc(item.title)}">到原会话${arrow}</button>
      </article>`;
  }

  const reviews = items.filter(i => i.kind === 'review');
  const unavailable = items.filter(i => i.kind === 'unavailable');
  const rest = items.slice(pending + reviews.length + unavailable.length);
  let html = checking ? '<p data-patch-key="checking">正在核对…</p>' : '';
  if (pending) html += `<h2 data-patch-key="pending">等你决定</h2>${items.slice(0, pending).map(i => row(i, true)).join('')}`;
  else if (!checking && !unavailable.length) html += '<h2 data-patch-key="clear">暂时没有需要你决定的事</h2>';
  if (reviews.length) html += `<h3 data-patch-key="delivered">已交卷</h3>${reviews.map(i => row(i)).join('')}`;
  if (unavailable.length) html += `<h3 data-patch-key="unavailable">未核对 · ${unavailable.length} <button type="button" data-retry>重试</button></h3>
    ${unavailable.map(i => row(i)).join('')}`;
  if (rest.length) {
    const summary = rest.every(i => i.kind === 'running') ? `${rest.length} 个会话进行中` : `其他会话 · ${rest.length}`;
    html += `<details data-patch-key="progress"${expanded ? ' open' : ''}><summary>${summary}</summary>${rest.map(i => row(i)).join('')}</details>`;
  }
  return html;
}
