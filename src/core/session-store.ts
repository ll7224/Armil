/**
 * 会话持久化存储模块 (Session Store)
 *
 * 功能定位：
 * 负责将内存中的 Session 状态持久化写入磁盘文件（JSON），并在程序重启时恢复会话上下文。
 *
 * 核心机制：
 * 1. 原子写入 (Atomic Write)：
 *    - 写入时先写入临时文件 `${filePath}.tmp`，随后通过系统调用 `rename` 原子替换原文件；
 *    - 避免在写入中途进程被杀或断电导致 JSON 文件损坏（部分写入）。
 * 2. 写入排队 (Write Queue)：
 *    - 通过 Promise 链（writeQueue）将高频的异步写文件操作串行化，防止多并发写冲突。
 * 3. 异常状态自愈恢复 (Crash Recovery)：
 *    - 程序如果在执行中突然重启，原先处于 `creating` 或 `active` 的会话会被自动重置为 `idle` 空闲态，
 *      防止重启后会话永远卡在"执行中"无法接受新指令。
 * 4. Zod 结构校验：
 *    - 读取文件时对历史数据进行严格 Schema 校验，自动剔除损坏/脏数据。
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { Session } from "./session-manager.js";

/**
 * 会话持久化存储接口规范
 */
export interface SessionStore {
  /** 从存储介质加载全部持久化的会话 */
  load(): Promise<Session[]>;
  /** 将当前最新的会话列表全量快照保存到存储介质 */
  save(sessions: Session[]): Promise<void>;
}

/**
 * 校验 Session 数据合法性的 Zod Schema
 */
const SessionSchema = z.object({
  /** 会话唯一 UUID */
  id: z.string().min(1),

  botId: z.string().min(1),
  /** 飞书话题 ID / 根消息 ID */
  threadId: z.string().min(1),
  /** 飞书群聊/单聊 ID */
  chatId: z.string().min(1),
  /** CLI 引擎类型 */
  cliId: z.enum(['claude', 'codex']),
  
  cliSessionId: z.string().min(1).optional(),

  workspaceDir: z.string().min(1),

  /** 会话状态枚举 */
  status: z.enum(["creating", "active", "idle", "closed"]),
  /** 创建时间（ISO 8601 格式字符串） */
  createdAt: z.string().datetime(),
  /** 更新时间（ISO 8601 格式字符串） */
  updatedAt: z.string().datetime(),
});

/**
 * 崩溃恢复逻辑：
 * 若持久化文件中记录的会话状态为 `creating` 或 `active`，说明上次运行在任务执行中途异常退出了；
 * 重启加载时将其重置为 `idle`（空闲），允许用户继续在该话题提问。
 *
 * @param session 从磁盘读取到的原始会话数据
 * @returns 修复状态后的会话对象
 */
function recoverInterruptedSession(session: Session): Session {
  if (session.status !== "creating" && session.status !== "active") {
    return session;
  }
  return { ...session, status: "idle" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * 给旧记录补齐缺失的 botId 和 workspaceDir
 *
 * @param legacyBotId 合法的机器人 id
 * @param defaultWorkspaces 默认的工作目录
 * @returns 
 */

function migrateLegacySession(
  row: unknown,
  legacyBotId: string,
  defaultWorkspaces: Readonly<Record<string, string>>,
): { candidate: unknown; migrated: boolean } {
  if (!isRecord(row)) return { candidate: row, migrated: false };

  const needsBotId = !('botId' in row);
  const needsWorkspace = !('workspaceDir' in row);
  if (!needsBotId && !needsWorkspace) {
    return { candidate: row, migrated: false };
  }

  const candidate: Record<string, unknown> = { ...row };
  if (needsBotId) candidate.botId = legacyBotId;
  const botId =
    typeof candidate.botId === 'string' ? candidate.botId : legacyBotId;
  if (needsWorkspace) {
    candidate.workspaceDir = defaultWorkspaces[botId] ?? process.cwd();
  }
  return { candidate, migrated: true };
}


/**
 * 基于本地 JSON 文件的会话持久化存储实现
 */
export class JsonSessionStore implements SessionStore {
  /** 异步写入任务队列，保证文件写入按序串行化执行 */
  private writeQueue: Promise<void> = Promise.resolve();

  /**
   * @param filePath 持久化 JSON 文件的绝对或相对路径（如 data/sessions.json）
   * @param legacyBotId 表示旧记录应该归到哪台 bot
   */
  constructor(
    private readonly filePath: string,
    private readonly legacyBotId = "default",
    private readonly defaultWorkspaces: Readonly<Record<string, string>> = {},
  ) {}

  /**
   * 从 JSON 文件加载并恢复所有会话
   * - 若文件不存在则返回空列表（首次启动）；
   * - 逐条校验数据格式并执行崩溃自愈；
   * - 若发现脏数据或状态自愈，自动触发一次清洗后重新保存。
   *
   * @returns 校验合格并恢复后的会话数组
   */
  async load(): Promise<Session[]> {
    let content: string;

    try {
      content = await readFile(this.filePath, "utf-8");
    } catch (error) {
      // 文件不存在（ENOENT）属于正常冷启动情况，返回空数组
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }

    let rows: unknown;
    try {
      rows = JSON.parse(content);
    } catch {
      throw new Error(`会话文件 JSON 解析失败: ${this.filePath}`);
    }

    if (!Array.isArray(rows)) {
      throw new Error(`会话文件格式错误 (非数组): ${this.filePath}`);
    }

    const sessions: Session[] = [];
    let needsCleanup = false;


    for (const row of rows) {
      const { candidate, migrated } = migrateLegacySession(
        row,
        this.legacyBotId,
        this.defaultWorkspaces,
      );
      const result = SessionSchema.safeParse(candidate);
      // 遇到不合法的脏数据记录，跳过并在后续清洗文件
      if (!result.success) {
        needsCleanup = true;
        continue;
      }

      if (migrated) needsCleanup = true;
      // 崩溃恢复：修复 active/creating 悬挂状态
      const recovered = recoverInterruptedSession(result.data);
      if (recovered.status !== result.data.status) {
        needsCleanup = true;
      }
      sessions.push(recovered);
    }

    // 若有脏数据被过滤或状态被自愈，写回最新干净数据
    if (needsCleanup) {
      await this.save(sessions);
    }

    return sessions;
  }

  /**
   * 将当前会话列表原子写入文件
   *
   * @param sessions 最新的全量会话数组
   */
  save(sessions: Session[]): Promise<void> {
    const snapshot = JSON.stringify(sessions, null, 2);

    const write = async () => {
      // 确保父级目录存在（如 data/ 目录）
      await mkdir(dirname(this.filePath), { recursive: true });
      // 先写临时文件
      const tempPath = `${this.filePath}.tmp`;
      await writeFile(tempPath, `${snapshot}\n`, "utf8");
      // 原子替换为正式文件
      await rename(tempPath, this.filePath);
    };

    // 加入队列串行执行，无论成功失败都保持队列可继续
    this.writeQueue = this.writeQueue.then(write, write);
    return this.writeQueue;
  }
}
