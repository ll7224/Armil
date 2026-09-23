/**
 * Agent OS 内置 MCP 工具常量定义与 CLI 参数注入辅助模块 (App Tools Configuration)
 *
 * 核心功能：
 * 1. 定义 5 个核心业务 MCP 工具名称常量：
 *    - request_clarification：需求澄清提问
 *    - request_spec_approval：产品说明书与方案提交
 *    - dispatch_task：CEO 助理向团队成员派活协作
 *    - schedule_manage：定时巡检与任务管理
 *    - request_approval：高危写操作/部署审批
 * 2. 提供基于角色与技能的工具按需解析（resolveAllowedTools），避免全量注入导致的 Schema 膨胀；
 * 3. 分别生成 Claude Code (`--mcp-config`) 与 OpenAI Codex (`-c mcp_servers...`) 的按需 stdio 启动参数。
 */
import { fileURLToPath } from 'node:url';

/** 基础工具名定义 */
export const CLARIFICATION_TOOL_NAME = 'request_clarification';
export const PRODUCT_SPEC_TOOL_NAME = 'request_spec_approval';
export const DISPATCH_TASK_TOOL_NAME = 'dispatch_task';
export const REQUEST_APPROVAL_TOOL_NAME = 'request_approval';
export const SCHEDULE_MANAGE_TOOL_NAME = 'schedule_manage';
export const SEND_LARK_MESSAGE_TOOL_NAME = 'send_lark_message';

export const ALL_APP_TOOL_NAMES: readonly string[] = [
  CLARIFICATION_TOOL_NAME,
  PRODUCT_SPEC_TOOL_NAME,
  DISPATCH_TASK_TOOL_NAME,
  REQUEST_APPROVAL_TOOL_NAME,
  SCHEDULE_MANAGE_TOOL_NAME,
  SEND_LARK_MESSAGE_TOOL_NAME,
];

/** Claude Code 命名空间下的完整 MCP 工具名称 (mcp__<server>__<tool>) */
export const CLAUDE_CLARIFICATION_TOOL_NAME =
  `mcp__agent_os__${CLARIFICATION_TOOL_NAME}`;
export const CLAUDE_PRODUCT_SPEC_TOOL_NAME =
  `mcp__agent_os__${PRODUCT_SPEC_TOOL_NAME}`;
export const CLAUDE_DISPATCH_TASK_TOOL_NAME =
  `mcp__agent_os__${DISPATCH_TASK_TOOL_NAME}`;
export const CLAUDE_REQUEST_APPROVAL_TOOL_NAME =
  `mcp__agent_os__${REQUEST_APPROVAL_TOOL_NAME}`;
export const CLAUDE_SCHEDULE_MANAGE_TOOL_NAME =
  `mcp__agent_os__${SCHEDULE_MANAGE_TOOL_NAME}`;
export const CLAUDE_SEND_LARK_MESSAGE_TOOL_NAME =
  `mcp__agent_os__${SEND_LARK_MESSAGE_TOOL_NAME}`;

/**
 * 根据 Bot 角色与技能智能推导该 Bot 所需的最小 MCP 工具集
 *
 * @param botConfigOrRole Bot 配置、角色字符串或显式指定的工具数组
 * @returns 经过白名单过滤的工具名称数组
 */
export function resolveAllowedTools(
  botConfigOrRole?:
    | { role: string; skills?: string[] }
    | string[]
    | string,
): string[] {
  if (Array.isArray(botConfigOrRole)) {
    return botConfigOrRole.filter((name) => ALL_APP_TOOL_NAMES.includes(name));
  }
  if (!botConfigOrRole) {
    return [...ALL_APP_TOOL_NAMES];
  }

  const role = typeof botConfigOrRole === 'string'
    ? botConfigOrRole
    : botConfigOrRole.role;
  const skills = typeof botConfigOrRole === 'object' && Array.isArray(botConfigOrRole.skills)
    ? botConfigOrRole.skills
    : [];

  const tools = new Set<string>();
  const roleLower = role.toLowerCase();
  const isLeader =
    roleLower.includes('ceo')
    || roleLower.includes('leader')
    || role.includes('助理')
    || roleLower.includes('assistant')
    || role.includes('主管');
  const isProduct =
    role.includes('产品')
    || roleLower.includes('product')
    || roleLower.includes('pm');
  const isDeveloper =
    role.includes('开发')
    || role.includes('工程')
    || roleLower.includes('developer')
    || roleLower.includes('engineer')
    || roleLower.includes('dev')
    || role.includes('运维')
    || roleLower.includes('ops');
  const isQa =
    role.includes('测试')
    || roleLower.includes('qa')
    || roleLower.includes('test');

  // 1. CEO / Leader 核心工具
  if (isLeader) {
    tools.add(DISPATCH_TASK_TOOL_NAME);
    tools.add(SCHEDULE_MANAGE_TOOL_NAME);
  }

  // 2. 飞书主动推送消息工具（具备 network-patrol 等巡检技能）
  if (
    skills.includes('network-patrol')
    || skills.includes('log-patrol')
    || skills.some((s) => s.includes('patrol'))
  ) {
    tools.add(SEND_LARK_MESSAGE_TOOL_NAME);
  }

  // 2. 需求澄清工具（开启 grill-me 技能或产品角色）
  if (skills.includes('grill-me') || isProduct) {
    tools.add(CLARIFICATION_TOOL_NAME);
  }

  // 3. 产品方案/文档提交工具（开启 to-spec / lark-doc 技能或产品角色）
  if (
    skills.includes('to-spec')
    || skills.includes('to-tickets')
    || skills.includes('lark-doc')
    || isProduct
  ) {
    tools.add(PRODUCT_SPEC_TOOL_NAME);
  }

  // 4. 高危操作审批工具（开发/运维角色；非产品/非Leader/非测试时作为默认安全工具）
  if (isDeveloper || (!isProduct && !isLeader && !isQa && roleLower !== 'custom')) {
    tools.add(REQUEST_APPROVAL_TOOL_NAME);
  }

  return [...tools];
}

/**
 * 计算启动 app-tools-server MCP 服务的可执行命令与参数
 * 支持 tsx 开发环境与编译后纯 JS 生产环境
 */
function serverInvocation(): { command: string; args: string[] } {
  const runningFromTypeScript = import.meta.url.endsWith('.ts');
  const server = fileURLToPath(new URL(
    runningFromTypeScript
      ? '../mcp/app-tools-server.ts'
      : '../mcp/app-tools-server.js',
    import.meta.url,
  ));
  if (!runningFromTypeScript) {
    return { command: process.execPath, args: [server] };
  }
  const tsxCli = fileURLToPath(
    new URL('../../node_modules/tsx/dist/cli.mjs', import.meta.url),
  );
  return { command: process.execPath, args: [tsxCli, server] };
}

/**
 * 构造 Claude Code CLI 所需的 `--mcp-config` 参数
 *
 * @param allowedTools 允许注入的工具白名单（为空数组时完全不注入 MCP 参数）
 */
export function claudeAppToolArgs(allowedTools?: string[]): string[] {
  // 如果显式指定了空数组，表示该任务完全不需要任何 MCP 工具，直接跳过 --mcp-config
  if (allowedTools && allowedTools.length === 0) {
    return [];
  }

  const invocation = serverInvocation();
  const env: Record<string, string> = {};
  if (allowedTools && allowedTools.length > 0) {
    env.AGENT_OS_ALLOWED_TOOLS = allowedTools.join(',');
  }

  return [
    '--mcp-config',
    JSON.stringify({
      mcpServers: {
        agent_os: {
          type: 'stdio',
          command: invocation.command,
          args: invocation.args,
          ...(Object.keys(env).length > 0 ? { env } : {}),
        },
      },
    }),
  ];
}

/**
 * 构造 OpenAI Codex CLI 所需的 `-c mcp_servers...` 参数
 *
 * @param allowedTools 允许注入的工具白名单（为空数组时完全不注入 MCP 参数）
 */
export function codexAppToolArgs(allowedTools?: string[]): string[] {
  // 如果显式指定了空数组，表示该任务完全不需要任何 MCP 工具，直接跳过
  if (allowedTools && allowedTools.length === 0) {
    return [];
  }

  const invocation = serverInvocation();
  const args = [
    '-c',
    `mcp_servers.agent_os.command=${JSON.stringify(invocation.command)}`,
    '-c',
    `mcp_servers.agent_os.args=${JSON.stringify(invocation.args)}`,
    // Codex 默认不自动透传所有父进程环境变量到 stdio MCP 子进程，需显式声明白名单
    '-c',
    `mcp_servers.agent_os.env_vars=${JSON.stringify([
      'AGENT_OS_CHAT_ID',
      'AGENT_OS_OWNER_OPEN_ID',
      'SCHEDULE_API_PORT',
      'SCHEDULE_API_TOKEN',
      'AGENT_OS_ALLOWED_TOOLS',
    ])}`,
  ];

  if (allowedTools && allowedTools.length > 0) {
    args.push(
      '-c',
      `mcp_servers.agent_os.env.AGENT_OS_ALLOWED_TOOLS=${JSON.stringify(allowedTools.join(','))}`,
    );
  }

  return args;
}
