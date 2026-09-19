/**
 * 应用全局运行时状态与上下文定义 (App Runtime State)
 *
 * 核心功能：
 * 统一聚合整个 Agent OS 实例的全局单例与状态容器：
 * - sessions：会话状态机与持久化映射
 * - teamRegistry：多 Bot 团队花名册
 * - activeRuns：正在运行的任务 AbortController
 * - contextWindows：模型上下文 Token 窗口上限记录
 * - botRuntimes：已连接的飞书 Bot 实例与其身份信息
 * - processedCollaborationTurns / collaborationInbox：协作消息去重与收件箱
 * - clarificationFlows / productSpecFlows / approvalFlows：澄清流、方案流与审批流内存/持久化存储
 */
import type { Bot, BotIdentity } from '../im/lark.js';
import type { ActiveRun } from '../core/task-abort.js';
import type { BotConfig } from '../core/bot-registry.js';
import type { CollaborationInbox } from '../core/collaboration.js';
import type { ClarificationFlowStore } from '../core/clarification.js';
import type { ProductSpecFlowStore } from '../core/product-spec.js';
import type { ApprovalFlowStore } from '../core/approval.js';
import type { SessionManager } from '../core/session-manager.js';
import type { TeamRegistry } from '../core/team-registry.js';

/** 单个已启动的 Bot 运行时上下文 */
export interface BotRuntime {
  config: BotConfig;
  bot: Bot;
  identity: BotIdentity;
}

/** 全局 App 运行时容器 */
export interface AppRuntime {
  sessions: SessionManager;
  teamRegistry: TeamRegistry;
  activeRuns: Map<string, ActiveRun>;
  contextWindows: Map<string, number>;
  botRuntimes: Map<string, BotRuntime>;
  processedCollaborationTurns: Set<string>;
  collaborationInbox: CollaborationInbox;
  clarificationFlows: ClarificationFlowStore;
  productSpecFlows: ProductSpecFlowStore;
  approvalFlows: ApprovalFlowStore;
}
