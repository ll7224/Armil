/** 接入配置：沿用进程单与纸面表单，不把核心地址与模型连接混为一谈。 */
import type { LocalCli, ModelProvider, SetupAgent, SetupConnection, SetupProject, SetupSnapshot } from '../types.js';
import { localImport, recommendRoles, modelsForConnection, ROLE_PRESETS, type AgentDraft, type ConnectionDraft, type SetupDraft } from '../local-setup.js';
import { diagnosticsRows } from '../connection-diagnostics.js';
import { esc } from './dom.js';
import { ICONS } from './icons.js';

export type SetupKind = 'overview' | 'connection' | 'agent' | 'project';
/** 保存后的反馈；continueAgent 为真时附「继续添加 Agent」（导入连接后接着配 Agent） */
export interface SetupFeedback { message: string; error?: boolean; continueAgent?: boolean; }
const select = (value: string, current: string | undefined) => value === current ? ' selected' : '';
const checked = (value: boolean) => value ? ' checked' : '';
const field = (label: string, input: string, hint = '') => `<label class="input"><span>${esc(label)}</span>${input}${hint ? `<small class="setup-hint">${esc(hint)}</small>` : ''}</label>`;
const text = (name: string, value = '', options = '') => `<input name="${name}" value="${esc(value)}" ${options}>`;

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
    return `${host} · ${c.enabled === false ? '已停用' : '已启用'} · ${models}${c.billing === 'subscription' ? ' · 订阅计费' : ''} · ${c.keyConfigured ? 'Key 已配置' : '缺少 Key'}${data.restartRequired ? ' · 已保存，待重启生效' : ' · 当前生效'}`;
  };
  const agentDetail = (a: SetupAgent) => {
    const c = data.connections.find(item => item.id === a.connectionId);
    const models = [a.model, ...(a.smallModel ? [a.smallModel] : [])];
    const status = c ? [c.enabled === false ? '供应商已停用' : '', !c.keyConfigured ? '缺少 Key' : '',
      c.enabledModels !== undefined && models.some(model => !c.enabledModels!.includes(model)) ? '模型未启用' : '',
      c.billing !== 'subscription' && models.some(model => !c.pricing.some(price => price.model === model) && !data.pricing.some(price => price.provider === a.provider && price.model === model)) ? '缺少单价' : ''] : [];
    return `${a.engine} · ${a.model}${status.filter(Boolean).map(value => ` · ${value}`).join('')}`;
  };
  const scan = local ? `<div class="setup-scan-result">${local.map(cli => scanRow(cli, data)).join('')}</div>` : '';
  const recommendations = recommendRoles(data);
  const recommended = recommendations.length ? group('建议补充的角色', '', recommendations.map((item, index) =>
    `<button type="button" class="setup-row" data-setup-recommend="${index}"><span class="setup-row-name">${esc(item.role)}</span><span class="setup-row-detail">${esc(`${item.capabilities.join('、')} · ${item.draft.agent?.engine} · ${item.draft.agent?.model || '待选模型'}`)}</span></button>`).join(''), false) : '';
  if (category === 'connection') return `<p class="setup-note">供应商可由多个 Agent 共用。保存后重启核心生效。</p>${group('供应商', 'connection', data.connections.map(c => row('connection', c.id, c.name ?? c.id, providerDetail(c))).join(''))}<details class="setup-local"${local || error ? ' open' : ''}><summary>已配置本机 CLI？可选导入</summary><p class="setup-note">检测会读取本机 CLI 配置文件；凭证值不会导入或上传。</p><button type="button" class="btn-ghost" data-setup-detect>检测本机 CLI</button>${error ? `<p class="setup-note" role="status">${esc(error)}</p>` : ''}${scan}</details>`;
  if (category === 'agent') return `${group('Agent', 'agent', data.agents.map(a => row('agent', a.id, a.role, agentDetail(a))).join(''))}${recommended}`;
  if (category === 'project') return group('项目', 'project', data.projects.map(p => row('project', p.id, p.name, p.repository ? `${p.repository.owner}/${p.repository.repo}` : '尚未配置仓库')).join(''));
  return `<div class="setup-intro"><p>先添加模型连接，再选择 Agent 角色。无需在本机安装 CLI。</p><button type="button" class="btn-ink" data-setup-open="connection">添加模型连接</button><p class="setup-note">配置保存后重启核心生效；当前任务不会自动中断。</p><details class="setup-local"${local || error ? ' open' : ''}><summary>已配置本机 CLI？可选导入</summary><p class="setup-note">检测会读取本机 CLI 配置文件，其中可能包含 Key；凭证值不会作为导入内容返回或上传。不会读取登录文件或执行 CLI。Agent 在核心容器中运行。</p><button type="button" class="btn-ghost" data-setup-detect>检测本机 CLI</button>${error ? `<p class="setup-note" role="status">${esc(error)}</p>` : ''}${scan}</details></div>
    ${recommended}
    ${group('供应商', 'connection', data.connections.map(c => row('connection', c.id, c.name ?? c.id, providerDetail(c))).join(''))}
    ${group('Agent', 'agent', data.agents.map(a => row('agent', a.id, a.role, agentDetail(a))).join(''))}
    ${group('项目', 'project', data.projects.map(p => row('project', p.id, p.name, p.repository ? `${p.repository.owner}/${p.repository.repo}` : '尚未配置仓库')).join(''))}`;
}

/** 检测结果的一行：能导入的给「导入为连接」，只有程序的给「按此引擎配置」 */
function scanRow(cli: LocalCli, data: SetupSnapshot): string {
  const name = cli.engine === 'claude-code' ? 'Claude Code' : 'Codex';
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
    ${field('接口类型', `<select name="provider"><option value="anthropic"${select('anthropic', c?.provider)}>Anthropic 兼容</option><option value="openai"${select('openai', c?.provider)}>OpenAI 兼容</option></select>`)}
    ${field('计费方式', `<select name="billing" data-billing-original="${existing ? esc(existing.billing ?? 'metered') : ''}"><option value="metered"${select('metered', existing?.billing ?? 'metered')}>按量计费（按单价计美元，受项目预算约束）</option><option value="subscription"${select('subscription', existing?.billing ?? 'metered')}>订阅中转（无需单价，金额未知）</option></select>`, '订阅中转的额度由中转 Key 的上限保证，本系统不限次数；只能在允许订阅计量的项目执行。多个项目共用同一 Key 会互相占用额度，需要隔离时请为项目分开配置 Key。')}
    <div class="setup-impact" data-billing-impact hidden><p class="setup-note" data-billing-impact-text></p><label class="setup-check"><input type="checkbox" name="confirmBilling">我已了解计费方式变更的影响，重启核心后对新尝试生效</label></div>
    ${field('供应商状态', `<select name="providerEnabled"><option value="true"${select('true', String(existing?.enabled !== false))}>启用</option><option value="false"${select('false', String(existing?.enabled !== false))}>停用</option></select>`, '停用在重启核心后阻止新尝试，不会中止已在途的尝试。')}
    ${field('上游地址（可选）', text('baseUrl', c?.baseUrl, 'type="url" placeholder="留空使用官方地址"'), 'Anthropic 地址不带末尾 /v1；OpenAI 通常包含 /v1。中转方可以看到提示词和项目代码。')}
    ${field('鉴权方式', `<select name="auth"><option value="">按厂商默认</option><option value="bearer"${select('bearer', c?.auth)}>Bearer</option><option value="x-api-key"${select('x-api-key', c?.auth)}>x-api-key</option></select>`)}
    ${field(existing?.keyConfigured ? '替换 API Key（可选）' : 'API Key', '<input type="password" name="apiKey" autocomplete="new-password" placeholder="不显示已保存的 Key">', '新 Key 只存核心主机的受限文件；留空保留已配置的 Key。')}
    ${field('核心环境变量名（可选）', text('apiKeyEnv', existing ? (existing.keySource === 'environment' ? existing.apiKeyEnv : '') : draft?.apiKeyEnv, 'placeholder="已有环境变量时填写"'), '也可以不输入 Key，直接引用核心主机已有的环境变量。')}
    <section class="setup-diagnostics" aria-label="连接与模型检测">
      <h2>连接与模型</h2><div class="setup-diagnostic-actions"><button type="button" class="btn-ghost" data-diagnostic-action="check">检测连接</button><button type="button" class="btn-ghost" data-diagnostic-action="models">获取模型列表</button></div>
      <p class="setup-note">从核心检查此地址；获取列表不验证推理能力。不支持列表的中转仍可手填模型。</p>
      <p data-diagnostic-status role="status"></p>
      <div class="setup-diagnostic-recovery" data-diagnostic-recovery hidden>
        <label class="setup-check"><input type="checkbox" name="confirmUnblock">我已核对上游计量；解除会恢复该项目此厂商的其他连接和 Agent 调用。</label>
        <button type="button" class="btn-ghost" data-diagnostic-unblock disabled>解除暂停（不自动重试）</button>
      </div>
      ${existing && existing.enabledModels === undefined ? `<p class="setup-note">旧版目录规则：所选模型仅用于推荐，不限制原有调用。升级后只允许已启用模型。</p><label class="setup-check"><input type="checkbox" name="upgradeCatalog" data-upgrade-models="${esc(JSON.stringify(upgradeModels))}">升级为启用目录（预选当前推荐及 Agent 引用的主模型和小模型）</label>` : '<p class="setup-note">勾选要开放给 Agent 的模型；按量计费时未定价模型保存后仍不能执行，订阅中转不需要单价。</p>'}
      <input type="hidden" name="selectedModels" value="${esc(JSON.stringify(selected))}">
      ${field('搜索模型', text('modelSearch', '', 'type="search" placeholder="按模型 ID 筛选"'))}
      <div class="setup-model-list" data-diagnostic-list>${diagnosticsRows(selected, selected, new Set([...data.pricing.filter(p => p.provider === c?.provider).map(p => p.model), ...(existing?.pricing.map(p => p.model) ?? [])]), [], '', false, existing?.billing === 'subscription')}</div>
      <div class="setup-manual-model">${field('手动模型 ID', text('manualModel', '', 'placeholder="中转不提供列表时填写"'))}<button type="button" class="btn-ghost" data-diagnostic-add>添加模型</button></div>
      ${field('测试费用归属项目', `<select name="diagnosticProject"><option value="">选择项目</option>${data.projects.map(p => `<option value="${esc(p.id)}"${data.activeProjectIds && !data.activeProjectIds.includes(p.id) ? ' disabled' : ''}>${esc(p.name)}${data.activeProjectIds && !data.activeProjectIds.includes(p.id) ? '（待重启）' : ''}</option>`).join('')}</select>`)}
      <p class="setup-note">测试会发送最小推理请求并可能计费，使用当前生效的项目预算；单价优先用此草稿，未覆盖时用生效的全局价格。缺单价不调用；成功但缺用量会按预留额计费并暂停该项目的此厂商调用。</p>
      <p class="setup-note">首次接入建议只测 1 个模型。预留参考请求大小与同项目同模型的历史最高总输入；超额会照实入账、停止本批测试并暂停该项目此厂商的后续调用，核对后须手动解除。预留不是供应商账单硬上限。</p>
      ${existing ? '<button type="button" class="btn-ghost" data-diagnostic-action="probe">测试所选模型（可能计费）</button>' : '<p class="setup-note">保存供应商后可进行可能计费的推理测试，以便记录供应商归属。</p>'}
    </section>
    <p class="setup-note" data-provider-impact role="status"></p><label class="setup-check" data-confirm-impact hidden><input type="checkbox" name="confirmImpact">我已了解影响，确认保存；不会自动切换或重试 Agent。</label>
    <details class="setup-advanced"><summary>添加或覆盖模型单价</summary><div class="setup-extra">
      ${field('模型 ID', text('newPriceModel', '', 'placeholder="如 my-model"'))}
      ${field('输入单价（美元 / 百万 token）', text('newPriceInput', '', 'type="number" min="0.000001" step="any"'))}
      ${field('输出单价（美元 / 百万 token）', text('newPriceOutput', '', 'type="number" min="0.000001" step="any"'), '中转价格不同也请覆盖；未覆盖的模型沿用全局价格表。')}
      <p class="setup-note">如上游分别收取缓存费用，请按实际价格填写；留空按输入单价计算，可能低估实际费用。</p>
      ${field('缓存读取单价（可选）', text('newPriceCacheRead', '', 'type="number" min="0" step="any"'))}
      ${field('缓存写入单价（可选）', text('newPriceCacheWrite', '', 'type="number" min="0" step="any"'))}
      ${field('一小时缓存写入单价（可选）', text('newPriceCacheWrite1h', '', 'type="number" min="0" step="any"'), '单位均为美元 / 百万 token。')}
    </div></details>
    <details class="setup-advanced"><summary>高级：请求头与价格 JSON</summary><div class="setup-extra">
      ${field('固定请求头（JSON）', `<textarea name="headers" rows="2">${esc(JSON.stringify(existing?.headers ?? {}, null, 2))}</textarea>`, '只填写非机密的路由头。')}
      ${field('连接单价（JSON 数组）', `<textarea name="pricing" rows="4">${esc(JSON.stringify(existing?.pricing ?? [], null, 2))}</textarea>`, '美元 / 百万 token；未覆盖的模型使用全局价格表。')}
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
    const compatible = engine === 'direct' || (engine === 'codex' ? c.provider === 'openai' : c.provider === 'anthropic');
    return `<optgroup label="${esc(label)}">${models.map(model => {
      const value = JSON.stringify([c.id, model]);
      const current = selected?.connectionId === c.id && selected.model === model;
      const available = c.enabled !== false && Boolean(c.enabledModels?.includes(model)) && compatible;
      const priced = c.pricing.some(price => price.model === model) || data.pricing.some(price => price.provider === c.provider && price.model === model);
      return `<option value="${esc(value)}"${current ? ' selected' : ''}${!available && !current ? ' disabled' : ''}>${esc(model)}${!available ? ' · 不可用' : !priced ? ' · 待补费用规则，不能执行' : ''}</option>`;
    }).join('')}</optgroup>`;
  }).join('');
  return `<option value="">请选择供应商与模型</option>${options}<option value="legacy">沿用项目上游或旧版连接</option>`;
}

function agentFields(existing: SetupAgent | undefined, data: SetupSnapshot, draft?: AgentDraft): string {
  const a = existing ?? draft;
  const engine = a?.engine ?? 'direct';
  const provider: ModelProvider = a?.provider ?? (engine === 'codex' ? 'openai' : 'anthropic');
  const role = a?.role ?? '';
  const capabilities = a?.capabilities.join(', ') ?? '';
  const projects = data.projects.map(p => `<label class="setup-check"><input type="checkbox" name="projectScope" value="${esc(p.id)}"${checked(existing?.projects?.includes(p.id) ?? false)}> ${esc(p.name)}</label>`).join('');
  const models = modelsForConnection(data, provider, a?.connectionId);
  const connection = data.connections.find(item => item.id === a?.connectionId);
  const modern = connection?.enabledModels !== undefined;
  const ref = modern && a?.model ? { connectionId: connection.id, model: a.model } : undefined;
  return `<p class="setup-lead">选择角色、执行引擎和模型连接。</p>
    ${field('Agent ID', text('id', a?.id, `required pattern="[a-z0-9][a-z0-9-]*" ${existing ? 'readonly' : ''} placeholder="如 coder"`))}
    ${field('角色预设', `<select name="rolePreset"><option value="">自定义 / 保持当前设置</option>${ROLE_PRESETS.map(p => `<option value="${p.id}">${p.role}</option>`).join('')}</select>`, '选择后可继续调整角色、能力和引擎。')}
    ${field('角色', text('role', role, 'required placeholder="如程序员"'))}
    ${field('能力', text('capabilities', capabilities, 'required placeholder="develop, test"'), '用逗号分隔，例如 classify、score、develop、test、report、product。')}
    ${field('执行引擎', `<select name="engine"><option value="direct"${select('direct', engine)}>核心直连</option><option value="claude-code"${select('claude-code', engine)}>Claude Code</option><option value="codex"${select('codex', engine)}>Codex</option></select>`)}
    ${field('供应商 / 模型', `<select name="modelRef">${modelRefOptions(data, engine, ref).replace('value="legacy"', `value="legacy"${!modern && a?.model && (existing || !a.connectionId) ? ' selected' : ''}`)}</select>`, '未定价模型可保存，补齐费用规则后才能执行。')}
    <p class="setup-note" data-model-ref-status role="status"></p>
    <div data-legacy-model${modern || !a?.model || (!existing && a?.connectionId) ? ' hidden' : ''}>
    ${field('接口类型', `<select name="provider"><option value="anthropic"${select('anthropic', provider)}>Anthropic</option><option value="openai"${select('openai', provider)}>OpenAI</option></select>`)}
    ${field('旧版连接', `<select name="connectionId"><option value="">沿用项目级上游</option>${data.connections.filter(c => c.enabledModels === undefined && c.id === existing?.connectionId).map(c => `<option value="${esc(c.id)}" data-provider="${c.provider}"${c.provider !== provider ? ' hidden disabled' : ''}${select(c.id, a?.connectionId)}>${esc(c.name ?? c.id)} · ${esc(c.provider)}${c.enabled === false ? '（已停用）' : ''}${c.keyConfigured ? '' : '（缺少 Key）'}</option>`).join('')}</select>`, '旧绑定可继续使用；新绑定请先升级供应商目录。')}
    ${field('模型', `${text('model', a?.model, 'list="setup-models" placeholder="输入价格表中的模型 ID"')}<datalist id="setup-models">${models.map(model => `<option value="${esc(model)}"></option>`).join('')}</datalist>`)}
    ${field('小模型（可选）', text('smallModel', a?.smallModel, 'list="setup-models"'), '仅 Claude Code 使用；留空沿用主模型。')}</div>
    <div data-catalog-small${modern && engine === 'claude-code' ? '' : ' hidden'}>${field('小模型（可选）', `<select name="catalogSmallModel"><option value="">沿用主模型</option>${[...new Set([...(connection?.enabledModels ?? []), ...(a?.smallModel ? [a.smallModel] : [])])].map(model => `<option value="${esc(model)}"${select(model, a?.smallModel)}>${esc(model)}${!connection?.enabledModels?.includes(model) ? ' · 不可用' : ''}</option>`).join('')}</select>`, '仅 Claude Code 使用。')}</div>
    ${field('最大并发', text('maxConcurrency', String(existing?.maxConcurrency ?? 1), 'type="number" min="1" max="100" required'))}
    <fieldset class="setup-scope"><legend>参与项目</legend><label class="setup-check"><input type="checkbox" name="allProjects"${checked(!existing?.projects)}> 按连接允许的全部项目</label><div class="setup-project-options">${projects}</div></fieldset>`;
}

function projectFields(p?: SetupProject): string {
  const repo = p?.repository ? `https://github.com/${p.repository.owner}/${p.repository.repo}` : '';
  return `<p class="setup-lead">接入已有仓库，并为项目设置费用上限。</p>
    ${field('项目 ID', text('id', p?.id, `required pattern="[a-z0-9][a-z0-9-]*" ${p ? 'readonly' : ''} placeholder="如 my-project"`))}
    ${field('名称', text('name', p?.name, 'required placeholder="项目名称"'))}
    ${field('GitHub 仓库地址', text('repositoryUrl', repo, 'type="url" placeholder="https://github.com/owner/repo"'), '可留空；交付和 Issue 收录需要 GitHub。GitLab 尚未支持。')}
    <div class="setup-check-action"><button type="button" class="btn-ghost" data-setup-check-repo>检查 GitHub App 访问</button><span data-repo-result role="status"></span></div>
    <p class="setup-note">检查为可选操作，不阻止保存；请在启用交付前确认访问权限。</p>
    ${field('核心主机上的仓库路径', text('workspaceDir', p?.workspaceDir, 'required placeholder="/绝对路径/仓库"'), '路径属于运行核心的机器，需事先有本地仓库；不会自动克隆。')}
    ${field('目标分支', text('baseBranch', p?.repository?.baseBranch ?? 'main', 'required'))}
    ${field('项目预算上限（美元）', text('limitUsd', p?.limitUsd == null ? '' : String(p.limitUsd), 'type="number" min="0.000001" step="any" required'))}
    <label class="setup-check"><input type="checkbox" name="issuesEnabled"${checked(p?.issuesEnabled ?? false)}> 定期收录 GitHub Issue</label>
    <p class="setup-note">启用后沿用影子模式默认规则，实际收录从核心重启后开始。</p>
    <label class="setup-check"><input type="checkbox" name="subscriptionMetering" data-subscription-original="${String(p?.subscriptionMetering ?? false)}"${checked(p?.subscriptionMetering ?? false)}> 允许订阅计量</label>
    <p class="setup-note">开启后，此项目可以调用订阅中转供应商：调用额度由中转 Key 的上限保证，本系统不限次数，费用记为未知、不计入上方美元预算。中转返回 429 时阶段暂停，等待处理。</p>
    <div class="setup-impact" data-subscription-impact hidden><p class="setup-note" data-subscription-impact-text></p><label class="setup-check"><input type="checkbox" name="confirmSubscription">我已了解订阅计量的影响，重启核心后对新尝试生效</label></div>`;
}
