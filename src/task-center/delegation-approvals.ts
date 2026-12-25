import { agyApprovalLine } from './agy-live.js';
import { codexApprovalLine } from './codex-live.js';
import { piApprovalLine, type EngineProtocol } from './engines/index.js';
import { claudeApprovalLine, questionsOf, type ApprovalRequest, type AttemptInbox } from './live-input.js';
import { isSafeYanshiCollabCommand, type DelegationMode } from './delegation.js';
import { evaluateChildSafetyRedlines } from './delegation-safety.js';
import type { UnifiedCockpitPermissionMode } from './permission.js';

export type ProtocolApproval = Omit<ApprovalRequest, 'at'>;

export interface ChildAuthority {
  permission: UnifiedCockpitPermissionMode;
  active: boolean;
  takenOver: boolean;
  writeFiles?: string[];
}

export interface ApprovalContext {
  protocol: EngineProtocol;
  engine: string;
  permission: UnifiedCockpitPermissionMode;
  worktree: string;
  cwd?: string;
  collaborationEnabled?: boolean;
  child?: ChildAuthority & { mode: DelegationMode };
}

const responders = {
  'claude-stream': claudeApprovalLine, 'codex-rpc': codexApprovalLine,
  'pi-rpc': piApprovalLine, acp: agyApprovalLine,
};
const skipped = '已跳过提问，未获批准。请在授权范围内自行判断；确实受阻时将证据和具体问题交回主会话。';

/** 实时、切档和恢复共用。只有明确的单次工具授权能走 allow；提问用各协议的跳过响应。 */
function decision(request: ProtocolApproval, ctx: ApprovalContext) {
  if (request.unsupported) return { action: 'reject' } as const;
  const child = ctx.child;
  const questions = questionsOf(request);
  const full = ctx.permission === 'bypassPermissions' && (!child || child.permission === 'bypassPermissions');
  if (request.safetyHits?.length) return { action: 'wait' } as const;
  if (questions.length || (child && request.tool === 'AskUserQuestion')) {
    return full && child && !child.takenOver && !questions.some(q => q.isSecret)
      ? { action: 'skip' } as const : { action: 'wait' } as const;
  }
  if (child) {
    const safetyHits = evaluateChildSafetyRedlines(request, {
      engine: ctx.engine, mode: child.mode, worktree: ctx.worktree, cwd: ctx.cwd, writeFiles: child.writeFiles,
    });
    if (safetyHits.length) return { action: 'wait', safetyHits } as const;
    // 没有单次选项时绝不替用户选「始终允许」。没有工具参数的确认不是普通工具请求。
    if (ctx.protocol === 'acp' && !(Array.isArray(request.options)
      && request.options.some(o => o?.kind === 'allow_once' && typeof o.optionId === 'string'))) return { action: 'wait' } as const;
    if (request.method === 'pi:confirm' && !Object.keys(request.input).some(k => k !== 'title' && k !== 'message'))
      return { action: 'wait' } as const;
  } else if (ctx.engine === 'agy' && ctx.collaborationEnabled) {
    const input = request.input;
    if ([input.CommandLine, input.commandLine, input.command, input.cmd]
      .some(val => typeof val === 'string' && isSafeYanshiCollabCommand(val))) {
      return { action: 'allow', text: '协作命令自动允许' } as const;
    }
  }
  return full ? { action: 'allow', text: '全量放开自动允许' } as const : { action: 'wait' } as const;
}

/** 只处理首次出现的请求。已登记的待决项在重放完撤回/停轮事件后再统一处理。返回是否新增待决卡片。 */
export function receiveApproval(inbox: AttemptInbox, request: ProtocolApproval, ctx: ApprovalContext): boolean {
  const entries = inbox.entries();
  if (ctx.child?.active === false || inbox.approvals(entries).some(a => a.id === request.id)
    || entries.some(e => (e.kind === 'approval' || e.kind === 'approval_auto') && e.requestId === request.id)) return false;
  const result = decision(request, ctx);
  if (result.action === 'wait' || inbox.closed()) {
    inbox.recordRequest(result.safetyHits ? { ...request, safetyHits: result.safetyHits } : request);
    return true;
  }
  const respond = responders[ctx.protocol];
  if (result.action === 'reject') {
    inbox.recordRequest(request);
    inbox.answer(request.id, false, 'core', '驾驶舱暂不支持此 Codex 回调', respond);
  } else {
    const allow = result.action === 'allow';
    inbox.send(respond(request, allow, allow ? '' : skipped), {
      actor: 'core', kind: 'approval_auto', requestId: request.id, allow, text: allow ? result.text : skipped,
    });
  }
  return false;
}

/** 老卡片可能没有 safetyHits，因此切到全量时也要重新过红线。answer 在写入前再次核对 pending。 */
export function resolvePendingApprovals(inbox: AttemptInbox, ctx: ApprovalContext, actor: string): boolean {
  if (ctx.permission !== 'bypassPermissions' || ctx.child?.active === false || inbox.closed() || inbox.exited()) return false;
  let changed = false;
  for (const request of inbox.approvals()) {
    if (request.status !== 'pending') continue;
    const result = decision(request, ctx);
    if (result.action === 'wait') continue;
    const message = result.action === 'skip' ? skipped : result.action === 'reject' ? '驾驶舱暂不支持此 Codex 回调' : '';
    inbox.answer(request.id, result.action === 'allow', ctx.child ? 'core' : actor, message, responders[ctx.protocol]);
    changed = true;
  }
  return changed;
}
