/** 接入配置：沿用进程单与纸面表单，不把核心地址与模型连接混为一谈。 */
import type { LocalCli, ModelProvider, SetupAgent, SetupConnection, SetupProject, SetupSnapshot } from '../types.js';
import { ENGINE_NAMES, ENGINE_PROVIDER, SMALL_MODEL_ENGINES, engineAccepts } from '../engines.js';
import { localImport, recommendRoles, modelsForConnection, ROLE_PRESETS, type AgentDraft, type ConnectionDraft, type SetupDraft } from '../local-setup.js';
import { diagnosticsRows } from '../connection-diagnostics.js';
import { coercePermissionMode, permissionModeLabel, permissionModes } from '../cockpit.js';
import { esc } from './dom.js';
import { ICONS } from './icons.js';

export type SetupKind = 'overview' | 'connection' | 'agent' | 'project';
/** 保存后的反馈；continueAgent 为真时附「继续添加 Agent」（导入连接后接着配 Agent） */
export interface SetupFeedback { message: string; error?: boolean; continueAgent?: boolean; }
const select = (value: string, current: string | undefined) => value === current ? ' selected' : '';
const checked = (value: boolean) => value ? ' checked' : '';
const field = (label: string, input: string, hint = '') => `<label class="input"><span>${esc(label)}</span>${input}${hint ? `<small class="setup-hint">${esc(hint)}</small>` : ''}</label>`;
const text = (name: string, value = '', options = '') => `<input name="${esc(name)}" value="${esc(value)}" ${options}>`;
const permissionOptions = (current: string | undefined) => {
  const active = current ? coercePermissionMode(current as SetupAgent['permissionMode']) : 'auto';
  return permissionModes.map(mode => `<option value="${mode}"${select(mode, active)}>${permissionModeLabel[mode]}</option>`).join('');
};

/** 地址仅在安全且完整时用于可见的名称建议，不把凭据带进名称。 */
export function providerNameFromUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash && url.host.length <= 200 ? url.host : '';
  } catch { return ''; }
}

/** 只在新建且用户未改动名称时填建议，绝不覆盖已有输入。 */
export function suggestProviderName(form: HTMLFormElement): void {
  if (form.dataset.mode !== 'create' || form.dataset.nameTouched === 'true') return;
  const name = form.querySelector<HTMLInputElement>('[name=name]');
  const address = form.querySelector<HTMLInputElement>('[name=baseUrl]');
  if (!name || !address || (name.value.trim() && name.value !== form.dataset.suggestedName)) return;
  name.value = providerNameFromUrl(address.value);
  form.dataset.suggestedName = name.value;
}


export function setupList(data: SetupSnapshot | undefined, local: LocalCli[] | undefined, error?: string, category?: Exclude<SetupKind, 'overview'>): string {
  if (!data) return `<div class="empty"><p class="empty-title">${error ? '无法读取接入配置' : '正在读取接入配置…'}</p>${error ? `<p class="empty-text">${esc(error)}</p><button type="button" class="btn-ink" data-setup-refresh>重试</button>` : ''}</div>`;
  const group = (title: string, kind: string, rows: string, addable = true) => `<section class="slot"><h2 class="slot-title">${title}${addable ? `<button type="button" class="btn-ghost setup-add" data-setup-open="${kind}" title="添加${title}">${ICONS.plus}<span>添加</span></button>` : ''}</h2>${rows || '<p class="setup-empty">还没有配置</p>'}</section>`;
  const row = (kind: string, id: string, label: string, detail: string) => `<button type="button" class="setup-row" data-setup-open="${kind}" data-setup-id="${esc(id)}"><span class="setup-row-name">${esc(label)}</span><span class="setup-row-detail">${esc(detail)}</span></button>`;
  const providerDetail = (c: SetupConnection) => {
    let host = '官方地址';
    try { if (c.baseUrl) host = new URL(c.baseUrl).host; } catch { host = c.baseUrl ?? host; }
    const models = c.enabledModels === undefined ? '旧版目录规则' : `${c.enabledModels.length} 个启用模型`;
    return `${host} · ${c.enabled === false ? '已停用' : '已启用'} · ${models} · ${c.keyConfigured ? 'Key 已配置' : '缺少 Key'}${data.restartRequired ? ' · 已保存，待重启生效' : ' · 当前生效'}`;
  };
  const agentDetail = (a: SetupAgent) => {
    const c = data.connections.find(item => item.id === a.connectionId);
    const models = [a.model, ...(a.smallModel ? [a.smallModel] : [])];
    const status = c ? [c.enabled === false ? '供应商已停用' : '', !c.keyConfigured ? '缺少 Key' : '',
      c.enabledModels !== undefined && models.some(model => !c.enabledModels!.includes(model)) ? '模型未启用' : '',
      ] : [];
    return `${a.engine} · ${a.model}${status.filter(Boolean).map(value => ` · ${value}`).join('')}`;
  };
  const scan = local ? `<div class="setup-scan-result">${local.map(cli => scanRow(cli, data)).join('')}</div>` : '';
  const recommendations = recommendRoles(data);
  const recommended = recommendations.length ? group('建议补充的角色', '', recommendations.map((item, index) =>
    `<button type="button" class="setup-row" data-setup-recommend="${index}"><span class="setup-row-name">${esc(item.role)}</span><span class="setup-row-detail">${esc(`${item.capabilities.join('、')} · ${item.draft.agent?.engine} · ${item.draft.agent?.model || '待选模型'}`)}</span></button>`).join(''), false) : '';
  if (category === 'connection') return `<p class="setup-note">供应商可由多个 Agent 共用。保存后重启核心生效。</p>${group('供应商', 'connection', data.connections.map(c => row('connection', c.id, c.name ?? c.id, providerDetail(c))).join(''))}<details class="setup-local"${local || error ? ' open' : ''}><summary>已配置本机 CLI？可选导入</summary><p class="setup-note">检测会读取本机 CLI 配置文件；凭证值不会导入或上传。</p><button type="button" class="btn-ghost" data-setup-detect>检测本机 CLI</button>${error ? `<p class="setup-note" role="status">${esc(error)}</p>` : ''}${scan}</details>`;
  if (category === 'agent') return `${group('Agent', 'agent', data.agents.map(a => row('agent', a.id, a.role, agentDetail(a))).join(''))}${recommended}`;
  if (category === 'project') return group('项目', 'project', data.projects.map(p => row('project', p.id, p.name, projectSummary(p))).join(''));
  return `<div class="setup-intro"><p>先添加模型连接，再选择 Agent 角色。无需在本机安装 CLI。</p><button type="button" class="btn-ink" data-setup-open="connection">添加模型连接</button><p class="setup-note">配置保存后重启核心生效；当前任务不会自动中断。</p><details class="setup-local"${local || error ? ' open' : ''}><summary>已配置本机 CLI？可选导入</summary><p class="setup-note">检测会读取本机 CLI 配置文件，其中可能包含 Key；凭证值不会作为导入内容返回或上传。不会读取登录文件或执行 CLI。Agent 在核心容器中运行。</p><button type="button" class="btn-ghost" data-setup-detect>检测本机 CLI</button>${error ? `<p class="setup-note" role="status">${esc(error)}</p>` : ''}${scan}</details></div>
    ${recommended}
    ${group('供应商', 'connection', data.connections.map(c => row('connection', c.id, c.name ?? c.id, providerDetail(c))).join(''))}
    ${group('Agent', 'agent', data.agents.map(a => row('agent', a.id, a.role, agentDetail(a))).join(''))}
    ${group('项目', 'project', data.projects.map(p => row('project', p.id, p.name, projectSummary(p))).join(''))}`;
}

/** 检测结果的一行：能导入的给「导入为连接」，只有程序的给「按此引擎配置」 */
function scanRow(cli: LocalCli, data: SetupSnapshot): string {
  const name = ENGINE_NAMES[cli.engine];
  const found = cli.path ? `已发现 · ${esc(cli.path)}` : '未发现程序';
  const proposal = localImport(cli, data);
  let action = '';
  if (proposal?.blocker) action = `<small class="setup-hint">${esc(proposal.blocker)}</small>`;
  else if (proposal) action = `<button type="button" class="btn-ghost" data-setup-import="${cli.engine}">导入为连接</button>`;
  else if (cli.path) action = `<button type="button" class="btn-ghost" data-setup-engine="${cli.engine}">按此引擎配置</button>`;
  const detail = proposal ? `<small class="setup-hint">${esc(proposal.summary)}</small>` : cli.configError ? `<small class="setup-hint">${esc(cli.configError)}</small>` : '';
  return `<div><span>${name}</span><span>${found}${detail}</span>${action}</div>`;
}

export function setupSheet(kind: SetupKind, data: SetupSnapshot, entityId?: string, draft?: SetupDraft, feedback?: SetupFeedback): string {
  const back = `<button type="button" class="btn-ghost back" data-back>${ICONS.back}<span>返回</span></button>`;
  if (kind === 'overview') return `<div class="sheet setup-sheet"><header class="sheet-head paper-buff">${back}<h1 class="sheet-title">接入配置</h1></header><div class="compose-body setup-body"><p class="setup-lead">让 Agent 带着自己的模型连接参与项目。</p><p>先添加模型连接，再配置 Agent 和项目。现有项目级上游会继续工作。</p><p class="setup-note">配置保存在核心所在机器；保存后重启核心生效。不会自动重启或中断任务。</p></div></div>`;
  const existing = kind === 'connection' ? data.connections.find(c => c.id === entityId) : kind === 'agent' ? data.agents.find(a => a.id === entityId) : data.projects.find(p => p.id === entityId);
  const heading = `${existing ? '编辑' : '添加'}${kind === 'connection' ? '供应商' : kind === 'agent' ? ' Agent' : '项目'}`;
  let content = '';
  if (kind === 'connection') content = connectionFields(data, existing as SetupConnection | undefined, existing ? undefined : draft?.connection, existing ? undefined : draft?.agent);
  else if (kind === 'agent') content = agentFields(existing as SetupAgent | undefined, data, existing ? undefined : draft?.agent);
  else content = projectFields(existing as SetupProject | undefined);
  const notes = !existing && draft?.notes.length ? `<ul class="setup-notes">${draft.notes.map(note => `<li>${esc(note)}</li>`).join('')}</ul>` : '';
  const initialSuggestion = kind === 'connection' && !existing ? providerNameFromUrl(draft?.connection?.baseUrl ?? '') : '';
  const next = feedback?.continueAgent ? ' <button type="button" class="btn-ghost" data-setup-continue>继续添加 Agent</button>' : '';
  return `<form class="sheet compose setup-sheet" data-setup-form="${kind}" data-revision="${esc(data.revision)}" data-mode="${existing ? 'edit' : 'create'}"${initialSuggestion ? ` data-suggested-name="${esc(initialSuggestion)}"` : ''}${kind === 'connection' ? ` data-catalog-rule="${!existing || (existing as SetupConnection).enabledModels !== undefined ? 'enabled' : 'legacy'}"` : ''}${existing ? ` data-expected-id="${esc(existing.id)}"` : ''}><header class="sheet-head paper-buff">${back}<h1 class="sheet-title">${heading}</h1></header><div class="compose-body setup-body">
    <fieldset class="setup-edit-fields" data-setup-edit-fields><div class="setup-edit-content">${notes}${content}</div></fieldset><p class="setup-feedback${feedback?.error ? ' is-error' : ''}" role="status"${feedback ? '' : ' hidden'}>${esc(feedback?.message ?? '')}${next}</p>
    <div class="compose-actions"><button type="submit" class="btn-ink">保存配置</button>${kind === 'connection' && !existing ? '<button type="button" class="btn-ghost" data-setup-reconcile hidden>检查上次保存结果</button>' : ''}</div></div></form>`;
}

function connectionFields(data: SetupSnapshot, existing?: SetupConnection, draft?: ConnectionDraft, agent?: AgentDraft): string {
  const c = existing ?? draft;
  const selected = existing?.enabledModels ?? existing?.models ?? [...new Set([agent?.model, agent?.smallModel].filter((model): model is string => Boolean(model && model.trim() === model && model.length <= 200 && !/[\u0000-\u001f\u007f]/.test(model))))];
  const referenced = existing ? data.agents.filter(agent => agent.connectionId === existing.id) : [];
  const upgradeModels = [...new Set([...selected, ...referenced.flatMap(agent => [agent.model, ...(agent.smallModel ? [agent.smallModel] : [])])])];
  return `<p class="setup-lead">为 Agent 指定一个官方 API 或兼容中转。</p>
    ${field('供应商名称', text('name', existing?.name ?? existing?.id ?? providerNameFromUrl(draft?.baseUrl ?? ''), 'required maxlength="200" placeholder="如我的模型中转"'))}
    ${field('接口类型', `<select name="provider"><option value="anthropic"${select('anthropic', c?.provider)}>Anthropic 兼容</option><option value="openai"${select('openai', c?.provider)}>OpenAI 兼容</option><option value="google"${select('google', c?.provider)}>Gemini 兼容</option></select>`)}
    ${field('供应商状态', `<select name="providerEnabled"><option value="true"${select('true', String(existing?.enabled !== false))}>启用</option><option value="false"${select('false', String(existing?.enabled !== false))}>停用</option></select>`, '停用在重启核心后阻止新尝试，不会中止已在途的尝试。')}
    ${field('上游地址（可选）', text('baseUrl', c?.baseUrl, 'type="url" placeholder="留空使用官方地址"'), 'Anthropic 地址不带末尾 /v1；OpenAI 通常包含 /v1；Gemini 不带版本号（如 https://generativelanguage.googleapis.com）。中转方可以看到提示词和项目代码。')}
    ${field('鉴权方式', `<select name="auth"><option value="">按厂商默认</option><option value="bearer"${select('bearer', c?.auth)}>Bearer</option><option value="x-api-key"${select('x-api-key', c?.auth)}>x-api-key</option><option value="x-goog-api-key"${select('x-goog-api-key', c?.auth)}>x-goog-api-key</option></select>`)}
    ${field(existing?.keyConfigured ? '替换 API Key（可选）' : 'API Key', '<input type="password" name="apiKey" autocomplete="new-password" placeholder="不显示已保存的 Key">', '新 Key 只存核心主机的受限文件；留空保留已配置的 Key。')}
    ${field('核心环境变量名（可选）', text('apiKeyEnv', existing ? (existing.keySource === 'environment' ? existing.apiKeyEnv : '') : draft?.apiKeyEnv, 'placeholder="已有环境变量时填写"'), '也可以不输入 Key，直接引用核心主机已有的环境变量。')}
    <section class="setup-diagnostics" aria-label="连接与模型检测">
      <h2>连接与模型</h2><div class="setup-diagnostic-actions"><button type="button" class="btn-ghost" data-diagnostic-action="check">检测连接</button><button type="button" class="btn-ghost" data-diagnostic-action="models">获取模型列表</button></div>
      <p class="setup-note">从核心检查此地址；获取列表不验证推理能力。不支持列表的中转仍可手填模型。</p>
      <p data-diagnostic-status role="status"></p>
      ${existing && existing.enabledModels === undefined ? `<p class="setup-note">旧版目录规则：所选模型仅用于推荐，不限制原有调用。升级后只允许已启用模型。</p><label class="setup-check"><input type="checkbox" name="upgradeCatalog" data-upgrade-models="${esc(JSON.stringify(upgradeModels))}">升级为启用目录（预选当前推荐及 Agent 引用的主模型和小模型）</label>` : '<p class="setup-note">勾选要开放给 Agent 的模型；不在官方价格表中的模型也能执行，费用记为未知。</p>'}
      <input type="hidden" name="selectedModels" value="${esc(JSON.stringify(selected))}">
      ${field('搜索模型', text('modelSearch', '', 'type="search" placeholder="按模型 ID 筛选"'))}
      <div class="setup-model-list" data-diagnostic-list>${diagnosticsRows(selected, selected, new Set(data.pricing.filter(p => p.provider === c?.provider).map(p => p.model)), [])}</div>
      <div class="setup-manual-model">${field('手动模型 ID', text('manualModel', '', 'placeholder="中转不提供列表时填写"'))}<button type="button" class="btn-ghost" data-diagnostic-add>添加模型</button></div>
      <p class="setup-note">测试会发送最小推理请求，可能产生上游费用；用量计入所选项目的统计，费用按官方价格表折算，不在表中的模型记为未知。</p>
      ${field('测试用量归属项目', `<select name="diagnosticProject"><option value="">选择项目</option>${data.projects.map(p => `<option value="${esc(p.id)}"${data.activeProjectIds && !data.activeProjectIds.includes(p.id) ? ' disabled' : ''}>${esc(p.name)}${data.activeProjectIds && !data.activeProjectIds.includes(p.id) ? '（待重启）' : ''}</option>`).join('')}</select>`)}
      ${existing ? '<button type="button" class="btn-ghost" data-diagnostic-action="probe">测试所选模型（可能计费）</button>' : '<p class="setup-note">保存供应商后可进行可能计费的推理测试，以便记录供应商归属。</p>'}
    </section>
    <p class="setup-note" data-provider-impact role="status"></p><label class="setup-check" data-confirm-impact hidden><input type="checkbox" name="confirmImpact">我已了解影响，确认保存；不会自动切换或重试 Agent。</label>
    <details class="setup-advanced"><summary>高级：固定请求头</summary><div class="setup-extra">
      ${field('固定请求头（JSON）', `<textarea name="headers" rows="2">${esc(JSON.stringify(existing?.headers ?? {}, null, 2))}</textarea>`, '只填写非机密的路由头。')}
    </div></details>`;
}

/** 供应商与模型共同构成选择身份，编码仅用于表单，绝不按模型名跨供应商查找。 */
export function modelRefOptions(data: SetupSnapshot, engine: SetupAgent['engine'], selected?: { connectionId: string; model: string }): string {
  const options = data.connections.filter(c => c.enabledModels !== undefined).map(c => {
    const name = c.name ?? c.id;
    const duplicate = data.connections.filter(other => (other.name ?? other.id) === name).length > 1;
    let host = '';
    try { host = c.baseUrl ? new URL(c.baseUrl).host : '官方地址'; } catch { host = c.baseUrl ?? ''; }
    const label = duplicate ? `${name} · ${host}` : name;
    const models = [...(c.enabledModels ?? [])];
    if (selected?.connectionId === c.id && !models.includes(selected.model)) models.push(selected.model);
    const compatible = engineAccepts(engine, c.provider);
    return `<optgroup label="${esc(label)}">${models.map(model => {
      const value = JSON.stringify([c.id, model]);
      const current = selected?.connectionId === c.id && selected.model === model;
      const available = c.enabled !== false && Boolean(c.enabledModels?.includes(model)) && compatible;
      const priced = data.pricing.some(price => price.provider === c.provider && price.model === model);
      return `<option value="${esc(value)}"${current ? ' selected' : ''}${!available && !current ? ' disabled' : ''}>${esc(model)}${!available ? ' · 不可用' : !priced ? ' · 不在官方价格表，费用记为未知' : ''}</option>`;
    }).join('')}</optgroup>`;
  }).join('');
  return `<option value="">请选择供应商与模型</option>${options}<option value="legacy">沿用项目上游或旧版连接</option>`;
}

function agentFields(existing: SetupAgent | undefined, data: SetupSnapshot, draft?: AgentDraft): string {
  const a = existing ?? draft;
  const engine = a?.engine ?? 'direct';
  const provider: ModelProvider = a?.provider ?? (engine === 'direct' ? 'anthropic' : ENGINE_PROVIDER[engine]);
  const role = a?.role ?? '';
  const capabilities = a?.capabilities.join(', ') ?? '';
  const projects = data.projects.map(p => `<label class="setup-check"><input type="checkbox" name="projectScope" value="${esc(p.id)}"${checked(existing?.projects?.includes(p.id) ?? false)}> ${esc(p.name)}</label>`).join('');
  const models = modelsForConnection(data, provider, a?.connectionId);
  const connection = data.connections.find(item => item.id === a?.connectionId);
  const modern = connection?.enabledModels !== undefined;
  const ref = modern && a?.model ? { connectionId: connection.id, model: a.model } : undefined;
  return `<p class="setup-lead">选择角色、执行引擎和模型连接。</p>
    ${field('Agent ID', text('id', a?.id, `required pattern="[a-z0-9][a-z0-9-]*" ${existing ? 'readonly' : ''} placeholder="如 coder"`))}
    ${field('角色预设', `<select name="rolePreset"><option value="">自定义 / 保持当前设置</option>${ROLE_PRESETS.map(p => `<option value="${esc(p.id)}">${esc(p.role)}</option>`).join('')}</select>`, '选择后可继续调整角色、能力和引擎。')}
    ${field('角色', text('role', role, 'required placeholder="如程序员"'))}
    ${field('能力', text('capabilities', capabilities, 'required placeholder="develop, test"'), '用逗号分隔，例如 classify、score、develop、test、report、product；协调员只填写 coordinate，使用独立连接和核心直连。')}
    ${field('执行引擎', `<select name="engine"><option value="direct"${select('direct', engine)}>核心直连</option><option value="claude-code"${select('claude-code', engine)}>Claude Code</option><option value="codex"${select('codex', engine)}>Codex</option><option value="gemini-cli"${select('gemini-cli', engine)}>Gemini CLI</option><option value="agy"${select('agy', engine)}>Antigravity (ACP)</option></select>`)}
    ${field('供应商 / 模型', `<select name="modelRef">${modelRefOptions(data, engine, ref).replace('value="legacy"', `value="legacy"${!modern && a?.model && (existing || !a.connectionId) ? ' selected' : ''}`)}</select>`, '未定价模型可保存，补齐费用规则后才能执行。')}
    <p class="setup-note" data-model-ref-status role="status"></p>
    <div data-legacy-model${modern || !a?.model || (!existing && a?.connectionId) ? ' hidden' : ''}>
    ${field('接口类型', `<select name="provider"><option value="anthropic"${select('anthropic', provider)}>Anthropic</option><option value="openai"${select('openai', provider)}>OpenAI</option><option value="google"${select('google', provider)}>Gemini</option></select>`)}
    ${field('旧版连接', `<select name="connectionId"><option value="">沿用项目级上游</option>${data.connections.filter(c => c.enabledModels === undefined && c.id === existing?.connectionId).map(c => `<option value="${esc(c.id)}" data-provider="${esc(c.provider)}"${c.provider !== provider ? ' hidden disabled' : ''}${select(c.id, a?.connectionId)}>${esc(c.name ?? c.id)} · ${esc(c.provider)}${c.enabled === false ? '（已停用）' : ''}${c.keyConfigured ? '' : '（缺少 Key）'}</option>`).join('')}</select>`, '旧绑定可继续使用；新绑定请先升级供应商目录。')}
    ${field('模型', `${text('model', a?.model, 'list="setup-models" placeholder="输入价格表中的模型 ID"')}<datalist id="setup-models">${models.map(model => `<option value="${esc(model)}"></option>`).join('')}</datalist>`)}
    ${field('小模型（可选）', text('smallModel', a?.smallModel, 'list="setup-models"'), '仅 Claude Code 与 Gemini CLI 使用；留空沿用主模型。')}</div>
    <div data-catalog-small${modern && SMALL_MODEL_ENGINES.has(engine) ? '' : ' hidden'}>${field('小模型（可选）', `<select name="catalogSmallModel"><option value="">沿用主模型</option>${[...new Set([...(connection?.enabledModels ?? []), ...(a?.smallModel ? [a.smallModel] : [])])].map(model => `<option value="${esc(model)}"${select(model, a?.smallModel)}>${esc(model)}${!connection?.enabledModels?.includes(model) ? ' · 不可用' : ''}</option>`).join('')}</select>`, '仅 Claude Code 与 Gemini CLI 使用。')}</div>
    <div data-engine-permission${engine === 'claude-code' || engine === 'agy' || engine === 'codex' ? '' : ' hidden'}>
      <div data-permission-modes="claude"${engine === 'claude-code' ? '' : ' hidden'}>${field('Claude Code 默认权限模式', `<select data-permission-mode="claude">${permissionOptions(a?.permissionMode)}</select>`, '新建驾驶舱会话默认使用此模式；三档统一为「逐项询问 / 自动判断 / 全量放开」。')}</div>
      <div data-permission-modes="agy"${engine === 'agy' ? '' : ' hidden'}>${field('Antigravity 默认权限模式', `<select data-permission-mode="agy">${permissionOptions(a?.permissionMode)}</select>`, '新建 Antigravity 会话默认使用此模式；三档统一为「逐项询问 / 自动判断 / 全量放开」。')}</div>
      <div data-permission-modes="codex"${engine === 'codex' ? '' : ' hidden'}>${field('Codex 默认权限模式', `<select data-permission-mode="codex">${permissionOptions(a?.permissionMode)}</select>`, '全量放开使用 danger-full-access，仅用于可信仓库；会话中切换从下一轮生效。')}</div>
    </div>
    ${field('最大并发', text('maxConcurrency', String(existing?.maxConcurrency ?? 1), 'type="number" min="1" max="100" required'))}
    <fieldset class="setup-scope"><legend>参与项目</legend><label class="setup-check"><input type="checkbox" name="allProjects"${checked(!existing?.projects)}> 按连接允许的全部项目</label><div class="setup-project-options">${projects}</div></fieldset>`;
}

/**
 * 项目列表的副标题：仓库，GitLab 项目附令牌剩余天数（按接入页填写的到期日，D23）。
 * 没配线上仓库但有本机目录的（驾驶舱添加的本地项目）写「本机项目 · 探测到的远端或路径」，不误报缺仓库（LP-05）。
 */
export function projectSummary(p: SetupProject, now = Date.now()): string {
  if (!p.repository) {
    if (p.workspaceDir || p.detectedRemote) return `本机项目 · ${p.detectedRemote || p.workspaceDir}`;
    return '尚未配置仓库';
  }
  const name = `${p.repository.owner}/${p.repository.repo}`;
  if (p.repository.platform !== 'gitlab') return name;
  const expiresAt = p.repository.tokenExpiresAt;
  if (!expiresAt) return `GitLab · ${name}`;
  const days = Math.ceil((Date.parse(`${expiresAt}T00:00:00Z`) - now) / 86_400_000);
  return `GitLab · ${name} · ${days > 0 ? `令牌剩 ${days} 天` : '令牌已过期'}`;
}

/** 仓库地址是否指向 GitLab：github.com 以外的 HTTPS 主机都按 GitLab 处理（D23）；地址无效时为 false */
export function isGitlabUrl(value: string): boolean {
  try { const url = new URL(value.trim()); return url.protocol === 'https:' && url.hostname !== 'github.com'; } catch { return false; }
}

/** 已配置仓库 → 表单里的地址 */
function repositoryUrl(repository: SetupProject['repository']): string {
  if (!repository) return '';
  return repository.platform === 'gitlab' ? `https://${repository.host ?? 'gitlab.com'}/${repository.owner}/${repository.repo}` : `https://github.com/${repository.owner}/${repository.repo}`;
}

function projectFields(p?: SetupProject): string {
  const repo = repositoryUrl(p?.repository ?? null);
  const gitlab = p?.repository?.platform === 'gitlab' ? p.repository : undefined;
  const tokenState = p?.gitlabTokenConfigured ? `已配置（${p.gitlabTokenSource === 'managed' ? 'Armil 保存' : `环境变量 ${gitlab?.tokenEnv ?? ''}`}），留空则沿用` : '尚未配置';
  const cockpitNote = p?.origin === 'cockpit'
    ? `<p class="setup-note" data-setup-cockpit-origin>这是在驾驶舱添加的本机项目${p.detectedRemote ? `（本地仓库远端 ${esc(p.detectedRemote)}）` : ''}。驾驶舱里使用不需要填仓库；要用 PR、CI、Issue 收录等自动化时再补仓库地址。</p>`
    : '';
  return `<p class="setup-lead">接入已有仓库；模型用量按项目统计，不设费用上限。</p>${cockpitNote}
    ${field('项目 ID', text('id', p?.id, `required pattern="[a-z0-9][a-z0-9-]*" ${p ? 'readonly' : ''} placeholder="如 my-project"`))}
    ${field('名称', text('name', p?.name, 'required placeholder="项目名称"'))}
    ${field('仓库地址', text('repositoryUrl', repo, 'type="url" placeholder="https://github.com/owner/repo 或 https://gitlab.com/group/project"'), '可留空；交付需要仓库。github.com 为 GitHub（用 GitHub App），其他主机按 GitLab 处理（用项目访问令牌，可以带子组）。')}
    <div class="setup-gitlab" data-gitlab-fields${gitlab || isGitlabUrl(repo) ? '' : ' hidden'}>
      ${field('GitLab 项目访问令牌', `<input type="password" name="gitlabToken" autocomplete="new-password" placeholder="${esc(tokenState)}">`, '在 GitLab 项目「设置 → 访问令牌」创建：角色 Maintainer，权限范围 api 与 write_repository。只保存在核心主机的受限文件里，不回显。')}
      ${field('或：核心环境变量名（可选）', text('gitlabTokenEnv', gitlab && p?.gitlabTokenSource === 'environment' ? gitlab.tokenEnv : '', 'placeholder="核心主机上已设置令牌时填写"'))}
      ${field('令牌到期日（可选）', text('gitlabTokenExpiresAt', gitlab?.tokenExpiresAt, 'type="date"'), '能从 GitLab 读到时自动使用；读不到时按这里的日期在到期前 30 天、7 天提醒。')}
      <details class="setup-advanced"${gitlab?.apiBaseUrl || gitlab?.caFile ? ' open' : ''}><summary>自建实例（可选）</summary><div class="setup-extra">
        ${field('接口地址前缀', text('gitlabApiBaseUrl', gitlab?.apiBaseUrl, 'type="url" placeholder="缺省 https://<主机名>/api/v4"'))}
        ${field('CA 证书文件（核心主机上的路径）', text('gitlabCaFile', gitlab?.caFile, 'placeholder="/path/to/internal-ca.pem"'), '只在系统根证书之外追加信任，不会跳过证书校验。')}
      </div></details>
    </div>
    <div class="setup-check-action"><button type="button" class="btn-ghost" data-setup-check-repo>检查访问</button><span data-repo-result role="status"></span></div>
    <p class="setup-note">检查为可选操作，不阻止保存；请在启用交付前确认访问权限。GitLab 会核对令牌角色、权限范围、目标分支并显示到期日。</p>
    ${field('核心主机上的仓库路径（可选）', text('workspaceDir', p?.workspaceDir, 'placeholder="留空则由核心自动克隆"'), '留空时核心用仓库凭证把上面的仓库克隆到数据目录，每次执行前拉取最新代码；填写则使用运行核心的机器上已有的本地仓库。')}
    ${field('目标分支', text('baseBranch', p?.repository?.baseBranch ?? 'main', 'required'))}
    <details class="setup-advanced"${p?.worktree?.setupCommand || p?.worktree?.cleanupCommand ? ' open' : ''}><summary>Worktree 生命周期钩子（可选）</summary><div class="setup-extra">
      ${field('Worktree 准备命令（setupCommand）', text('worktreeSetupCommand', p?.worktree?.setupCommand, 'maxlength="2000" placeholder="例如：cp $AGENT_OS_PROJECT_DIR/.env .env"'), '新建或原路径恢复 Worktree 后在工作区目录执行（默认超时 120s）；留空则完全不执行任何命令，也不隐式复制 .env。可用环境变量：AGENT_OS_WORKTREE、AGENT_OS_PROJECT_DIR、AGENT_OS_WORK_ITEM_ID。')}
      ${field('Worktree 清理命令（cleanupCommand）', text('worktreeCleanupCommand', p?.worktree?.cleanupCommand, 'maxlength="2000" placeholder="例如：./scripts/stop-dev.sh"'), '归档卸载或删除 Worktree 目录前执行（默认超时 60s）；执行失败会在会话顶部显示错误，不静默吞错。')}
    </div></details>
    <label class="setup-check"><input type="checkbox" name="issuesEnabled"${checked(p?.issuesEnabled ?? false)}> 定期收录 Issue（目前只支持 GitHub）</label>
    <p class="setup-note">启用后沿用影子模式默认规则，实际收录从核心重启后开始。</p>`;
}
