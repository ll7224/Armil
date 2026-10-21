import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';

/** 模型厂商标识：决定代理使用哪种协议（Anthropic Messages / OpenAI Responses）转发与计量 */
export const MODEL_PROVIDERS = ['anthropic', 'openai'] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

/** 各厂商官方 API 的默认上游地址；项目可用 baseUrl 改指向第三方中转 */
export const DEFAULT_PROVIDER_BASE_URLS: Record<ModelProvider, string> = {
  // Anthropic 约定 base URL 不含 /v1，与 Claude Code 的 ANTHROPIC_BASE_URL 一致
  anthropic: 'https://api.anthropic.com',
  // OpenAI 约定 base URL 含 /v1，与 Codex / SDK 的 OPENAI_BASE_URL 一致
  openai: 'https://api.openai.com/v1',
};

/** 项目对某个厂商的上游配置；API Key 只通过环境变量名引用，配置文件里不出现明文 */
const ProjectUpstreamSchema = z.object({
  /** 上游地址（官方或中转），缺省使用 DEFAULT_PROVIDER_BASE_URLS */
  baseUrl: z.string().url().optional(),
  /** 保存 API Key 的环境变量名（写在 .env 里），例如 SANDBOX_A_ANTHROPIC_KEY */
  apiKeyEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'apiKeyEnv 应为环境变量名，例如 SANDBOX_A_ANTHROPIC_KEY'),
});

const ProjectSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, '项目 id 只能包含小写字母、数字和连字符'),
  name: z.string().min(1),
  workspaceDir: z.string().min(1),
  maxConcurrency: z.number().int().min(1).default(1),
  /** 按厂商配置的模型上游；未配置的厂商在该项目下不可调用 */
  models: z.object({
    anthropic: ProjectUpstreamSchema.optional(),
    openai: ProjectUpstreamSchema.optional(),
  }).default({}),
  /** 项目累计模型费用上限（美元）；未配置时该项目不允许任何模型调用，避免「不限额」自动执行 */
  budget: z.object({ limitUsd: z.number().positive() }).optional(),
});

/** 价格表条目：单位为「美元 / 百万 token」，按中转或官方的实际单价填写 */
const PriceSchema = z.object({
  provider: z.enum(MODEL_PROVIDERS),
  /** 与请求体 model 字段完全一致的模型名 */
  model: z.string().min(1),
  /** 未命中缓存的输入单价 */
  inputPerMTok: z.number().positive(),
  /** 输出单价 */
  outputPerMTok: z.number().positive(),
  /** 缓存读取单价；缺省按输入单价计（偏保守） */
  cacheReadPerMTok: z.number().nonnegative().optional(),
  /** 缓存写入单价；缺省按输入单价计（Anthropic 实际为 1.25 倍，建议显式填写） */
  cacheWritePerMTok: z.number().nonnegative().optional(),
});
export type ModelPrice = z.infer<typeof PriceSchema>;

export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
}

const TaskCenterConfigSchema = z.object({
  listen: z.object({
    host: z.string().default('127.0.0.1'),
    port: z.number().int().min(1).max(65_535).default(7420),
    tls: z.object({ certPath: z.string().min(1), keyPath: z.string().min(1) }).optional(),
  }).default({}),
  eventRetention: z.number().int().min(100).default(10_000),
  dataDir: z.string().default('data/task-center'),
  executor: z.enum(['mock']).default('mock'),
  pollIntervalMs: z.number().int().min(50).default(1_000),
  leaseMs: z.number().int().min(1_000).default(90_000),
  concurrency: z.object({ global: z.number().int().min(1).default(2) }).default({}),
  maxStageAttempts: z.number().int().min(1).default(3),
  /** 模型代理监听地址：只给 Worker / CLI 使用，与管理 API 分端口，Worker 拿不到管理令牌也就碰不到管理接口 */
  modelProxy: z.object({
    host: z.string().default('127.0.0.1'),
    port: z.number().int().min(1).max(65_535).default(7421),
  }).default({}),
  /** 全局价格表；不在表中的模型一律拒绝调用 */
  pricing: z.array(PriceSchema).default([]),
  /** 全局累计费用上限（美元），跨项目共享；缺省不设全局上限，仅受各项目上限约束 */
  budget: z.object({ globalLimitUsd: z.number().positive().optional() }).default({}),
  /** 请求未声明最大输出 token 时，预留额度按这个输出量估算 */
  reservation: z.object({ defaultMaxOutputTokens: z.number().int().positive().default(32_000) }).default({}),
  projects: z.array(ProjectSchema).min(1),
}).superRefine((config, ctx) => {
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
  const seen = new Set<string>();
  for (const [index, project] of config.projects.entries()) {
    if (seen.has(project.id)) {
      ctx.addIssue({ code: 'custom', path: ['projects', index, 'id'], message: `项目 id 重复: ${project.id}` });
    }
    seen.add(project.id);
  }
});

export type TaskCenterConfig = z.infer<typeof TaskCenterConfigSchema>;
export type ProjectConfig = z.infer<typeof ProjectSchema>;

export function parseTaskCenterConfig(input: unknown, baseDir: string): TaskCenterConfig {
  const parsed = TaskCenterConfigSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('；');
    throw new Error(`任务中心配置无效：${issues}`);
  }
  const config = parsed.data;
  return {
    ...config,
    dataDir: resolve(baseDir, config.dataDir),
    listen: config.listen.tls
      ? { ...config.listen, tls: { certPath: resolve(baseDir, config.listen.tls.certPath), keyPath: resolve(baseDir, config.listen.tls.keyPath) } }
      : config.listen,
    projects: config.projects.map(project => ({ ...project, workspaceDir: resolve(baseDir, project.workspaceDir) })),
  };
}

export async function loadTaskCenterConfig(path: string): Promise<TaskCenterConfig> {
  let raw: string;
  try {
    raw = await readFile(resolve(path), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Error(`找不到任务中心配置 ${path}，请先复制 config/task-center.example.json 并按需修改`);
  }
  return parseTaskCenterConfig(JSON.parse(raw), process.cwd());
}
