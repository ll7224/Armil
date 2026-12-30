import type { StewardDispatchOptions, StewardPatch, StewardRoutes, StewardSettings } from '../../../../src/task-center/steward/contract.js';
import { agentsForProject, type CockpitAgent, type CockpitProject } from '../../cockpit.js';
import { esc } from '../dom.js';

export function scopeHtml(s: StewardSettings, projects: CockpitProject[], names: Map<string,string>, dispatch = false, accept = false): string {
  const box = (id:string, name:'projectIds'|'manageProjectIds'|'acceptProjectIds'|'outboundProjectIds'|'dispatchProjectIds', label:string) =>
    '<input type="checkbox" name="'+name+'" value="'+esc(id)+'" aria-label="'+esc(label+' '+names.get(id))+'"'
      + (s[name]?.includes(id) ? ' checked' : '') + (name!=='projectIds' && !s.projectIds.includes(id) ? ' disabled' : '')+'>';
  const gridCls = `steward-projects steward-grid${dispatch ? ' has-dispatch' : ''}${accept ? ' has-accept' : ''}`;
  return `<p>${dispatch ? '允许派发后，明确的工作会在独立 Worktree 中开工。' : '要跟踪某条会话，请先允许托管，再从会话菜单交给管家。'}${accept ? ' 勾选「允许代验」后，仅当客观必检全部黑盒实测通过、无主观项时方可由管家结案。' : ''}</p>
    <div class="${gridCls}">
      <div><span>项目</span><span>读取</span><span>允许托管</span>${dispatch ? '<span>允许派发</span>' : ''}${accept ? '<span>允许代验</span>' : ''}</div>
      ${projects.map(p => `<div><span>${esc(names.get(p.id))}</span>${box(p.id,'projectIds','读取')}${box(p.id,'manageProjectIds','允许托管')}
        ${dispatch ? box(p.id,'dispatchProjectIds','允许派发') : ''}${accept ? box(p.id,'acceptProjectIds','允许代验') : ''}</div>${dispatch
          ? `<details data-policy="${esc(p.id)}" hidden><summary>派发设置</summary><div>正在核对范围…</div></details>` : ''}`).join('')}
    </div><details class="steward-route"><summary>文字外发 · `+(s.outboundProjectIds?.length ? s.outboundProjectIds.length+' 个项目' : '未启用')+`</summary>
      <p>只在发送时勾选才调用所选无工具文字路线（本机订阅消耗订阅额度，官方 API Key 可能计费）。撤销后会丢弃在途回复，已发内容和额度无法收回。</p>
      <div data-account-options>正在检查本机路线…</div>
      <div class="steward-projects outbound">`+projects.map(p=>'<label>'+box(p.id,'outboundProjectIds','允许外发')+esc(names.get(p.id))+'</label>').join('')+
      `</div><p>取消读取也会收回该项目的托管和外发权限。</p></details>`;
}

export function selectedRouteKind(editor: HTMLElement): 'official_api' | 'subscription_cli' {
  const select = editor.querySelector<HTMLSelectElement>('[data-account-options] select[name=accountId]');
  const kind = select?.selectedOptions[0]?.dataset.routeKind;
  return kind === 'subscription_cli' ? 'subscription_cli' : 'official_api';
}

export function syncRouteAccountModel(editor: HTMLElement, autoFill = false): void {
  const select = editor.querySelector<HTMLSelectElement>('[data-account-options] select[name=accountId]');
  const list = editor.querySelector<HTMLDataListElement>('#steward-models');
  const modelInput = editor.querySelector<HTMLInputElement>('[data-account-options] input[name=model]');
  if (!select || !list || !modelInput) return;
  const opt = select.selectedOptions[0];
  let models: string[] = [];
  if (opt?.dataset.models) {
    try { models = JSON.parse(opt.dataset.models) as string[]; } catch { models = []; }
  }
  const routeKind = opt?.dataset.routeKind === 'subscription_cli' ? 'subscription_cli' : 'official_api';
  list.innerHTML = models.map(m => '<option value="'+esc(m)+'"></option>').join('');
  modelInput.placeholder = routeKind === 'subscription_cli' ? 'default / sonnet / claude-…' : 'claude-…';
  if (!autoFill) return;
  const cur = modelInput.value.trim();
  if (routeKind === 'subscription_cli') {
    if (!cur) modelInput.value = models[0] ?? 'default';
  } else if (!cur || /^(?:default|sonnet|opus|haiku)$/.test(cur)) {
    modelInput.value = models.find(m => /^claude-/.test(m)) ?? '';
  }
}

export function loadRoutes(editor: HTMLElement, s: StewardSettings, routes?: StewardRoutes): void {
  const host = editor.querySelector<HTMLElement>('[data-account-options]');
  if (!host) return;
  const route = s.route;
  const stale = !!(route && routes && !routes.available);
  const choices = routes?.choices ?? [];
  const options = choices.map(a => '<option value="'+esc(a.id)+'"'
    +(a.routeKind ? ' data-route-kind="'+esc(a.routeKind)+'"' : '')
    +' data-models="'+esc(JSON.stringify(a.models))+'"'
    +(a.id===route?.accountId?' selected':'')+'>'+esc(a.label)+'</option>').join('');
  const unsupported = routes?.unsupported?.length
    ? '<p class="steward-route-unsupported" data-unsupported-routes>未纳入无工具路线：'+routes.unsupported.map(u => esc(u.label+'（'+u.reason+'）')).join('；')+'</p>'
    : '';
  host.innerHTML = options ? `<label>订阅 / 直连账号<select name="accountId"><option value="">选择账号</option>`+options+`</select></label>
    <label>模型<input name="model" list="steward-models" placeholder="default / claude-…" value="`+esc(route?.model ?? '')+`"></label>
    <datalist id="steward-models">`+choices.flatMap(a=>a.models).map(m=>'<option value="'+esc(m)+'"></option>').join('')+`</datalist>
    <label>每日上限<input type="number" name="dailyLimit" min="1" max="100" value="`+(route?.dailyLimit ?? 5)+`"></label>
    <p>今日已用 `+routes!.used+' 次（UTC）。'+(stale ? '路线已变化，请核对后重新授权。':'')+'</p>'
    +(stale ? '<label><input type="checkbox" name="reconfirmRoute">重新确认当前路线</label>' : '')
    +unsupported
    : '<p>暂无可用的无工具账号（支持 Claude 本机订阅或官方 API Key），仍可本机整理。</p>'+unsupported;
  host.dataset.ready = options ? 'yes' : 'no';
  if (options) syncRouteAccountModel(editor, false);
  syncScope(editor);
}

export function loadDispatch(editor: HTMLElement, settings: StewardSettings, projects: CockpitProject[], agents: CockpitAgent[],
  options?: StewardDispatchOptions): void {
  for (const panel of editor.querySelectorAll<HTMLElement>('[data-policy]')) {
    const id = panel.dataset.policy!;
    const body = panel.querySelector('div')!;
    if (!options) {
      body.textContent = '无法加载派发选项，请关闭后重试。';
      continue;
    }
    const existing = settings.dispatchPolicies?.find(p => p.projectId === id);
    const project = options.projects.find(p => p.projectId === id);
    // For a first grant use only the project metadata already visible in the local sidebar.
    const available = new Set(project?.engines ?? agentsForProject(agents,id).map(a => a.engine));
    // Keep grants independent of engine availability. Only an explicit uncheck revokes one.
    const engines = new Set([...(existing?.allowedEngines ?? []), ...available]);
    const git = project?.isGitRepo ?? projects.find(p => p.id === id)?.isGitRepo;
    const hooks = options.webhooks.map(h => {
      const checked = existing?.allowedWebhooks?.some(b => b.id === h.id && b.urlSha256 === h.urlSha256);
      return `<label><input type="checkbox" name="webhook" value="${esc(h.id)}" data-digest="${esc(h.urlSha256)}"${checked ? ' checked' : ''}>${esc(h.label)} · ${esc(h.host)}</label>`;
    });
    const labels: Record<string,string> = { codex:'Codex', 'claude-code':'Claude', agy:'Antigravity' };
    body.innerHTML = (git === false ? '<p>不是 Git 仓库，无法创建隔离 Worktree。</p>' : '')
      + '<div>允许的引擎</div><div class="steward-choices">'+([...engines].map(engine =>
        `<label><input type="checkbox" name="engine" value="${esc(engine)}"${existing?.allowedEngines.includes(engine) ? ' checked' : ''}>${esc(labels[engine] ?? engine)}${available.has(engine) ? '' : '（当前不可用）'}</label>`).join('') || '暂无可用引擎')+'</div>'
      + (hooks.length ? '<div>外发 Webhook · 可发送任务标题与交付内容</div><div class="steward-choices">'+hooks.join('')+'</div>' : '');
    panel.dataset.loaded = '';
  }
  syncScope(editor);
}

export function syncScope(editor: HTMLElement): void {
  const read = new Set([...editor.querySelectorAll<HTMLInputElement>('[name=projectIds]:checked')].map(el=>el.value));
  const ready = editor.querySelector<HTMLElement>('[data-account-options]')?.dataset.ready === 'yes';
  for (const input of editor.querySelectorAll<HTMLInputElement>('[name=manageProjectIds],[name=outboundProjectIds]')) {
    if (!read.has(input.value)) input.checked = false;
    input.disabled = !read.has(input.value) || (input.name==='outboundProjectIds' && !ready && !input.checked);
  }
  for (const input of editor.querySelectorAll<HTMLInputElement>('[name=dispatchProjectIds]')) {
    input.disabled = !input.parentElement!.querySelector<HTMLInputElement>('[name=manageProjectIds]')?.checked;
    if (input.disabled) input.checked = false;
    const panel = input.parentElement!.nextElementSibling as HTMLDetailsElement;
    if (input.checked && panel.hidden) panel.open = true;
    panel.hidden = !input.checked;
  }
  for (const input of editor.querySelectorAll<HTMLInputElement>('[name=acceptProjectIds]')) {
    input.disabled = !input.parentElement!.querySelector<HTMLInputElement>('[name=manageProjectIds]')?.checked;
    if (input.disabled) input.checked = false;
  }
}

export function accessPatch(editor: HTMLElement, form: FormData, s: StewardSettings): Partial<StewardPatch> {
  const outboundProjectIds = form.getAll('outboundProjectIds').map(String);
  const manageProjectIds = form.getAll('manageProjectIds').map(String);
  const acceptProjectIds = form.getAll('acceptProjectIds').map(String);
  const route = { accountId:String(form.get('accountId') ?? ''), model:String(form.get('model') ?? '').trim(),
    dailyLimit:Number(form.get('dailyLimit')) };
  const reconfirm = editor.querySelector<HTMLInputElement>('[name=reconfirmRoute]');
  const edited = !!editor.querySelector('[data-account-options][data-edited]');
  const changed = form.has('reconfirmRoute') || edited
    || (!reconfirm && outboundProjectIds.some(id=>!s.outboundProjectIds?.includes(id)));
  const dispatchProjectIds = form.getAll('dispatchProjectIds').map(String);
  const dispatchPolicies = [...editor.querySelectorAll<HTMLElement>('[data-policy][data-loaded]:not([hidden])')].map(panel => ({
    projectId:panel.dataset.policy!,
    allowedEngines:[...panel.querySelectorAll<HTMLInputElement>('[name=engine]:checked')].map(el => el.value),
    allowedWebhooks:[...panel.querySelectorAll<HTMLInputElement>('[name=webhook]:checked')].map(el => ({id:el.value,urlSha256:el.dataset.digest!})),
  }));
  return {manageProjectIds,acceptProjectIds,outboundProjectIds,dispatchProjectIds,dispatchPolicies,...(changed && outboundProjectIds.length ? {route} : {})};
}
