import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { agyApprovalLine } from './agy-live.js';
import { codexApprovalLine } from './codex-live.js';
import { COLLAB_MCP_SERVER_NAME, COLLAB_MCP_TOOLS } from './collab-mcp-server.js';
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
  /** 宿主为父会话准备的 yanshi-collab 精确路径，用于防 `./evil/yanshi-collab` 冒充。 */
  expectedCollabBinPath?: string;
  /** 核心受保护目录（如 dataDir），即使位于工作区内也禁止子任务访问。 */
  protectedDirs?: readonly string[];
  /** 允许当前子任务只读访问的显式目录（如当前与父工作项的附件目录）。 */
  allowedReadonlyDirs?: readonly string[];
  /** 若检测到用户/项目配置中存在同名 `armil-collab` MCP 服务或扫描失败，则停用自动放行。 */
  collabMcpServerConflict?: boolean;
  child?: ChildAuthority & { mode: DelegationMode };
}

const responders = {
  'claude-stream': claudeApprovalLine, 'codex-rpc': codexApprovalLine,
  'pi-rpc': piApprovalLine, acp: agyApprovalLine,
};
const skipped = '已跳过提问，未获批准。请在授权范围内自行判断；确实受阻时将证据和具体问题交回主会话。';

const COLLAB_MCP_TOOL_NAMES = new Set<string>(COLLAB_MCP_TOOLS.map(t => t.name));
const ALLOWED_COLLAB_MCP_INPUT_KEYS = new Set(['ServerName', 'ToolName', 'Arguments']);
const COMMAND_INPUT_KEYS = ['CommandLine', 'commandLine', 'command', 'cmd'] as const;

function hasAllowOnceOption(request: ProtocolApproval): boolean {
  return Array.isArray(request.options)
    && request.options.some(o => o?.kind === 'allow_once' && typeof o.optionId === 'string' && o.optionId.length > 0);
}

/** 检测用户、项目与插件 agy MCP 配置中是否存在同名 `armil-collab` 服务；任一已存在目录/文件读取或解析失败按冲突（fail-closed）处理。 */
export function hasAgyCollabMcpConflict(worktree: string, homeDirs?: readonly string[]): boolean {
  const homes = [...new Set((homeDirs?.length ? homeDirs : [homedir()]).filter(Boolean))];
  const candidates = [
    join(worktree, '.agents', 'mcp_config.json'),
    ...homes.flatMap(h => [
      join(h, '.gemini', 'config', 'mcp_config.json'),
      join(h, '.gemini', 'antigravity', 'mcp_config.json'),
    ]),
  ];
  // 补充扫描插件目录（.agents/plugins/*/mcp_config.json 与 .gemini/config/plugins/*/mcp_config.json）
  const pluginRoots = [
    join(worktree, '.agents', 'plugins'),
    ...homes.map(h => join(h, '.gemini', 'config', 'plugins')),
  ];
  for (const root of pluginRoots) {
    if (!existsSync(root)) continue;
    try {
      for (const ent of readdirSync(root, { withFileTypes: true })) {
        if (ent.isDirectory() || ent.isSymbolicLink()) {
          candidates.push(join(root, ent.name, 'mcp_config.json'));
        }
      }
    } catch {
      return true;
    }
  }
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: Record<string, unknown> };
      if (!parsed || typeof parsed !== 'object') return true;
      if (parsed.mcpServers && typeof parsed.mcpServers === 'object' && Object.prototype.hasOwnProperty.call(parsed.mcpServers, COLLAB_MCP_SERVER_NAME)) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function isSafeAgyCollabCliApproval(request: ProtocolApproval, expectedCollabBinPath?: string): boolean {
  const input = request.input ?? {};
  if ('script' in input && input.script !== undefined) return false;
  const present: string[] = [];
  for (const key of COMMAND_INPUT_KEYS) {
    if (!(key in input) || input[key] === undefined) continue;
    if (typeof input[key] !== 'string') return false;
    present.push(input[key] as string);
  }
  if ('parsedCmd' in input && input.parsedCmd !== undefined) {
    if (!Array.isArray(input.parsedCmd)) return false;
    for (const item of input.parsedCmd) {
      if (typeof item === 'string') present.push(item);
      else if (item && typeof item === 'object' && typeof (item as { cmd?: unknown }).cmd === 'string') {
        present.push((item as { cmd: string }).cmd);
      } else {
        return false;
      }
    }
  }
  if (present.length === 0) return false;
  return present.every(val => isSafeYanshiCollabCommand(val, expectedCollabBinPath));
}

function isSafeArmilCollabMcpApproval(request: ProtocolApproval): boolean {
  const input = request.input ?? {};
  const keys = Object.keys(input);
  if (keys.length === 0 || keys.some(k => !ALLOWED_COLLAB_MCP_INPUT_KEYS.has(k))) return false;
  if (input.ServerName !== COLLAB_MCP_SERVER_NAME) return false;
  const toolName = input.ToolName;
  if (typeof toolName !== 'string' || !COLLAB_MCP_TOOL_NAMES.has(toolName)) return false;
  const toolTitle = (request.tool || '').trim();
  return toolTitle === `MCP Tool ${toolName}`
    || toolTitle === toolName
    || toolTitle === `${COLLAB_MCP_SERVER_NAME}:${toolName}`;
}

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
    const bypassNonHighRisk = full && !child.takenOver && !child.writeFiles?.length;
    const safetyHits = evaluateChildSafetyRedlines(request, {
      engine: ctx.engine,
      mode: child.mode,
      worktree: ctx.worktree,
      cwd: ctx.cwd,
      writeFiles: child.writeFiles,
      allowReadonlyOutsideWorktree: full && !child.takenOver,
      allowVerificationScratch: full && !child.takenOver,
      bypassNonHighRisk,
      protectedDirs: ctx.protectedDirs,
      allowedReadonlyDirs: ctx.allowedReadonlyDirs,
    });
    if (safetyHits.length) return { action: 'wait', safetyHits } as const;
    // 没有单次选项时绝不替用户选「始终允许」。没有工具参数的确认不是普通工具请求。
    if (ctx.protocol === 'acp' && !hasAllowOnceOption(request)) return { action: 'wait' } as const;
    if (request.method === 'pi:confirm' && !Object.keys(request.input).some(k => k !== 'title' && k !== 'message'))
      return { action: 'wait' } as const;
  } else if (ctx.engine === 'agy' && ctx.collaborationEnabled) {
    if (ctx.protocol === 'acp' && !hasAllowOnceOption(request)) {
      return { action: 'wait' } as const;
    }
    if (isSafeAgyCollabCliApproval(request, ctx.expectedCollabBinPath)) {
      return { action: 'allow', text: '协作命令自动允许' } as const;
    }
    if (ctx.protocol === 'acp' && !ctx.collabMcpServerConflict && isSafeArmilCollabMcpApproval(request)) {
      return { action: 'allow', text: '协作 MCP 自动允许' } as const;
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

/** 老卡片可能没有 safetyHits，或是在更严格档位/旧规则下缓存的非高危 safetyHits；无方案文件白名单约束且切到全量时按最新规则重新过红线，避免历史误拦永久卡死。 */
export function resolvePendingApprovals(inbox: AttemptInbox, ctx: ApprovalContext, actor: string): boolean {
  if (ctx.permission !== 'bypassPermissions' || ctx.child?.active === false || inbox.closed() || inbox.exited()) return false;
  let changed = false;
  const canReevaluateStaleHits = Boolean(ctx.child && !ctx.child.takenOver && !ctx.child.writeFiles?.length);
  for (const request of inbox.approvals()) {
    if (request.status !== 'pending') continue;
    const reevaluated = canReevaluateStaleHits ? { ...request, safetyHits: undefined } : request;
    const result = decision(reevaluated, ctx);
    if (result.action === 'wait') continue;
    const message = result.action === 'skip' ? skipped : result.action === 'reject' ? '驾驶舱暂不支持此 Codex 回调' : '';
    inbox.answer(request.id, result.action === 'allow', ctx.child ? 'core' : actor, message, responders[ctx.protocol]);
    changed = true;
  }
  return changed;
}
