/** 桌面接入：配置保存为核心主机的受限覆盖文件，变更在核心重启后生效。 */
import { secureGitlabEndpoint } from './config.js';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod/v4';
import type { TaskStore } from './store.js';
import type { CodeHost, RepoRef } from './code-host.js';
import { DEFAULT_PROVIDER_BASE_URLS, MODEL_PROVIDERS, UPSTREAM_AUTH_MODES, ModelConnectionSchema, managedSourcePath, parseTaskCenterConfig, type ModelConnection, type ModelProvider, type TaskCenterConfig } from './config.js';
import { managedGitlabTokenEnv, managedKeyEnv, mergeSetupOverlay, readSetupOverlay, setupRevision, writeSetupOverlay, type SetupOverlay } from './setup-overrides.js';
import { GitLabCodeHost } from './gitlab-host.js';
import { COCKPIT_PERMISSION_MODES } from './permission.js';
import { parseScrubbedRemoteLabel } from './local-worktrees.js';
import type { ProjectRegistry } from './project-registry.js';

/** 只读探测本地仓库的脱敏远端展示名（用于工厂「设置 → 项目」副标题，不参与鉴权与推送） */
function detectLocalRemoteLabel(workspaceDir: string | undefined): string | undefined {
  if (!workspaceDir || !existsSync(workspaceDir)) return undefined;
  const runGit = (...args: string[]): string | undefined => {
    try {
      return execFileSync('git', ['-C', workspaceDir, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2_000,
      }).trim() || undefined;
    } catch {
      return undefined;
    }
  };
  if (runGit('rev-parse', '--is-inside-work-tree') !== 'true') return undefined;
  const raw = runGit('remote', 'get-url', 'origin')
    ?? (() => {
      const first = (runGit('remote') ?? '').split('\n').map(s => s.trim()).find(Boolean);
      return first ? runGit('remote', 'get-url', first) : undefined;
    })();
  return raw ? parseScrubbedRemoteLabel(raw) : undefined;
}

const id = z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(64);
const name = z.string().trim().min(1).max(200);
const operation = { mode: z.enum(['create', 'edit']), expectedId: id.optional() };
/** D21 起不再使用的字段：旧版桌面端仍可能发送，接受后在保存前丢弃（见 withoutRetired） */
const retired = z.unknown().optional().describe('已不再使用（D21），会被忽略');
export const SetupConnectionSchema = z.object({ id: id.optional(), name: name.optional(), provider: z.enum(MODEL_PROVIDERS),
  baseUrl: z.string().url().nullable().optional(), auth: z.enum(UPSTREAM_AUTH_MODES).nullable().optional(),
  apiKeyEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).optional(), headers: z.record(z.string(), z.string()).optional(),
  pricing: retired, models: z.array(name).max(500).optional(), enabled: z.boolean().optional(),
  enabledModels: z.array(name).max(500).optional(), billing: retired }).strict();
export const SetupKeySchema = z.string().min(1).max(8192).regex(/^[^\r\n]+$/);
export const ConnectionDraftSchema = z.object({ ...operation, revision: z.string().min(1), connection: SetupConnectionSchema,
  apiKey: SetupKeySchema.optional(), idempotencyKey: z.string().uuid().optional(), confirmImpact: z.boolean().optional() }).strict();
export type ConnectionDraft = z.infer<typeof ConnectionDraftSchema>;
export const SetupChangeSchema = z.discriminatedUnion('kind', [
  ConnectionDraftSchema.extend({ kind: z.literal('connection') }),
  z.object({ ...operation, revision: z.string().min(1), kind: z.literal('agent'), agent: z.object({ id, role: name, capabilities: z.array(name).min(1),
    engine: z.enum(['direct', 'claude-code', 'codex', 'gemini-cli', 'agy']), provider: z.enum(MODEL_PROVIDERS), model: name,
    smallModel: name.nullable().optional(), connectionId: id.nullable().optional(), permissionMode: z.enum(COCKPIT_PERMISSION_MODES).optional(), projects: z.array(id).nullable().optional(), maxConcurrency: z.number().int().min(1).max(100).optional() }).strict(), catalogSelection: z.boolean().optional() }).strict(),
  z.object({ ...operation, revision: z.string().min(1), kind: z.literal('project'), project: z.object({ id, name,
    /** 核心主机上的本地仓库路径；留空表示由核心按 repositoryUrl 自动克隆 */
    workspaceDir: z.string().trim().max(1024).optional(),
    limitUsd: retired, repositoryUrl: z.string().trim().max(512), baseBranch: name, issuesEnabled: z.boolean().optional(),
    /** GitLab 项目访问令牌（D23）：直接填写时保存为托管密钥，不回显；与 gitlabTokenEnv 二选一，都不填则沿用已配置的令牌 */
    gitlabToken: SetupKeySchema.optional(),
    /** 核心主机上保存 GitLab 令牌的环境变量名 */
    gitlabTokenEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).optional(),
    /** 自建 GitLab 的接口地址前缀与 CA 证书文件；null 表示清除 */
    gitlabApiBaseUrl: z.string().url().nullable().optional(),
    gitlabCaFile: z.string().trim().min(1).max(1024).nullable().optional(),
    /** 令牌到期日（YYYY-MM-DD），读不到令牌信息时填写；null 表示清除 */
    gitlabTokenExpiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    /** Worktree 创建或复水后执行的初始化命令；null 或留空表示清除 */
    worktreeSetupCommand: z.string().trim().max(2_000).nullable().optional(),
    /** Worktree 卸载或删除前执行的清理命令；null 或留空表示清除 */
    worktreeCleanupCommand: z.string().trim().max(2_000).nullable().optional(),
    subscriptionMetering: retired }).strict(), confirmImpact: retired }).strict(),
]).meta({ id: 'SetupChange' });
export type SetupChange = z.infer<typeof SetupChangeSchema>;

/** 去掉旧版桌面端仍会发送的退役字段（单价、计费方式、预算、订阅开关），不写入覆盖配置 */
function withoutRetired<T extends SetupChange | ConnectionDraft>(change: T): T {
  if ('kind' in change && change.kind === 'project') {
    const { limitUsd: _limit, subscriptionMetering: _subscription, ...project } = change.project;
    const { confirmImpact: _confirm, ...rest } = change;
    return { ...rest, project } as T;
  }
  const { pricing: _pricing, billing: _billing, ...connection } = (change as ConnectionDraft).connection;
  return { ...change, connection } as T;
}

export class SetupError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/** 模型凭证的去向：厂商 + 上游地址（缺省为官方地址，忽略末尾斜杠） */
const modelDestination = (provider: ModelProvider, baseUrl: string | null | undefined) =>
  `model:${provider}:${(baseUrl ?? DEFAULT_PROVIDER_BASE_URLS[provider]).replace(/\/+$/, '')}`;
/** GitLab 令牌的去向：规范化后的接口地址 */
const gitlabDestination = (repository: { host?: string; apiBaseUrl?: string }) =>
  `gitlab:${new URL(repository.apiBaseUrl ?? `https://${repository.host ?? 'gitlab.com'}/api/v4`).href}`;
/** GitHub App 与飞书应用的凭证不交给任何桌面填写的地址 */
const NO_DESTINATION = 'reserved';

/**
 * 核心已在使用的凭证环境变量名及各自的去向。`skip` 是正在编辑的连接或项目，它自己的引用不计入，
 * 管理员可以把这条连接或这个项目独有的凭证改发到新地址。
 */
function credentialUses(config: TaskCenterConfig, skip: { connectionId?: string; projectId?: string }): Map<string, Set<string>> {
  const uses = new Map<string, Set<string>>();
  const add = (env: string | undefined, destination: string) => {
    if (!env) return;
    if (!uses.has(env)) uses.set(env, new Set());
    uses.get(env)!.add(destination);
  };
  for (const connection of config.connections) {
    if (connection.id !== skip.connectionId) add(connection.apiKeyEnv, modelDestination(connection.provider, connection.baseUrl));
  }
  for (const project of config.projects) {
    for (const provider of MODEL_PROVIDERS) add(project.models[provider]?.apiKeyEnv, modelDestination(provider, project.models[provider]?.baseUrl));
    if (project.id !== skip.projectId && project.repository?.platform === 'gitlab') add(project.repository.tokenEnv, gitlabDestination(project.repository));
  }
  add(config.github.appIdEnv, NO_DESTINATION);
  add(config.github.privateKeyPathEnv, NO_DESTINATION);
  const feishu = config.channels.feishu;
  for (const env of [feishu?.appIdEnv ?? 'TASK_CENTER_FEISHU_APP_ID', feishu?.appSecretEnv ?? 'TASK_CENTER_FEISHU_APP_SECRET']) add(env, NO_DESTINATION);
  return uses;
}

/**
 * 桌面引用的环境变量只能发往它在配置里已有的去向：别处在用、去向不同的凭证，
 * 以及 GitHub App、飞书应用的凭证，都不能借给这里填写的地址。
 */
function assertCredentialDestination(config: TaskCenterConfig, env: string, destination: string, skip: { connectionId?: string; projectId?: string }): void {
  const destinations = credentialUses(config, skip).get(env);
  if (destinations && (!destinations.has(destination) || destinations.has(NO_DESTINATION))) {
    throw new SetupError(400, `环境变量 ${env} 已是核心其他用途的凭证，不能发往这个地址；请直接填写 Key 或令牌，或在核心主机上为它单独设置一个环境变量`);
  }
}

/** 仓库条目：GitHub 去掉 GitLab 专用字段；GitLab 合入令牌与实例字段，值为 null / undefined 的字段（被清除的）直接去掉 */
function githubOrGitlab(repository: Record<string, unknown>, gitlab: Record<string, unknown> | undefined): Record<string, unknown> {
  if (gitlab) return Object.fromEntries(Object.entries({ ...repository, ...gitlab }).filter(([, value]) => value !== null && value !== undefined));
  const { platform: _platform, host: _host, apiBaseUrl: _api, caFile: _ca, tokenEnv: _token, tokenExpiresAt: _expires, ...github } = repository;
  return github;
}

/**
 * 仓库地址 → 仓库标识：github.com 为 GitHub；其他主机按 GitLab 处理（D23：主机名决定实例），路径可以带子组。
 * 只接受不含凭证、查询参数与片段的 HTTPS 地址。
 */
export function parseRepository(value: string): RepoRef {
  let url: URL;
  try { url = new URL(value); } catch { throw new SetupError(400, '请填写完整的仓库地址，例如 https://github.com/owner/repo 或 https://gitlab.com/group/project'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new SetupError(400, '只支持不含凭证、查询参数或片段的 HTTPS 仓库地址');
  }
  const segments = url.pathname.replace(/\/+$/, '').replace(/\.git$/, '').split('/').slice(1);
  const valid = (segment: string) => /^[A-Za-z0-9_.-]+$/.test(segment) && !['.', '..'].includes(segment);
  if (url.hostname === 'github.com' && !url.port) {
    if (segments.length !== 2 || !segments.every(valid)) throw new SetupError(400, 'GitHub 仓库地址应为 https://github.com/owner/repo');
    return { owner: segments[0], repo: segments[1] };
  }
  if (segments.length < 2 || !segments.every(valid) || segments.includes('-')) throw new SetupError(400, 'GitLab 项目地址应为 https://<主机名>/<组>/<项目>，可以带子组');
  return { platform: 'gitlab', host: url.host.toLowerCase(), owner: segments.slice(0, -1).join('/'), repo: segments.at(-1)! };
}

/** 任务和收录状态都绑定仓库身份，不能随项目编辑转移。 */
export function projectHasHistory(store: Pick<TaskStore, 'listWorkItems' | 'listCandidates' | 'intakeCursor' | 'getIntakeState'> & Partial<Pick<TaskStore,'listProjectDiscussion'>>, projectId: string): boolean {
  return (store.listProjectDiscussion?.(projectId).length ?? 0) > 0 || store.listWorkItems(projectId).length > 0 || store.listCandidates({ projectId }).length > 0
    || Boolean(store.intakeCursor(projectId) || store.getIntakeState(projectId));
}

export class SetupService {
  private readonly initialRevision: string;
  constructor(
    private readonly configPath: string,
    private readonly active: TaskCenterConfig,
    private readonly codeHost: CodeHost | string,
    private readonly env: NodeJS.ProcessEnv = process.env,
    startupRevision?: string,
    private readonly hasProjectHistory: (projectId: string) => boolean = () => true,
    private readonly projectRegistry?: ProjectRegistry,
  ) {
    this.initialRevision = startupRevision ?? this.current().revision;
  }

  private current(): { base: Record<string, unknown>; overlay: SetupOverlay; config: TaskCenterConfig; revision: string } {
    const base = JSON.parse(readFileSync(resolve(this.configPath), 'utf8')) as Record<string, unknown>;
    const initial = parseTaskCenterConfig(base, process.cwd());
    if (initial.dataDir !== this.active.dataDir) throw new SetupError(409, '核心数据目录已在文件中修改，请重启核心后再编辑接入配置');
    const overlay = readSetupOverlay(initial.dataDir);
    let config: TaskCenterConfig;
    try { config = parseTaskCenterConfig(mergeSetupOverlay(base, overlay), process.cwd()); }
    catch { throw new SetupError(409, '当前配置文件或桌面覆盖配置已无效，请先在核心主机修复后重试'); }
    return { base, overlay, config, revision: setupRevision(this.configPath, overlay) };
  }

  view() {
    const { config, overlay, revision } = this.current();
    const configProjectIds = new Set(config.projects.map(project => project.id));
    const runtimeProjects = this.projectRegistry?.activeCockpitProjects() ?? [];
    const activeProjectIds = this.projectRegistry
      ? this.projectRegistry.allProjects().map(project => project.id)
      : this.active.projects.map(project => project.id);
    const configProjectViews = config.projects.map(project => {
      const detectedRemote = !project.managedSource && project.workspaceDir ? detectLocalRemoteLabel(project.workspaceDir) : undefined;
      return {
        id: project.id,
        name: project.name,
        workspaceDir: project.managedSource ? '' : project.workspaceDir,
        repository: project.repository ?? null,
        issuesEnabled: Boolean(project.issues),
        origin: 'config' as const,
        ...(detectedRemote ? { detectedRemote } : {}),
        ...(project.worktree && (project.worktree.setupCommand || project.worktree.cleanupCommand) ? {
          worktree: {
            ...(project.worktree.setupCommand ? { setupCommand: project.worktree.setupCommand } : {}),
            ...(project.worktree.cleanupCommand ? { cleanupCommand: project.worktree.cleanupCommand } : {}),
          },
        } : {}),
        // GitLab 令牌只报告是否已配置、来自桌面托管还是环境变量，不回显值
        ...(project.repository?.platform === 'gitlab' && project.repository.tokenEnv ? {
          gitlabTokenConfigured: Boolean(overlay.secrets[project.repository.tokenEnv] || this.env[project.repository.tokenEnv]),
          gitlabTokenSource: overlay.secrets[project.repository.tokenEnv] ? 'managed' as const : 'environment' as const,
        } : {}),
      };
    });
    const cockpitOnlyViews = runtimeProjects
      .filter(project => project.origin === 'cockpit' && !configProjectIds.has(project.id))
      .map(project => {
        const detectedRemote = detectLocalRemoteLabel(project.workspaceDir);
        return {
          id: project.id,
          name: project.name,
          workspaceDir: project.workspaceDir,
          repository: null,
          issuesEnabled: false,
          origin: 'cockpit' as const,
          ...(detectedRemote ? { detectedRemote } : {}),
          ...(project.worktree && (project.worktree.setupCommand || project.worktree.cleanupCommand) ? {
            worktree: {
              ...(project.worktree.setupCommand ? { setupCommand: project.worktree.setupCommand } : {}),
              ...(project.worktree.cleanupCommand ? { cleanupCommand: project.worktree.cleanupCommand } : {}),
            },
          } : {}),
        };
      });
    return {
      revision, restartRequired: revision !== this.initialRevision, activeProjectIds,
      connections: config.connections.map(connection => ({ ...connection,
        keyConfigured: Boolean(overlay.secrets[connection.apiKeyEnv] || this.env[connection.apiKeyEnv]),
        keySource: overlay.secrets[connection.apiKeyEnv] ? 'managed' : 'environment',
      })),
      agents: config.agents,
      // 自动克隆的项目不回显内部路径，表单里留空即表示继续自动克隆；热添加的驾驶舱本地项目同步展示并标为 origin: 'cockpit'
      projects: [...configProjectViews, ...cockpitOnlyViews],
      pricing: config.pricing,
    };
  }

  /** 网络响应丢失后按创建请求标识查询结果；不返回密钥或原始请求。 */
  creationStatus(key: string): ReturnType<SetupService['view']> & { createdConnectionId?: string } {
    const { overlay } = this.current();
    const created = overlay.connectionCreations?.[key];
    return { ...this.view(), ...(created ? { createdConnectionId: created.id } : {}) };
  }

  /** 草稿只在本次管理请求中使用；不保存 Key、不改变运行中 Agent 配置。 */
  resolveConnectionDraft(draft: ConnectionDraft): { connection: ModelConnection; apiKey: string } {
    const input = withoutRetired(draft);
    const { config, overlay, revision } = this.current();
    if (revision !== input.revision) throw new SetupError(409, '配置已变化，请刷新后重新检测');
    const old = config.connections.find(item => item.id === input.connection.id);
    if (input.mode === 'edit' && (!old || input.expectedId !== old.id)) throw new SetupError(409, '编辑对象已变化，请刷新后重试');
    if (input.mode === 'create' && (old || input.expectedId)) throw new SetupError(409, '该连接 ID 已存在，请更换 ID 或编辑已有连接');
    const apiKeyEnv = input.connection.apiKeyEnv ?? old?.apiKeyEnv ?? 'SETUP_PROBE_KEY';
    const candidate = { ...(input.mode === 'edit' ? old : {}), ...input.connection, id: input.connection.id ?? 'draft', apiKeyEnv };
    if (candidate.baseUrl === null) delete candidate.baseUrl;
    if (candidate.auth === null) delete candidate.auth;
    const parsed = ModelConnectionSchema.safeParse(candidate);
    if (!parsed.success) {
      const fields = new Set(parsed.error.issues.map(issue => issue.path[0]));
      const messages = [fields.has('baseUrl') ? '连接地址须为不含凭证、查询参数或片段的 HTTP(S) 地址' : '',
        fields.has('headers') ? '请求头名称或值无效，且不能包含凭证类请求头' : '',
        fields.has('models') || fields.has('enabledModels') ? '模型目录格式无效，请检查模型 ID 和数量' : ''].filter(Boolean);
      throw new SetupError(400, messages.join('；') || '连接配置格式无效，请检查输入');
    }
    if (!input.apiKey && !input.connection.apiKeyEnv && old && (old.provider !== parsed.data.provider || (old.baseUrl ?? '') !== (parsed.data.baseUrl ?? '')))
      throw new SetupError(400, '厂商或地址已变更，请重新填写 Key 或显式引用环境变量后检测');
    if (!input.apiKey) assertCredentialDestination(config, apiKeyEnv, modelDestination(parsed.data.provider, parsed.data.baseUrl), { connectionId: old?.id });
    const apiKey = input.apiKey ?? overlay.secrets[apiKeyEnv] ?? this.env[apiKeyEnv];
    if (!apiKey) throw new SetupError(400, '请填写 API Key，或确认核心环境变量已设置');
    if (!SetupKeySchema.safeParse(apiKey).success) throw new SetupError(400, 'Key 格式无效，请检查核心环境变量或输入');
    return { connection: parsed.data, apiKey };
  }

  save(request: SetupChange): ReturnType<SetupService['view']> & { createdConnectionId?: string } {
    const change = request.kind === 'agent' ? request : withoutRetired(request);
    const { base, overlay, config, revision } = this.current();
    if (change.kind === 'connection' && change.mode === 'create' && !change.connection.id) {
      if (!change.idempotencyKey) throw new SetupError(400, '新建供应商需要创建请求标识');
      if (!change.connection.name) throw new SetupError(400, '请填写供应商名称');
      const request = JSON.stringify({ revision: change.revision, connection: change.connection });
      const prior = overlay.connectionCreations?.[change.idempotencyKey];
      if (prior) {
        const saved = config.connections.find(connection => connection.id === prior.id);
        if (prior.request !== request || prior.usedApiKey !== Boolean(change.apiKey) || !saved ||
          (change.apiKey !== undefined && overlay.secrets[saved.apiKeyEnv] !== change.apiKey))
          throw new SetupError(409, '创建请求标识已用于其他内容，请重新创建');
        return { ...this.view(), createdConnectionId: prior.id };
      }
    }
    if (revision !== change.revision) throw new SetupError(409, '配置已在别处修改，请刷新后重试');
    const item = change.kind === 'connection' ? change.connection : change.kind === 'agent' ? change.agent : change.project;
    const items = change.kind === 'connection' ? config.connections : change.kind === 'agent' ? config.agents : config.projects;
    const runtimeCockpitProject = change.kind === 'project' && item.id ? this.projectRegistry?.getById(item.id) : undefined;
    const existing = items.some(entry => entry.id === item.id) || Boolean(runtimeCockpitProject?.origin === 'cockpit');
    if (change.mode === 'create' && (existing || change.expectedId !== undefined)) throw new SetupError(409, '该 ID 已存在，请更换 ID 或编辑已有配置');
    if (change.mode === 'edit' && (!change.expectedId || change.expectedId !== item.id)) throw new SetupError(400, '编辑时不能更改 ID');
    if (change.mode === 'edit' && !existing) throw new SetupError(404, '要编辑的配置不存在，请刷新后重试');
    const next: SetupOverlay = structuredClone(overlay);
    let createdConnectionId: string | undefined;
    if (change.kind === 'connection') {
      const connectionId = change.connection.id ?? `provider-${randomUUID()}`;
      if (change.mode === 'create') createdConnectionId = connectionId;
      const old = config.connections.find(connection => connection.id === connectionId);
      if (old && (change.connection.enabled !== undefined || change.connection.enabledModels !== undefined)) {
        const models = change.connection.enabledModels ?? old.enabledModels;
        const enabled = change.connection.enabled ?? old.enabled;
        const affected = config.agents.filter(agent => agent.connectionId === old.id &&
          [agent.model, agent.smallModel].some(model => model && old.enabled && (old.enabledModels === undefined || old.enabledModels.includes(model)) &&
            (!enabled || (models !== undefined && !models.includes(model)))));
        if (affected.length && !change.confirmImpact) throw new SetupError(409, `此更改将影响 Agent：${affected.map(agent => agent.role).join('、')}；请确认后保存`);
      }
      if (old && Object.values(overlay.connectionCreations ?? {}).some(created => created.id === old.id) && !change.apiKey && !change.connection.apiKeyEnv &&
        (old.provider !== change.connection.provider || (change.connection.baseUrl !== undefined && (old.baseUrl ?? '') !== (change.connection.baseUrl ?? ''))))
        throw new SetupError(400, '接口类型或地址已变更，请重新填写 Key 或显式引用环境变量');
      let apiKeyEnv = change.connection.apiKeyEnv ?? old?.apiKeyEnv;
      if (change.apiKey) {
        apiKeyEnv = managedKeyEnv(connectionId);
        const collision = config.connections.some(connection => connection.id !== connectionId && connection.apiKeyEnv === apiKeyEnv)
          || config.projects.some(project => Object.values(project.models).some(upstream => upstream?.apiKeyEnv === apiKeyEnv))
          || Boolean(this.env[apiKeyEnv] && !overlay.secrets[apiKeyEnv]);
        if (collision) throw new SetupError(409, '自动生成的密钥变量名已被其他配置使用，请使用已有环境变量名');
        next.secrets[apiKeyEnv] = change.apiKey;
      }
      if (!apiKeyEnv) throw new SetupError(400, '请填写 API Key 或核心主机上的环境变量名');
      if (!change.apiKey) {
        const baseUrl = change.connection.baseUrl === undefined ? old?.baseUrl : change.connection.baseUrl;
        assertCredentialDestination(config, apiKeyEnv, modelDestination(change.connection.provider, baseUrl), { connectionId });
      }
      const previousManaged = old?.apiKeyEnv && overlay.secrets[old.apiKeyEnv] !== undefined ? old.apiKeyEnv : undefined;
      if (previousManaged && previousManaged !== apiKeyEnv) {
        const shared = config.connections.some(connection => connection.id !== old?.id && connection.apiKeyEnv === previousManaged)
          || config.projects.some(project => Object.values(project.models).some(upstream => upstream?.apiKeyEnv === previousManaged));
        if (!shared) delete next.secrets[previousManaged];
      }
      const entry = { ...old, ...change.connection, id: connectionId, apiKeyEnv,
        ...(change.connection.enabledModels ? { enabledModels: [...new Set(change.connection.enabledModels)] }
          : change.mode === 'create' && !change.connection.id ? { enabledModels: [] } : {}) };
      next.connections = next.connections.filter(item => item.id !== entry.id);
      next.connections.push(entry);
      if (change.mode === 'create' && !change.connection.id && change.idempotencyKey) {
        next.connectionCreations ??= {};
        next.connectionCreations[change.idempotencyKey] = { id: connectionId,
          request: JSON.stringify({ revision: change.revision, connection: change.connection }), usedApiKey: Boolean(change.apiKey) };
      }
    } else if (change.kind === 'agent') {
      const old = config.agents.find(agent => agent.id === change.agent.id);
      const connection = config.connections.find(item => item.id === change.agent.connectionId);
      if (change.catalogSelection && connection && connection.enabledModels === undefined &&
        (old?.connectionId !== connection.id || old.model !== change.agent.model || (old.smallModel ?? null) !== (change.agent.smallModel ?? null)))
        throw new SetupError(400, '旧版连接需先升级为启用目录，才能新建或更改模型绑定');
      if (connection?.enabledModels !== undefined) {
        for (const [field, model] of [['model', change.agent.model], ['smallModel', change.agent.smallModel]] as const) {
          if (!model || (old?.connectionId === connection.id && old[field] === model)) continue;
          if (!connection.enabled || !connection.enabledModels.includes(model))
            throw new SetupError(400, `供应商未启用模型 ${model}，无法新建绑定`);
        }
      }
      const entry = { ...old, ...change.agent };
      next.agents = next.agents.filter(item => item.id !== entry.id);
      next.agents.push(entry);
    } else {
      const old = config.projects.find(project => project.id === change.project.id) ?? runtimeCockpitProject;
      const repo = change.project.repositoryUrl ? parseRepository(change.project.repositoryUrl) : undefined;
      const repoChanged = Boolean(old?.repository) !== Boolean(repo) || Boolean(old?.repository && repo &&
        (old.repository.owner.toLowerCase() !== repo.owner.toLowerCase() || old.repository.repo.toLowerCase() !== repo.repo.toLowerCase()
          || (old.repository.platform ?? 'github') !== (repo.platform ?? 'github') || (old.repository.host ?? '') !== (repo.host ?? '')));
      const workspaceDir = change.project.workspaceDir || undefined;
      if (!workspaceDir && !repo) throw new SetupError(400, '请填写核心主机上的仓库路径，或填写仓库地址由核心自动克隆');
      // 留空时项目代码来自核心自动克隆的仓库；本机路径与自动克隆之间切换同样视为更换工作区
      const nextWorkspace = workspaceDir ? resolve(workspaceDir) : managedSourcePath(this.active.dataDir, change.project.id);
      if (old && this.hasProjectHistory(old.id) && (nextWorkspace !== old.workspaceDir || repoChanged)) {
        throw new SetupError(409, '该项目已有任务或收录记录，或已有项目对话，不能更换其仓库或工作区；请添加新项目，保留原记录归属');
      }
      if (change.project.issuesEnabled && !repo) throw new SetupError(400, '启用 Issue 收录前请先配置仓库');
      if (change.project.issuesEnabled && repo?.platform === 'gitlab') throw new SetupError(400, 'GitLab Issue 收录尚未支持（见 #102）');
      const destination = repo?.platform === 'gitlab' ? this.checkGitlabDestination(repo.host!, change.project.gitlabApiBaseUrl, old?.repository,
        change.project.gitlabToken, change.project.gitlabTokenEnv, change.project.gitlabCaFile) : undefined;
      const gitlab = repo?.platform === 'gitlab' ? this.gitlabFields(change.project, old?.repository, next, overlay) : undefined;
      if (destination && !change.project.gitlabToken) {
        assertCredentialDestination(config, String(gitlab!.tokenEnv), gitlabDestination(destination), { projectId: change.project.id });
      }
      next.disabledIssues ??= {};
      if (change.project.issuesEnabled === false && old?.issues) next.disabledIssues[old.id] = old.issues;
      const issues = change.project.issuesEnabled === undefined ? old?.issues ?? (overlay.projects.find(item => item.id === change.project.id)?.issues === null ? null : undefined)
        : change.project.issuesEnabled ? old?.issues ?? next.disabledIssues[change.project.id] ?? {} : null;
      if (change.project.issuesEnabled) delete next.disabledIssues[change.project.id];
      const { managedSource: _managed, ...previous } = old ?? {};
      const baseBranch = change.project.baseBranch;
      // 代办合并的前提是平台已保护这个仓库的目标分支；不随桌面上的仓库或目标变更继承。
      const manualMerge = !repoChanged && old?.repository?.baseBranch === baseBranch ? old.repository.manualMerge : true;
      const existingOverlay = overlay.projects.find(item => item.id === change.project.id);
      const hasWorktreeUpdate = change.project.worktreeSetupCommand !== undefined || change.project.worktreeCleanupCommand !== undefined;
      let worktreeField: { setupCommand?: string; cleanupCommand?: string } | null | undefined;
      if (hasWorktreeUpdate) {
        const setupCommand = change.project.worktreeSetupCommand === undefined
          ? old?.worktree?.setupCommand
          : (change.project.worktreeSetupCommand?.trim() || undefined);
        const cleanupCommand = change.project.worktreeCleanupCommand === undefined
          ? old?.worktree?.cleanupCommand
          : (change.project.worktreeCleanupCommand?.trim() || undefined);
        worktreeField = setupCommand || cleanupCommand
          ? { ...(setupCommand ? { setupCommand } : {}), ...(cleanupCommand ? { cleanupCommand } : {}) }
          : null;
      } else if (existingOverlay?.worktree === null) {
        worktreeField = null;
      }
      // workspaceDir 为 null 时覆盖层会清除原配置文件里的路径，项目改为自动克隆
      const entry = { ...(old ? previous : {}), id: change.project.id, name: change.project.name, workspaceDir: workspaceDir ?? null,
        repository: repo ? githubOrGitlab({ ...old?.repository, ...repo, baseBranch, manualMerge }, gitlab) : null,
        ...(issues === undefined ? {} : { issues }),
        ...(worktreeField === undefined ? {} : { worktree: worktreeField }) };
      next.projects = next.projects.filter(item => item.id !== entry.id);
      next.projects.push(entry);
    }
    next.revision = randomUUID();
    try { parseTaskCenterConfig(mergeSetupOverlay(base, next), process.cwd()); }
    catch (error) { throw new SetupError(400, (error as Error).message); }
    // 检查后再次核对源文件，避免覆盖等待表单期间的外部改动。
    if (this.current().revision !== revision) throw new SetupError(409, '配置已在别处修改，请刷新后重试');
    writeSetupOverlay(this.active.dataDir, next);
    return { ...this.view(), ...(createdConnectionId ? { createdConnectionId } : {}) };
  }

  /**
   * GitLab 项目的令牌与实例字段（D23）：直接填写的令牌保存为托管密钥（只用于该项目），
   * 否则用填写的环境变量名，都没填时沿用已配置的令牌；三者都没有时报错。
   */
  private checkGitlabDestination(host: string, prefix: string | null | undefined, prior: TaskCenterConfig['projects'][number]['repository'], token?: string, env?: string, ca?: string | null) {
    const priorHost = prior?.platform === 'gitlab' ? (prior.host ?? 'gitlab.com').toLowerCase() : undefined;
    const sameHost = priorHost === host;
    const api = prefix === null ? undefined : prefix ?? (sameHost ? prior?.apiBaseUrl : undefined);
    const value = api ?? `https://${host}/api/v4`;
    if (!secureGitlabEndpoint(value)) throw new SetupError(400, 'GitLab 接口地址需要 HTTPS');
    const endpoint = new URL(value);
    const sameDestination = sameHost && endpoint.href === new URL(prior!.apiBaseUrl ?? `https://${priorHost}/api/v4`).href
      && (ca === undefined || (ca ?? undefined) === prior!.caFile);
    if (priorHost && !sameDestination && !token && (!env || env === prior?.tokenEnv))
      throw new SetupError(400, 'GitLab 目的地或 CA 已改变，请重新填写令牌或选择新环境变量');
    return { apiBaseUrl: endpoint.href, caFile: ca === null ? undefined : ca ?? (sameHost ? prior?.caFile : undefined), sameDestination };
  }

  private gitlabFields(project: SetupChange & { kind: 'project' } extends { project: infer P } ? P : never, old: TaskCenterConfig['projects'][number]['repository'],
    next: SetupOverlay, overlay: SetupOverlay): Record<string, unknown> {
    if (old?.platform !== 'gitlab' || (old.host ?? 'gitlab.com').toLowerCase() !== parseRepository(project.repositoryUrl!).host) old = undefined;
    const managed = managedGitlabTokenEnv(project.id);
    let tokenEnv = project.gitlabTokenEnv ?? (old?.platform === 'gitlab' ? old.tokenEnv : undefined);
    if (project.gitlabToken) {
      tokenEnv = managed;
      next.secrets[managed] = project.gitlabToken;
    }
    if (!tokenEnv) throw new SetupError(400, '请填写 GitLab 项目访问令牌，或核心主机上保存令牌的环境变量名');
    // 改用环境变量后，原托管令牌没人用了就删掉
    if (tokenEnv !== managed && overlay.secrets[managed] !== undefined) delete next.secrets[managed];
    const keep = <T>(value: T | null | undefined, previous: T | undefined) => (value === null ? null : value ?? previous);
    return {
      tokenEnv,
      apiBaseUrl: keep(project.gitlabApiBaseUrl, old?.apiBaseUrl),
      caFile: keep(project.gitlabCaFile, old?.caFile),
      tokenExpiresAt: keep(project.gitlabTokenExpiresAt, old?.tokenExpiresAt),
    };
  }

  /**
   * 「检查访问」：GitHub 仓库检查 GitHub App 能否访问；GitLab 项目用表单里的令牌（或已配置的令牌）
   * 核对令牌有效、角色为 Maintainer、权限范围、目标分支，并给出到期日（D23）。令牌不回显。
   */
  async checkRepository(url: string, gitlab: { token?: string; tokenEnv?: string; apiBaseUrl?: string | null; caFile?: string | null; baseBranch?: string; projectId?: string } = {}): Promise<{ ok: boolean; message: string; expiresAt?: string }> {
    const repo = parseRepository(url);
    if (repo.platform === 'gitlab') {
      const configured = gitlab.projectId ? this.current().config.projects.find(project => project.id === gitlab.projectId)?.repository : undefined;
      let target: ReturnType<SetupService['checkGitlabDestination']>;
      try { target = this.checkGitlabDestination(repo.host!, gitlab.apiBaseUrl, configured, gitlab.token, gitlab.tokenEnv, gitlab.caFile); }
      catch (error) { return { ok: false, message: (error as Error).message }; }
      const tokenEnv = gitlab.tokenEnv ?? (target.sameDestination ? configured?.tokenEnv : undefined);
      if (!gitlab.token && tokenEnv) {
        try { assertCredentialDestination(this.current().config, tokenEnv, gitlabDestination(target), { projectId: gitlab.projectId }); }
        catch (error) { return { ok: false, message: (error as Error).message }; }
      }
      const secrets = readSetupOverlay(this.active.dataDir).secrets;
      const managed = target.sameDestination && tokenEnv === configured?.tokenEnv && gitlab.projectId && tokenEnv === managedGitlabTokenEnv(gitlab.projectId);
      const token = gitlab.token ?? (tokenEnv ? (managed ? secrets[tokenEnv] : undefined) ?? this.env[tokenEnv] : undefined);
      if (!token) return { ok: false, message: '请填写 GitLab 项目访问令牌，或核心主机上已设置的环境变量名' };
      try {
        const host = new GitLabCodeHost({ host: repo.host!, token, dataDir: this.active.dataDir,
          apiBaseUrl: target.apiBaseUrl,
          ...(target.caFile ? { caFile: resolve(target.caFile) } : {}) });
        return await host.inspectAccess(repo, gitlab.baseBranch ?? configured?.baseBranch ?? 'main');
      } catch (error) {
        return { ok: false, message: `无法检查 GitLab 项目：${(error as Error).message}` };
      }
    }
    if (typeof this.codeHost === 'string') return { ok: false, message: this.codeHost };
    try { await this.codeHost.repositoryId(repo); return { ok: true, message: `GitHub App 可以访问 ${repo.owner}/${repo.repo}` }; }
    catch { return { ok: false, message: `无法确认 GitHub App 对 ${repo.owner}/${repo.repo} 的访问；请检查仓库地址和 App 安装权限` }; }
  }
}
