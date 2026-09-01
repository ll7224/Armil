/**
 * 会话管理器 (Session Manager)
 *
 * 功能定位：
 * 负责维护飞书话题（Thread / Chat）与 AI 编程会话（如 Claude Code CLI）之间的生命周期映射与状态流转。
 *
 * 核心设计原则：
 * 1. 话题隔离（一个话题 = 一个任务 / 会话）：
 *    - 优先以飞书消息的 `threadId` 或 `rootId` 作为话题识别依据；
 *    - 若没有话题上下文（普通单发消息），则以 `messageId` 作为会话入口；
 *    - 最终以 `${chatId}:${threadId}` 作为会话的唯一存储 Key。
 * 2. 状态机严格受控：
 *    - 状态流转只允许：
 *      - creating -> active / closed
 *      - active   -> idle / closed
 *      - idle     -> active / closed
 *      - closed   -> (终态，不可再流转)
 *    - 从而保证任务并发安全与执行状态一致性。
 */

import { randomUUID } from "node:crypto";
import type { SessionStore } from "./session-store.js";
import type { CliId } from "../cli/types.ts";

export interface SessionManagerOptions {
    now?: () => Date;
    createId?: () => string;
    store?: SessionStore;
}

/** 会话状态类型 */
export type SessionStatus = "creating" | "active" | "idle" | "closed";

/**
 * 单个会话的数据结构
 */
export interface Session {
  /** 会话唯一 UUID */
  id: string;

  botId: string;
  /** 所属话题 ID / 根消息 ID */
  threadId: string;
  /** 所属群聊/单聊的 chatId */
  chatId: string;
  /** 使用的 CLI 执行引擎 */
  cliId: CliId;

  cliSessionId?: string;

  workspaceDir: string;
  /** 当前状态 */
  status: SessionStatus;
  /** 创建时间（ISO 字符串） */
  createdAt: string;
  /** 最后更新时间（ISO 字符串） */
  updatedAt: string;
}

/**
 * 飞书消息定位地址（用于推导话题归属）
 */
export interface MessageAddress {
  messageId: string;
  chatId: string;
  threadId: string;
  rootId: string;
}

/**
 * 解析/获取会话的返回结果
 */
export interface ResolvedSession {
  session: Session;
  /** 标识该会话是全新创建的，还是复用已存在的会话 */
  isNew: boolean;
}

/**
 * 会话管理器构造选项
 */
export interface SessionManagerOptions {
  /** 自定义时间提供器（便于测试注入） */
  now?: () => Date;
  /** 自定义 UUID 生成器（便于测试注入） */
  createId?: () => string;
}

/**
 * 状态机合法流转规则表
 */
const ALLOWED_TRANSITIONS: Record<SessionStatus, SessionStatus[]> = {
  creating: ['active', 'idle', 'closed'],
  active: ["idle", "closed"],
  idle: ["active", "closed"],
  closed: [],
};

/**
 * 从消息地址中提取出归属的话题 ID
 * 优先级：threadId > rootId > messageId
 */
function topicIdOf(message: MessageAddress): string {
  return message.threadId || message.rootId || message.messageId;
}

/**
 * 生成存储 Key: `${chatId}:${threadId}`
 */
function sessionKey(botId: string, chatId: string, threadId: string): string {
  return `${botId}:${chatId}:${threadId}`;
}

/**
 * 会话管理器实现类
 */
export class SessionManager {
  /** 内存会话 Map 映射表 */
  private readonly sessions = new Map<string, Session>();
  private readonly now: () => Date;
  private readonly createId: () => string;

  private readonly store?: SessionStore;

  constructor(options: SessionManagerOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomUUID;
    this.store = options.store;
  }

  /** 当前管理的会话总数 */
  get size(): number {
    return this.sessions.size;
  }

  /**
   * 根据会话 ID 获取会话
   */
  get(sessionId: string): Session | undefined {
    return [...this.sessions.values()].find(
      (session) => session.id === sessionId,
    );
  }

  /**
   * 根据传入的飞书消息定位或创建对应的会话
   *
   * @param message 飞书消息定位信息
   * @returns 匹配的会话对象及是否为新建状态
   */
  async resolve(
    message: MessageAddress, 
    cliId: CliId = 'claude',
    botId = "default",
    workspaceDir = process.cwd(),): Promise<ResolvedSession>{
    const threadId = topicIdOf(message);
    const key = sessionKey(botId, message.chatId, threadId);
    const existing = this.sessions.get(key);
    // 若已存在，直接返回现有会话
    if (existing) return { session: existing, isNew: false };

    // 若不存在，新建一个初始状态为 'creating' 的会话
    const now = this.now().toISOString();
    const session: Session = {
      id: this.createId(),
      botId,
      threadId,
      chatId: message.chatId,
      cliId,
      workspaceDir,
      status: "creating",
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(key, session);
    try {
        await this.persist();
      } catch (error) {
        if (this.sessions.get(key) === session) this.sessions.delete(key);
        throw error;
      }
      return { session, isNew: true };
  }

  /**
   * 变更会话状态（带状态机校验）
   *
   * @param sessionId 会话唯一 ID
   * @param nextStatus 目标状态
   * @throws 若会话不存在或流转不合法则抛出异常
   */
  async transition(sessionId: string, nextStatus: SessionStatus): Promise<Session> {
    const current = this.get(sessionId);
    if (!current) throw new Error(`会话不存在: ${sessionId}`);
    if (!ALLOWED_TRANSITIONS[current.status].includes(nextStatus)) {
      throw new Error(`会话 ${current.status} 不能切换到 ${nextStatus}`);
    }

    const updated: Session = {
      ...current,
      status: nextStatus,
      updatedAt: this.now().toISOString(),
    };
    const key = sessionKey(updated.botId, updated.chatId, updated.threadId);
    this.sessions.set(key, updated);
    try {
      await this.persist();
    } catch (error) {
      if (this.sessions.get(key) === updated) this.sessions.set(key, current);
      throw error;
    }
    return updated;
  }

  async setCliSessionId(
    sessionId: string,
    cliSessionId: string,
  ): Promise<Session> {
    if (!cliSessionId) throw new Error('CLI 会话 ID 不能为空');
    return this.updateCliSelection(sessionId, cliSessionId);
  }

  async clearCliSessionId(sessionId: string): Promise<Session> {
    return this.updateCliSelection(sessionId, undefined);
  }

  private async updateCliSelection(
    sessionId: string,
    cliSessionId: string | undefined,
  ): Promise<Session> {
    const current = this.get(sessionId);
    if (!current) throw new Error(`会话不存在: ${sessionId}`);
  
    const updated: Session = {
      ...current,
      cliSessionId,
      updatedAt: this.now().toISOString(),
    };
    const key = sessionKey(updated.botId, updated.chatId, updated.threadId);
    this.sessions.set(key, updated);
  
    try {
      await this.persist();
    } catch (error) {
      if (this.sessions.get(key) === updated) this.sessions.set(key, current);
      throw error;
    }
  
    return updated;
  }
  


  static async open(options: SessionManagerOptions = {}): Promise<SessionManager> {
    const manager = new SessionManager(options);
    const restored = await options.store?.load() ?? [];
    for (const session of restored) {
      manager.sessions.set(sessionKey(session.botId, session.chatId, session.threadId), session);
    }
    return manager;
  }

  private async persist(): Promise<void> {
    await this.store?.save([...this.sessions.values()]);
  }

  async setWorkspaceDir(
    sessionId: string,
    workspaceDir: string,
  ): Promise<Session> {
    const current = this.get(sessionId);
    if (!current) throw new Error(`会话不存在: ${sessionId}`);
    if (!workspaceDir) throw new Error('工作目录不能为空');
    if (current.workspaceDir === workspaceDir) return current;

    const { cliSessionId: _previousCliSessionId, ...rest } = current;
    const updated: Session = {
      ...rest,
      workspaceDir,
      updatedAt: this.now().toISOString(),
    };
    const key = sessionKey(updated.botId, updated.chatId, updated.threadId);
    this.sessions.set(key, updated);
    try {
      await this.persist();
    } catch (error) {
      if (this.sessions.get(key) === updated) this.sessions.set(key, current);
      throw error;
    }
    return updated;
  }

  
}
