/**
 * 全量 Agent 声明式 MCP 配置适配器与独立能力矩阵（T3）。
 *
 * 设计原则：
 * 1. 绝不硬编码三家枚举，覆盖全部 33 个内置预设及任意自定义 / ACP Registry 引擎；
 * 2. 独立声明 discover / nativeWrite / nativeToggle / reloadBehavior / accountSharing 能力，
 *    诚实区分可管理（managed）、只读发现（readonly）与不支持原生配置（unsupported），绝不把未验证路径包装为可写开关；
 * 3. 项目级与插件级来源首版一律只读；绝不调用有副作用的 `prepareAccountEnvironment()`。
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { EngineId } from './engines/types.js';

export type McpTransportKind = 'stdio' | 'http' | 'sse';
export type McpConfigFormat =
  | 'json-mcp-servers'
  | 'claude-json'
  | 'codex-toml'
  | 'opencode-json'
  | 'goose-yaml'
  | 'none';
export type McpToggleSupport = 'native' | 'unsupported';
export type McpToggleStyle = 'disabled_bool' | 'enabled_bool';
export type McpReloadBehavior = 'next_turn' | 'new_session' | 'restart_required' | 'unknown';
export type McpAccountSharing = 'host_shared' | 'isolated_per_account' | 'env_profile_shared' | 'unknown';
export type McpEngineManagementTier = 'managed' | 'readonly' | 'unsupported';

export interface McpConfigSourceSpec {
  scope: 'user' | 'project';
  /** 返回按优先级排列的候选配置文件路径（写回时优先选用首个已存在路径，否则用首位默认路径） */
  resolvePaths: (env: NodeJS.ProcessEnv, projectDir?: string) => string[];
  format: McpConfigFormat;
  writable: boolean;
  /** 该格式原生配置是否真正支持并持久化 stdio cwd 字段 */
  supportsCwd?: boolean;
  toggleSupport: McpToggleSupport;
  toggleStyle?: McpToggleStyle;
  readOnlyReason?: string;
}

export interface McpEngineAdapterSpec {
  engine: EngineId;
  tier: McpEngineManagementTier;
  discover: boolean;
  nativeWrite: boolean;
  nativeToggle: McpToggleSupport;
  supportedTransports: readonly McpTransportKind[];
  reloadBehavior: McpReloadBehavior;
  accountSharing: McpAccountSharing;
  accountSharingNote: string;
  unsupportedReason?: string;
  userSource?: McpConfigSourceSpec;
  projectSources?: readonly McpConfigSourceSpec[];
  pluginDiscovery?: 'claude-plugins' | 'agy-plugins';
}

function homeOf(env: NodeJS.ProcessEnv): string {
  return env.HOME || homedir();
}

function jsonUserSource(
  resolvePaths: (env: NodeJS.ProcessEnv) => string[],
  opts: {
    writable: boolean;
    toggleSupport?: McpToggleSupport;
    toggleStyle?: McpToggleStyle;
    format?: McpConfigFormat;
    readOnlyReason?: string;
  },
): McpConfigSourceSpec {
  const format = opts.format ?? 'json-mcp-servers';
  return {
    scope: 'user',
    resolvePaths: env => resolvePaths(env),
    format,
    writable: opts.writable,
    supportsCwd: format !== 'opencode-json' && format !== 'goose-yaml',
    toggleSupport: opts.writable ? (opts.toggleSupport ?? 'unsupported') : 'unsupported',
    ...(opts.toggleStyle ? { toggleStyle: opts.toggleStyle } : {}),
    ...(opts.readOnlyReason ? { readOnlyReason: opts.readOnlyReason } : {}),
  };
}

function readonlyProjectSource(
  resolvePaths: (projectDir: string) => string[],
  format: McpConfigFormat = 'json-mcp-servers',
): McpConfigSourceSpec {
  return {
    scope: 'project',
    resolvePaths: (_env, projectDir) => (projectDir ? resolvePaths(projectDir) : []),
    format,
    writable: false,
    toggleSupport: 'unsupported',
    readOnlyReason: '项目仓库级 MCP 配置首版仅支持只读盘点，避免自动修改代码库文件',
  };
}

const ENV_PROFILE_SHARING_NOTE = '多配置环境共享宿主机原生配置文件，修改对同引擎全部会话生效';
const READONLY_CANDIDATE_REASON = '该引擎原生 MCP 写回格式尚未完成无损校验，当前提供只读盘点';

function makeReadonlyJsonPreset(
  engine: EngineId,
  userRelPaths: readonly string[],
  projectRelPaths?: readonly string[],
): McpEngineAdapterSpec {
  return {
    engine,
    tier: 'readonly',
    discover: true,
    nativeWrite: false,
    nativeToggle: 'unsupported',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: jsonUserSource(
      env => userRelPaths.map(rel => join(homeOf(env), rel)),
      { writable: false, readOnlyReason: READONLY_CANDIDATE_REASON },
    ),
    ...(projectRelPaths?.length
      ? { projectSources: [readonlyProjectSource(dir => projectRelPaths.map(rel => join(dir, rel)))] }
      : {}),
  };
}

const BUILTIN_MCP_ADAPTERS: readonly McpEngineAdapterSpec[] = [
  // ==================== 原生三家（深度验证） ====================
  {
    engine: 'claude-code',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'unsupported',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'isolated_per_account',
    accountSharingNote: '托管多账号使用独立 CLAUDE_CONFIG_DIR；首版仅管理宿主默认配置，不自动复制至隔离账号',
    userSource: jsonUserSource(
      env => {
        const home = homeOf(env);
        if (env.CLAUDE_CONFIG_DIR?.trim()) return [join(env.CLAUDE_CONFIG_DIR.trim(), '.claude.json')];
        return [join(home, '.claude.json')];
      },
      {
        format: 'claude-json',
        writable: true,
        toggleSupport: 'unsupported',
        readOnlyReason: 'Claude Code 用户级 ~/.claude.json 无原生全局启停开关，支持新增、编辑与删除',
      },
    ),
    projectSources: [readonlyProjectSource(dir => [join(dir, '.mcp.json')])],
    pluginDiscovery: 'claude-plugins',
  },
  {
    engine: 'codex',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'native',
    supportedTransports: ['stdio', 'http'],
    reloadBehavior: 'new_session',
    accountSharing: 'isolated_per_account',
    accountSharingNote: '托管多账号使用独立 CODEX_HOME；首版仅管理宿主默认 config.toml，不自动复制至隔离账号',
    userSource: {
      scope: 'user',
      resolvePaths: env => [join(env.CODEX_HOME?.trim() || join(homeOf(env), '.codex'), 'config.toml')],
      format: 'codex-toml',
      writable: true,
      supportsCwd: true,
      toggleSupport: 'native',
      toggleStyle: 'enabled_bool',
    },
    projectSources: [readonlyProjectSource(dir => [join(dir, '.codex', 'config.toml')], 'codex-toml')],
  },
  {
    engine: 'agy',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'native',
    supportedTransports: ['stdio', 'http'],
    reloadBehavior: 'new_session',
    accountSharing: 'host_shared',
    accountSharingNote: 'Antigravity 托管账号通过软链共享 ~/.gemini/config，修改对全部账号生效',
    userSource: jsonUserSource(
      env => [
        join(homeOf(env), '.gemini', 'config', 'mcp_config.json'),
        join(homeOf(env), '.gemini', 'antigravity', 'mcp_config.json'),
      ],
      {
        writable: true,
        toggleSupport: 'native',
        toggleStyle: 'disabled_bool',
      },
    ),
    projectSources: [readonlyProjectSource(dir => [join(dir, '.agents', 'mcp_config.json')])],
    pluginDiscovery: 'agy-plugins',
  },

  // ==================== 已验证原生可管理预设 ====================
  {
    engine: 'gemini-cli',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'unsupported',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: jsonUserSource(
      env => [join(homeOf(env), '.gemini', 'settings.json')],
      { writable: true, toggleSupport: 'unsupported' },
    ),
    projectSources: [readonlyProjectSource(dir => [join(dir, '.gemini', 'settings.json')])],
  },
  {
    engine: 'cursor',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'native',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: jsonUserSource(
      env => [join(homeOf(env), '.cursor', 'mcp.json')],
      { writable: true, toggleSupport: 'native', toggleStyle: 'disabled_bool' },
    ),
    projectSources: [readonlyProjectSource(dir => [join(dir, '.cursor', 'mcp.json')])],
  },
  {
    engine: 'copilot',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'unsupported',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: jsonUserSource(
      env => [join(env.COPILOT_HOME?.trim() || join(homeOf(env), '.copilot'), 'mcp-config.json')],
      { writable: true, toggleSupport: 'unsupported' },
    ),
    projectSources: [readonlyProjectSource(dir => [join(dir, '.mcp.json')])],
  },
  {
    engine: 'opencode',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'native',
    supportedTransports: ['stdio', 'http'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: jsonUserSource(
      env => [
        join(homeOf(env), '.config', 'opencode', 'opencode.json'),
        join(homeOf(env), '.config', 'opencode', 'opencode.jsonc'),
      ],
      { format: 'opencode-json', writable: true, toggleSupport: 'native', toggleStyle: 'enabled_bool' },
    ),
    projectSources: [readonlyProjectSource(dir => [join(dir, 'opencode.json'), join(dir, 'opencode.jsonc')], 'opencode-json')],
  },
  {
    engine: 'qwen-code',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'unsupported',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: jsonUserSource(
      env => [join(homeOf(env), '.qwen', 'settings.json')],
      { writable: true, toggleSupport: 'unsupported' },
    ),
    projectSources: [readonlyProjectSource(dir => [join(dir, '.qwen', 'settings.json')])],
  },
  {
    engine: 'kimi',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'unsupported',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: jsonUserSource(
      env => {
        const home = homeOf(env);
        const list = [join(home, '.kimi', 'mcp.json'), join(home, '.kimi-code', 'mcp.json')];
        if (env.KIMI_CODE_HOME?.trim()) list.unshift(join(env.KIMI_CODE_HOME.trim(), 'mcp.json'));
        return list;
      },
      { writable: true, toggleSupport: 'unsupported' },
    ),
    projectSources: [readonlyProjectSource(dir => [join(dir, '.kimi', 'mcp.json')])],
  },
  {
    engine: 'codebuddy',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'unsupported',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: jsonUserSource(
      env => [
        join(homeOf(env), '.codebuddy', '.mcp.json'),
        join(homeOf(env), '.codebuddy', 'mcp.json'),
        join(homeOf(env), '.codebuddy.json'),
      ],
      { writable: true, toggleSupport: 'unsupported' },
    ),
    projectSources: [readonlyProjectSource(dir => [join(dir, '.mcp.json')])],
  },
  {
    engine: 'qoder',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'unsupported',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: jsonUserSource(
      env => [join(homeOf(env), '.qoder', 'settings.json')],
      { writable: true, toggleSupport: 'unsupported' },
    ),
    projectSources: [readonlyProjectSource(dir => [join(dir, '.qoder', 'settings.json')])],
  },
  {
    engine: 'kiro',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'native',
    supportedTransports: ['stdio', 'http'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: jsonUserSource(
      env => [join(homeOf(env), '.kiro', 'settings', 'mcp.json')],
      { writable: true, toggleSupport: 'native', toggleStyle: 'disabled_bool' },
    ),
    projectSources: [readonlyProjectSource(dir => [join(dir, '.kiro', 'settings', 'mcp.json')])],
  },
  {
    engine: 'cline',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'native',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: jsonUserSource(
      env => {
        const list = [join(homeOf(env), '.cline', 'data', 'settings', 'cline_mcp_settings.json')];
        if (env.CLINE_MCP_SETTINGS_PATH?.trim()) list.unshift(env.CLINE_MCP_SETTINGS_PATH.trim());
        return list;
      },
      { writable: true, toggleSupport: 'native', toggleStyle: 'disabled_bool' },
    ),
  },
  {
    engine: 'kilo',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'native',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: jsonUserSource(
      env => [
        join(homeOf(env), '.kilocode', 'mcp.json'),
        join(homeOf(env), '.kilocode', 'settings', 'mcp_settings.json'),
      ],
      { writable: true, toggleSupport: 'native', toggleStyle: 'disabled_bool' },
    ),
    projectSources: [readonlyProjectSource(dir => [join(dir, '.kilocode', 'mcp.json')])],
  },
  {
    engine: 'goose',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'native',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: {
      scope: 'user',
      resolvePaths: env => [join(homeOf(env), '.config', 'goose', 'config.yaml')],
      format: 'goose-yaml',
      writable: true,
      supportsCwd: false,
      toggleSupport: 'native',
      toggleStyle: 'enabled_bool',
    },
  },
  {
    engine: 'auggie',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'unsupported',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: jsonUserSource(
      env => [join(homeOf(env), '.augment', 'settings.json')],
      { writable: true, toggleSupport: 'unsupported' },
    ),
  },
  {
    engine: 'omp',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'unsupported',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: jsonUserSource(
      env => [
        join(homeOf(env), '.omp', 'agent', 'mcp.json'),
        join(homeOf(env), '.omp', 'mcp.json'),
      ],
      { writable: true, toggleSupport: 'unsupported' },
    ),
    projectSources: [readonlyProjectSource(dir => [join(dir, '.omp', 'mcp.json')])],
  },
  {
    engine: 'pi',
    tier: 'managed',
    discover: true,
    nativeWrite: true,
    nativeToggle: 'unsupported',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: jsonUserSource(
      env => [
        join(homeOf(env), '.pi', 'agent', 'mcp.json'),
        join(homeOf(env), '.pi', 'mcp.json'),
      ],
      { writable: true, toggleSupport: 'unsupported' },
    ),
    projectSources: [readonlyProjectSource(dir => [join(dir, '.pi', 'mcp.json')])],
  },

  // ==================== 其余预设（只读候选路径发现，诚实标注只读） ====================
  makeReadonlyJsonPreset('dsh', ['.dsh/mcp.json', '.dsh/config.json'], ['.mcp.json']),
  makeReadonlyJsonPreset('mcode', ['.mcode/mcp.json', '.mcode/config.json'], ['.mcp.json']),
  makeReadonlyJsonPreset('zcode', ['.zcode/mcp.json', '.zcode/config.json'], ['.mcp.json']),
  makeReadonlyJsonPreset('mimo', ['.mimo/mcp.json', '.mimo/config.json'], ['.mcp.json']),
  makeReadonlyJsonPreset('iflow', ['.iflow/settings.json'], ['.iflow/settings.json']),
  makeReadonlyJsonPreset('trae', ['.trae/mcp.json', '.trae/config.json'], ['.trae/mcp.json']),
  makeReadonlyJsonPreset('grok', ['.grok/mcp.json', '.grok/config.json']),
  makeReadonlyJsonPreset('devin', ['.devin/mcp.json', '.devin/config.json']),
  makeReadonlyJsonPreset('droid', ['.factory/mcp.json', '.factory/settings.json'], ['.factory/mcp.json']),
  makeReadonlyJsonPreset('junie', ['.junie/mcp.json', '.junie/config.json']),
  makeReadonlyJsonPreset('muse', ['.muse/mcp.json', '.muse/config.json']),
  makeReadonlyJsonPreset('amp', ['.config/amp/settings.json', '.amp/settings.json']),
  {
    engine: 'vibe',
    tier: 'readonly',
    discover: true,
    nativeWrite: false,
    nativeToggle: 'unsupported',
    supportedTransports: ['stdio', 'http'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: {
      scope: 'user',
      resolvePaths: env => [join(homeOf(env), '.vibe', 'config.toml')],
      format: 'codex-toml',
      writable: false,
      toggleSupport: 'unsupported',
      readOnlyReason: READONLY_CANDIDATE_REASON,
    },
  },
  {
    engine: 'hermes',
    tier: 'readonly',
    discover: true,
    nativeWrite: false,
    nativeToggle: 'unsupported',
    supportedTransports: ['stdio', 'http', 'sse'],
    reloadBehavior: 'new_session',
    accountSharing: 'env_profile_shared',
    accountSharingNote: ENV_PROFILE_SHARING_NOTE,
    userSource: {
      scope: 'user',
      resolvePaths: env => [join(homeOf(env), '.hermes', 'config.yaml')],
      format: 'goose-yaml',
      writable: false,
      toggleSupport: 'unsupported',
      readOnlyReason: READONLY_CANDIDATE_REASON,
    },
  },
  makeReadonlyJsonPreset('openclaw', ['.openclaw/openclaw.json']),
];

const ADAPTER_MAP = new Map<EngineId, McpEngineAdapterSpec>(
  BUILTIN_MCP_ADAPTERS.map(spec => [spec.engine, spec]),
);

/** 返回任意已注册引擎的 MCP 能力描述符；未知/自定义引擎诚实返回 unsupported */
export function getMcpAdapterSpec(engine: EngineId): McpEngineAdapterSpec {
  const existing = ADAPTER_MAP.get(engine);
  if (existing) return existing;
  return {
    engine,
    tier: 'unsupported',
    discover: false,
    nativeWrite: false,
    nativeToggle: 'unsupported',
    supportedTransports: [],
    reloadBehavior: 'unknown',
    accountSharing: 'unknown',
    accountSharingNote: '自定义或第三方 Registry 引擎未声明标准原生 MCP 配置文件路径',
    unsupportedReason: '该引擎未内置原生 MCP 配置文件路径，请在对应 CLI 中自行配置',
  };
}

export function listBuiltinMcpAdapterSpecs(): readonly McpEngineAdapterSpec[] {
  return BUILTIN_MCP_ADAPTERS;
}
