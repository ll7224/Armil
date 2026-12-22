/**
 * 任务中心配置 (config/task-center.json)
 *
 * 用 Zod 校验并补齐默认值；相对路径一律相对进程工作目录解析。
 * 凭证不写在这里：模型 API Key 只通过 apiKeyEnv 引用 .env 中的环境变量名。
 */
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import { managedGitlabTokenEnv, managedKeyEnv, mergeSetupOverlay, readSetupOverlay } from './setup-overrides.js';
import { COCKPIT_PERMISSION_MODES, normalizePermissionMode, permissionModesForEngine } from './permission.js';
import { SESSION_MODEL_PATTERN } from './session-model.js';
import { resolveDefaultCodexCommand } from './codex-bin.js';
import {
  DEFAULT_AUTO_RETIRE_OUTDATED_CODEX,
  DEFAULT_MAX_IDLE_HOT_PROCESSES,
  DEFAULT_PROCESS_IDLE_TIMEOUT_MS,
  MAX_IDLE_HOT_PROCESSES_LIMIT,
  MAX_PROCESS_IDLE_TIMEOUT_MS,
} from './local-processes.js';
import {
  DEFAULT_STREAM_STALL_TIMEOUT_MS,
  MAX_STREAM_STALL_TIMEOUT_MS,
} from './session-stream-stall.js';

/** 模型厂商标识：决定代理使用哪种协议（Anthropic Messages / OpenAI Responses / Gemini generateContent）转发与计量 */
export const MODEL_PROVIDERS = ['anthropic', 'openai', 'google'] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

/** 各厂商官方 API 的默认上游地址；项目可用 baseUrl 改指向第三方中转 */
export const DEFAULT_PROVIDER_BASE_URLS: Record<ModelProvider, string> = {
  // Anthropic 约定 base URL 不含 /v1，与 Claude Code 的 ANTHROPIC_BASE_URL 一致
  anthropic: 'https://api.anthropic.com',
  // OpenAI 约定 base URL 含 /v1，与 Codex / SDK 的 OPENAI_BASE_URL 一致
  openai: 'https://api.openai.com/v1',
  // Gemini 约定 base URL 不含版本号，路径形如 /v1beta/models/<模型>:generateContent，与 Gemini CLI 的 GOOGLE_GEMINI_BASE_URL 一致
  google: 'https://generativelanguage.googleapis.com',
};

/** 上游鉴权方式：x-api-key 头（Anthropic）、Authorization: Bearer（OpenAI 与多数中转）、x-goog-api-key 头（Gemini） */
export const UPSTREAM_AUTH_MODES = ['x-api-key', 'bearer', 'x-goog-api-key'] as const;
export type UpstreamAuthMode = (typeof UPSTREAM_AUTH_MODES)[number];

/** 各厂商官方约定的鉴权方式；连接或项目上游未指定 auth 时使用 */
export const DEFAULT_PROVIDER_AUTH: Record<ModelProvider, UpstreamAuthMode> = {
  anthropic: 'x-api-key',
  openai: 'bearer',
  google: 'x-goog-api-key',
};

/** 代理自己设置、不允许在 headers 里覆盖的请求头 */
const RESERVED_UPSTREAM_HEADERS = new Set(['authorization', 'x-api-key', 'x-goog-api-key', 'host', 'content-length', 'content-type', 'accept-encoding', 'connection', 'transfer-encoding']);

/** 项目对某个厂商的上游配置；API Key 只通过环境变量名引用，配置文件里不出现明文 */
const ProjectUpstreamSchema = z.object({
  /** 上游地址（官方或中转），缺省使用 DEFAULT_PROVIDER_BASE_URLS */
  baseUrl: z.string().url().optional(),
  /** 保存 API Key 的环境变量名（写在 .env 里），例如 SANDBOX_A_ANTHROPIC_KEY */
  apiKeyEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'apiKeyEnv 应为环境变量名，例如 SANDBOX_A_ANTHROPIC_KEY'),
  /**
   * Key 的携带方式：x-api-key 头、Authorization: Bearer 或 x-goog-api-key 头。
   * 缺省按厂商官方约定（见 DEFAULT_PROVIDER_AUTH）；不少中转只认 bearer。
   */
  auth: z.enum(UPSTREAM_AUTH_MODES).optional(),
  /**
   * 每次转发都附带的固定请求头，例如中转要求的路由标识。
   * 配置文件可能被共享，这里只能放非机密的值；鉴权头由 apiKeyEnv 与 auth 决定，不能在这里覆盖。
   */
  headers: z.record(
    z.string().regex(/^[A-Za-z0-9-]+$/, '请求头名只能包含字母、数字与连字符')
      .refine(name => !RESERVED_UPSTREAM_HEADERS.has(name.toLowerCase()), name => ({ message: `请求头 ${name} 由代理设置，不能在 headers 中配置` })),
    z.string(),
  ).default({}),
});

/** 项目某厂商上游的完整配置（含缺省值） */
export type ProjectUpstream = z.infer<typeof ProjectUpstreamSchema>;

/** 已授权尝试的连接快照，不含 Key；重启接回时仍使用原上游。 */
export interface ModelRoute {
  connectionId: string;
  provider: ModelProvider;
  upstream: ProjectUpstream;
  /** 新目录规则下，本尝试可使用的主模型及小模型；旧路由缺省保持原规则。 */
  allowedModels?: string[];
}

/**
 * 发往上游的鉴权与固定请求头：先放 headers，再按 auth 写入 Key。
 * 模型代理转发与验收自检共用，保证两边行为一致。
 */
export function upstreamAuthHeaders(provider: ModelProvider, upstream: Pick<ProjectUpstream, 'auth' | 'headers'>, apiKey: string): Record<string, string> {
  const auth = upstream.auth ?? DEFAULT_PROVIDER_AUTH[provider];
  const credential = auth === 'bearer' ? { authorization: `Bearer ${apiKey}` } : { [auth]: apiKey };
  return { ...upstream.headers, ...credential };
}

const ProjectSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, '项目 id 只能包含小写字母、数字和连字符'),
  name: z.string().min(1),
  /**
   * 核心主机上已有的本地仓库；Worker 只读取其中已提交的内容。
   * 不填时由核心用 GitHub App 把 repository 克隆到数据目录（见 managedSourcePath），此时必须配置 repository。
   */
  workspaceDir: z.string().min(1).optional(),
  /** 该项目同时执行的阶段数上限 */
  maxConcurrency: z.number().int().min(1).default(1),
  /** 按厂商配置的模型上游；未配置的厂商在该项目下不可调用 */
  models: z.object({
    anthropic: ProjectUpstreamSchema.optional(),
    openai: ProjectUpstreamSchema.optional(),
    google: ProjectUpstreamSchema.optional(),
  }).default({}),
  // 模型调用只统计、不限额（D21）：旧配置里的 budget、subscriptionMetering 在解析时被丢弃，不报错。
  /** Worker 从项目仓库的哪个引用切出工作分支（首次为某工作项建分支时使用） */
  baseRef: z.string().min(1).default('HEAD'),
  /** Worker 的出站网络：只有白名单内的域名能经依赖代理访问，其余一律拒绝并产生越界请求 */
  egress: z.object({
    /** 允许访问的域名；精确匹配，或用 *.example.com 匹配其所有子域名（不含 example.com 本身） */
    allow: z.array(z.string().regex(/^(\*\.)?[a-z0-9.-]+$/i, '域名格式应为 example.com 或 *.example.com'))
      .default(['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org']),
  }).default({}),
  /** 项目在代码平台上的仓库；未配置时交付阶段会停在「待人处理」 */
  repository: z.object({
    /** 代码平台：github（GitHub App）或 gitlab（项目访问令牌，D23） */
    platform: z.enum(['github', 'gitlab']).default('github'),
    /** GitHub 为 owner；GitLab 为命名空间路径（组 / 子组，如 team/backend） */
    owner: z.string().min(1),
    repo: z.string().min(1),
    /** GitLab 实例的主机名，缺省 gitlab.com；只对 gitlab 有效 */
    host: z.string().regex(/^[a-z0-9.-]+(:\d+)?$/i, '主机名格式应为 gitlab.example.com').optional(),
    /** GitLab 接口地址前缀，缺省 https://<host>/api/v4；只对 gitlab 有效 */
    apiBaseUrl: z.string().url().optional(),
    /** 自建 GitLab 使用内部 CA 时的 CA 证书文件（PEM）；只追加信任，不跳过证书校验 */
    caFile: z.string().min(1).optional(),
    /** 保存 GitLab 项目访问令牌的环境变量名（Maintainer，权限范围 api + write_repository）；只对 gitlab 有效 */
    tokenEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'tokenEnv 应为环境变量名').optional(),
    /** 令牌到期日（YYYY-MM-DD）：读不到令牌信息时由管理员填写，用于到期提醒 */
    tokenExpiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '到期日格式应为 YYYY-MM-DD').optional(),
    /** 草稿 PR 的目标分支 */
    baseBranch: z.string().min(1).default('main'),
    /** 合并门禁批准后的合并方式 */
    mergeMethod: z.enum(['merge', 'squash', 'rebase']).default('squash'),
    /** 默认只核对人工合并结果。平台已限制核心身份的合并目标才可设为 false。 */
    manualMerge: z.boolean().default(true),
  }).optional(),
  /**
   * GitHub Issue 收录；需要同时配置 repository。未配置时不同步 Issue，只接受手动发布。
   * 只有「来源获准」（维护者创建，或带可信标签）且评分达到阈值的 Issue 自动生成工作项，其余进入建议区。
   */
  issues: z.object({
    /** 增量同步与评分的周期，默认 5 分钟 */
    pollIntervalMs: z.number().int().min(10_000).default(5 * 60_000),
    /** 自动准入阈值（0–100）；跳过影子模式时使用，管理员在影子模式结束时确认的阈值优先 */
    threshold: z.number().int().min(0).max(100).default(80),
    /**
     * 影子模式：项目首次收录时进入，只评分、不自动准入，直到管理员按校准结果确认阈值（或选择跳过）。
     * 达到天数或候选数（先到为准）后校准报告即可用于确认。
     */
    shadow: z.object({
      /** false 表示直接按 threshold 自动准入 */
      enabled: z.boolean().default(true),
      days: z.number().int().min(1).default(14),
      candidates: z.number().int().min(1).default(30),
    }).default({}),
    /** 可信标签：带其中任一标签的 Issue 视为来源获准（由有标签权限的人显式授权） */
    trustedLabels: z.array(z.string().min(1)).default([]),
    /** 视为维护者的仓库角色（GitHub 的 role_name） */
    maintainerRoles: z.array(z.enum(['admin', 'maintain', 'write', 'triage', 'read'])).default(['admin', 'maintain', 'write']),
    /** 仓库目标说明，评分时作为「值得做」的参照 */
    goal: z.string().max(4_000).optional(),
    /** 每轮最多评分几个候选，避免一次性涌入大量 Issue 时集中消耗模型用量 */
    maxScoresPerRun: z.number().int().min(1).default(20),
  }).optional(),
  /** 交付前对工作项改动的检查规则（路径支持 * 匹配单段、** 匹配任意层级） */
  delivery: z.object({
    /** 允许改动的路径；缺省不限制。配置后，任何不匹配的改动都会触发越界请求 */
    allowedPaths: z.array(z.string().min(1)).optional(),
    /** 受保护路径：改动一律需要人工批准；不填时按代码平台用 CI 配置的路径（见 defaultProtectedPaths） */
    protectedPaths: z.array(z.string().min(1)).optional(),
  }).default({}),
  /**
   * 生产发布流水线；未配置时合并后即结束，不发布。
   * 发布工作流必须只能手动触发（workflow_dispatch），且仓库里不能有推送时自动发布的工作流，否则合并前即停下。
   */
  release: z.object({
    /** 发布工作流文件名（.github/workflows/ 下），例如 release.yml */
    workflow: z.string().regex(/^[\w.-]+\.ya?ml$/, '发布工作流应为 .github/workflows/ 下的文件名，例如 release.yml'),
    /** 发布来源分支。派发使用固定在已批准合并提交上的分支。 */
    ref: z.string().min(1).default('main'),
    /** 目标环境名，绑定在发布审批上 */
    environment: z.string().min(1).default('production'),
    /** 传给工作流的输入；值里的 {{mergedSha}} 会替换为合并提交，便于工作流检出被批准的那个提交 */
    inputs: z.record(z.string(), z.string()).default({}),
    /** 经管理员审阅的自动 CI 工作流（文件名 → Git blob SHA）。 */
    reviewedCi: z.record(z.string().regex(/^[\w.-]+\.ya?ml$/), z.string().regex(/^[0-9a-f]{40}$/)).optional(),
    /** 等待发布运行结束的上限，默认 60 分钟 */
    verifyTimeoutMs: z.number().int().min(10_000).default(60 * 60_000),
    /** 查询发布运行状态的间隔 */
    pollIntervalMs: z.number().int().min(1_000).default(15_000),
  }).optional(),
  /** CI / 预览核对阶段的轮询设置 */
  ci: z.object({
    /** 两次查询 CI 状态的间隔 */
    pollIntervalMs: z.number().int().min(1_000).default(15_000),
    /** 等待 CI 出结论的上限，超时转为待人处理；默认 30 分钟 */
    timeoutMs: z.number().int().min(10_000).default(30 * 60_000),
    /** 推送后这么久仍没有任何 CI 检查，视为仓库没有 CI 并放行；默认 2 分钟 */
    noChecksGraceMs: z.number().int().min(0).default(2 * 60_000),
  }).default({}),
  /** 该项目通知的接收方；缺省使用全局通道配置的接收方 */
  notifications: z.object({
    /** 飞书接收方 id（类型同全局 receiveIdType），例如项目专属群的 chat_id */
    feishuReceiveId: z.string().min(1).optional(),
  }).optional(),
  /** 项目级 Worktree 生命周期钩子（默认不配置，零隐式复制 .env / 依赖） */
  worktree: z.object({
    /** 新建或原路径复水 Worktree 后在工作区根目录执行（默认 120s 超时） */
    setupCommand: z.string().trim().min(1).max(2_000).optional(),
    /** 卸载或删除 Worktree 前在工作区根目录执行（默认 60s 超时） */
    cleanupCommand: z.string().trim().min(1).max(2_000).optional(),
  }).optional(),
  /** 单次执行尝试的时间限制 */
  limits: z.object({
    /** 连续这么久没有任何输出即判定卡死，中止并标记阶段失败；默认 10 分钟 */
    silentTimeoutMs: z.number().int().positive().default(10 * 60_000),
    /** 单次尝试的总时长上限，到点暂停为「待人处理」；默认 60 分钟 */
    maxDurationMs: z.number().int().positive().default(60 * 60_000),
  }).default({}),
});

/** 一组单价：单位为「美元 / 百万 token」 */
const PriceRatesSchema = z.object({
  /** 未命中缓存的输入单价 */
  inputPerMTok: z.number().positive(),
  /** 输出单价 */
  outputPerMTok: z.number().positive(),
  /** 缓存读取单价；缺省按输入单价计（偏保守） */
  cacheReadPerMTok: z.number().nonnegative().optional(),
  /** 缓存写入单价：Anthropic 为 5 分钟写入，OpenAI 为 30 分钟写入；未区分 TTL 的写入也按此计。缺省按输入单价计 */
  cacheWritePerMTok: z.number().nonnegative().optional(),
  /** 长时缓存写入单价：Anthropic 为 1 小时写入，OpenAI 为 12 小时写入；缺省沿用 cacheWritePerMTok 的计价规则 */
  cacheWrite1hPerMTok: z.number().nonnegative().optional(),
});
export type PriceRates = z.infer<typeof PriceRatesSchema>;

/** 官方价格表条目：单位为「美元 / 百万 token」，按厂商官方单价填写，不按中转价换算 */
const PriceSchema = PriceRatesSchema.extend({
  provider: z.enum(MODEL_PROVIDERS),
  /** 与请求体 model 字段完全一致的模型名 */
  model: z.string().min(1),
  /**
   * 长上下文档位（#93）：一次请求的输入 token 合计（含缓存读取与写入）超过 thresholdTokens 时，整次请求改用这组单价。
   * 例如 Claude Haiku 5.5 超过 100,000、OpenAI gpt-6.1 系列超过 272,000。缺省表示不分档。
   */
  longContext: PriceRatesSchema.extend({ thresholdTokens: z.number().int().positive() }).strict().optional(),
});
export type ModelPrice = z.infer<typeof PriceSchema>;

/** 已不再使用的连接字段（D21）：费用只按官方价格表折算，不区分计费方式。旧配置仍可读取，解析时丢弃 */
const RETIRED_CONNECTION_FIELDS = ['pricing', 'billing'] as const;

/** Agent 可复用的连接；费用一律按全局官方价格表折算。 */
export const ModelConnectionSchema = z.preprocess(value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const copy = { ...(value as Record<string, unknown>) };
  for (const field of RETIRED_CONNECTION_FIELDS) delete copy[field];
  return copy;
}, ProjectUpstreamSchema.extend({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, '连接 id 只能包含小写字母、数字和连字符'),
  name: z.string().trim().min(1).max(200).optional(),
  enabled: z.boolean().default(true),
  provider: z.enum(MODEL_PROVIDERS),
  baseUrl: z.string().url().refine(value => {
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
    } catch { return false; }
  }, '连接地址须为不含凭证、查询参数或片段的 HTTP(S) URL').optional(),
  /** 管理员选中的模型目录，仅用于推荐，不是运行时白名单。 */
  models: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
  enabledModels: z.array(z.string().trim().min(1).max(200)).max(500).transform(models => [...new Set(models)]).optional(),
}).strict());
export type ModelConnection = z.infer<typeof ModelConnectionSchema>;

/**
 * Agent 执行引擎：
 * - claude-code / codex / gemini-cli：在 Worker 中启动对应 CLI，只能搭配各自厂商的原生模型
 * - direct：不启动 CLI，由核心直接调用模型 API（分类、评分等不改代码的 Agent），可选任意厂商
 * - core：核心内置的确定性步骤（如交付检查与推送），不调用模型，只供内置 Agent 使用，不能写在配置里
 */
export const AGENT_ENGINES = ['claude-code', 'codex', 'gemini-cli', 'agy', 'direct', 'core'] as const;
export type BuiltinFactoryAgentEngine = (typeof AGENT_ENGINES)[number];
/** 运行时 Agent 引擎：包含工厂固定枚举与驾驶舱开放式 EngineId（如 dsh / omp / opencode / custom:*） */
export type AgentEngine = BuiltinFactoryAgentEngine | (string & {});

/** 工厂模式 CLI 引擎与其唯一允许的模型厂商 */
export const NATIVE_ENGINE_PROVIDER: Record<string, ModelProvider> = {
  'claude-code': 'anthropic',
  codex: 'openai',
  'gemini-cli': 'google',
  agy: 'google',
};

/** 支持固定小模型的引擎：CLI 会在后台用小模型做摘要、纠错等，固定后不会请求供应商未启用的内置默认模型 */
export const SMALL_MODEL_ENGINES = new Set<AgentEngine>(['claude-code', 'gemini-cli']);

/** direct 引擎（核心直连）目前可用的厂商：核心只集成了 Anthropic 与 OpenAI 的官方 SDK */
export const DIRECT_PROVIDERS = new Set<ModelProvider>(['anthropic', 'openai']);

function defaultAgyCommand(): string[] {
  const magpie = ['/Applications/magpie.app/Contents/MacOS/magpie', 'agy', 'run', 'acp'];
  return existsSync(magpie[0]) ? magpie : ['agy', 'acp'];
}

function defaultCodexCommand(): string[] {
  return resolveDefaultCodexCommand();
}

/** 只能由 direct 引擎执行的能力：这些阶段不需要、也不允许启动能改代码的 CLI */
export const DIRECT_ONLY_CAPABILITIES = new Set(['classify', 'score', 'coordinate']);

/** 由核心内置执行的能力：配置里的 Agent 不能声明这些能力 */
export const CORE_CAPABILITIES = new Set(['deliver', 'ci', 'merge', 'release']);

/** 可配置的 Agent 定义；每次执行都是独立实例，不共享其他任务的 CLI 会话 */
const AgentSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'Agent id 只能包含小写字母、数字和连字符'),
  /** 角色名称，例如「程序员」「产品经理」，用于展示与提示词 */
  role: z.string().min(1),
  /** 能执行的阶段能力，对应模板阶段的 capability，例如 develop、test、classify */
  capabilities: z.array(z.string().min(1)).min(1),
  engine: z.enum(AGENT_ENGINES),
  /** 本机驾驶舱的引擎权限默认模式；可按工作项覆盖。工厂沿用执行器自己的策略。 */
  permissionMode: z.enum(COCKPIT_PERMISSION_MODES).default('auto'),
  provider: z.enum(MODEL_PROVIDERS),
  /** 引用独立连接；缺省保持原有项目 × 厂商上游规则 */
  connectionId: z.string().min(1).optional(),
  /** 模型名；在官方价格表中时可折算费用，不在时费用记为未知 */
  model: z.string().min(1),
  /** 本机驾驶舱可选模型目录（可选）；未配置时由本机 CLI 探测与内置列表提供 */
  models: z.array(z.string().trim().regex(SESSION_MODEL_PATTERN, '模型名须为 1-160 个非空白控制字符')).max(100).optional(),
  /**
   * CLI 做后台小事（Claude Code 生成标题、摘要；Gemini CLI 循环检测、编辑纠错等）用的小模型；缺省与 model 相同。
   * 只对 claude-code 与 gemini-cli 引擎有意义：固定后 CLI 不会请求供应商未启用的内置默认模型。
   */
  smallModel: z.string().min(1).optional(),
  /** 追加到阶段提示词前的角色说明 */
  prompt: z.string().optional(),
  /** 该 Agent 需要的 Skills 名称（交给 CLI 加载，direct 引擎忽略） */
  skills: z.array(z.string().min(1)).default([]),
  /** 可参与的项目 id；缺省时独立连接可用于所有项目，旧配置仅用于配置了该厂商上游的项目 */
  projects: z.array(z.string().min(1)).optional(),
  /** 该 Agent 同时执行的阶段数上限（跨项目合计） */
  maxConcurrency: z.number().int().min(1).default(1),
});
export type AgentConfig = Omit<z.infer<typeof AgentSchema>, 'engine'> & { engine: AgentEngine };

/** 是否为本机回环地址；非回环监听必须配置 TLS */
export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * 核心对浏览器的访问地址（不含末尾斜杠）：优先用 listen.publicUrl，否则按监听配置推出；
 * 监听全部网卡（0.0.0.0 / ::）时用本机回环地址。
 */
/** 守护进程连 Worker 入口用的地址：publicUrl，或按监听配置推出 */
export function workerEntryUrl(entry: NonNullable<TaskCenterConfig['workerEntry']>): string {
  if (entry.publicUrl) return entry.publicUrl.replace(/\/+$/, '');
  const host = entry.host === '0.0.0.0' || entry.host === '::' ? '127.0.0.1' : entry.host;
  return `${entry.tls ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${entry.port}`;
}

export function corePublicUrl(listen: Pick<TaskCenterConfig['listen'], 'host' | 'port' | 'tls' | 'publicUrl'>): string {
  if (listen.publicUrl) return listen.publicUrl.replace(/\/+$/, '');
  const host = listen.host === '0.0.0.0' || listen.host === '::' ? '127.0.0.1' : listen.host;
  return `${listen.tls ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${listen.port}`;
}

const TaskCenterConfigSchema = z.object({
  /** 管理 API 监听地址；默认只监听本机，远端访问需配置 tls 或走 Tailscale / 反向代理 */
  listen: z.object({
    host: z.string().default('127.0.0.1'),
    port: z.number().int().min(1).max(65_535).default(7420),
    /** PEM 证书与私钥路径 */
    tls: z.object({ certPath: z.string().min(1), keyPath: z.string().min(1) }).optional(),
    /**
     * 允许跨域访问管理 API 的来源：桌面端页面的来源与核心地址不同，浏览器要求 CORS。
     * 默认只放行 Tauri 应用自身（macOS 为 tauri://localhost，其他平台为 http://tauri.localhost）与本地开发服务器。
     */
    corsOrigins: z.array(z.string().min(1)).default(['tauri://localhost', 'http://tauri.localhost', 'http://localhost:1420']),
    /**
     * 从管理员的浏览器访问核心时用的地址，用于通知里的「在偃师中打开」跳转页；缺省按 host / port / tls 推出。
     * 经反向代理或 Tailscale 访问时填对外地址，例如 https://core.example.ts.net。
     */
    publicUrl: z.string().url().optional(),
  }).default({}),
  /**
   * 清理与保留策略（天数均可调整）。清理操作按业务键记录，重启后重放不会重复执行或出错。
   */
  retention: z.object({
    /** 任务被停止或拒绝后，关闭草稿 PR，远端分支保留这么多天后删除 */
    branchDays: z.number().min(0).default(7),
    /** 任务结束后 worktree 保留天数；删除前把提交与 diff 摘要存入数据库 */
    worktreeDays: z.number().min(0).default(3),
    /** worktree 总大小超过此值（GB）时，从最早结束的任务开始提前清理；缺省不按磁盘清理 */
    worktreeDiskLimitGb: z.number().positive().optional(),
    /** 执行日志：阶段结束后压缩，保留这么多天 */
    logDays: z.number().min(0).default(30),
    /** 数据库每日快照保留份数 */
    snapshotKeep: z.number().int().min(1).default(7),
    /** 清理检查的周期 */
    sweepIntervalMs: z.number().int().min(60_000).default(60 * 60_000),
  }).default({}),
  /**
   * 通信通道（只出站）：在进入「需要我决定」、执行失败、执行用量异常、发布完成时推送通知，附桌面深链接 agent-os://task/<id>。
   * 未配置或凭证缺失时不发送任何通知，核心照常运行。
   */
  channels: z.object({
    feishu: z.object({
      /** 保存飞书自建应用 App ID / App Secret 的环境变量名（与旧飞书进程的 Bot 凭证分开） */
      appIdEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).default('TASK_CENTER_FEISHU_APP_ID'),
      appSecretEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).default('TASK_CENTER_FEISHU_APP_SECRET'),
      /** 开放平台地址；Lark 国际版为 https://open.larksuite.com */
      baseUrl: z.string().url().default('https://open.feishu.cn'),
      /** 接收方类型与 id：默认发到一个群（chat_id） */
      receiveIdType: z.enum(['chat_id', 'open_id', 'user_id', 'union_id', 'email']).default('chat_id'),
      receiveId: z.string().min(1),
      /** 推送哪些事件，缺省全部 */
      events: z.array(z.enum(['decision', 'failed', 'budget', 'released'])).default(['decision', 'failed', 'budget', 'released']),
      /**
       * 飞书入站操作（D22）：只有名单内的人、在通知群里的操作才执行。
       * open_id 按应用区分，必须是本应用下的 open_id；换应用要重新获取。
       */
      inbound: z.object({
        /**
         * 是否用长连接接收卡片回调与群消息。缺省关闭：通知应用若与旧飞书进程共用，开启会和旧进程抢事件。
         * 开启但名单为空时，所有操作都被拒绝，日志里记下发送者的 open_id，便于取得自己的 open_id 填入名单。
         */
        enabled: z.boolean().default(false),
        operators: z.array(z.object({
          openId: z.string().regex(/^ou_[A-Za-z0-9]+$/, 'openId 应为飞书 open_id（ou_ 开头）'),
          /** 显示名，记入事件的操作者：feishu:<显示名> */
          name: z.string().trim().min(1).max(50),
        })).default([]),
        /** 卡片按钮的有效天数，按核心记录的发送时间计算 */
        cardTtlDays: z.number().positive().max(30).default(7),
      }).default({}),
    }).optional(),
  }).default({}),
  /** 保留最近多少条看板事件，超出的每小时清理一次 */
  eventRetention: z.number().int().min(100).default(10_000),
  /** 数据库与备份所在目录 */
  dataDir: z.string().default('data/task-center'),
  /** 保留旧 docker 配置供备份、迁移等运维入口读取；核心只允许显式 local 或 mock 启动。 */
  executor: z.enum(['mock', 'docker', 'local']).default('mock'),
  /** 驾驶舱：可信本机仓库，CLI 使用用户自己的登录与配置，不经过模型代理。 */
  local: z.object({
    /** 驾驶舱的默认项目（全部本机项目都会纳入）；省略时取第一个本机项目，填写时须是有 workspaceDir 的项目 */
    projectId: z.string().min(1).optional(),
    worktreeDir: z.string().min(1).default(join(homedir(), '.agent-os', 'worktrees')),
    claudeCommand: z.array(z.string().min(1)).min(1).default(['claude']),
    codexCommand: z.array(z.string().min(1)).min(1).default(defaultCodexCommand),
    /** agy ACP 的本机启动命令；有 Magpie 时可以显式配置为其包装命令。 */
    agyCommand: z.array(z.string().min(1)).min(1).default(defaultAgyCommand),
    /** agy ACP 空闲休眠超时覆盖（毫秒）：未指定时统一沿用 local.idleTimeoutMs；显式指定时可单独覆盖。 */
    agyIdleTimeoutMs: z.number().int().min(0).max(MAX_PROCESS_IDLE_TIMEOUT_MS).optional(),
    /**
     * 三引擎统一空闲休眠超时（毫秒）：默认 30 分钟；空闲到时优雅停掉常驻 CLI 进程，
     * 下次发消息按原生会话 id（--resume / thread/resume / session/load）无感唤醒。设为 0 关闭定时休眠。
     * 运行中、待审批、用过后台 Bash 的 Claude 会话与还有后台命令在跑的 Codex 会话严格不休眠。
     */
    idleTimeoutMs: z.number().int().min(0).max(MAX_PROCESS_IDLE_TIMEOUT_MS).default(DEFAULT_PROCESS_IDLE_TIMEOUT_MS),
    /** 全局空闲热进程保留上限（三引擎合并计数，超出时按 LRU 优雅休眠最久未活跃的空闲会话）；默认 3，0 表示不限。 */
    maxIdleHotProcesses: z.number().int().min(0).max(MAX_IDLE_HOT_PROCESSES_LIMIT).default(DEFAULT_MAX_IDLE_HOT_PROCESSES),
    /** 检测到本机 Codex 二进制版本升级后，自动回收旧版常驻 app-server 进程（空闲立即休眠，运行中本轮结束后回收）；默认开启。 */
    autoRetireOutdatedCodex: z.boolean().default(DEFAULT_AUTO_RETIRE_OUTDATED_CODEX),
    /** 运行中上游响应流静默断连判定超时（毫秒，仅在无本机工具执行、无待审批时计时）；默认 6 分钟，0 表示关闭。 */
    streamStallTimeoutMs: z.number().int().min(0).max(MAX_STREAM_STALL_TIMEOUT_MS).default(DEFAULT_STREAM_STALL_TIMEOUT_MS),
    /**
     * 交接摘要方式 B（NX-05，预留）：本会话交接与带摘要新开会话时先用轻量模型提炼对话，超时或失败回退方式 A（规则提纯）。
     * 默认关闭；目前核心还没有接入具体的摘要实现，打开也按方式 A。
     */
    handoffSummary: z.object({
      enabled: z.boolean().default(false),
      timeoutMs: z.number().int().min(1_000).max(120_000).default(20_000),
    }).default({ enabled: false, timeoutMs: 20_000 }),
    /** 是否为 agy ACP 启用独立运行时 HOME + 文件令牌隔离，避免常驻 worker 反写系统钥匙串。默认开启。 */
    agyCredentialIsolation: z.boolean().default(true),
    /** 后台按全局上限自动快照卸载最旧空闲托管 Worktree；默认开启。 */
    worktreeAutoCleanup: z.boolean().default(true),
    /** 全局保留最近活跃托管 Worktree 上限；0 表示关闭上限淘汰。 */
    worktreeMaxRetained: z.number().int().min(0).max(200).default(15),
  }).default({}),
  /** docker 执行器的 Worker 设置 */
  worker: z.object({
    /** Worker 镜像，用 pnpm center:worker-image 构建 */
    image: z.string().min(1).default('agent-os-worker:latest'),
    /** Worker 容器只接入的内部网络（--internal，没有通往外网的路由） */
    internalNetwork: z.string().min(1).default('agent-os-internal'),
    /** 网关容器名：同时接入内部网络与默认网络，只把模型代理与依赖代理两个端口转发到宿主机 */
    gatewayName: z.string().min(1).default('agent-os-gateway'),
    /**
     * 运行中输入（PC-07 / #148 第一片）：Claude Code Worker 改用双向的 stream-json 输入，由镜像里的 agent-os-relay 启动，
     * 人可以在执行中补充消息（并入当前一轮）。默认关闭；打开前须重建 Worker 镜像（含 agent-os-relay）。
     * 只对本机 Docker 执行的 Claude Code 生效；远端机器与其他引擎照旧。
     */
    liveInput: z.boolean().default(false),
    /** Claude Code 以 dontAsk 模式运行时允许的工具；不在列表里的工具一律拒绝，不使用跳过权限的参数 */
    claudeAllowedTools: z.array(z.string().min(1)).default(['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash']),
    /** Codex 的沙箱模式；不使用 --dangerously-bypass-approvals-and-sandbox */
    codexSandbox: z.enum(['read-only', 'workspace-write']).default('workspace-write'),
    /** 容器资源上限，原样传给 docker run 的 --memory / --cpus */
    memory: z.string().default('4g'),
    cpus: z.string().default('2'),
  }).default({}),
  /** 调度轮询间隔（毫秒） */
  pollIntervalMs: z.number().int().min(50).default(1_000),
  /** 认领租约时长（毫秒），每 1/3 周期续租一次 */
  leaseMs: z.number().int().min(1_000).default(90_000),
  /** 全局同时执行的阶段数上限 */
  concurrency: z.object({
    global: z.number().int().min(1).default(2),
    /**
     * 与同机的旧飞书进程共享 CLI 并发额度（#114）：本机 Worker 与飞书进程的 CLI 合计不超过 limit。
     * 飞书进程用环境变量 AGENT_OS_SHARED_CLI_LIMIT（与 AGENT_OS_SHARED_CLI_DIR）配置同一个值；未配置时两边各自管理。
     * 只计本机执行的 CLI 阶段，交付、CI 等核心步骤、direct 引擎与派给远端机器的阶段不占额度。
     */
    sharedCli: z.object({
      limit: z.number().int().min(1).max(64),
      /** 共享目录，缺省 ~/.agent-os/cli-slots；两个进程必须相同 */
      dir: z.string().min(1).optional(),
    }).optional(),
  }).default({}),
  /** 单个阶段最多被认领的次数，超过后中断不再自动重试 */
  maxStageAttempts: z.number().int().min(1).default(3),
  /** 测试 / CI 失败后自动退回研发的上限（按工作项累计）；超过后转人工 */
  maxRepairRounds: z.number().int().min(0).default(2),
  /** 模型代理监听地址：只给 Worker / CLI 使用，与管理 API 分端口，Worker 拿不到管理令牌也就碰不到管理接口 */
  modelProxy: z.object({
    host: z.string().default('127.0.0.1'),
    port: z.number().int().min(1).max(65_535).default(7421),
  }).default({}),
  /** 代码平台（GitHub App）设置；App 的 ID 与私钥只从环境变量读取 */
  github: z.object({
    apiBaseUrl: z.string().url().default('https://api.github.com'),
    /** git 推送使用的地址前缀，仓库地址为 <gitBaseUrl>/<owner>/<repo>.git */
    gitBaseUrl: z.string().min(1).default('https://github.com'),
    /** 保存 App ID 的环境变量名 */
    appIdEnv: z.string().default('GITHUB_APP_ID'),
    /** 保存 App 私钥文件路径（PEM）的环境变量名 */
    privateKeyPathEnv: z.string().default('GITHUB_APP_PRIVATE_KEY_PATH'),
  }).default({}),
  /** 依赖代理监听地址（HTTP 正向代理，支持 HTTPS CONNECT）；Worker 经网关访问它 */
  egressProxy: z.object({
    host: z.string().default('127.0.0.1'),
    port: z.number().int().min(1).max(65_535).default(7422),
  }).default({}),
  /**
   * Worker 入口（D24）：远端机器的守护进程只连这个端口（领取指派、心跳、代码 bundle、代理隧道）。
   * 未配置时不接受远端机器；监听非本机地址时必须配置 tls。publicUrl 是守护进程连核心用的地址，偃师据此显示加入命令。
   */
  workerEntry: z.object({
    host: z.string().default('127.0.0.1'),
    port: z.number().int().min(1).max(65_535).default(7443),
    tls: z.object({ certPath: z.string().min(1), keyPath: z.string().min(1) }).optional(),
    publicUrl: z.string().url().optional(),
  }).optional(),
  /** 官方价格表：只用于把用量折算成费用，不限制调用；表中没有的模型费用记为未知（D21） */
  pricing: z.array(PriceSchema).default([]),
  /**
   * 执行异常提醒（D21）：单次执行尝试按官方价折算的费用超过 attemptCostUsd，或含有无法折算费用的调用且 token 总量超过
   * attemptTokens 时，发一次通知并记在时间线上；只提醒，不中止执行。旧配置里的 budget、reservation 解析时丢弃。
   */
  alerts: z.object({
    attemptCostUsd: z.number().positive().default(5),
    attemptTokens: z.number().int().positive().default(5_000_000),
  }).default({}),
  projects: z.array(ProjectSchema).default([]),
  /** Agent 共享的模型连接；没有配置时旧项目级上游保持有效 */
  connections: z.array(ModelConnectionSchema).default([]),
  /** Agent 池；没有任何 Agent 时，所有阶段都会停在「没有合适 Agent」的待处理状态 */
  agents: z.array(AgentSchema).default([]),
}).superRefine((config, ctx) => {
  const projectsById = new Map(config.projects.map(project => [project.id, project]));
  if (config.executor === 'local') {
    // 驾驶舱自动纳入全部本机项目并允许 0 项目启动（LP-01）；自动克隆的项目静默不纳入，local.projectId 只是可选的初始默认项目
    const defaultId = config.local.projectId;
    const preferred = defaultId ? projectsById.get(defaultId) : undefined;
    if (defaultId && !preferred) ctx.addIssue({ code: 'custom', path: ['local', 'projectId'], message: `local.projectId 引用了不存在的项目 ${defaultId}` });
    else if (preferred && !isLocalCockpitProject(preferred)) ctx.addIssue({ code: 'custom', path: ['local', 'projectId'], message: `local.projectId 指向的项目 ${defaultId} 没有本机仓库（由核心自动克隆），不能作为驾驶舱默认项目` });
  }
  const connections = new Map<string, ModelConnection>();
  for (const [index, connection] of config.connections.entries()) {
    if (connections.has(connection.id)) ctx.addIssue({ code: 'custom', path: ['connections', index, 'id'], message: `连接 id 重复: ${connection.id}` });
    connections.set(connection.id, connection);
  }
  const agentIds = new Set<string>();
  for (const [index, agent] of config.agents.entries()) {
    const at = (field: string) => ['agents', index, field];
    if (agentIds.has(agent.id)) ctx.addIssue({ code: 'custom', path: at('id'), message: `Agent id 重复: ${agent.id}` });
    agentIds.add(agent.id);

    const connection = agent.connectionId ? connections.get(agent.connectionId) : undefined;
    if (agent.connectionId && !connection) {
      ctx.addIssue({ code: 'custom', path: at('connectionId'), message: `Agent ${agent.id} 引用了不存在的连接 ${agent.connectionId}` });
    } else if (connection && connection.provider !== agent.provider) {
      ctx.addIssue({ code: 'custom', path: at('connectionId'), message: `连接 ${connection.id} 的厂商 ${connection.provider} 与 Agent ${agent.id} 的 ${agent.provider} 不一致` });
    }

    if (agent.engine === 'core') {
      ctx.addIssue({ code: 'custom', path: at('engine'), message: `Agent ${agent.id} 不能使用 core 引擎：它只供核心内置步骤使用` });
      continue;
    }
    if (agent.engine === 'agy' && config.executor !== 'local') {
      ctx.addIssue({ code: 'custom', path: at('engine'), message: `Agent ${agent.id} 的 agy 引擎目前只支持 executor: local` });
    }
    const supportedModes = permissionModesForEngine(agent.engine);
    if (!supportedModes.includes(agent.permissionMode as (typeof supportedModes)[number]) && !['on-request', 'untrusted'].includes(agent.permissionMode)) {
      ctx.addIssue({ code: 'custom', path: at('permissionMode'), message: `Agent ${agent.id} 的权限模式 ${agent.permissionMode} 不适用于 ${agent.engine} 引擎（驾驶舱仅支持 default / auto / bypassPermissions）` });
    }
    for (const capability of agent.capabilities) {
      if (CORE_CAPABILITIES.has(capability)) {
        ctx.addIssue({ code: 'custom', path: at('capabilities'), message: `能力 ${capability} 由核心内置执行，Agent ${agent.id} 不能声明` });
      }
    }
    if (agent.capabilities.includes('coordinate') && (!agent.connectionId || agent.capabilities.length !== 1)) {
      ctx.addIssue({ code: 'custom', path: at('capabilities'), message: '协调 Agent 必须使用显式连接，并独立承担 coordinate 能力' });
    }
    // 原生组合校验：CLI 引擎只能搭配自己厂商的模型，不做跨厂商协议转换
    if (agent.engine !== 'direct' && NATIVE_ENGINE_PROVIDER[agent.engine] !== agent.provider) {
      ctx.addIssue({
        code: 'custom',
        path: at('provider'),
        message: `Agent ${agent.id} 的引擎 ${agent.engine} 只能搭配 ${NATIVE_ENGINE_PROVIDER[agent.engine]} 模型，不能使用 ${agent.provider}`,
      });
    }
    for (const capability of agent.capabilities) {
      if (DIRECT_ONLY_CAPABILITIES.has(capability) && agent.engine !== 'direct') {
        ctx.addIssue({ code: 'custom', path: at('engine'), message: `Agent ${agent.id} 的能力 ${capability} 只能由 direct 引擎执行（不启动 CLI）` });
      }
    }
    if (agent.engine === 'direct' && !DIRECT_PROVIDERS.has(agent.provider)) {
      ctx.addIssue({ code: 'custom', path: at('provider'), message: `Agent ${agent.id} 的 direct 引擎暂不支持 ${agent.provider}，只能使用 ${[...DIRECT_PROVIDERS].join(' / ')}` });
    }
    if (agent.smallModel !== undefined && !SMALL_MODEL_ENGINES.has(agent.engine)) {
      ctx.addIssue({ code: 'custom', path: at('smallModel'), message: `Agent ${agent.id} 的 smallModel 只对 claude-code 与 gemini-cli 引擎有效` });
    }
    // 显式列出的项目必须存在，且配置了该 Agent 所需厂商的上游
    for (const projectId of agent.projects ?? []) {
      const project = projectsById.get(projectId);
      if (!project) {
        ctx.addIssue({ code: 'custom', path: at('projects'), message: `Agent ${agent.id} 引用了不存在的项目 ${projectId}` });
      } else if (!agent.connectionId && !project.models[agent.provider] && !(config.executor === 'local' && agent.engine !== 'direct')) {
        ctx.addIssue({ code: 'custom', path: at('projects'), message: `项目 ${projectId} 未配置 ${agent.provider} 上游，Agent ${agent.id} 无法参与` });
      }
    }
  }
  const priced = new Set<string>();
  for (const [index, price] of config.pricing.entries()) {
    const key = `${price.provider}/${price.model}`;
    if (priced.has(key)) ctx.addIssue({ code: 'custom', path: ['pricing', index], message: `价格表重复: ${key}` });
    priced.add(key);
  }
  if (!isLoopbackHost(config.listen.host) && !config.listen.tls) {
    ctx.addIssue({
      code: 'custom',
      path: ['listen', 'host'],
      message: `监听 ${config.listen.host} 不是本机地址，必须配置 listen.tls；或保持 127.0.0.1，用 Tailscale serve / 反向代理提供 TLS`,
    });
  }
  if (config.workerEntry && !isLoopbackHost(config.workerEntry.host) && !config.workerEntry.tls) {
    ctx.addIssue({
      code: 'custom',
      path: ['workerEntry', 'host'],
      message: `Worker 入口监听 ${config.workerEntry.host} 不是本机地址，必须配置 workerEntry.tls`,
    });
  }
  const seen = new Set<string>();
  const intakeRepos = new Set<string>();
  for (const [index, project] of config.projects.entries()) {
    if (seen.has(project.id)) {
      ctx.addIssue({ code: 'custom', path: ['projects', index, 'id'], message: `项目 id 重复: ${project.id}` });
    }
    seen.add(project.id);
    if (!project.workspaceDir && !project.repository) {
      ctx.addIssue({ code: 'custom', path: ['projects', index, 'workspaceDir'], message: `项目 ${project.id} 需要配置 workspaceDir（本机仓库路径），或配置 repository 由核心自动克隆` });
    }
    const repository = project.repository;
    if (repository && repository.platform === 'github' && (repository.host || repository.apiBaseUrl || repository.caFile || repository.tokenEnv || repository.tokenExpiresAt)) {
      ctx.addIssue({ code: 'custom', path: ['projects', index, 'repository'], message: `项目 ${project.id} 是 GitHub 仓库，host / apiBaseUrl / caFile / tokenEnv / tokenExpiresAt 只对 GitLab 有效` });
    }
    if (repository && project.issues) {
      const key = `${repository.owner}/${repository.repo}`.toLowerCase();
      if (intakeRepos.has(key)) ctx.addIssue({ code: 'custom', path: ['projects', index, 'issues'], message: `仓库 ${key} 只能由一个项目收录 Issue` });
      intakeRepos.add(key);
    }
    if (repository?.platform === 'gitlab') {
      if (repository.apiBaseUrl && !secureGitlabEndpoint(repository.apiBaseUrl)) ctx.addIssue({ code: 'custom', path: ['projects',index,'repository','apiBaseUrl'], message: 'GitLab 接口地址需要 HTTPS' });
      if (!repository.tokenEnv) ctx.addIssue({ code: 'custom', path: ['projects', index, 'repository', 'tokenEnv'], message: `项目 ${project.id} 是 GitLab 仓库，需要配置项目访问令牌（tokenEnv）` });
      if (project.issues) ctx.addIssue({ code: 'custom', path: ['projects', index, 'issues'], message: `项目 ${project.id}：GitLab Issue 收录尚未支持（见 #102）` });
      if (project.release) ctx.addIssue({ code: 'custom', path: ['projects', index, 'release'], message: `项目 ${project.id}：GitLab 发布门禁尚未支持（见 #101）` });
      // GitLab 的合并方式是项目设置，合并请求只能选是否压缩（#100）
      if (project.repository?.mergeMethod === 'rebase') ctx.addIssue({ code: 'custom', path: ['projects', index, 'repository', 'mergeMethod'], message: `项目 ${project.id}：GitLab 不支持按请求选择 rebase 合并，请用 merge 或 squash，并在 GitLab 项目设置里选择合并方式` });
    }
    if (project.issues && !project.repository) {
      ctx.addIssue({ code: 'custom', path: ['projects', index, 'issues'], message: `项目 ${project.id} 配置了 Issue 收录，但没有配置 repository` });
    }
  }
});

/**
 * 解析后的项目配置：workspaceDir 总是绝对路径。
 * managedSource 为 true 表示项目没有本地仓库，workspaceDir 指向核心自动克隆的裸仓库。
 * origin 区分项目来源：config（静态配置文件）或 cockpit（驾驶舱运行中热添加，LP-01）。
 */
export type ProjectConfig = Omit<z.infer<typeof ProjectSchema>, 'workspaceDir'> & {
  workspaceDir: string;
  managedSource?: boolean;
  origin?: 'cockpit' | 'config';
  customName?: boolean;
};
/** 校验并补齐默认值后的完整配置 */
export type TaskCenterConfig = Omit<z.infer<typeof TaskCenterConfigSchema>, 'projects'> & { projects: ProjectConfig[]; explicitCliCommands?: Partial<Record<'claude-code' | 'codex' | 'agy', string[]>> };

/**
 * 交付检查的缺省受保护路径（D4：改动 CI 配置一律需要人工批准）：
 * GitHub 为工作流与 Actions 目录，GitLab 为 .gitlab-ci.yml 与 .gitlab 目录（D23）；项目可用 delivery.protectedPaths 覆盖。
 */
export function defaultProtectedPaths(platform: 'github' | 'gitlab' | undefined): string[] {
  return platform === 'gitlab' ? ['.gitlab-ci.yml', '.gitlab/**'] : ['.github/workflows/**', '.github/actions/**'];
}

/** 自建 GitLab 的 CA 证书文件按配置文件所在目录解析为绝对路径 */
function resolveRepository<T extends { caFile?: string } | undefined>(repository: T, baseDir: string): T {
  return repository?.caFile ? { ...repository, caFile: resolve(baseDir, repository.caFile) } : repository;
}

/** 自动克隆的项目仓库位置：数据目录下的裸仓库，由核心用 GitHub App 凭证同步 */
export function managedSourcePath(dataDir: string, projectId: string): string {
  return join(dataDir, 'sources', `${projectId}.git`);
}

/**
 * 能进驾驶舱的本机项目：配了本机仓库（workspaceDir），不是核心自动克隆的。
 * 解析前（workspaceDir 可省略）与解析后（managedSource 标记）的项目都适用。
 */
export function isLocalCockpitProject(project: { workspaceDir?: string; managedSource?: boolean }): boolean {
  return !project.managedSource && Boolean(project.workspaceDir);
}

/**
 * 驾驶舱的本机项目与默认项目：默认项目置顶，其余按 config.projects 的配置顺序。
 * 默认项目取 local.projectId，省略时取第一个本机项目；0 项目时返回空列表与 undefined（LP-01）。
 */
export function resolveCockpitProjects(config: Pick<TaskCenterConfig, 'local' | 'projects'>): { defaultProjectId: string | undefined; projects: ProjectConfig[] } {
  const local = config.projects.filter(isLocalCockpitProject);
  const preferred = config.local.projectId ? local.find(project => project.id === config.local.projectId) : undefined;
  const defaultProject = preferred ?? local[0];
  if (!defaultProject) return { defaultProjectId: undefined, projects: [] };
  return { defaultProjectId: defaultProject.id, projects: [defaultProject, ...local.filter(project => project !== defaultProject)] };
}

/**
 * 校验配置并把相对路径解析为绝对路径。
 * @param baseDir 相对路径的基准目录
 * @throws 配置不合法时抛出汇总了全部问题的错误
 */
export function parseTaskCenterConfig(input: unknown, baseDir: string): TaskCenterConfig {
  const parsed = TaskCenterConfigSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('；');
    throw new Error(`任务中心配置无效：${issues}`);
  }
  const config = parsed.data;
  const dataDir = resolve(baseDir, config.dataDir);
  return {
    ...config,
    explicitCliCommands: Object.fromEntries(Object.entries({ 'claude-code': 'claudeCommand', codex: 'codexCommand', agy: 'agyCommand' } as const)
      .filter(([, key]) => (input as { local?: Record<string,unknown> }).local?.[key] !== undefined)
      .map(([engine, key]) => [engine, config.local[key]])),
    agents: config.agents.map(agent => ({ ...agent, permissionMode: normalizePermissionMode(agent.engine, agent.permissionMode) })),
    dataDir,
    local: { ...config.local, worktreeDir: resolve(baseDir, config.local.worktreeDir) },
    listen: config.listen.tls
      ? { ...config.listen, tls: { certPath: resolve(baseDir, config.listen.tls.certPath), keyPath: resolve(baseDir, config.listen.tls.keyPath) } }
      : config.listen,
    ...(config.workerEntry ? { workerEntry: config.workerEntry.tls
      ? { ...config.workerEntry, tls: { certPath: resolve(baseDir, config.workerEntry.tls.certPath), keyPath: resolve(baseDir, config.workerEntry.tls.keyPath) } }
      : config.workerEntry } : {}),
    projects: config.projects.map(project => ({ ...project, repository: resolveRepository(project.repository, baseDir) })).map(project => project.workspaceDir
      ? { ...project, workspaceDir: resolve(baseDir, project.workspaceDir) }
      : { ...project, workspaceDir: managedSourcePath(dataDir, project.id), managedSource: true }),
  };
}

const SIDECAR_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/** 内置 Sidecar 模式允许宿主经 ARMIL_LISTEN_PORT 在本机回环地址上规避端口占用，并强制归一至 IPv4 127.0.0.1（P0-02） */
export function applySidecarListenPortOverride(
  config: TaskCenterConfig,
  env: NodeJS.ProcessEnv = process.env,
): TaskCenterConfig {
  if (env.ARMIL_MANAGED_BY?.trim().toLowerCase() !== 'sidecar') return config;
  const normalizedHost = config.listen.host.trim().toLowerCase();
  if (!SIDECAR_LOOPBACK_HOSTS.has(normalizedHost)) return config;
  const raw = env.ARMIL_LISTEN_PORT?.trim();
  let port = config.listen.port;
  if (raw) {
    if (!/^\d{1,5}$/.test(raw)) {
      throw new Error(`ARMIL_LISTEN_PORT 无效：${raw}（须为 1–65535 整数）`);
    }
    port = Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`ARMIL_LISTEN_PORT 超出范围：${raw}（须为 1–65535）`);
    }
  }
  if (config.listen.host === '127.0.0.1' && config.listen.port === port) return config;
  return { ...config, listen: { ...config.listen, host: '127.0.0.1', port } };
}

/** 读取并解析配置文件；文件不存在时提示从示例复制 */
export async function loadTaskCenterConfig(path: string): Promise<TaskCenterConfig> {
  let raw: string;
  try {
    raw = await readFile(resolve(path), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Error(`找不到任务中心配置 ${path}，请先复制 config/task-center.local.example.json 并按需修改`);
  }
  const base = JSON.parse(raw) as Record<string, unknown>;
  const initial = parseTaskCenterConfig(base, process.cwd());
  const overlay = readSetupOverlay(initial.dataDir);
  const config = parseTaskCenterConfig(mergeSetupOverlay(base, overlay), process.cwd());
  return applySidecarListenPortOverride(config);
}

/** 桌面托管的 GitLab 项目令牌只交给代码平台适配器使用，不注入进程环境或传给子进程（D23）。 */
export function codeHostEnvironment(config: TaskCenterConfig, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result = { ...env };
  const { secrets } = readSetupOverlay(config.dataDir);
  for (const project of config.projects) {
    const managed = managedGitlabTokenEnv(project.id);
    if (project.repository?.tokenEnv === managed && secrets[managed] !== undefined) result[managed] = secrets[managed];
  }
  return result;
}

/** 托管密钥仅供模型路由使用，不注入进程环境或传给子进程。 */
export function modelEnvironment(config: TaskCenterConfig, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result = { ...env };
  const { secrets } = readSetupOverlay(config.dataDir);
  for (const connection of config.connections) {
    const managed = managedKeyEnv(connection.id);
    if (connection.apiKeyEnv === managed && secrets[managed] !== undefined) result[managed] = secrets[managed];
  }
  return result;
}

export function secureGitlabEndpoint(value: string): boolean {
  const url = URL.parse(value);
  return Boolean(url && url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash);
}
