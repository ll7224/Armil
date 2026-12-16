/**
 * 开放式多 Agent 引擎领域契约（MA-01）。
 *
 * 彻底取代历史写死三家枚举（claude-code / codex / agy），以声明式 AgentLaunchSpec + EngineCapabilities
 * 作为 Core、桌面端与 iOS 伴侣端（/api/v1/*）的唯一事实来源。
 */
import type { UnifiedCockpitPermissionMode } from '../permission.js';

/** 开放式引擎 ID 格式校验（支持内置 slug 与 custom:<slug> / registry:<slug>） */
export const ENGINE_ID_PATTERN = /^[a-z0-9][a-z0-9:_-]{0,63}$/;

export type EngineId = string;

export type EngineProtocol = 'claude-stream' | 'codex-rpc' | 'acp' | 'pi-rpc';
export type EngineSource = 'native' | 'builtin-preset' | 'acp-registry' | 'custom';
export type EngineCategory = 'native' | 'cn' | 'global' | 'oss' | 'custom';
export type SafetyTier = 'L1-sandbox' | 'L2-host-gate' | 'L3-snapshot';
export type AccountPoolCapability = 'full-isolated' | 'env-profiles' | 'host-only';
export type CollaborationParentChannel = 'mcp' | 'cli' | 'host-tool' | 'both' | 'none';
export type MidTurnInputCapability = 'native-steer' | 'interrupt-redirect' | 'queue-only';

export interface EngineCapabilities {
  streaming: boolean;
  interrupt: boolean;
  midTurnInput: MidTurnInputCapability;
  nativeResume: 'native' | 'none';
  images: 'native' | 'path-fallback';
  modelSwitch: 'live' | 'next-turn' | 'startup-only' | 'none';
  allowCustomModel: boolean;
  effort: boolean;
  serviceTier: boolean;
  permissionModes: readonly UnifiedCockpitPermissionMode[];
  hostApproval: 'native' | 'acp-host' | 'pi-host' | 'none';
  accountPool: AccountPoolCapability;
  goalMode: 'native' | 'marker-loop' | 'none';
  terminalHandoff: 'native-resume' | 'open-cwd' | 'none';
  collaboration: {
    asParent: CollaborationParentChannel;
    asChild: boolean;
    safetyTier: SafetyTier;
  };
}

export interface EngineModelPreferences {
  defaultModel?: string;
  customModels?: string[];
  hiddenModels?: string[];
  modelOrder?: string[];
}

export type AgentVersionSource =
  | { kind: 'npm'; package: string }
  | { kind: 'brew-formula'; name: string }
  | { kind: 'brew-cask'; name: string }
  | { kind: 'pypi'; package: string }
  | { kind: 'unsupported' };

export interface AgentInstallHint {
  command: string;
  docsUrl: string;
  note: string;
  /** 官方暂未提供独立一键 CLI 包（仅官网应用或源码构建）时标 true，避免 UI 展示必失败的下载按钮 */
  manualOnly?: boolean;
  /** 可选显式升级命令覆盖；缺省时由包管理器与本机安装来源自动推导 */
  upgradeCommand?: string;
  /** 可选显式远端版本查询源覆盖；缺省时从 command 自动推导 */
  versionSource?: AgentVersionSource;
}

export interface AgentAuthHint {
  command?: string;
  note: string;
}

export interface AgentDetectSpec {
  /** PATH 与常见目录下探测的二进制名，按优先级排列 */
  binaries: readonly string[];
  /** 额外固定探测路径（如 macOS App Bundle） */
  extraPaths?: readonly string[];
  /** 读取版本号的参数，缺省 ['--version'] */
  versionArgs?: readonly string[];
  /** Tier 1 / Tier 2 轻量只读宿主登录态探测线索（绝不读明文密钥） */
  hostAuthHints?: {
    envVars?: readonly string[];
    relayEnvVars?: readonly string[];
    /** 相对于用户 HOME 的配置文件路径 */
    configPaths?: readonly string[];
  };
}

export interface AgentLaunchQuirks {
  acpProtocolVersion?: 'auto' | 'v1' | 'v2';
  permissionModeMap?: Partial<Record<UnifiedCockpitPermissionMode, string>>;
  mcpInjection?: 'acp-session-new' | 'cli-arg' | 'pi-host-tool' | 'none';
  terminalResumeArgs?: readonly string[];
}

export interface AgentLaunchSpec {
  id: EngineId;
  source: EngineSource;
  protocol: EngineProtocol;
  /** 合成默认 AgentConfig 时使用的 agentId（老三家保持 local-claude / local-codex / local-agy 兼容） */
  defaultAgentId: string;
  /** 默认展示顺序（越小越靠前） */
  defaultSortOrder: number;
  meta: {
    displayName: string;
    shortName: string;
    vendor: string;
    category: EngineCategory;
    iconKey: string;
    docsUrl: string;
    installHint: AgentInstallHint;
    authHint?: AgentAuthHint;
  };
  detect: AgentDetectSpec;
  launch: {
    defaultArgs: readonly string[];
    envTemplate?: Readonly<Record<string, string>>;
  };
  quirks?: AgentLaunchQuirks;
  capabilities: EngineCapabilities;
}

/** 持久化在 local_engines.spec_json 中的自定义 / Registry 引擎扩展字段（不含明文密钥） */
export interface StoredEngineSpec {
  shortName?: string;
  vendor?: string;
  category?: EngineCategory;
  iconKey?: string;
  docsUrl?: string;
  installHint?: AgentInstallHint;
  authHint?: AgentAuthHint;
  defaultArgs?: string[];
  envTemplate?: Record<string, string>;
  quirks?: AgentLaunchQuirks;
  capabilities?: Partial<EngineCapabilities>;
  registryVersion?: string;
  registrySource?: string;
}

/** 自定义引擎保存前现场握手探针结果 */
export interface DriverHandshakeResult {
  ok: boolean;
  protocol: EngineProtocol;
  protocolVersion?: string;
  agentName?: string;
  agentVersion?: string;
  binaryPath?: string;
  models?: Array<{ value: string; label?: string }>;
  modelCount?: number;
  supportsHostApproval?: boolean;
  supportsMcp?: boolean;
  supportsImages?: boolean;
  latencyMs: number;
  message: string;
}

export function isValidEngineId(value: string): value is EngineId {
  return typeof value === 'string' && ENGINE_ID_PATTERN.test(value);
}

/** 通用标准 ACP Agent 默认能力集（可按 Preset 逐字段覆盖） */
export function defaultAcpCapabilities(
  overrides: Partial<Omit<EngineCapabilities, 'collaboration'>> & {
    collaboration?: Partial<EngineCapabilities['collaboration']>;
  } = {},
): EngineCapabilities {
  const { collaboration, ...rest } = overrides;
  const interrupt = rest.interrupt ?? true;
  return {
    streaming: true,
    interrupt,
    midTurnInput: rest.midTurnInput ?? (interrupt ? 'interrupt-redirect' : 'queue-only'),
    nativeResume: 'native',
    images: 'path-fallback',
    modelSwitch: 'live',
    allowCustomModel: true,
    effort: false,
    serviceTier: false,
    permissionModes: ['default', 'auto', 'bypassPermissions'],
    hostApproval: 'acp-host',
    accountPool: 'env-profiles',
    goalMode: 'none',
    terminalHandoff: 'open-cwd',
    ...rest,
    collaboration: {
      asParent: 'mcp',
      asChild: true,
      safetyTier: 'L2-host-gate',
      ...collaboration,
    },
  };
}

/** 原生 Pi / OMP JSONL RPC 默认能力集（上游内置工具不强制发宿主确认，诚实声明 L3 快照兜底与仅 auto 档位） */
export function defaultPiRpcCapabilities(
  overrides: Partial<Omit<EngineCapabilities, 'collaboration'>> & {
    collaboration?: Partial<EngineCapabilities['collaboration']>;
  } = {},
): EngineCapabilities {
  const { collaboration, ...rest } = overrides;
  return {
    streaming: true,
    interrupt: true,
    midTurnInput: 'native-steer',
    nativeResume: 'native',
    images: 'native',
    modelSwitch: 'live',
    allowCustomModel: true,
    effort: true,
    serviceTier: false,
    permissionModes: ['auto'],
    hostApproval: 'none',
    accountPool: 'env-profiles',
    goalMode: 'none',
    terminalHandoff: 'open-cwd',
    ...rest,
    collaboration: {
      asParent: 'host-tool',
      asChild: true,
      safetyTier: 'L3-snapshot',
      ...collaboration,
    },
  };
}
