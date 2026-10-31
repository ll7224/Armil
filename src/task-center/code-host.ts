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
export function codeHostUnavailable(codeHost: CodeHost | string, repo: RepoRef): string | undefined {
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
  checks: Array<{ name: string; conclusion: string; url?: string }>;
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
  /** 已合并时的合并提交 */
  mergeCommitSha?: string;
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
  /** 触发者登录名（App 触发时为 <slug>[bot]） */
  actor?: string;
}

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

/** 某用户在仓库中的角色；不是协作者时为 none */
export type RepoRole = 'admin' | 'maintain' | 'write' | 'triage' | 'read' | 'none';

/** 合并方式 */
export type MergeMethod = 'merge' | 'squash' | 'rebase';

export interface CodeHost {
  /** 仓库的稳定 id：仓库改名或转移后不变，用于候选的唯一标识 */
  repositoryId(repo: RepoRef): Promise<string>;
  /** 在 since 之后（含）更新过的 Issue，按更新时间升序；不含 PR。since 缺省时返回全部 */
  listIssuesUpdatedSince(repo: RepoRef, since?: string): Promise<IssueInfo[]>;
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
  /** 列出仓库的全部工作流 */
  listWorkflows(repo: RepoRef): Promise<WorkflowInfo[]>;
  /** 读取某个引用上的工作流文件；不存在返回 undefined */
  getWorkflowFile(repo: RepoRef, path: string, ref: string): Promise<WorkflowFile | undefined>;
  /** 手动触发工作流（workflow_dispatch） */
  dispatchWorkflow(repo: RepoRef, workflow: string, ref: string, inputs: Record<string, string>): Promise<void>;
  /** 某工作流在某时间之后由手动触发产生的运行，新的在前 */
  listDispatchRuns(repo: RepoRef, workflow: string, createdAfter: string): Promise<WorkflowRun[]>;
  getWorkflowRun(repo: RepoRef, runId: number): Promise<WorkflowRun>;
  /** 某提交上全部 CI 检查的当前状态（GitHub 上即 check runs） */
  ciStatus(repo: RepoRef, sha: string): Promise<CiStatus>;
  /** 远端分支当前指向的提交；分支不存在返回 undefined */
  branchHead(repo: RepoRef, branch: string): Promise<string | undefined>;
  /** 把本地镜像仓库的分支推送到远端同名分支（非强制推送） */
  pushBranch(repo: RepoRef, mirror: string, branch: string): Promise<void>;
  /** 把远端全部分支同步到本地裸仓库的同名分支（强制更新，并删除远端已不存在的分支），用于自动克隆的项目 */
  fetchBranches(repo: RepoRef, gitDir: string): Promise<void>;
  /** 以该分支为源、仍处于打开状态的 PR */
  findOpenPullRequest(repo: RepoRef, branch: string): Promise<PullRequestInfo | undefined>;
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
  async listWorkflows(repo: RepoRef) { return this.forRepo(repo).listWorkflows(repo); }
  async getWorkflowFile(repo: RepoRef, path: string, ref: string) { return this.forRepo(repo).getWorkflowFile(repo, path, ref); }
  async dispatchWorkflow(repo: RepoRef, workflow: string, ref: string, inputs: Record<string, string>) { return this.forRepo(repo).dispatchWorkflow(repo, workflow, ref, inputs); }
  async listDispatchRuns(repo: RepoRef, workflow: string, createdAfter: string) { return this.forRepo(repo).listDispatchRuns(repo, workflow, createdAfter); }
  async getWorkflowRun(repo: RepoRef, runId: number) { return this.forRepo(repo).getWorkflowRun(repo, runId); }
  async ciStatus(repo: RepoRef, sha: string) { return this.forRepo(repo).ciStatus(repo, sha); }
  async branchHead(repo: RepoRef, branch: string) { return this.forRepo(repo).branchHead(repo, branch); }
  async pushBranch(repo: RepoRef, mirror: string, branch: string) { return this.forRepo(repo).pushBranch(repo, mirror, branch); }
  async fetchBranches(repo: RepoRef, gitDir: string) { return this.forRepo(repo).fetchBranches(repo, gitDir); }
  async findOpenPullRequest(repo: RepoRef, branch: string) { return this.forRepo(repo).findOpenPullRequest(repo, branch); }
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

export interface GitHubAppOptions {
  apiBaseUrl: string;
  gitBaseUrl: string;
  appId: string;
  /** PEM 格式的 App 私钥内容 */
  privateKey: string;
  fetchImpl?: typeof fetch;
}

const base64url = (input: string | Buffer) => Buffer.from(input).toString('base64url');

/** GitHub 工作流运行的原始字段 */
interface GitHubRun {
  id: number; html_url: string; status: string; conclusion: string | null; head_sha: string; created_at: string;
  triggering_actor?: { login: string };
}

function toRun(run: GitHubRun): WorkflowRun {
  return {
    id: run.id, url: run.html_url, status: run.status, conclusion: run.conclusion, headSha: run.head_sha, createdAt: run.created_at,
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

  async listIssuesUpdatedSince(repo: RepoRef, since?: string): Promise<IssueInfo[]> {
    const issues: IssueInfo[] = [];
    // 单次同步最多翻 10 页（1000 条），其余留给下一轮：游标只推进到已处理的最后一条
    for (let page = 1; page <= 10; page++) {
      const query = `state=all&sort=updated&direction=asc&per_page=100&page=${page}${since ? `&since=${encodeURIComponent(since)}` : ''}`;
      const { data } = await this.repoApi<Array<{
        number: number; html_url: string; title: string; body: string | null; state: 'open' | 'closed'; updated_at: string;
        user: { login: string } | null; labels: Array<string | { name?: string }>; pull_request?: unknown;
      }>>(repo, 'GET', `/issues?${query}`);
      for (const issue of data ?? []) {
        // GitHub 的 Issue 列表也包含 PR，排除掉
        if (issue.pull_request) continue;
        issues.push({
          number: issue.number, url: issue.html_url, title: issue.title, body: issue.body ?? '', state: issue.state,
          updatedAt: issue.updated_at, author: issue.user?.login ?? 'ghost',
          labels: issue.labels.map(label => (typeof label === 'string' ? label : label.name ?? '')).filter(Boolean),
        });
      }
      if ((data ?? []).length < 100) break;
    }
    return issues;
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
    const { data } = await this.repoApi<{ check_runs: Array<{ name: string; status: string; conclusion: string | null; details_url?: string; html_url?: string }> }>(
      repo, 'GET', `/commits/${sha}/check-runs?per_page=100`,
    );
    return summarizeChecks((data?.check_runs ?? []).map(run => ({
      name: run.name,
      conclusion: run.status === 'completed' ? (run.conclusion ?? 'failure') : 'pending',
      url: run.details_url ?? run.html_url,
    })));
  }

  async listWorkflows(repo: RepoRef): Promise<WorkflowInfo[]> {
    const { data } = await this.repoApi<{ workflows: Array<{ path: string; name: string }> }>(repo, 'GET', '/actions/workflows?per_page=100');
    return (data?.workflows ?? []).map(workflow => ({ path: workflow.path, name: workflow.name }));
  }

  async getWorkflowFile(repo: RepoRef, path: string, ref: string): Promise<WorkflowFile | undefined> {
    const { status, data } = await this.repoApi<{ content: string; encoding: string; sha: string }>(
      repo, 'GET', `/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`,
    );
    if (status === 404) return undefined;
    return { content: Buffer.from(data.content, data.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8'), sha: data.sha };
  }

  async dispatchWorkflow(repo: RepoRef, workflow: string, ref: string, inputs: Record<string, string>): Promise<void> {
    await this.repoApi(repo, 'POST', `/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, { ref, inputs });
  }

  async listDispatchRuns(repo: RepoRef, workflow: string, createdAfter: string): Promise<WorkflowRun[]> {
    const { data } = await this.repoApi<{ workflow_runs: GitHubRun[] }>(
      repo, 'GET', `/actions/workflows/${encodeURIComponent(workflow)}/runs?event=workflow_dispatch&per_page=20&created=${encodeURIComponent(`>=${createdAfter}`)}`,
    );
    return (data?.workflow_runs ?? []).map(toRun);
  }

  async getWorkflowRun(repo: RepoRef, runId: number): Promise<WorkflowRun> {
    const { data } = await this.repoApi<GitHubRun>(repo, 'GET', `/actions/runs/${runId}`);
    return toRun(data);
  }

  async getPullRequest(repo: RepoRef, number: number): Promise<PullRequestState> {
    const { status, data } = await this.repoApi<{
      number: number; html_url: string; state: 'open' | 'closed'; merged: boolean; draft: boolean;
      head: { sha: string }; merge_commit_sha: string | null; node_id: string;
    }>(repo, 'GET', `/pulls/${number}`);
    if (status === 404) throw new CodeHostError(404, `PR #${number} 不存在`);
    return {
      number: data.number, url: data.html_url, state: data.state, merged: data.merged, draft: data.draft,
      headSha: data.head.sha, nodeId: data.node_id,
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

  async pushBranch(repo: RepoRef, mirror: string, branch: string): Promise<void> {
    await this.gitWithToken(repo, mirror, url => ['push', '--quiet', url, `refs/heads/${branch}:refs/heads/${branch}`], `推送 ${branch}`);
  }

  async fetchBranches(repo: RepoRef, gitDir: string): Promise<void> {
    await this.gitWithToken(repo, gitDir, url => ['fetch', '--quiet', '--prune', url, '+refs/heads/*:refs/heads/*'], `同步 ${repo.owner}/${repo.repo}`);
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

  async findOpenPullRequest(repo: RepoRef, branch: string): Promise<PullRequestInfo | undefined> {
    const { data } = await this.repoApi<Array<{ number: number; html_url: string }>>(
      repo, 'GET', `/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${branch}`)}`,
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
