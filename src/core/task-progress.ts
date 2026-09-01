/**
 * 任务执行进度跟踪器模块 (Task Progress Tracker)
 *
 * 功能定位：
 * 1. 实时收集并跟踪 CLI 执行过程中的事件流（Tool 调用起止、Token 上下文用量变动、执行耗时）；
 * 2. 维护当前活跃工具队列与最近完成动作列表（保留最近 12 条）；
 * 3. 生成不可变的进度快照（TaskProgressSnapshot），供飞书交互卡片节流渲染与展示。
 */

import type { CliEvent } from "../cli/types.js";

/**
 * 单个工具调用的执行活动记录
 */
export interface TaskActivity {
  /** 工具标识名称（如 'Bash', 'Read', 'Edit' 等） */
  toolName: string;
  /** 中文友好展示文案（如 '运行命令', '读取文件'） */
  label: string;
  /** 执行目标细节描述（如执行的命令名或文件名） */
  detail?: string;
  /** 工具调用耗时（毫秒） */
  durationMs: number;
  /** 是否执行失败 */
  failed: boolean;
}

/**
 * 任务执行进度的不可变快照对象
 */
export interface TaskProgressSnapshot {
  /** 当前阶段主状态文案（如 '正在理解任务', '运行命令'） */
  current: string;
  /** 当前正在执行的工具名称 */
  currentToolName?: string;
  /** 当前正在执行的具体目标/细节 */
  currentDetail?: string;
  /** 任务自启动起的累计总耗时（毫秒） */
  elapsedMs: number;
  /** 累计工具调用总次数 */
  toolCount: number;
  /** 已完成的工具调用次数 */
  completedCount: number;
  /** 最近完成的工具活动列表（最新在前） */
  activities: TaskActivity[];
  /** 当前已消耗的模型上下文 Token 数 */
  contextUsedTokens?: number;
  /** 本轮会话起始时的 Token 数 */
  contextStartTokens?: number;
  /** 模型支持的最大上下文窗口上限 Token 数 */
  contextWindowTokens?: number;
  /** 是否为全新的会话 */
  startedNewSession?: boolean;
}

/**
 * 活跃中的工具调用内部结构
 */
interface ActiveTool {
  toolName: string;
  label: string;
  detail?: string;
  startedAt: number;
}

/**
 * 任务进度跟踪器实现类
 */
export class TaskProgressTracker {
  private readonly startedAt: number;
  private readonly activeTools = new Map<string, ActiveTool>();
  private readonly activities: TaskActivity[] = [];
  private toolCount = 0;
  private completedCount = 0;
  private contextUsedTokens: number | undefined;
  private contextStartTokens: number | undefined;

  /**
   * @param now 时间提供器（默认 Date.now）
   * @param contextWindowTokens 模型最大上下文窗口上限
   * @param startedNewSession 是否为首次启动的新会话
   */
  constructor(
    private readonly now: () => number = Date.now,
    private readonly contextWindowTokens?: number,
    private readonly startedNewSession = false,
  ) {
    this.startedAt = now();
  }

  /**
   * 接收并处理一条新的 CLI 事件
   *
   * @param event CLI 输出的结构化事件
   * @returns 更新后的进度快照
   */
  accept(event: CliEvent): TaskProgressSnapshot {
    if (event.type === "context") {
      this.contextStartTokens ??= event.usedTokens;
      this.contextUsedTokens = event.usedTokens;
    }
    if (event.type === "tool_start") {
      this.toolCount += 1;
      this.activeTools.set(event.toolUseId, {
        toolName: event.toolName,
        label: event.label,
        detail: event.detail,
        startedAt: this.now(),
      });
    }
    if (event.type === "tool_end") {
      const tool = this.activeTools.get(event.toolUseId);
      if (tool) {
        this.activeTools.delete(event.toolUseId);
        this.completedCount += 1;
        this.activities.unshift({
          toolName: tool.toolName,
          label: tool.label,
          ...(tool.detail ? { detail: tool.detail } : {}),
          durationMs: Math.max(0, this.now() - tool.startedAt),
          failed: event.failed,
        });
        // 仅保留最近 12 条记录，防止数据量过大
        this.activities.splice(12);
      }
    }
    return this.snapshot();
  }

  /**
   * 生成当前进度的瞬时快照
   */
  snapshot(): TaskProgressSnapshot {
    const active = [...this.activeTools.values()].at(-1);
    return {
      current:
        active?.label ?? (this.toolCount ? "正在分析执行结果" : "正在理解任务"),
      ...(active ? { currentToolName: active.toolName } : {}),
      ...(active?.detail ? { currentDetail: active.detail } : {}),
      elapsedMs: Math.max(0, this.now() - this.startedAt),
      toolCount: this.toolCount,
      completedCount: this.completedCount,
      activities: [...this.activities],

      ...(this.contextUsedTokens !== undefined
        ? { contextUsedTokens: this.contextUsedTokens }
        : {}),
        ...(this.contextStartTokens !== undefined
            ? { contextStartTokens: this.contextStartTokens }
            : {}),
      ...(this.contextWindowTokens !== undefined
        ? { contextWindowTokens: this.contextWindowTokens }
        : {}),
        ...(this.startedNewSession ? { startedNewSession: true } : {}),
    };
  }
}

