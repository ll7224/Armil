/** 管理员主动执行的连接诊断。网络与 Key 都在核心处理，草稿不落盘；推理测试的用量计入项目统计。 */
import { z } from 'zod/v4';
import { ConnectionDraftSchema, SetupError, type SetupService } from './setup.js';
import { DEFAULT_PROVIDER_BASE_URLS, upstreamAuthHeaders, type ModelConnection, type TaskCenterConfig } from './config.js';
import type { UsageLedger } from './usage-ledger.js';
import { microsToUsd, UsageAccumulator } from './model-usage.js';
import { settleModelCall } from './model-settlement.js';
import { upstreamUrl } from './model-proxy.js';

export const ConnectionDiagnosticsSchema = ConnectionDraftSchema.extend({
  action: z.enum(['check', 'models', 'probe']), projectId: z.string().min(1).optional(),
  models: z.array(z.string().trim().min(1).max(200)).max(10).optional(),
}).superRefine((input, ctx) => {
  if (input.action === 'probe' && (!input.projectId || !input.models?.length))
    ctx.addIssue({ code: 'custom', path: ['models'], message: '请选择费用归属项目和至少一个模型（每批最多 10 个）' });
}).meta({ id: 'ConnectionDiagnostics' });
export type ConnectionDiagnosticsInput = z.infer<typeof ConnectionDiagnosticsSchema>;
export type DiagnosticKind = 'ok' | 'auth' | 'rate_limit' | 'unsupported' | 'network' | 'timeout' | 'protocol' | 'upstream';
export interface ModelProbeResult {
  model: string; ok: boolean; kind: DiagnosticKind; message: string; latencyMs: number; status?: number;
  /** 按官方价折算的费用；模型不在官方价格表中时省略 */
  costUsd?: number; metering?: 'metered' | 'estimated' | 'unmeterable';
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
  constructor(private readonly deps: { setup: SetupService; ledger: UsageLedger;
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
      }
      if (!results.length) throw new SetupError(400, '测试已取消');
      return { ok: results.every(result => result.ok), kind: results.every(result => result.ok) ? 'ok' : results.find(result => !result.ok)!.kind,
        message: `${results.filter(result => result.ok).length}/${results.length} 个模型通过（非流式文本与用量核对）`,
        latencyMs: results.reduce((sum, result) => sum + result.latencyMs, 0), projectId, results };
    } finally { this.busy.delete(projectId); }
  }

  private headers(connection: ModelConnection, apiKey: string): Record<string, string> {
    return { 'content-type': 'application/json', ...(connection.provider === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}),
      ...upstreamAuthHeaders(connection.provider, connection, apiKey) };
  }

  private async catalog(connection: ModelConnection, apiKey: string, allPages: boolean, parent: AbortSignal): Promise<ConnectionDiagnosticsResult> {
    if (connection.provider === 'google') return this.googleCatalog(connection, apiKey, allPages, parent);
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

  /**
   * Gemini 模型列表：GET /v1beta/models，按 nextPageToken 翻页，只保留支持 generateContent 的模型，
   * 名称去掉 models/ 前缀（与 Gemini CLI 的 --model 一致）。
   */
  private async googleCatalog(connection: ModelConnection, apiKey: string, allPages: boolean, parent: AbortSignal): Promise<ConnectionDiagnosticsResult> {
    const start = Date.now(); const signal = AbortSignal.any([parent, AbortSignal.timeout(this.deps.timeoutMs ?? 15_000)]);
    const ids = new Set<string>(); const tokens = new Set<string>(); let pageToken: string | undefined;
    for (let page = 0; page < 5; page++) {
      let response: Response;
      try {
        const query = `?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
        response = await (this.deps.fetchImpl ?? fetch)(upstreamUrl(connection.baseUrl ?? DEFAULT_PROVIDER_BASE_URLS.google, '/v1beta/models', query),
          { method: 'GET', headers: this.headers(connection, apiKey), signal, redirect: 'error' });
      } catch { return { ok: false, ...networkMessage(signal), latencyMs: Date.now() - start }; }
      if (!response.ok) { await response.body?.cancel().catch(() => {}); return { ok: false, ...statusMessage(response.status), status: response.status, latencyMs: Date.now() - start }; }
      try {
        const payload = JSON.parse(await readLimited(response, 512_000)) as { models?: Array<{ name?: unknown; supportedGenerationMethods?: unknown }>; nextPageToken?: unknown };
        if (!Array.isArray(payload.models)) throw new Error('invalid models');
        for (const item of payload.models) {
          const methods = Array.isArray(item?.supportedGenerationMethods) ? item.supportedGenerationMethods : undefined;
          if (methods && !methods.includes('generateContent')) continue;
          const id = typeof item?.name === 'string' ? item.name.trim().replace(/^models\//, '') : '';
          if (id && id.length <= 200 && !/[\u0000-\u001f\u007f]/.test(id) && !id.includes(apiKey)) ids.add(id);
        }
        const next = typeof payload.nextPageToken === 'string' && payload.nextPageToken && !payload.nextPageToken.includes(apiKey) ? payload.nextPageToken : undefined;
        if (!allPages || !next || ids.size >= 500 || tokens.has(next)) return { ok: true, kind: 'ok', message: allPages ? `获取到 ${Math.min(ids.size, 500)} 个模型；${next || ids.size > 500 ? '列表已截断，可手填其他模型；' : ''}尚未验证推理能力` : '模型列表接口可访问，鉴权已接受；具体模型请另行测试',
          latencyMs: Date.now() - start, status: response.status, ...(allPages ? { models: [...ids].slice(0, 500), truncated: Boolean(next) || ids.size > 500 } : {}) };
        tokens.add(next); pageToken = next;
      } catch { return { ok: false, kind: signal.aborted ? 'timeout' : 'protocol', message: '上游模型列表响应无效、过大或读取超时；可手填模型后测试', latencyMs: Date.now() - start, status: response.status }; }
    }
    return { ok: true, kind: 'ok', message: '已获取部分模型，列表被截断；仍可手填模型 ID', latencyMs: Date.now() - start, models: [...ids].slice(0, 500), truncated: true };
  }

  /** 最小非流式推理：只统计用量，费用按官方价折算（模型不在官方表中时记为未知），不预留、不封禁（D21） */
  private async probe(connection: ModelConnection, apiKey: string, projectId: string, model: string, parent: AbortSignal, connectionId?: string): Promise<ModelProbeResult> {
    const start = Date.now(); const base = { model, latencyMs: 0 };
    // 永不把凭证误填进模型字段后的值返回给桌面。
    if (model.includes(apiKey)) return { ...base, model: '(无效模型 ID)', ok: false, kind: 'protocol', message: '模型 ID 包含凭证，请检查输入' };
    const price = this.deps.config.pricing.find(item => item.provider === connection.provider && item.model === model);
    const anthropic = connection.provider === 'anthropic';
    const google = connection.provider === 'google';
    // Gemini 的模型名写在路径里，只接受常见字符，避免拼出别的上游路径
    if (google && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(model)) return { ...base, ok: false, kind: 'protocol', message: '模型 ID 只能包含字母、数字、点、下划线和连字符' };
    // Gemini 思考模型的思考 token 也占输出上限，给足余量，避免没有文本回复
    const body = JSON.stringify(anthropic ? { model, max_tokens: 16, messages: [{ role: 'user', content: 'Reply only OK.' }] }
      : google ? { contents: [{ role: 'user', parts: [{ text: 'Reply only OK.' }] }], generationConfig: { maxOutputTokens: 1024 } }
        : { model, max_output_tokens: 256, input: 'Reply only OK.' });
    const path = anthropic ? '/v1/messages' : google ? `/v1beta/models/${model}:generateContent` : '/responses';
    const signal = AbortSignal.any([parent, AbortSignal.timeout(this.deps.timeoutMs ?? 35_000)]);
    const record = { projectId, ...(connectionId ? { connectionId } : {}), provider: connection.provider, model };
    const cost = (micros: number | null) => micros === null ? {} : { costUsd: microsToUsd(micros) };
    let response: Response;
    try {
      response = await (this.deps.fetchImpl ?? fetch)(upstreamUrl(connection.baseUrl ?? DEFAULT_PROVIDER_BASE_URLS[connection.provider], path, ''),
        { method: 'POST', headers: this.headers(connection, apiKey), body, signal, redirect: 'error' });
    } catch {
      // fetch 拒绝不能证明请求未到达上游；记一条中断的调用，便于核对
      const outcome = settleModelCall(this.deps.ledger, { record: { ...record, statusCode: 502 }, price, completed: false });
      return { ...base, ok: false, ...networkMessage(signal), message: `${signal.aborted ? '推理请求超时或取消' : '推理连接失败或中断'}，可能已产生费用`, latencyMs: Date.now() - start, ...cost(outcome.costMicros), metering: outcome.metering };
    }
    const meter = new UsageAccumulator(connection.provider, false); let raw = ''; let completed = false;
    try { raw = await readLimited(response, 128_000, chunk => meter.push(chunk)); completed = true; } catch { /* 按中断记为预估 */ }
    let payload: Record<string, any> | undefined;
    try { payload = JSON.parse(raw); } catch { /* 无效正文不能提供可信用量 */ }
    const measuredUsage = completed ? meter.finish() : meter.current();
    const tokenCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    // 空 usage 或缺失必需计数不能被累积器的默认零值误判为有用量。
    const reported = google ? tokenCount(payload?.usageMetadata?.promptTokenCount)
      : tokenCount(payload?.usage?.input_tokens) && tokenCount(payload?.usage?.output_tokens);
    const usage = completed && (!reported || !measuredUsage || !Object.values(measuredUsage).every(tokenCount)) ? undefined : measuredUsage;
    const settlement = settleModelCall(this.deps.ledger, { record: { ...record, statusCode: response.status }, price, usage, completed });
    const measured = { ...base, latencyMs: Date.now() - start, status: response.status, ...cost(settlement.costMicros), metering: settlement.metering,
      ...(usage ? { usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens } } : {}) };
    if (!completed) return { ...measured, ok: false, kind: signal.aborted ? 'timeout' : 'protocol', message: '响应中断或过大，只记录了已收到的用量' };
    if (!response.ok) return { ...measured, ok: false, ...statusMessage(response.status) };
    let valid = false;
    try {
      valid = anthropic ? payload?.type === 'message' && payload.stop_reason !== 'max_tokens' && payload.content?.some((item: { type: string; text?: string }) => item.type === 'text' && item.text?.trim())
        : google ? payload?.candidates?.some((candidate: { finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }) =>
          candidate.finishReason !== 'MAX_TOKENS' && candidate.content?.parts?.some(part => !part.thought && part.text?.trim()))
        : payload?.object === 'response' && payload.status === 'completed' && payload.output?.some((item: { type: string; content?: Array<{ type: string; text?: string }> }) => item.type === 'message' && item.content?.some(text => text.type === 'output_text' && text.text?.trim()));
    } catch { /* 非协议响应 */ }
    if (!valid) return { ...measured, ok: false, kind: 'protocol', message: '没有有效的协议文本回复（可能输出额度不足）；未能确认该模型可用' };
    const notes = [usage ? '' : '响应缺少用量，已标记为无法计量', price ? '' : '模型不在官方价格表中，费用记为未知'].filter(Boolean);
    return { ...measured, ok: true, kind: 'ok', message: `非流式文本正常${notes.length ? `；${notes.join('；')}` : '，用量已记录'}；未验证流式与工具调用` };
  }
}
