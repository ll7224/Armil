/** 连接诊断表单：只保存非机密的目录和结果，Key 每次从表单读取，不缓存。 */
import type { CoreClient } from './api.js';
import type { ConnectionDiagnosticResult, SetupChange, SetupPrice } from './types.js';
import { esc } from './ui/dom.js';

type ConnectionChange = Extract<SetupChange, { kind: 'connection' }>;
export function readConnectionForm(form: HTMLFormElement): ConnectionChange {
  const data = new FormData(form); const value = (name: string) => String(data.get(name) ?? '').trim();
  let headers: Record<string, string>; let pricing: SetupPrice[];
  try { headers = JSON.parse(value('headers')); pricing = JSON.parse(value('pricing')); }
  catch { throw new Error('请求头或单价不是有效 JSON，请检查后重试。'); }
  if (!Array.isArray(pricing) || !headers || Array.isArray(headers) || typeof headers !== 'object') throw new Error('单价须为数组，请求头须为对象。');
  const newModel = value('newPriceModel'); const input = value('newPriceInput'); const output = value('newPriceOutput');
  const cache = [value('newPriceCacheRead'), value('newPriceCacheWrite'), value('newPriceCacheWrite1h')];
  if (newModel || input || output || cache.some(Boolean)) {
    if (!newModel || !input || !output || !Number.isFinite(Number(input)) || !Number.isFinite(Number(output)) || Number(input) <= 0 || Number(output) <= 0) throw new Error('请完整填写模型 ID 和大于零的输入、输出单价。');
    if (cache.some(price => price !== '' && (!Number.isFinite(Number(price)) || Number(price) < 0))) throw new Error('缓存单价须为零或正数。');
    if (pricing.some(price => price.model === newModel)) throw new Error('该模型已有连接单价，请在高级价格中修改。');
    pricing.push({ model: newModel, inputPerMTok: Number(input), outputPerMTok: Number(output),
      ...(cache[0] !== '' ? { cacheReadPerMTok: Number(cache[0]) } : {}), ...(cache[1] !== '' ? { cacheWritePerMTok: Number(cache[1]) } : {}),
      ...(cache[2] !== '' ? { cacheWrite1hPerMTok: Number(cache[2]) } : {}) });
  }
  const apiKey = String(data.get('apiKey') ?? '');
  return { kind: 'connection', mode: form.dataset.mode as 'create' | 'edit', revision: form.dataset.revision!,
    ...(form.dataset.expectedId ? { expectedId: form.dataset.expectedId } : {}),
    connection: { ...(form.dataset.expectedId ? { id: form.dataset.expectedId } : {}), ...(value('name') ? { name: value('name') } : {}), provider: value('provider') as 'anthropic' | 'openai', baseUrl: value('baseUrl') || null,
      auth: value('auth') ? value('auth') as 'bearer' | 'x-api-key' : null, ...(value('apiKeyEnv') ? { apiKeyEnv: value('apiKeyEnv') } : {}),
      headers, pricing, ...(value('providerEnabled') ? { enabled: value('providerEnabled') === 'true' } : {}),
      ...(value('billing') ? { billing: value('billing') as 'metered' | 'subscription' } : {}), ...(form.dataset.catalogRule === 'enabled' || value('upgradeCatalog') === 'on' ? { enabledModels: JSON.parse(value('selectedModels') || '[]') }
        : { models: JSON.parse(value('selectedModels') || '[]') }) }, ...(apiKey ? { apiKey } : {}) };
}
export interface DiagnosticsState { generation: number; catalog: string[]; catalogLoaded: boolean; results: NonNullable<ConnectionDiagnosticResult['results']>; message: string; busy: boolean; controller?: AbortController; action?: 'check' | 'models' | 'probe'; }
export const freshDiagnostics = (models: string[] = []): DiagnosticsState => ({ generation: 0, catalog: models, catalogLoaded: false, results: [], message: '', busy: false });
export function invalidateDiagnostics(state: DiagnosticsState): void {
  state.generation++; state.results = [];
  state.message = state.busy ? `正在取消旧请求${state.action === 'probe' ? '；可能已产生费用，请在项目用量中核对。' : '…'}` : '配置已变更，请重新检测。';
  state.controller?.abort();
}
export const isCurrentDiagnostic = (state: DiagnosticsState, generation: number) => state.generation === generation;
/** @param subscription 订阅中转供应商：不需要单价，测试结果金额未知（D20） */
export function diagnosticsRows(catalog: string[], selected: string[], priced: Set<string>, results: DiagnosticsState['results'], search = '', catalogLoaded = false, subscription = false): string {
  return [...new Set([...selected, ...catalog])].filter(model => model.toLowerCase().includes(search.toLowerCase())).map(model => {
    const result = results.find(item => item.model === model);
    const label = result ? `${result.ok ? '已验证' : '未通过'} · ${result.message} · ${result.latencyMs} ms${result.costUsd !== undefined ? ` · 费用 $${result.costUsd.toFixed(6)}` : ''}${result.reservedUsd !== undefined ? ` · 预留 $${result.reservedUsd.toFixed(6)}` : ''}${result.metering ? ` · ${subscription ? `订阅计量，金额未知${result.metering === 'unmeterable' ? '，用量缺失' : ''}` : result.metering==='metered'?'按上游用量计费':result.metering==='estimated'?'预估计费':'用量缺失'}` : ''}${result.usage ? ` · 输入 ${result.usage.inputTokens} / 输出 ${result.usage.outputTokens} / 缓存读 ${result.usage.cacheReadTokens} / 缓存写 ${result.usage.cacheWriteTokens} token` : ''}`
      : subscription ? '未测试 · 订阅计量无需单价' : priced.has(model) ? '未测试' : '缺少单价 · 补齐后才能测试和调用';
    const catalogNote = catalogLoaded && !catalog.includes(model) ? ' · 本次列表未返回' : '';
    return `<label class="setup-model-row"><input type="checkbox" data-diagnostic-model value="${esc(model)}"${selected.includes(model) ? ' checked' : ''}><span>${esc(model)}<small>${esc(label + catalogNote)}</small></span></label>`;
  }).join('') || `<p class="setup-note">${search ? '没有匹配的模型，请更换搜索词。' : '还没有模型；获取列表或手动添加模型 ID。'}</p>`;
}

export class ConnectionDiagnosticsUi {
  private readonly states = new WeakMap<HTMLFormElement, DiagnosticsState>();
  private readonly pending = new Set<DiagnosticsState>();
  constructor(private readonly client: CoreClient, private readonly globalPrices: () => Array<SetupPrice & { provider: string }>) {}
  private state(form: HTMLFormElement): DiagnosticsState {
    let state = this.states.get(form);
    if (!state) { state = freshDiagnostics(this.selected(form)); this.states.set(form, state); }
    return state;
  }
  private selected(form: HTMLFormElement): string[] { return JSON.parse(form.querySelector<HTMLInputElement>('[name=selectedModels]')?.value || '[]'); }
  private render(form: HTMLFormElement): void {
    const state = this.state(form); const list = form.querySelector<HTMLElement>('[data-diagnostic-list]');
    const result = form.querySelector<HTMLElement>('[data-diagnostic-status]');
    let priced = new Set<string>(); let subscription = false;
    try { const change = readConnectionForm(form); subscription = change.connection.billing === 'subscription'; priced = new Set([...this.globalPrices().filter(p => p.provider === change.connection.provider).map(p => p.model), ...(change.connection.pricing ?? []).map(p => p.model)]); } catch { /* 原表单校验负责说明 */ }
    if (list) list.innerHTML = diagnosticsRows(state.catalog, this.selected(form), priced, state.results, form.querySelector<HTMLInputElement>('[name=modelSearch]')?.value ?? '', state.catalogLoaded, subscription);
    if (result) result.textContent = state.message;
    for (const button of form.querySelectorAll<HTMLButtonElement>('[data-diagnostic-action], [data-diagnostic-add], button[type=submit]')) button.disabled = state.busy || form.dataset.saving === 'true';
    const blocked = state.results.some(result => result.reservationExceeded || ['blocked', 'unmeterable'].includes(result.kind));
    const recovery = form.querySelector<HTMLElement>('[data-diagnostic-recovery]'); if (recovery) recovery.hidden = !blocked;
    const confirmation = form.querySelector<HTMLInputElement>('[name=confirmUnblock]'); if (confirmation && !blocked) confirmation.checked = false;
    const unblock = form.querySelector<HTMLButtonElement>('[data-diagnostic-unblock]');
    if (unblock) unblock.disabled = state.busy || !confirmation?.checked;
  }
  changed(form: HTMLFormElement, target: HTMLInputElement): void {
    if (target.name === 'modelSearch' || target.name === 'confirmUnblock') return this.render(form);
    if (target.matches('[data-diagnostic-model]')) {
      const set = new Set(this.selected(form));
      if (target.checked && !set.has(target.value) && set.size >= 500) {
        target.checked = false; this.state(form).message = '最多选择 500 个模型；请先取消其他模型。';
        return this.render(form);
      }
      if (target.checked) set.add(target.value); else set.delete(target.value);
      form.querySelector<HTMLInputElement>('[name=selectedModels]')!.value = JSON.stringify([...set]);
    } else if (target.name === 'manualModel' || target.name === 'selectedModels') return;
    const state = this.state(form); invalidateDiagnostics(state);
    if (['provider', 'baseUrl', 'auth', 'apiKey', 'apiKeyEnv', 'headers', 'id'].includes(target.name)) { state.catalog = this.selected(form); state.catalogLoaded = false; }
    this.render(form);
  }
  addModel(form: HTMLFormElement): void {
    const input = form.querySelector<HTMLInputElement>('[name=manualModel]')!; const model = input.value.trim();
    if (!model || model.length > 200 || /[\u0000-\u001f\u007f]/.test(model)) { this.state(form).message = '请填写有效的模型 ID（最多 200 字符）。'; return this.render(form); }
    const selected = [...new Set([...this.selected(form), model])];
    if (selected.length > 500) { this.state(form).message = '最多选择 500 个模型。'; return this.render(form); }
    form.querySelector<HTMLInputElement>('[name=selectedModels]')!.value = JSON.stringify(selected); input.value = '';
    invalidateDiagnostics(this.state(form)); this.render(form);
  }
  afterSave(previous: HTMLFormElement, next: HTMLFormElement): void {
    const state = this.states.get(previous); if (!state || state.busy) return;
    const project = previous.querySelector<HTMLSelectElement>('[name=diagnosticProject]')?.value;
    const select = next.querySelector<HTMLSelectElement>('[name=diagnosticProject]'); if (select && project) select.value = project;
    this.states.set(next, { ...state, catalog: [...state.catalog], results: [...state.results] }); this.render(next);
  }
  hasProbeResults(form: HTMLFormElement): boolean { return Boolean(this.states.get(form)?.results.length); }
  preferredModel(form: HTMLFormElement): string | undefined { return this.states.get(form)?.results.find(result => result.ok && this.selected(form).includes(result.model))?.model; }
  /** 离开表单或断开核心时停止探针；核心负责结算已发出的请求。 */
  cancelAll(): void { for (const state of this.pending) invalidateDiagnostics(state); }
  async unblock(form: HTMLFormElement): Promise<void> {
    const state = this.state(form); if (state.busy) return;
    const projectId = form.querySelector<HTMLSelectElement>('[name=diagnosticProject]')?.value;
    const provider = form.querySelector<HTMLSelectElement>('[name=provider]')?.value;
    if (!projectId || !provider) return;
    if (!state.results.some(result => result.reservationExceeded || ['blocked', 'unmeterable'].includes(result.kind)) || !form.querySelector<HTMLInputElement>('[name=confirmUnblock]')?.checked) return;
    const generation = state.generation;
    try {
      await this.client.unblockModels(projectId, provider);
      if (!isCurrentDiagnostic(state, generation)) return;
      invalidateDiagnostics(state); state.message = '已解除暂停，请手动重新测试。';
    }
    catch (error) { if (isCurrentDiagnostic(state, generation)) state.message = (error as Error).message; }
    this.render(form);
  }
  async run(form: HTMLFormElement, action: 'check' | 'models' | 'probe'): Promise<void> {
    const state = this.state(form); if (state.busy || form.dataset.saving === 'true') return;
    const generation = ++state.generation; const controller = new AbortController(); state.controller = controller; state.action = action; state.busy = true; this.pending.add(state); state.message = action === 'probe' ? '正在逐个测试，费用计入所选项目…' : '正在连接核心并检查上游…'; this.render(form);
    try {
      const { kind, ...draft } = readConnectionForm(form);
      const models = this.selected(form); const projectId = form.querySelector<HTMLSelectElement>('[name=diagnosticProject]')?.value;
      if (action === 'probe' && (!models.length || models.length > 10 || !projectId)) throw new Error('请选择项目和 1～10 个模型后测试。');
      const result = await this.client.connectionDiagnostics({ ...draft, action, ...(action === 'probe' ? { projectId, models } : {}) }, controller.signal);
      if (!form.isConnected || !isCurrentDiagnostic(state, generation)) return;
      state.message = `${result.message} · ${result.latencyMs} ms`;
      if (action === 'models' && result.ok && result.models) { state.catalog = result.models; state.catalogLoaded = true; }
      if (action === 'probe') state.results = result.results ?? [];
    } catch (error) { if (isCurrentDiagnostic(state, generation)) state.message = (error as Error).message; }
    finally {
      this.pending.delete(state);
      if (state.controller === controller) {
        state.busy = false; state.controller = undefined; state.action = undefined;
        if (!isCurrentDiagnostic(state, generation)) state.message = `旧请求已取消，请重新检测。${action === 'probe' ? '可能已产生费用，请在项目用量中核对。' : ''}`;
        this.render(form);
      }
    }
  }
}
