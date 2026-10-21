/**
 * Worker 容器内的 CLI 命令 (Worker Command)
 *
 * 与宿主机上飞书路径使用的适配器参数不同：Worker 是无人值守执行，
 * 不使用 --dangerously-skip-permissions / --yolo / --dangerously-bypass-approvals-and-sandbox，
 * 而是显式声明权限（Claude Code 的 dontAsk + 工具白名单、Codex 的沙箱模式），执行边界由容器与核心代理共同保证。
 */
import type { AgentConfig, TaskCenterConfig } from './config.js';
import type { ModelAccess } from './executor.js';

/** 容器内的提交身份：Worker 的提交与人的提交在历史里一眼可分 */
export const WORKER_GIT_IDENTITY = { name: 'Agent OS Worker', email: 'worker@agent-os.local' };

/** 追加在阶段提示词之后的 Worker 约定 */
export const WORKER_PROMPT_SUFFIX = [
  '',
  '工作约定：',
  '- 当前目录是该任务专属的 git worktree，只在这里修改文件；',
  '- 完成后用 git add 与 git commit 提交你的改动，提交说明写清楚改了什么；不要 push，也不要切换分支；',
  '- 最后用一两句话总结结果。',
].join('\n');

/** 把指向宿主机 127.0.0.1 的代理地址改写成容器可访问的主机名 */
export function containerReachableUrl(url: string, proxyHost: string): string {
  const parsed = new URL(url);
  parsed.hostname = proxyHost;
  return parsed.toString().replace(/\/$/, '');
}

/**
 * 容器的环境变量：只有代理地址与本次尝试的临时令牌，没有任何真实 API Key 或 GitHub 凭证。
 * @param access 调度器签发的模型访问入口（地址为宿主机视角）
 */
export function workerEnv(access: ModelAccess, proxyHost: string): Record<string, string> {
  const anthropic = containerReachableUrl(access.anthropicBaseUrl, proxyHost);
  const openai = containerReachableUrl(access.openaiBaseUrl, proxyHost);
  return {
    ANTHROPIC_BASE_URL: anthropic,
    ANTHROPIC_API_KEY: access.token,
    OPENAI_BASE_URL: openai,
    OPENAI_API_KEY: access.token,
    GIT_AUTHOR_NAME: WORKER_GIT_IDENTITY.name,
    GIT_AUTHOR_EMAIL: WORKER_GIT_IDENTITY.email,
    GIT_COMMITTER_NAME: WORKER_GIT_IDENTITY.name,
    GIT_COMMITTER_EMAIL: WORKER_GIT_IDENTITY.email,
    // 宿主机挂载进来的目录属主与容器用户不同，git 默认会拒绝操作，这里显式信任
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: '*',
  };
}

/**
 * 构造容器内执行的命令。
 * @param prompt 完整提示词（已含角色说明与 Worker 约定）
 * @param openaiBaseUrl 容器视角的 OpenAI 代理地址，Codex 通过 -c 覆盖模型提供方指向它
 */
export function workerCommand(
  agent: AgentConfig,
  prompt: string,
  worker: TaskCenterConfig['worker'],
  openaiBaseUrl: string,
): string[] {
  if (agent.engine === 'claude-code') {
    return [
      'claude', '-p', prompt,
      '--output-format', 'stream-json', '--verbose',
      '--model', agent.model,
      // dontAsk：不在白名单里的工具直接拒绝，而不是等待人工确认或跳过权限检查
      '--permission-mode', 'dontAsk',
      // 可变长参数放在最后，避免吞掉其他参数
      '--allowedTools', ...worker.claudeAllowedTools,
    ];
  }
  if (agent.engine === 'codex') {
    const provider = 'agent_os';
    return [
      'codex', 'exec', '--json', '--skip-git-repo-check',
      '--sandbox', worker.codexSandbox,
      '--model', agent.model,
      '-c', 'approval_policy="never"',
      '-c', `model_provider="${provider}"`,
      '-c', `model_providers.${provider}.name="Agent OS 模型代理"`,
      '-c', `model_providers.${provider}.base_url="${openaiBaseUrl}"`,
      '-c', `model_providers.${provider}.env_key="OPENAI_API_KEY"`,
      '-c', `model_providers.${provider}.wire_api="responses"`,
      prompt,
    ];
  }
  throw new Error(`引擎 ${agent.engine} 不在 Worker 中运行`);
}
