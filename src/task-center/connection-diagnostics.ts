/** 管理员主动执行的连接诊断。网络、Key 与预算都在核心处理，草稿不落盘。 */
import { z } from 'zod/v4';
import { ConnectionDraftSchema, SetupError, type SetupService } from './setup.js';
import { DEFAULT_PROVIDER_BASE_URLS, upstreamAuthHeaders, type ModelConnection, type TaskCenterConfig } from './config.js';
import type { BudgetLedger } from './budget.js';
import { microsToUsd, reservationMicros, UsageAccumulator } from './model-usage.js';
import { settleModelCall, settleSubscriptionCall } from './model-settlement.js';
import { upstreamUrl } from './model-proxy.js';

export const ConnectionDiagnosticsSchema = ConnectionDraftSchema.extend({
  action: z.enum(['check', 'models', 'probe']), projectId: z.string().min(1).optional(),
  models: z.array(z.string().trim().min(1).max(200)).max(10).optional(),
}).superRefine((input, ctx) => {
  if (input.action === 'probe' && (!input.projectId || !input.models?.length))
    ctx.addIssue({ code: 'custom', path: ['models'], message: '请选择费用归属项目和至少一个模型（每批最多 10 个）' });
}).meta({ id: 'ConnectionDiagnostics' });
export type ConnectionDiagnosticsInput = z.infer<typeof ConnectionDiagnosticsSchema>;
export type DiagnosticKind = 'ok' | 'auth' | 'rate_limit' | 'unsupported' | 'network' | 'timeout' | 'protocol' | 'upstream' | 'unpriced' | 'budget' | 'blocked' | 'unmeterable' | 'not_allowed';
export interface ModelProbeResult {
  model: string; ok: boolean; kind: DiagnosticKind; message: string; latencyMs: number; status?: number;
  costUsd?: number; metering?: 'metered' | 'estimated' | 'unmeterable';
  reservedUsd?: number;
  reservationExceeded?: boolean;
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
}
export interface ConnectionDiagnosticsResult {
  ok: boolean; kind: DiagnosticKind; message: string; latencyMs: number; status?: number;
  models?: string[]; truncated?: boolean; projectId?: string; results?: ModelProbeResult[];
}
const statusMessage = (status: number): { kind: DiagnosticKind; message: string } => {
  if (status === 401 || status === 403) return { kind: 'auth', message: '上游拒绝鉴权，请检查 Key、权限和鉴权方式' };
  if (status === 404 || status === 405 || status === 501) return { kind: 'unsupported', message: '服务器已响应，但不支持此接口；请核对地址前缀，或手填模型后测试' };
  if (status === 429) return { kind: 'rate_limit', message: '上游限流或额度不足，请稍后再试' };
  return { kind: 'upstream', message: `上游返回 HTTP ${status}` };
};
const networkMessage = (signal: AbortSignal): { kind: DiagnosticKind; message: string } => signal.aborted
  ? { kind: 'timeout', message: '上游请求超时，请检查地址和网络' }
  : { kind: 'network', message: '无法访问上游，请检查网络、TLS 证书或重定向；不会跳过证书验证或跟随重定向' };

async function readLimited(response: Response, maxBytes: number, onChunk?: (chunk: Uint8Array) => void): Promise<string> {
  let size = 0; const chunks: Uint8Array[] = [];
  if (!response.body) return '';
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength; if (size > maxBytes) throw new Error('response too large');
      chunks.push(value); onChunk?.(value);
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  return Buffer.concat(chunks).toString('utf8');
}

export class ConnectionDiagnostics {
  private readonly busy = new Set<string>();
  private readonly controllers = new Set<AbortController>();
  private readonly tasks = new Set<Promise<ConnectionDiagnosticsResult>>();
  private stopping = false;
  constructor(private readonly deps: { setup: SetupService; ledger: BudgetLedger;
    config: Pick<TaskCenterConfig, 'projects' | 'pricing'>; fetchImpl?: typeof fetch; timeoutMs?: number }) {}

  run(input: ConnectionDiagnosticsInput, parent?: AbortSignal): Promise<ConnectionDiagnosticsResult> {
    if (this.stopping) return Promise.reject(new SetupError(503, '核心正在停止，请稍后重试'));
    const controller = new AbortController(); this.controllers.add(controller);
    const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
    const task = this.execute(input, signal).finally(() => { this.controllers.delete(controller); this.tasks.delete(task); });
    this.tasks.add(task); return task;
  }
  async stop(): Promise<void> {
    this.stopping = true; for (const controller of this.controllers) controller.abort();
    await Promise.allSettled([...this.tasks]);
  }
  private async execute(input: ConnectionDiagnosticsInput, signal: AbortSignal): Promise<ConnectionDiagnosticsResult> {
    const { connection, apiKey } = this.deps.setup.resolveConnectionDraft(input);
    if (input.action !== 'probe') return this.catalog(connection, apiKey, input.action === 'models', signal);
    if (input.mode === 'create' && !input.connection.id) throw new SetupError(400, '请先保存供应商，再进行可能计费的推理测试，以记录供应商归属');
    const projectId = input.projectId!;
    if (!this.deps.config.projects.some(project => project.id === projectId)) throw new SetupError(400, '项目尚未在核心生效，请重启后测试');
    if (this.busy.has(projectId)) throw new SetupError(409, '该项目正在测试模型，请等待本批完成');
    this.busy.add(projectId);
    try {
      const results: ModelProbeResult[] = [];
      const models = [...new Set(input.models!)];
      for (const model of models) {
        if (signal.aborted) break;
        const result = await this.probe(connection, apiKey, projectId, model, signal, input.mode === 'edit' ? connection.id : undefined);
        results.push(result);
        // 上游可能注入请求体中没有的缓存上下文；实费照实结算，但不能继续放大预留失准的批次。
        if (result.reservationExceeded) break;
      }
      if (!results.length) throw new SetupError(400, '测试已取消');
      return { ok: results.every(result => result.ok), kind: results.every(result => result.ok) ? 'ok' : results.find(result => !result.ok)!.kind,
        message: `${results.filter(result => result.ok).length}/${results.length} 个模型通过（非流式文本与用量核对）${results.some(result=>result.reservationExceeded) ? `；实费超出预留，本批已停止，剩余 ${models.length-results.length} 个未调用` : ''}`,
        latencyMs: results.reduce((sum, result) => sum + result.latencyMs, 0), projectId, results };
    } finally { this.busy.delete(projectId); }
  }

  private headers(connection: ModelConnection, apiKey: string): Record<string, string> {
    return { 'content-type': 'application/json', ...(connection.provider === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}),
      ...upstreamAuthHeaders(connection.provider, connection, apiKey) };
  }

  private async catalog(connection: ModelConnection, apiKey: string, allPages: boolean, parent: AbortSignal): Promise<ConnectionDiagnosticsResult> {
    const start = Date.now(); const signal = AbortSignal.any([parent, AbortSignal.timeout(this.deps.timeoutMs ?? 15_000)]);
    const ids = new Set<string>(); const cursors = new Set<string>(); let after: string | undefined;
    for (let page = 0; page < 5; page++) {
      let response: Response;
      try {
        const query = after ? `?after_id=${encodeURIComponent(after)}` : '';
        response = await (this.deps.fetchImpl ?? fetch)(upstreamUrl(connection.baseUrl ?? DEFAULT_PROVIDER_BASE_URLS[connection.provider], connection.provider === 'anthropic' ? '/v1/models' : '/models', query),
          { method: 'GET', headers: this.headers(connection, apiKey), signal, redirect: 'error' });
      } catch { return { ok: false, ...networkMessage(signal), latencyMs: Date.now() - start }; }
      if (!response.ok) { await response.body?.cancel().catch(() => {}); return { ok: false, ...statusMessage(response.status), status: response.status, latencyMs: Date.now() - start }; }
      try {
        const payload = JSON.parse(await readLimited(response, 512_000)) as { data?: Array<{ id?: unknown }>; has_more?: boolean; last_id?: unknown };
        if (!Array.isArray(payload.data)) throw new Error('invalid models');
        for (const item of payload.data) if (typeof item?.id === 'string' && item.id.trim() && item.id.trim().length <= 200 && !/[\u0000-\u001f\u007f]/.test(item.id) && !item.id.includes(apiKey)) ids.add(item.id.trim());
        const more = payload.has_more === true;
        const truncated = more || ids.size > 500;
        if (!allPages || !more || ids.size >= 500) return { ok: true, kind: 'ok', message: allPages ? `获取到 ${Math.min(ids.size, 500)} 个模型；${truncated ? '列表已截断，可手填其他模型；' : ''}尚未验证推理能力` : '模型列表接口可访问，鉴权已接受；具体模型请另行测试',
          latencyMs: Date.now() - start, status: response.status, ...(allPages ? { models: [...ids].slice(0, 500), truncated: more || ids.size > 500 } : {}) };
        const cursor = typeof payload.last_id === 'string' ? payload.last_id : payload.data.at(-1)?.id;
        if (typeof cursor !== 'string' || !cursor || cursor.includes(apiKey) || cursors.has(cursor)) break;
        cursors.add(cursor); after = cursor;
      } catch { return { ok: false, kind: signal.aborted ? 'timeout' : 'protocol', message: '上游模型列表响应无效、过大或读取超时；可手填模型后测试', latencyMs: Date.now() - start, status: response.status }; }
    }
    return { ok: true, kind: 'ok', message: '已获取部分模型，列表被截断；仍可手填模型 ID', latencyMs: Date.now() - start, models: [...ids].slice(0, 500), truncated: true };
  }

  private async probe(connection: ModelConnection, apiKey: string, projectId: string, model: string, parent: AbortSignal, connectionId?: string): Promise<ModelProbeResult> {
    const start = Date.now(); const base = { model, latencyMs: 0 };
    // 永不把凭证误填进模型字段后的值返回给桌面。
    if (model.includes(apiKey)) return { ...base, model: '(无效模型 ID)', ok: false, kind: 'protocol', message: '模型 ID 包含凭证，请检查输入' };
    if (connection.billing === 'subscription') return this.probeSubscription(connection, apiKey, projectId, model, parent, connectionId);
    const price = connection.pricing.find(item => item.model === model) ?? this.deps.config.pricing.find(item => item.provider === connection.provider && item.model === model);
    if (!price) return { ...base, ok: false, kind: 'unpriced', message: '缺少单价，未调用；请填写模型单价后测试' };
    const blocked = this.deps.ledger.blockReason(projectId, connection.provider);
    if (blocked) return { ...base, ok: false, kind: 'blocked', message: '该项目的此厂商因计量异常已暂停，请先确认并解除封禁' };
    const anthropic = connection.provider === 'anthropic'; const maxOutput = anthropic ? 16 : 256;
    const body = JSON.stringify(anthropic ? { model, max_tokens: maxOutput, messages: [{ role: 'user', content: 'Reply only OK.' }] }
      : { model, max_output_tokens: maxOutput, input: 'Reply only OK.' });
    const reservedMicros = reservationMicros(Buffer.byteLength(body), maxOutput, { ...price, provider: connection.provider },
      this.deps.ledger.observedInputTokens(projectId, connection.provider, model));
    const reserved = this.deps.ledger.reserve(projectId, reservedMicros);
    if (!reserved.ok) return { ...base, ok: false, kind: 'budget', message: reserved.reason };
    const signal = AbortSignal.any([parent, AbortSignal.timeout(this.deps.timeoutMs ?? 35_000)]);
    const record = { projectId, ...(connectionId ? { connectionId } : {}), provider: connection.provider, model };
    let response: Response;
    try {
      response = await (this.deps.fetchImpl ?? fetch)(upstreamUrl(connection.baseUrl ?? DEFAULT_PROVIDER_BASE_URLS[connection.provider], anthropic ? '/v1/messages' : '/responses', ''),
        { method: 'POST', headers: this.headers(connection, apiKey), body, signal, redirect: 'error' });
    } catch {
      // fetch 拒绝不能证明请求未到达上游；断线、取消均按预留额估算，避免漏记可能的费用。
      const outcome = settleModelCall(this.deps.ledger, { reservationId: reserved.id, record: { ...record, statusCode: 502 }, price: { ...price, provider: connection.provider }, completed: false, metered: true });
      return { ...base, ok: false, ...networkMessage(signal), message: `${signal.aborted ? '推理请求超时或取消' : '推理连接失败或中断'}，可能已产生费用；已按预留额估算`, latencyMs: Date.now() - start, costUsd: microsToUsd(outcome.costMicros), metering: outcome.metering };
    }
    const meter = new UsageAccumulator(connection.provider, false); let raw = ''; let completed = false;
    try { raw = await readLimited(response, 128_000, chunk => meter.push(chunk)); completed = true; } catch { /* 按中断保守结算 */ }
    let payload: Record<string, any> | undefined;
    try { payload = JSON.parse(raw); } catch { /* 无效正文不能提供可信用量 */ }
    const measuredUsage = completed ? meter.finish() : meter.current();
    const tokenCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    // 空 usage 或缺失必需计数不能被累积器的默认零值误判为免费成功。
    const usage = completed && (!tokenCount(payload?.usage?.input_tokens) || !tokenCount(payload?.usage?.output_tokens)
      || !measuredUsage || !Object.values(measuredUsage).every(tokenCount)) ? undefined : measuredUsage;
    const settlement = settleModelCall(this.deps.ledger, { reservationId: reserved.id, record: { ...record, statusCode: response.status },
      price: { ...price, provider: connection.provider }, usage, completed, metered: true });
    const measured = { ...base, latencyMs: Date.now() - start, status: response.status, costUsd: microsToUsd(settlement.costMicros), metering: settlement.metering,
      reservedUsd: microsToUsd(reservedMicros),
      ...(usage ? { usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens } } : {}) };
    if (settlement.reservationExceeded) return { ...measured, ok:false, kind:'budget', reservationExceeded:true,
      message:'上游报告的费用超出请求预留；已按实费入账、停止本批测试并暂停该项目此厂商的后续调用，请核对上游计费后确认解除暂停' };
    if (!completed) return { ...measured, ok: false, kind: signal.aborted ? 'timeout' : 'protocol', message: '响应中断或过大，已按预留额保守估算费用' };
    if (!response.ok) return { ...measured, ok: false, ...statusMessage(response.status) };
    if (settlement.blockReason) return { ...measured, ok: false, kind: 'unmeterable', message: '成功响应缺少用量：已按预留额计费并暂停该项目的此厂商调用，请确认计量后解除封禁' };
    let valid = false;
    try {
      valid = anthropic ? payload?.type === 'message' && payload.stop_reason !== 'max_tokens' && payload.content?.some((item: { type: string; text?: string }) => item.type === 'text' && item.text?.trim())
        : payload?.object === 'response' && payload.status === 'completed' && payload.output?.some((item: { type: string; content?: Array<{ type: string; text?: string }> }) => item.type === 'message' && item.content?.some(text => text.type === 'output_text' && text.text?.trim()));
    } catch { /* 非协议响应 */ }
    return { ...measured, ok: Boolean(valid), kind: valid ? 'ok' : 'protocol', message: valid ? '非流式文本和用量正常；未验证流式与工具调用' : '没有有效的协议文本回复（可能输出额度不足）；未能确认该模型可用' };
  }

  /**
   * 订阅供应商的推理测试（D20）：与模型代理同一准入——项目须开启订阅计量；不查单价、不预留美元、不受按量封禁约束。
   * 金额记为未知；缺少用量只标记为无法计量，不暂停。
   */
  private async probeSubscription(connection: ModelConnection, apiKey: string, projectId: string, model: string, parent: AbortSignal, connectionId?: string): Promise<ModelProbeResult> {
    const start = Date.now(); const base = { model, latencyMs: 0 };
    if (!this.deps.config.projects.find(project => project.id === projectId)?.subscriptionMetering)
      return { ...base, ok: false, kind: 'not_allowed', message: `项目 ${projectId} 未允许订阅计量，未调用；请在项目中开启后测试` };
    const anthropic = connection.provider === 'anthropic';
    const body = JSON.stringify(anthropic ? { model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply only OK.' }] }
      : { model, max_output_tokens: 256, input: 'Reply only OK.' });
    const signal = AbortSignal.any([parent, AbortSignal.timeout(this.deps.timeoutMs ?? 35_000)]);
    const record = { projectId, connectionId: connectionId ?? connection.id, provider: connection.provider, model };
    let response: Response;
    try {
      response = await (this.deps.fetchImpl ?? fetch)(upstreamUrl(connection.baseUrl ?? DEFAULT_PROVIDER_BASE_URLS[connection.provider], anthropic ? '/v1/messages' : '/responses', ''),
        { method: 'POST', headers: this.headers(connection, apiKey), body, signal, redirect: 'error' });
    } catch {
      const outcome = settleSubscriptionCall(this.deps.ledger, { record: { ...record, statusCode: 502 }, completed: false, metered: true });
      return { ...base, ok: false, ...networkMessage(signal), message: `${signal.aborted ? '推理请求超时或取消' : '推理连接失败或中断'}；订阅调用金额未知`, latencyMs: Date.now() - start, metering: outcome.metering };
    }
    const meter = new UsageAccumulator(connection.provider, false); let raw = ''; let completed = false;
    try { raw = await readLimited(response, 128_000, chunk => meter.push(chunk)); completed = true; } catch { /* 按中断记为预估 */ }
    let payload: Record<string, any> | undefined;
    try { payload = JSON.parse(raw); } catch { /* 无效正文不能提供可信用量 */ }
    const measuredUsage = completed ? meter.finish() : meter.current();
    const tokenCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    const usage = completed && (!tokenCount(payload?.usage?.input_tokens) || !tokenCount(payload?.usage?.output_tokens)
      || !measuredUsage || !Object.values(measuredUsage).every(tokenCount)) ? undefined : measuredUsage;
    const { metering } = settleSubscriptionCall(this.deps.ledger, { record: { ...record, statusCode: response.status }, usage, completed, metered: true });
    const measured = { ...base, latencyMs: Date.now() - start, status: response.status, metering,
      ...(usage ? { usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens } } : {}) };
    if (!completed) return { ...measured, ok: false, kind: signal.aborted ? 'timeout' : 'protocol', message: '响应中断或过大；订阅调用金额未知' };
    if (!response.ok) return { ...measured, ok: false, ...statusMessage(response.status) };
    let valid = false;
    try {
      valid = anthropic ? payload?.type === 'message' && payload.stop_reason !== 'max_tokens' && payload.content?.some((item: { type: string; text?: string }) => item.type === 'text' && item.text?.trim())
        : payload?.object === 'response' && payload.status === 'completed' && payload.output?.some((item: { type: string; content?: Array<{ type: string; text?: string }> }) => item.type === 'message' && item.content?.some(text => text.type === 'output_text' && text.text?.trim()));
    } catch { /* 非协议响应 */ }
    if (!valid) return { ...measured, ok: false, kind: 'protocol', message: '没有有效的协议文本回复（可能输出额度不足）；未能确认该模型可用' };
    return { ...measured, ok: true, kind: 'ok', message: usage ? '非流式文本和用量正常（订阅计量，金额未知）；未验证流式与工具调用'
      : '非流式文本正常，但响应缺少用量，已标记为无法计量（订阅计量不暂停）；未验证流式与工具调用' };
  }
}
