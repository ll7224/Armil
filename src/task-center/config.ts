import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';

const ProjectSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, '项目 id 只能包含小写字母、数字和连字符'),
  name: z.string().min(1),
  workspaceDir: z.string().min(1),
  maxConcurrency: z.number().int().min(1).default(1),
});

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
  projects: z.array(ProjectSchema).min(1),
}).superRefine((config, ctx) => {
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
