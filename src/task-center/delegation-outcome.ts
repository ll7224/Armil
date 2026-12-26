import { detectSoftAuthVerificationBlock } from './collab-telemetry.js';
import type { DelegationExecution } from './delegation.js';
import type { InboxEntry } from './live-input.js';
import {
  classifySessionFault, entryDelivered, positiveInt, publicModelField, redactSessionErrorDetail, redactSessionSecrets,
  type SessionFault, type SessionFaultKind, type SessionRound, type SessionState,
} from './session.js';

export interface ChildTurnSettlement {
  effectsClear?: boolean;
  pendingApproval?: boolean;
  sessionState: 'review' | 'question' | 'waiting' | 'interrupted' | 'failed';
  execution?: DelegationExecution;
  conclusion?: string;
  error?: string;
  faultKind?: SessionFaultKind;
  rateLimited?: boolean;
}

/** 账号和渠道来自本次启动的本机快照。不能转发地址、账号键、命令行或原始请求。 */
export function publicExecutionLabel(value?: string): string | undefined {
  if (!value?.trim()) return undefined;
  const safe = redactSessionSecrets(value)
    .replace(/\S+@\S+/g, '***')
    .replace(/(?:\w+:\/\/|\b(?:localhost|(?:\d{1,3}\.){3}\d{1,3})\b|\[[a-f\d:]+\]|\b(?:[\w-]+\.)+[a-z]{2,}\b)\S*/gi, '')
    .replace(/[\s·:：/-]+$/, '').replace(/\s+/g, ' ').trim();
  return safe.slice(0, 80) || undefined;
}

export function childExecution(
  stageAttempt: number,
  record: { engine: string; accountName?: string; authAccountLabel?: string; accountRouteLabel?: string },
  input: InboxEntry,
  round?: SessionRound,
): DelegationExecution {
  let model: unknown = input.requestedModel;
  let effort: unknown = input.requestedEffort;
  if (record.engine === 'codex') {
    // turn/start 才是发往 CLI 的参数，不能用线程默认配置或变更后的 requestedModel 补历史。
    let sent: { model?: unknown; effort?: unknown } | undefined;
    if (input.method === 'turn/start' && input.line) {
      try { sent = JSON.parse(input.line)?.params; } catch { /* 旧记录未保存协议行 */ }
    }
    model = sent ? sent.model ?? 'default' : undefined;
    effort = sent?.effort;
  }
  const inputTokens = positiveInt(round?.inputTokens);
  const outputTokens = positiveInt(round?.outputTokens);
  const durationMs = positiveInt(round?.durationMs);
  return {
    stageAttempt, inputSeq: input.seq,
    requestedModel: model === 'default' ? 'default' : publicModelField(model), requestedEffort: publicModelField(effort),
    reportedModel: publicModelField(round?.reportedModel), reportedEffort: publicModelField(round?.reportedEffort),
    accountLabel: publicExecutionLabel(record.accountName ?? record.authAccountLabel),
    routeLabel: publicExecutionLabel(record.accountRouteLabel),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

export function childFailure(reason: string, fault: Pick<SessionFault, 'kind' | 'summary' | 'detail'> | undefined = classifySessionFault(reason)): ChildTurnSettlement {
  if (!fault) return { sessionState: 'failed', faultKind: 'process_fatal', error: redactSessionErrorDetail(reason) };
  const detail = fault.detail && fault.detail !== fault.summary ? `（${fault.detail}）` : '';
  return { sessionState: 'failed', faultKind: fault.kind, error: `${fault.summary}${detail}` };
}

/** live 和重启对账共用。协议中断本身不是用户取消的证据，正文也不是错误载荷。 */
export function childTurnOutcome(
  view: { state: SessionState; rounds: SessionRound[]; fault?: SessionFault },
  entries: readonly InboxEntry[], acked: number, exitError?: string,
): ChildTurnSettlement {
  const last = view.rounds.at(-1);
  const state = last?.state ?? view.state;
  const lastSeq = last?.inputs.at(-1)?.seq;
  const interruptedByUser = state === 'interrupted' && lastSeq !== undefined && entries.some(entry =>
    entry.kind === 'interrupt'
    && (entry.actor === 'admin' || entry.actor?.startsWith('mobile:') || entry.actor?.startsWith('desktop:'))
    && entry.seq > lastSeq
    && entryDelivered(entry, acked));
  if (last?.cancelledByUser || last?.error?.kind === 'user_cancelled' || interruptedByUser) {
    return { sessionState: 'interrupted', faultKind: 'user_cancelled', error: '用户已打断子任务' };
  }
  const fault = last?.error && last.error.kind !== 'process_fatal' ? last.error
    : view.fault ?? classifySessionFault(exitError) ?? last?.error;
  if (fault) return childFailure(fault.summary, fault);
  if (exitError || state === 'interrupted' || state === 'running') {
    return childFailure(exitError || '子任务异常中断，未收到完成回执');
  }
  const softAuth = detectSoftAuthVerificationBlock(last?.conclusion, {
    durationMs: last?.durationMs,
    steps: last?.steps,
    explicitDoneState: state === 'review' && last?.durationMs === undefined,
  });
  if (softAuth.matched) {
    return childFailure(softAuth.reason, {
      kind: 'auth',
      summary: softAuth.reason,
      detail: redactSessionErrorDetail(last?.conclusion ?? softAuth.reason),
    });
  }
  return { sessionState: state === 'review' || state === 'question' ? state : 'waiting', conclusion: last?.conclusion };
}
