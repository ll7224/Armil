/**
 * 飞书多机器人注册与配置解析模块 (Bot Registry & Config Loader)
 *
 * 功能定位：
 * 1. 定义多机器人配置规范（BotConfig），支持系统接入多个具有不同角色职责的飞书 Bot；
 * 2. 基于 Zod 对 `config/bots.json` 进行严格的运行时格式与环境校验（校验 AppId/Secret 环境变量、默认 CLI、系统 Prompt 等）；
 * 3. 校验 Bot ID 的唯一性，过滤未启用的 Bot，防止配置冲突；
 * 4. 封装统一的 System Prompt 提示词注入逻辑，支持在 Prompt 前拼接角色的 System 设定。
 */

import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { CliId } from "../cli/types.js";
import { resolveWorkspacePath } from './workspace.js';

/**
 * 经过解析与环境变量校验后的有效 Bot 配置对象
 */
export interface BotConfig {
  /** Bot 唯一标识（小写字母、数字、连字符、下划线，如 'developer', 'reviewer'） */
  id: string;
  /** 飞书应用的 App ID 真实凭证值 */
  appId: string;
  /** 飞书应用的 App Secret 真实凭证值 */
  appSecret: string;
  /** 该 Bot 默认绑定的 CLI 引擎（'claude' | 'codex'） */
  defaultCliId: CliId;
  role: string;
  skills: string[];
  /** 该 Bot 的角色设定/系统提示词（System Prompt） */
  systemPrompt: string;

  workspaceDir: string;

  reviewBy?: string;

  collaborationMaxRounds: number;
}

export interface AgentOsConfig {
  teamLeaderId: string;
  bots: BotConfig[];
}

/** 环境变量字典类型定义 */
type Environment = Record<string, string | undefined>;

/**
 * 单个 Bot 配置项的 Zod 校验 Schema
 */
const BotSchema = z.object({
  /** Bot ID：要求以小写字母或数字开头，长度 1~32 位 */
  id: z
    .string()
    .regex(
      /^[a-z0-9][a-z0-9_-]{0,31}$/,
      "bot id 只能使用小写字母、数字、连字符和下划线",
    ),
  /** 存放 App ID 的环境变量名（如 FEISHU_DEVELOPER_APP_ID） */
  appIdEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
  /** 存放 App Secret 的环境变量名（如 FEISHU_DEVELOPER_APP_SECRET） */
  appSecretEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
  /** 默认执行引擎枚举 */
  defaultCli: z.enum(["claude", "codex"]),
  role: z.string().trim().min(1),
  skills: z
    .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/))
    .optional()
    .default([]),
  workspace: z.string().trim().min(1).optional(),
  /** 可选的角色设定 System Prompt，默认为空字符串 */
  systemPrompt: z.string().trim().optional().default(""),

  reviewBy: z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/)
  .optional(),
  
  /** 是否启用该 Bot，默认为 true */
  enabled: z.boolean().optional().default(true),
  collaborationMaxRounds: z.number().int().min(1).max(32).optional().default(16),
});

/**
 * 完整 `bots.json` 配置文件的 Zod 校验 Schema
 */
const BotConfigFileSchema = z.object({
  teamLeader: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
  bots: z.array(BotSchema).min(1, "bots 配置列表不能为空"),
});

/**
 * 解析并校验 Bot 配置数据
 *
 * 核心逻辑：
 * 1. 通过 Zod Schema 校验 JSON 基础结构；
 * 2. 检查 Bot ID 是否存在重复定义；
 * 3. 过滤掉 `enabled: false` 的 Bot；
 * 4. 从环境变量中提取真实的 AppId 与 AppSecret，若未配置则抛出明确错误；
 * 5. 确保至少有一个启用的 Bot。
 *
 * @param input 未经校验的原始配置数据（通常来自 JSON.parse）
 * @param env 环境变量源（默认为 process.env）
 * @returns 校验合格的 BotConfig 数组
 */
export function parseAgentOsConfig(
    input: unknown,
    env: Environment,
    baseDirectory = process.cwd(),
  ): AgentOsConfig {
  const parsed = BotConfigFileSchema.parse(input);
  const ids = new Set<string>();

  // 校验 ID 唯一性
  for (const bot of parsed.bots) {
    if (ids.has(bot.id)) throw new Error(`bot id 不能重复: ${bot.id}`);
    ids.add(bot.id);
  }

  // 提取并绑定环境变量中的凭证
  const configs = parsed.bots
    .filter((bot) => bot.enabled)
    .map((bot) => {
      const appId = env[bot.appIdEnv]?.trim() ?? "";
      const appSecret = env[bot.appSecretEnv]?.trim() ?? "";
      if (!appId) {
        throw new Error(`bot ${bot.id} 缺少环境变量 ${bot.appIdEnv}`);
      }
      if (!appSecret) {
        throw new Error(`bot ${bot.id} 缺少环境变量 ${bot.appSecretEnv}`);
      }
      return {
        id: bot.id,
        appId,
        appSecret,
        defaultCliId: bot.defaultCli,
        role: bot.role,
        skills: [...new Set(bot.skills)],
        systemPrompt: bot.systemPrompt,
        reviewBy: bot.reviewBy,
        collaborationMaxRounds: bot.collaborationMaxRounds,
        workspaceDir: resolveWorkspacePath(
            bot.workspace ?? env.CLI_WORKDIR ?? env.CLAUDE_WORKDIR ?? '.',
            baseDirectory,
          ),
      };
    });

  if (configs.length === 0) throw new Error("至少需要启用一个 bot");
  const enabledIds = new Set(configs.map((config) => config.id));
  if (!enabledIds.has(parsed.teamLeader)) {
    throw new Error(`teamLeader 指向未启用的 bot: ${parsed.teamLeader}`);
  }
  for (const config of configs) {
    if (config.reviewBy && !enabledIds.has(config.reviewBy)) {
      throw new Error(
        `bot ${config.id} 的 reviewBy 指向未启用的 bot: ${config.reviewBy}`,
      );
    }
    if (config.reviewBy === config.id) {
      throw new Error(`bot ${config.id} 不能把自己配置为 reviewBy`);
    }
  }
  return { teamLeaderId: parsed.teamLeader, bots: configs };
}

/**
 * 从本地磁盘文件加载并解析 Bot 配置
 *
 * @param filePath 配置文件路径（如 config/bots.json）
 * @param env 环境变量源（默认为 process.env）
 * @returns 异步返回解析合格的 AgentOsConfig 数组
 */
export async function loadAgentOsConfig(
  filePath: string,
  env: Environment = process.env,
  baseDirectory = process.cwd(),
): Promise<AgentOsConfig> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `找不到 bot 配置文件: ${filePath}。请复制 config/bots.example.json 后填写配置。`,
      );
    }
    throw error;
  }

  try {
    return parseAgentOsConfig(JSON.parse(content), env, baseDirectory);
  } catch (error) {
    throw new Error(`bot 配置文件格式错误: ${(error as Error).message}`);
  }
}

/**
 * 组装注入 Bot 角色设定的完整任务提示词
 *
 * @param systemPrompt Bot 的 System Prompt（角色设定）
 * @param prompt 用户输入的原始任务文本
 * @returns 组合后的提示词字符串
 */
export function buildBotPrompt(
  config: Pick<BotConfig, 'role' | 'skills' | 'systemPrompt'>,
  prompt: string,
  teamContext = '',
): string {
  return [
    `你的角色：${config.role}`,
    config.systemPrompt.trim(),
    teamContext.trim(),
    config.skills.length > 0
      ? `本次任务必须按项目 Skill 执行：${config.skills.map((skill) => `$${skill}`).join('、')}`
      : '',
    `当前任务：${prompt}`,
  ].filter(Boolean).join('\n\n');
}

/**
 * 从本地磁盘文件加载并解析 Bot 配置
 *
 * @param filePath 配置文件路径（如 config/bots.json）
 * @param env 环境变量源（默认为 process.env）
 * @returns 异步返回解析合格的 BotConfig 数组
 */
export async function loadBotConfigs(
  filePath: string,
  env: Environment = process.env,
  baseDirectory = process.cwd(),
): Promise<BotConfig[]> {
  return (await loadAgentOsConfig(filePath, env, baseDirectory)).bots;
}