/**
 * 消息命令与引擎前缀解析模块 (Command & Prefix Parser)
 *
 * 功能定位：
 * 1. 解析用户在飞书话题中输入的斜杠控制命令（/status, /cd, /close, /help）；
 * 2. 解析指定 AI 引擎前缀（如 `/claude <任务>`, `/codex <任务>`）；
 * 3. 自动剥离 @机器人 提及前缀，精准提取命令与任务 Prompt。
 */

import type { CliId } from '../cli/types.js';

/**
 * 斜杠控制命令结构定义
 */
export type SlashCommand =
  | { name: 'close' | 'status' | 'help' | 'new' | 'resume' }
  | { name: 'compact'; instructions?: string }
  | { name: 'cd'; path?: string };

/** 基础命令匹配正则：支持可选的 @前缀 与 /close, /status, /help */
const COMMAND_RE = /^(?:@.+\s+)?\/(close|status|help|new|resume)\s*$/;

/** 工作目录切换命令正则：支持 `/cd` 或 `/cd <路径>` */
const CD_RE = /^(?:@\S+\s+)?\/cd(?:\s+([\s\S]+?))?\s*$/;

const COMPACT_RE = /^(?:@\S+\s+)?\/compact(?:\s+([\s\S]+?))?\s*$/;

/** 指定引擎执行正则：支持 `/claude <任务>` 或 `/codex <任务>` */
const CLI_REQUEST_RE = /^(?:@\S+\s+)?\/(claude|codex)(?:\s+([\s\S]*))?$/;

/**
 * 解析用户消息中的控制指令
 *
 * @param text 已还原 @提及 占位符的消息文本
 * @returns 解析得到的 SlashCommand 对象，若非控制命令则返回 undefined
 */
export function parseCommand(text: string): SlashCommand | undefined {
  const value = text.trim();
  const cdMatch = CD_RE.exec(value);
  if (cdMatch) return { name: 'cd', path: cdMatch[1]?.trim() || undefined };
  const compactMatch = COMPACT_RE.exec(value);
  if (compactMatch) {
    return {
      name: 'compact',
      instructions: compactMatch[1]?.trim() || undefined,
    };
  }
  const match = COMMAND_RE.exec(value);
  if (!match) return undefined;
  return {
    name: match[1] as 'close' | 'status' | 'help' | 'new' | 'resume',
  };
}

/**
 * 显式指定的 CLI 引擎与任务请求
 */
export interface CliRequest {
  /** 目标 CLI 引擎 ID ('claude' | 'codex') */
  cliId: CliId;
  /** 任务 Prompt 正文 */
  prompt: string;
}

/**
 * 解析显式指定的 CLI 执行请求
 *
 * @param text 消息文本
 * @returns 解析出的 CliRequest 对象，若未指定引擎前缀则返回 undefined
 */
export function parseCliRequest(text: string): CliRequest | undefined {
  const match = CLI_REQUEST_RE.exec(text.trim());
  if (!match) return undefined;
  return {
    cliId: match[1] as CliId,
    prompt: (match[2] ?? '').trim(),
  };
}

