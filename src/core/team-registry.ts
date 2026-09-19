/**
 * 多 Agent 团队花名册与上下文注入注册表 (Team Registry)
 *
 * 核心职责：
 * 1. 维护团队全部 Bot 成员配置列表与 Team Leader（CEO 助理）标识；
 * 2. 动态生成注入给当前 Bot 提示词中的团队上下文（包含花名册、职责分工、工具发现指引、协作原则）；
 * 3. 校验工作区与用户全局目录下的 Skill 声明完整性（缺失时输出警告）。
 */
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { BotConfig } from './bot-registry.js';

export interface MissingSkill {
  botId: string;
  skill: string;
  searchedPaths: string[];
}

export class TeamRegistry {
  private readonly configs = new Map<string, BotConfig>();

  constructor(
    readonly leaderBotId: string,
    configs: BotConfig[],
  ) {
    for (const config of configs) this.configs.set(config.id, config);
    if (!this.configs.has(leaderBotId)) {
      throw new Error(`Team Leader 不存在: ${leaderBotId}`);
    }
  }

  get leader(): BotConfig {
    return this.configs.get(this.leaderBotId)!;
  }

  get members(): BotConfig[] {
    return [...this.configs.values()];
  }

  get(botId: string): BotConfig | undefined {
    return this.configs.get(botId);
  }

  /**
   * 生成注入当前 Bot 的团队上下文 System Prompt 片段
   */
  contextFor(currentBotId: string): string {
    const current = this.configs.get(currentBotId);
    if (!current) throw new Error(`团队成员不存在: ${currentBotId}`);
    const roster = this.members.map((member) => {
      const leader = member.id === this.leaderBotId ? '（Team Leader）' : '';
      const skills = member.skills.length > 0
        ? `；Skills：${member.skills.map((skill) => `$${skill}`).join('、')}`
        : '';
      return `- ${member.id}${leader}：${member.role}${skills}`;
    });
    return [
      '你所在的 Agent 团队：',
      ...roster,
      `你当前以 ${current.id} 的身份工作。只处理交给你的职责；需要其他成员参与时，清楚说明希望交给谁以及期望结果。`,
      '应用工具可能延迟加载：如果当前列表没有 dispatch_task、request_clarification 或 request_spec_approval，先使用当前环境提供的工具搜索（tool_search）或 functions.exec 的工具发现能力查找 agent_os，再调用实际工具。工具不可用或调用失败时必须报告阻塞原因，不得声称已经派发或完成。',
      '团队名单中的成员都是真实的飞书 bot。CLI 内部子 Agent 适合处理临时分工，不能冒充这些长期团队成员。',
      '需要把任务交给其他成员时，使用 dispatch_task 工具，由 Agent OS 发送协作卡片并真正 @ 对方。只有 CEO 助理可以在运行时调用该工具；targetBotId 必须来自上面的团队名单，不能填写自己。',
    ].join('\n');
  }

  /**
   * 检查所有声明的技能是否在工作区（.agents/skills 或 .claude/skills）或用户主目录下存在
   */
  async findMissingSkills(): Promise<MissingSkill[]> {
    const missing: MissingSkill[] = [];
    for (const config of this.members) {
      for (const skill of config.skills) {
        const searchedPaths = [
          join(config.workspaceDir, '.agents', 'skills', skill, 'SKILL.md'),
          join(config.workspaceDir, '.claude', 'skills', skill, 'SKILL.md'),
          join(homedir(), '.agents', 'skills', skill, 'SKILL.md'),
          join(homedir(), '.claude', 'skills', skill, 'SKILL.md'),
          join(homedir(), '.codex', 'skills', skill, 'SKILL.md'),
        ];
        if (!(await somePathExists(searchedPaths))) {
          missing.push({ botId: config.id, skill, searchedPaths });
        }
      }
    }
    return missing;
  }
}

async function somePathExists(paths: string[]): Promise<boolean> {
  for (const path of paths) {
    try {
      await access(path);
      return true;
    } catch {
      // 继续检查另一个项目级 Skill 目录。
    }
  }
  return false;
}
