/**
 * 代码平台适配器 (Code Host)
 *
 * 业务流程只依赖 CodeHost 接口（平台中立：仓库、分支、PR）。GitHub 由 GitHubAppCodeHost 实现，GitLab 由 gitlab-host.ts 实现（D23）；
 * CodeHostRouter 按仓库的平台分派，业务代码只拿到一个 CodeHost。
 * GitHubAppCodeHost 以 GitHub App 身份操作：
 * - App 私钥签 JWT（RS256）→ 换取仅限目标仓库的安装令牌（约 1 小时有效，缓存并提前刷新）；
 * - 推送时令牌经环境变量注入 git 的 HTTP 头，不出现在命令行参数里，也不写进镜像仓库配置；
 * - 推送与开 PR 都先查询现状，供交付流程做幂等判断。
 */
import { execFile } from 'node:child_process';
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { TaskCenterConfig } from './config.js';

/** 代码平台上的仓库 */
export interface RepoRef {
  /** GitHub 为 owner；GitLab 为命名空间路径（组 / 子组） */
  owner: string;
  repo: string;
  /** 代码平台，缺省 github */
  platform?: 'github' | 'gitlab';
  /** GitLab 实例主机名，缺省 gitlab.com */
  host?: string;
}

/** 项目的仓库配置 → 仓库标识（带平台与实例），各业务模块统一用它生成 */
export function repoRefOf(repository: { owner: string; repo: string; platform?: 'github' | 'gitlab'; host?: string }): RepoRef {
  return repository.platform === 'gitlab'
    ? { owner: repository.owner, repo: repository.repo, platform: 'gitlab', host: repository.host ?? 'gitlab.com' }
    : { owner: repository.owner, repo: repository.repo };
}

/**
 * 某仓库的代码平台不可用的原因（例如未配置 GitHub App、GitLab 令牌未设置）；可用时返回 undefined。
 * 执行器在开头调用它，不可用时停在待人处理并说明原因。
 */
export function codeHostUnavailable(codeHost: object | string, repo: RepoRef): string | undefined {
  if (typeof codeHost === 'string') return codeHost;
  return codeHost instanceof CodeHostRouter ? codeHost.unavailableReason(repo) : undefined;
}

/** 代码平台上的 PR */
export interface PullRequestInfo {
  number: number;
  url: string;
}

/** 某提交的 CI 状态快照 */
export interface CiStatus {
  /** pending：还有检查在跑；success / failure：全部结束；none：没有任何检查 */
  state: 'pending' | 'success' | 'failure' | 'none';
  checks: Array<{ id?: string; completedAt?: string; name: string; conclusion: string; url?: string }>;
  /** 名称含 preview 的检查项给出的地址，视为预览环境 */
  previewUrl?: string;
}

/** 视为通过的检查结论 */
const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

/** 把一组检查项汇总为 CI 状态 */
export function summarizeChecks(checks: CiStatus['checks']): CiStatus {
  const previewUrl = checks.find(check => /preview/i.test(check.name) && check.url && PASSING_CONCLUSIONS.has(check.conclusion))?.url;
  if (checks.length === 0) return { state: 'none', checks };
  if (checks.some(check => check.conclusion === 'pending')) return { state: 'pending', checks, ...(previewUrl ? { previewUrl } : {}) };
  const state = checks.every(check => PASSING_CONCLUSIONS.has(check.conclusion)) ? 'success' : 'failure';
  return { state, checks, ...(previewUrl ? { previewUrl } : {}) };
}

/** 代码平台上 PR 的当前状态 */
export interface PullRequestState {
  number: number;
  url: string;
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
  /** 当前头提交；有人在流程之外推送时会与工作项记录的不同 */
  headSha: string;
  baseBranch: string;
  /** 已合并时的合并提交 */
  mergeCommitSha?: string;
  /** GitHub 未合并 PR 的测试合并提交与两个输入。不可合并或正在计算时没有候选。 */
  mergeCandidate?: { sha: string; baseSha: string; baseBranch: string };
  /** 平台内部节点 id（GitHub 把草稿转为可审阅需要它） */
  nodeId?: string;
}

/** 仓库里的一个工作流 */
export interface WorkflowInfo {
  /** 例如 .github/workflows/release.yml */
  path: string;
  name: string;
}

/** 工作流文件内容与其 blob sha（用作流水线配置的版本） */
export interface WorkflowFile {
  content: string;
  sha: string;
}

/** 一次工作流运行 */
export interface WorkflowRun {
  id: number;
  url: string;
  /** queued / in_progress / completed 等 */
  status: string;
  /** 结束后为 success / failure / cancelled 等 */
  conclusion: string | null;
  headSha: string;
  createdAt: string;
  event: string;
  path: string;
  headBranch: string;
  /** GitHub 重跑保留 run ID，但递增尝试号。 */
  attempt: number;
  /** 触发者登录名（App 触发时为 <slug>[bot]） */
  actor?: string;
}

export interface DispatchReceipt { runId: number }

/** 一次审批的默认 checkout 所在的只读分支。 */
export const releaseBranch = (sha: string) => `agent-os-release/${sha}`;

/** 代码平台上的一个 Issue（不含 PR） */
export interface IssueInfo {
  number: number;
  url: string;
  title: string;
  body: string;
  labels: string[];
  /** 作者登录名 */
  author: string;
  state: 'open' | 'closed';
  /** 最近更新时间（ISO 8601），用作增量同步游标 */
  updatedAt: string;
}

export interface IssueFeed {
  issues: IssueInfo[];
  /** 扫完所有原始页后的更新时间高水位，包含被过滤掉的 PR。 */
  watermark?: string;
}

/** 某用户在仓库中的角色；不是协作者时为 none */
export type RepoRole = 'admin' | 'maintain' | 'write' | 'triage' | 'read' | 'none';

/** 合并方式 */
export type MergeMethod = 'merge' | 'squash' | 'rebase';

export interface CodeHost {
  /** 仓库的稳定 id：仓库改名或转移后不变，用于候选的唯一标识 */
  repositoryId(repo: RepoRef): Promise<string>;
  /** 在 since 之后（含）更新过的 Issue，按更新时间升序；不含 PR。since 缺省时返回全部 */
  listIssuesUpdatedSince(repo: RepoRef, since?: string): Promise<IssueFeed>;
  /** 某用户在仓库中的角色，用于判断 Issue 是否由维护者创建 */
  userRole(repo: RepoRef, login: string): Promise<RepoRole>;
  /** 读取 PR 当前状态 */
  getPullRequest(repo: RepoRef, number: number): Promise<PullRequestState>;
  /** 草稿 PR 转为可审阅（草稿不能合并） */
  markReadyForReview(repo: RepoRef, pr: PullRequestState): Promise<void>;
  /**
   * 合并 PR；expectedHeadSha 与平台上的头提交不一致时平台会拒绝，避免合并未经审批的提交。
   * @returns 合并产生的提交
   */
  mergePullRequest(repo: RepoRef, number: number, expectedHeadSha: string, method: MergeMethod): Promise<{ sha: string }>;
  /** 验证平台会拒绝基线过期的合并，并核对测试合并提交的父提交。 */
  verifyMergeCandidate(repo: RepoRef, pr: PullRequestState, base: string): Promise<string>;
  /** 列出指定提交上的工作流，包括尚未出现在默认分支上的文件。 */
  listWorkflows(repo: RepoRef, ref: string): Promise<WorkflowInfo[]>;
  /** 读取某个引用上的工作流文件；不存在返回 undefined */
  getWorkflowFile(repo: RepoRef, path: string, ref: string): Promise<WorkflowFile | undefined>;
  /** 创建或确认只允许创建、禁止移动和删除的发布分支。 */
  pinRelease(repo: RepoRef, sha: string): Promise<string>;
  /**
   * 手动触发工作流，返回平台在同一请求中签发的运行编号。
   * 能确定请求没有发出时抛 `DispatchNotSentError`；其他失败（发出后超时、5xx、响应无法解析）结果未知。
   */
  dispatchWorkflow(repo: RepoRef, workflow: string, ref: string, inputs: Record<string, string>): Promise<DispatchReceipt>;
  getWorkflowRun(repo: RepoRef, runId: number): Promise<WorkflowRun>;
  deploymentReceipt(repo: RepoRef, run: WorkflowRun, environment: string): Promise<number | undefined>;
  /** 某提交上全部 CI 检查的当前状态（GitHub 上即 check runs） */
  ciStatus(repo: RepoRef, sha: string): Promise<CiStatus>;
  /** 远端分支当前指向的提交；分支不存在返回 undefined */
  branchHead(repo: RepoRef, branch: string): Promise<string | undefined>;
  /** 把本地镜像仓库的分支推送到远端同名分支（非强制推送） */
  pushBranch(repo: RepoRef, mirror: string, branch: string, head?: string): Promise<void>;
  /** 只取目标分支的对象，不覆盖核心内的工作项引用。 */
  fetchBranchObjects(repo: RepoRef, gitDir: string, branch: string): Promise<void>;
  /** 把远端全部分支同步到本地裸仓库的同名分支（强制更新，并删除远端已不存在的分支），用于自动克隆的项目 */
  fetchBranches(repo: RepoRef, gitDir: string): Promise<void>;
  /** 以该分支为源、仍处于打开状态的 PR */
  findOpenPullRequest(repo: RepoRef, branch: string, base?: string): Promise<PullRequestInfo | undefined>;
  createDraftPullRequest(repo: RepoRef, input: { branch: string; base: string; title: string; body: string }): Promise<PullRequestInfo>;
  updatePullRequest(repo: RepoRef, number: number, input: { title: string; body: string }): Promise<PullRequestInfo>;
  /** 在 PR 下发表评论（用于说明关闭原因） */
  commentOnPullRequest(repo: RepoRef, number: number, body: string): Promise<void>;
  /** 关闭 PR（不合并） */
  closePullRequest(repo: RepoRef, number: number): Promise<void>;
  /** 删除远端分支；分支已不存在时视为成功 */
  deleteBranch(repo: RepoRef, branch: string): Promise<void>;
}

/**
 * 按仓库平台分派的代码平台：GitHub 仓库交给 GitHub App，GitLab 仓库交给对应实例与项目的 GitLab 适配器。
 * 某个平台不可用时（返回原因字符串），只影响该平台的仓库，调用时抛出带原因的错误。
 */
export class CodeHostRouter implements CodeHost {
  /**
   * @param github GitHub App 适配器，或不可用的原因
   * @param gitlab 按仓库取 GitLab 适配器，或不可用的原因（例如令牌未设置）
   */
  constructor(private readonly github: CodeHost | string, private readonly gitlab: (repo: RepoRef) => CodeHost | string) {}

  unavailableReason(repo: RepoRef): string | undefined {
    const host = repo.platform === 'gitlab' ? this.gitlab(repo) : this.github;
    return typeof host === 'string' ? host : undefined;
  }

  /** 该仓库的适配器；不可用时抛出带原因的错误 */
  forRepo(repo: RepoRef): CodeHost {
    const host = repo.platform === 'gitlab' ? this.gitlab(repo) : this.github;
    if (typeof host === 'string') throw new CodeHostError(503, host);
    return host;
  }

  async repositoryId(repo: RepoRef) { return this.forRepo(repo).repositoryId(repo); }
  async listIssuesUpdatedSince(repo: RepoRef, since?: string) { return this.forRepo(repo).listIssuesUpdatedSince(repo, since); }
  async userRole(repo: RepoRef, login: string) { return this.forRepo(repo).userRole(repo, login); }
  async getPullRequest(repo: RepoRef, number: number) { return this.forRepo(repo).getPullRequest(repo, number); }
  async markReadyForReview(repo: RepoRef, pr: PullRequestState) { return this.forRepo(repo).markReadyForReview(repo, pr); }
  async mergePullRequest(repo: RepoRef, number: number, expectedHeadSha: string, method: MergeMethod) { return this.forRepo(repo).mergePullRequest(repo, number, expectedHeadSha, method); }
  async verifyMergeCandidate(repo: RepoRef, pr: PullRequestState, base: string) { return this.forRepo(repo).verifyMergeCandidate(repo, pr, base); }
  async listWorkflows(repo: RepoRef, ref: string) { return this.forRepo(repo).listWorkflows(repo, ref); }
  async pinRelease(repo: RepoRef, sha: string) { return this.forRepo(repo).pinRelease(repo, sha); }
  async getWorkflowFile(repo: RepoRef, path: string, ref: string) { return this.forRepo(repo).getWorkflowFile(repo, path, ref); }
  async dispatchWorkflow(repo: RepoRef, workflow: string, ref: string, inputs: Record<string, string>) { return this.forRepo(repo).dispatchWorkflow(repo, workflow, ref, inputs); }
  async getWorkflowRun(repo: RepoRef, runId: number) { return this.forRepo(repo).getWorkflowRun(repo, runId); }
  async deploymentReceipt(repo: RepoRef, run: WorkflowRun, environment: string) { return this.forRepo(repo).deploymentReceipt(repo, run, environment); }
  async ciStatus(repo: RepoRef, sha: string) { return this.forRepo(repo).ciStatus(repo, sha); }
  async branchHead(repo: RepoRef, branch: string) { return this.forRepo(repo).branchHead(repo, branch); }
  async fetchBranchObjects(repo: RepoRef, gitDir: string, branch: string) { return this.forRepo(repo).fetchBranchObjects(repo, gitDir, branch); }
  async pushBranch(repo: RepoRef, mirror: string, branch: string, head?: string) { return this.forRepo(repo).pushBranch(repo, mirror, branch, head); }
  async fetchBranches(repo: RepoRef, gitDir: string) { return this.forRepo(repo).fetchBranches(repo, gitDir); }
  async findOpenPullRequest(repo: RepoRef, branch: string, base?: string) { return this.forRepo(repo).findOpenPullRequest(repo, branch, base); }
  async createDraftPullRequest(repo: RepoRef, input: { branch: string; base: string; title: string; body: string }) { return this.forRepo(repo).createDraftPullRequest(repo, input); }
  async updatePullRequest(repo: RepoRef, number: number, input: { title: string; body: string }) { return this.forRepo(repo).updatePullRequest(repo, number, input); }
  async commentOnPullRequest(repo: RepoRef, number: number, body: string) { return this.forRepo(repo).commentOnPullRequest(repo, number, body); }
  async closePullRequest(repo: RepoRef, number: number) { return this.forRepo(repo).closePullRequest(repo, number); }
  async deleteBranch(repo: RepoRef, branch: string) { return this.forRepo(repo).deleteBranch(repo, branch); }
}

/**
 * 应转为「待人处理」而不是让阶段失败的代码平台错误：令牌无效或已过期（401）、权限不足（403）、
 * 平台尚未支持（501，例如 GitLab 的 CI 核对见 #100）、平台不可用（503，例如未配置凭证）。
 * @returns 给管理员看的原因；其他错误返回 undefined，照常让阶段失败或重试
 */
export function codeHostAttention(error: unknown): string | undefined {
  return error instanceof CodeHostError && [401, 403, 501, 503].includes(error.status) ? error.message : undefined;
}

/** 包一层核心步骤：代码平台的上述错误转为待人处理 */
export async function withCodeHostAttention(run: () => Promise<{ output: string; needsAttention?: string }>): Promise<{ output: string; needsAttention?: string }> {
  try {
    return await run();
  } catch (error) {
    const reason = codeHostAttention(error);
    if (reason) return { output: '', needsAttention: reason };
    throw error;
  }
}

/** GitHub API 返回非 2xx 时抛出 */
export class CodeHostError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * 派发请求确定没有发出：没取到安装令牌，或连接在写入请求前就失败（连接被拒、域名解析失败、连接超时）。
 * 核心按平台明确拒绝处理，重新批准后才会再次派发；发出后才失败的情况不用它，按结果未知处理。
 */
export class DispatchNotSentError extends Error {}

/** 只在连接阶段出现的错误码：此时请求一个字节都没写出去 */
const CONNECT_PHASE_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

/** fetch 失败是否确定发生在建立连接之前（undici 把底层错误放在 cause，多地址时 cause 为 AggregateError） */
export function failedBeforeRequest(error: unknown): boolean {
  const codes: unknown[] = [];
  const collect = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    const { code, errors } = value as { code?: unknown; errors?: unknown };
    if (Array.isArray(errors) && errors.length) errors.forEach(collect);
    else codes.push(code);
  };
  collect((error as { cause?: unknown })?.cause ?? error);
  return codes.length > 0 && codes.every(code => typeof code === 'string' && CONNECT_PHASE_CODES.has(code));
}

export interface GitHubAppOptions {
  apiBaseUrl: string;
  gitBaseUrl: string;
  appId: string;
  /** PEM 格式的 App 私钥内容 */
  privateKey: string;
  fetchImpl?: typeof fetch;
}

/** 读取单个部署状态的页数上限（每页 100 条） */
const MAX_STATUS_PAGES = 10;

const base64url = (input: string | Buffer) => Buffer.from(input).toString('base64url');

/** GitHub 工作流运行的原始字段 */
interface GitHubRun {
  id: number; html_url: string; status: string; conclusion: string | null; head_sha: string; created_at: string;
  event: string; path: string; head_branch: string;
  run_attempt: number;
  triggering_actor?: { login: string };
}

function toRun(run: GitHubRun): WorkflowRun {
  const path = [run.head_branch, `refs/heads/${run.head_branch}`].reduce((value, ref) => value.endsWith(`@${ref}`) ? value.slice(0, -ref.length - 1) : value, run.path);
  return {
    id: run.id, url: run.html_url, status: run.status, conclusion: run.conclusion, headSha: run.head_sha, createdAt: run.created_at,
    event: run.event, path, headBranch: run.head_branch, attempt: run.run_attempt,
    ...(run.triggering_actor ? { actor: run.triggering_actor.login } : {}),
  };
}

export class GitHubAppCodeHost implements CodeHost {
  /** 安装令牌缓存：owner/repo → 令牌与过期时间 */
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: GitHubAppOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** App 身份的 JWT：iat 回拨 60 秒以容忍时钟偏差，有效期 9 分钟（GitHub 上限 10 分钟） */
  appJwt(now = Math.floor(Date.now() / 1000)): string {
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: this.options.appId }));
    const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(this.options.privateKey);
    return `${header}.${payload}.${base64url(signature)}`;
  }

  /** 调用 GitHub REST API；404 由调用方按需处理，其余非 2xx 抛错 */
  private async api<T>(method: string, path: string, auth: string, body?: unknown): Promise<{ status: number; data: T }> {
    const res = await this.fetchImpl(`${this.options.apiBaseUrl.replace(/\/$/, '')}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        authorization: auth,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const data = (text ? JSON.parse(text) : undefined) as T;
    if (!res.ok && res.status !== 404) {
      throw new CodeHostError(res.status, `GitHub API ${method} ${path} 失败（${res.status}）：${(data as { message?: string })?.message ?? text}`);
    }
    return { status: res.status, data };
  }

  /** 获取（必要时刷新）对某仓库有效的安装令牌；距过期不足 5 分钟即刷新 */
  private async installationToken(repo: RepoRef): Promise<string> {
    const key = `${repo.owner}/${repo.repo}`;
    const cached = this.tokens.get(key);
    if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return cached.token;
    const jwt = `Bearer ${this.appJwt()}`;
    const installation = await this.api<{ id: number }>('GET', `/repos/${repo.owner}/${repo.repo}/installation`, jwt);
    if (installation.status === 404) throw new CodeHostError(404, `GitHub App 未安装到仓库 ${key}`);
    const issued = await this.api<{ token: string; expires_at: string }>(
      'POST', `/app/installations/${installation.data.id}/access_tokens`, jwt, { repositories: [repo.repo] },
    );
    this.tokens.set(key, { token: issued.data.token, expiresAt: Date.parse(issued.data.expires_at) });
    return issued.data.token;
  }

  private async repoApi<T>(repo: RepoRef, method: string, path: string, body?: unknown) {
    const token = await this.installationToken(repo);
    return this.api<T>(method, `/repos/${repo.owner}/${repo.repo}${path}`, `Bearer ${token}`, body);
  }

  async repositoryId(repo: RepoRef): Promise<string> {
    const { status, data } = await this.repoApi<{ id: number }>(repo, 'GET', '');
    if (status === 404) throw new CodeHostError(404, `仓库 ${repo.owner}/${repo.repo} 不存在或 App 无权访问`);
    return String(data.id);
  }

  async listIssuesUpdatedSince(repo: RepoRef, since?: string): Promise<IssueFeed> {
    const issues: IssueInfo[] = [];
    let watermark = since;
    // 留出一秒重叠，在同一时间戳的条目跨页或稍后变得可见时也不会跳过。
    const overlap = since ? new Date(Date.parse(since) - 1000).toISOString() : undefined;
    // 同一次同步消费完整的原始分页，包括只有 PR 或时间戳相同的页。
    for (let page = 1; ; page++) {
      const query = `state=all&sort=updated&direction=asc&per_page=100&page=${page}${overlap ? `&since=${encodeURIComponent(overlap)}` : ''}`;
      const { status, data } = await this.repoApi<Array<{
        number: number; html_url: string; title: string; body: string | null; state: 'open' | 'closed'; updated_at: string;
        user: { login: string } | null; labels: Array<string | { name?: string }>; pull_request?: unknown;
      }>>(repo, 'GET', `/issues?${query}`);
      if (status !== 200 || !Array.isArray(data)) throw new CodeHostError(503, '无法读取完整的 GitHub Issue 列表');
      for (const issue of data) {
        if (!Number.isFinite(Date.parse(issue.updated_at))) throw new Error('GitHub Issue 更新时间无效');
        if (!watermark || Date.parse(issue.updated_at) > Date.parse(watermark)) watermark = issue.updated_at;
        // GitHub 的 Issue 列表也包含 PR，排除掉
        if (issue.pull_request) continue;
        issues.push({
          number: issue.number, url: issue.html_url, title: issue.title, body: issue.body ?? '', state: issue.state,
          updatedAt: issue.updated_at, author: issue.user?.login ?? 'ghost',
          labels: issue.labels.map(label => (typeof label === 'string' ? label : label.name ?? '')).filter(Boolean),
        });
      }
      if (data.length < 100) break;
    }
    return { issues, watermark };
  }

  async userRole(repo: RepoRef, login: string): Promise<RepoRole> {
    const { status, data } = await this.repoApi<{ role_name?: string; permission?: string }>(
      repo, 'GET', `/collaborators/${encodeURIComponent(login)}/permission`,
    );
    if (status === 404) return 'none';
    const role = data.role_name ?? data.permission ?? 'none';
    return (['admin', 'maintain', 'write', 'triage', 'read'] as const).find(known => known === role) ?? 'none';
  }

  async ciStatus(repo: RepoRef, sha: string): Promise<CiStatus> {
    const checks: CiStatus['checks'] = [];
    type Check = { id: number; name: string; status: string; conclusion: string | null; completed_at?: string; details_url?: string; html_url?: string };
    const seenChecks = new Set<number>();
    for (let page = 1; ; page++) {
      const { status, data } = await this.repoApi<{ total_count: number; check_runs: Check[] }>(repo, 'GET', `/commits/${sha}/check-runs?per_page=100&page=${page}`);
      if (status !== 200 || !Array.isArray(data?.check_runs)) throw new CodeHostError(503, '无法读取完整的 GitHub Checks');
      for (const run of data.check_runs) if (!seenChecks.has(run.id)) {
        seenChecks.add(run.id);
        checks.push({ id: String(run.id), name: run.name, conclusion: run.status === 'completed' ? run.conclusion ?? 'failure' : 'pending',
          ...(run.completed_at ? { completedAt: run.completed_at } : {}), url: run.details_url ?? run.html_url });
      }
      if (data.check_runs.length < 100) {
        if (checks.length < data.total_count) throw new CodeHostError(503, 'GitHub Checks 分页不完整');
        break;
      }
    }
    const latest = new Set<string>();
    for (let page = 1; ; page++) {
      const { status, data } = await this.repoApi<Array<{ id: number; context: string; state: string; target_url?: string }>>(repo, 'GET', `/commits/${sha}/statuses?per_page=100&page=${page}`);
      if (status !== 200 || !Array.isArray(data)) throw new CodeHostError(503, '无法读取完整的 GitHub 提交状态');
      // GitHub 按创建时间倒序，同一 context 的较早状态已被取代。
      for (const entry of data) if (!latest.has(entry.context)) {
        latest.add(entry.context);
        checks.push({ id: String(entry.id), name: entry.context, conclusion: entry.state, url: entry.target_url });
      }
      if (data.length < 100) break;
    }
    return summarizeChecks(checks);
  }

  /** 只接受平台记录的同环境、同提交，并且最近一次实际结果（不计被取代后的 inactive）是来自本次运行尝试的成功部署。 */
  async deploymentReceipt(repo: RepoRef, run: WorkflowRun, environment: string): Promise<number | undefined> {
    if (!Number.isSafeInteger(run.attempt) || run.attempt < 1) return undefined;
    let jobLinks: Set<string> | undefined;
    const successfulJobs = async () => {
      const links = new Set<string>();
      for (let page = 1; ; page++) {
        const { status, data } = await this.repoApi<{ jobs: Array<{ id: number; html_url: string; conclusion: string; run_id: number; run_attempt: number }> }>(
          repo, 'GET', `/actions/runs/${run.id}/attempts/${run.attempt}/jobs?per_page=100&page=${page}`,
        );
        if (status !== 200 || !Array.isArray(data?.jobs)) throw new Error('无法读取本次发布的作业');
        for (const job of data.jobs) if (job.run_id === run.id && job.run_attempt === run.attempt && job.conclusion === 'success') {
          links.add(job.html_url);
          links.add(`${new URL(run.url).origin}/${repo.owner}/${repo.repo}/runs/${job.id}`);
        }
        if (data.jobs.length < 100) return links;
      }
    };
    for (let page = 1; ; page++) {
      const { status, data } = await this.repoApi<Array<{ id: number; sha: string; environment: string }>>(repo, 'GET',
        `/deployments?sha=${encodeURIComponent(run.headSha)}&environment=${encodeURIComponent(environment)}&per_page=100&page=${page}`);
      if (status !== 200 || !Array.isArray(data)) throw new Error('无法读取部署记录，请检查 Deployments 读取权限');
      for (const deployment of data) {
        if (deployment.sha !== run.headSha || deployment.environment !== environment) continue;
        const latest = await this.effectiveDeploymentStatus(repo, deployment.id);
        if (latest?.state !== 'success' || (latest.environment && latest.environment !== environment)) continue;
        if (latest.log_url === `${run.url}/attempts/${run.attempt}` || (run.attempt === 1 && latest.log_url === run.url)) return deployment.id;
        if (!latest.log_url) continue;
        jobLinks ??= await successfulJobs();
        if (jobLinks.has(latest.log_url)) return deployment.id;
      }
      if (data.length < 100) return undefined;
    }
  }

  /**
   * 部署最近一次实际结果（跳过 inactive）。非生产环境里，之后的部署会把旧部署标为 inactive，
   * 只看最新一条时成功的部署过几天就无法核验；inactive 只表示被取代，不表示失败。
   * 状态按时间倒序返回，逐页读取，最多 MAX_STATUS_PAGES 页。
   */
  private async effectiveDeploymentStatus(repo: RepoRef, deploymentId: number) {
    for (let page = 1; page <= MAX_STATUS_PAGES; page++) {
      const { status, data } = await this.repoApi<Array<{ state: string; log_url: string; environment?: string }>>(repo, 'GET',
        `/deployments/${deploymentId}/statuses?per_page=100&page=${page}`);
      if (status !== 200 || !Array.isArray(data)) throw new Error('无法读取部署状态');
      const effective = data.find(entry => entry?.state !== 'inactive');
      if (effective) return effective;
      if (data.length < 100) return undefined;
    }
    throw new Error(`部署 #${deploymentId} 的状态超过 ${MAX_STATUS_PAGES * 100} 条，无法完整核对`);
  }

  /** 生效的仓库规则。需要证明规则不能绕过时，也检查该规则集的 bypass 列表。 */
  private async enforcedRules(repo: RepoRef, branch: string, types: string[]) {
    type Rule = { type: string; ruleset_id: number; parameters?: { strict_required_status_checks_policy?: boolean; required_status_checks?: unknown[] } };
    const rules: Rule[] = [];
    for (let page = 1; ; page++) {
      const { status, data } = await this.repoApi<Rule[]>(repo, 'GET', `/rules/branches/${encodeURIComponent(branch)}?per_page=100&page=${page}`);
      if (status !== 200 || !Array.isArray(data)) throw new Error(`无法读取 ${branch} 的有效分支规则`);
      rules.push(...data.filter(rule => types.includes(rule.type)));
      if (data.length < 100) break;
    }
    const enforced = new Set<number>();
    for (const id of new Set(rules.map(rule => rule.ruleset_id))) {
      const { status, data } = await this.repoApi<{ bypass_actors?: unknown[] }>(repo, 'GET', `/rulesets/${id}?includes_parents=true`);
      if (status === 200 && data?.bypass_actors?.length === 0) enforced.add(id);
    }
    return rules.filter(rule => enforced.has(rule.ruleset_id));
  }

  async verifyMergeCandidate(repo: RepoRef, pr: PullRequestState, base: string): Promise<string> {
    const candidate = pr.mergeCandidate;
    if (!candidate || candidate.baseBranch !== base) throw new Error('平台尚未确认目标分支上的可合并提交');
    const { status, data } = await this.repoApi<{ parents: { sha: string }[] }>(repo, 'GET', `/git/commits/${candidate.sha}`);
    if (status !== 200 || data?.parents?.length !== 2 || data.parents[0].sha !== candidate.baseSha || data.parents[1].sha !== pr.headSha) {
      throw new Error('测试合并提交不对应当前 PR 的目标和头提交');
    }
    // PUT /pulls/{n}/merge 只有 head 的前置条件。用平台的 strict 检查封住读取候选后目标分支推进的窗口。
    const rules = await this.enforcedRules(repo, base, ['required_status_checks']);
    if (!rules.some(r => r.parameters?.strict_required_status_checks_policy && r.parameters.required_status_checks?.length)) {
      throw new Error(`请为 ${base} 配置无绕过者的严格必需状态检查，要求分支在合并前保持最新，并允许 App 读取规则集`);
    }
    return candidate.sha;
  }

  async listWorkflows(repo: RepoRef, ref: string): Promise<WorkflowInfo[]> {
    type Entry = { name: string; path: string; type: string };
    const dir = '.github/workflows';
    const { status, data } = await this.repoApi<Entry[]>(repo, 'GET', `/contents/${dir}?ref=${encodeURIComponent(ref)}`);
    // Contents API 最多列 1000 项，达到上限即不能证明清单完整。
    if (status !== 200 || !Array.isArray(data) || data.length >= 1000) throw new Error(`无法完整列出 ${ref} 的工作流`);
    return data.filter(entry => /\.ya?ml$/i.test(entry.name)).map(entry => {
      if (entry.type !== 'file' || entry.path !== `${dir}/${entry.name}` || entry.name.includes('/')) throw new Error(`工作流条目无效：${entry.path}`);
      return { path: entry.path, name: entry.name };
    });
  }

  async pinRelease(repo: RepoRef, sha: string): Promise<string> {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('发布需要完整的 GitHub 合并提交 SHA');
    const branch = releaseBranch(sha);
    const rules = await this.enforcedRules(repo, branch, ['update', 'deletion']);
    if (!['update', 'deletion'].every(type => rules.some(rule => rule.type === type))) {
      throw new Error('请为 agent-os-release/* 启用禁止更新和删除的分支规则集，清空绕过名单，并允许 App 读取规则集');
    }
    const current = await this.branchHead(repo, branch);
    if (!current) {
      try {
        const created = await this.repoApi<{ object: { sha: string } }>(repo, 'POST', '/git/refs', { ref: `refs/heads/${branch}`, sha });
        if (created.status !== 201 || created.data?.object?.sha !== sha) throw new Error('平台未确认固定发布分支');
      } catch (error) {
        if (!(error instanceof CodeHostError && error.status === 422 && await this.branchHead(repo, branch) === sha)) throw error;
      }
    } else if (current !== sha) throw new Error(`固定发布分支 ${branch} 指向另一个提交`);
    // GitHub dispatch 接受分支名或标签名，禁止同名标签产生歧义。
    if ((await this.repoApi(repo, 'GET', `/git/ref/tags/${branch}`)).status !== 404) throw new Error(`存在与固定发布分支 ${branch} 同名的标签`);
    return branch;
  }

  async getWorkflowFile(repo: RepoRef, path: string, ref: string): Promise<WorkflowFile | undefined> {
    const { status, data } = await this.repoApi<{ content: string; encoding: string; sha: string }>(
      repo, 'GET', `/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`,
    );
    if (status === 404) return undefined;
    if (status !== 200 || data.encoding !== 'base64' || !data.sha || !data.content) throw new Error(`无法读取完整的工作流 ${path}`);
    return { content: Buffer.from(data.content, 'base64').toString('utf8'), sha: data.sha };
  }

  async dispatchWorkflow(repo: RepoRef, workflow: string, ref: string, inputs: Record<string, string>): Promise<DispatchReceipt> {
    let token: string;
    try { token = await this.installationToken(repo); }
    catch (error) { throw new DispatchNotSentError(`没取到 GitHub App 安装令牌，派发请求没有发出：${(error as Error).message}`); }
    let response;
    try {
      response = await this.api<{ workflow_run_id: number }>('POST', `/repos/${repo.owner}/${repo.repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
        `Bearer ${token}`, { ref, inputs, return_run_details: true });
    } catch (error) {
      if (!(error instanceof CodeHostError) && failedBeforeRequest(error)) {
        throw new DispatchNotSentError(`连接 GitHub 失败，派发请求没有发出：${(error as Error).message}`);
      }
      throw error;
    }
    const { status, data } = response;
    if (status === 404) throw new CodeHostError(404, '找不到发布工作流');
    if (status !== 200 || !Number.isSafeInteger(data?.workflow_run_id) || data.workflow_run_id < 1) throw new Error(`GitHub 未返回派发运行编号（HTTP ${status}）`);
    return { runId: data.workflow_run_id };
  }

  async getWorkflowRun(repo: RepoRef, runId: number): Promise<WorkflowRun> {
    const { status, data } = await this.repoApi<GitHubRun>(repo, 'GET', `/actions/runs/${runId}`);
    if (status !== 200) throw new CodeHostError(status, `找不到运行 ${runId}`);
    return toRun(data);
  }

  async getPullRequest(repo: RepoRef, number: number): Promise<PullRequestState> {
    const { status, data } = await this.repoApi<{
      number: number; html_url: string; state: 'open' | 'closed'; merged: boolean; draft: boolean;
      head: { sha: string }; base: { sha: string; ref: string }; mergeable: boolean | null; merge_commit_sha: string | null; node_id: string;
    }>(repo, 'GET', `/pulls/${number}`);
    if (status === 404) throw new CodeHostError(404, `PR #${number} 不存在`);
    return {
      number: data.number, url: data.html_url, state: data.state, merged: data.merged, draft: data.draft,
      headSha: data.head.sha, baseBranch: data.base?.ref, nodeId: data.node_id,
      ...(!data.merged && data.mergeable === true && data.merge_commit_sha && data.base ? { mergeCandidate: { sha: data.merge_commit_sha, baseSha: data.base.sha, baseBranch: data.base.ref } } : {}),
      ...(data.merged && data.merge_commit_sha ? { mergeCommitSha: data.merge_commit_sha } : {}),
    };
  }

  async markReadyForReview(repo: RepoRef, pr: PullRequestState): Promise<void> {
    if (!pr.draft) return;
    // REST 不支持草稿转可审阅，只能走 GraphQL
    const token = await this.installationToken(repo);
    const { data } = await this.api<{ errors?: Array<{ message: string }> }>('POST', '/graphql', `Bearer ${token}`, {
      query: 'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }',
      variables: { id: pr.nodeId },
    });
    if (data?.errors?.length) throw new CodeHostError(422, `草稿 PR 转为可审阅失败：${data.errors.map(e => e.message).join('；')}`);
  }

  async mergePullRequest(repo: RepoRef, number: number, expectedHeadSha: string, method: MergeMethod): Promise<{ sha: string }> {
    const { data } = await this.repoApi<{ sha: string; merged: boolean; message: string }>(repo, 'PUT', `/pulls/${number}/merge`, {
      sha: expectedHeadSha, merge_method: method,
    });
    if (!data?.merged) throw new CodeHostError(409, `合并 PR #${number} 失败：${data?.message ?? '未知原因'}`);
    return { sha: data.sha };
  }

  async branchHead(repo: RepoRef, branch: string): Promise<string | undefined> {
    const { status, data } = await this.repoApi<{ object: { sha: string } }>(repo, 'GET', `/git/ref/heads/${branch}`);
    return status === 404 ? undefined : data.object.sha;
  }

  async pushBranch(repo: RepoRef, mirror: string, branch: string, head?: string): Promise<void> {
    await this.gitWithToken(repo, mirror, url => ['push', '--quiet', '--no-follow-tags', '--recurse-submodules=no', url, `${head ?? `refs/heads/${branch}`}:refs/heads/${branch}`], `推送 ${branch}`);
  }

  async fetchBranches(repo: RepoRef, gitDir: string): Promise<void> {
    await this.gitWithToken(repo, gitDir, url => ['fetch', '--quiet', '--prune', url, '+refs/heads/*:refs/heads/*'], `同步 ${repo.owner}/${repo.repo}`);
  }

  async fetchBranchObjects(repo: RepoRef, gitDir: string, branch: string): Promise<void> {
    await this.gitWithToken(repo, gitDir, url => ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', url, `refs/heads/${branch}`], `读取目标分支 ${branch}`);
  }

  /**
   * 带安装令牌执行访问远端仓库的 git 命令。
   * @param args 按仓库地址生成的 git 参数（地址里不含令牌）
   * @param action 失败时错误信息里的动作描述
   */
  private async gitWithToken(repo: RepoRef, cwd: string, args: (url: string) => string[], action: string): Promise<void> {
    const token = await this.installationToken(repo);
    const url = `${this.options.gitBaseUrl.replace(/\/$/, '')}/${repo.owner}/${repo.repo}.git`;
    const header = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
    await new Promise<void>((resolve, reject) => {
      execFile('git', args(url), {
        cwd,
        // 令牌只经环境变量传给 git，不进入命令行参数（ps 可见）和仓库配置
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: header },
      }, (error, _stdout, stderr) => {
        if (error) reject(new Error(`${action} 失败：${String(stderr).replaceAll(token, '***').trim() || error.message}`));
        else resolve();
      });
    });
  }

  async findOpenPullRequest(repo: RepoRef, branch: string, base?: string): Promise<PullRequestInfo | undefined> {
    const { data } = await this.repoApi<Array<{ number: number; html_url: string }>>(
      repo, 'GET', `/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${branch}`)}${base ? `&base=${encodeURIComponent(base)}` : ''}`,
    );
    const [first] = data ?? [];
    return first ? { number: first.number, url: first.html_url } : undefined;
  }

  async createDraftPullRequest(repo: RepoRef, input: { branch: string; base: string; title: string; body: string }): Promise<PullRequestInfo> {
    const { data } = await this.repoApi<{ number: number; html_url: string }>(repo, 'POST', '/pulls', {
      title: input.title, head: input.branch, base: input.base, body: input.body, draft: true,
    });
    return { number: data.number, url: data.html_url };
  }

  async updatePullRequest(repo: RepoRef, number: number, input: { title: string; body: string }): Promise<PullRequestInfo> {
    const { data } = await this.repoApi<{ number: number; html_url: string }>(repo, 'PATCH', `/pulls/${number}`, input);
    return { number: data.number, url: data.html_url };
  }

  async commentOnPullRequest(repo: RepoRef, number: number, body: string): Promise<void> {
    // PR 的普通评论走 Issue 评论接口
    await this.repoApi(repo, 'POST', `/issues/${number}/comments`, { body });
  }

  async closePullRequest(repo: RepoRef, number: number): Promise<void> {
    await this.repoApi(repo, 'PATCH', `/pulls/${number}`, { state: 'closed' });
  }

  async deleteBranch(repo: RepoRef, branch: string): Promise<void> {
    try {
      // 404 由 api 直接返回；分支不存在时 GitHub 返回 422 Reference does not exist，同样视为已删除
      await this.repoApi(repo, 'DELETE', `/git/refs/heads/${branch}`);
    } catch (error) {
      if (!(error instanceof CodeHostError && error.status === 422)) throw error;
    }
  }
}

/**
 * 按配置与环境变量创建 GitHub App 适配器。
 * @returns 适配器；凭证不全或私钥读不出时返回不可用原因（只提环境变量名，不提值）
 */
export function githubCodeHostFromEnv(
  github: TaskCenterConfig['github'],
  env: NodeJS.ProcessEnv = process.env,
): { host: CodeHost } | { unavailable: string } {
  const appId = env[github.appIdEnv];
  const keyPath = env[github.privateKeyPathEnv];
  if (!appId || !keyPath) {
    return { unavailable: `未配置 GitHub App：请在 .env 中设置 ${github.appIdEnv} 与 ${github.privateKeyPathEnv}` };
  }
  let privateKey: string;
  try {
    privateKey = readFileSync(keyPath, 'utf8');
  } catch (error) {
    return { unavailable: `读取 GitHub App 私钥失败（${github.privateKeyPathEnv}）：${(error as Error).message}` };
  }
  return { host: new GitHubAppCodeHost({ apiBaseUrl: github.apiBaseUrl, gitBaseUrl: github.gitBaseUrl, appId, privateKey }) };
}
