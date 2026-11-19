/**
 * GitLab 代码平台适配器 (GitLab Code Host)
 *
 * 按设计文档 D23 以项目访问令牌（Maintainer，权限范围 api + write_repository）操作单个 GitLab 项目：
 * - 支持 GitLab.com 与自建实例；自建实例可指定内部 CA 证书文件，只在系统根证书之外追加信任，不跳过校验；
 * - 令牌只在核心使用：接口请求放在 PRIVATE-TOKEN 头里，git 推送 / 拉取经环境变量注入 HTTP 头，
 *   不出现在命令行参数、仓库配置或 Worker 容器里；
 * - 「PR」在 GitLab 上是 MR（以 iid 编号）；草稿用标题前缀 Draft: 表示，更新正文时保持草稿状态。
 * #99 实现交付与清理用到的方法，#100 实现 CI 核对（头提交的流水线）与合并（取消草稿后带期望头提交合并）；
 * 发布与 Issue 收录见 #101、#102，在那之前调用会给出明确的「尚未支持」。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import {
  CodeHostError, summarizeChecks,
  type CiStatus, type CodeHost, type IssueFeed, type MergeMethod, type PullRequestInfo, type PullRequestState, type RepoRef, type RepoRole,
  type DispatchReceipt, type WorkflowFile, type WorkflowInfo, type WorkflowRun,
} from './code-host.js';

/** 草稿 MR 的标题前缀（GitLab 以它识别草稿） */
const DRAFT_PREFIX = 'Draft: ';
/** GitLab 访问级别 → 名称（D23） */
const ACCESS_LEVELS: Record<number, string> = { 10: 'Guest', 15: 'Planner', 20: 'Reporter', 30: 'Developer', 40: 'Maintainer', 50: 'Owner' };
/** D23 要求的令牌权限范围 */
const REQUIRED_SCOPES = ['api', 'write_repository'];

export interface GitLabHostOptions {
  /** 实例主机名，例如 gitlab.com 或 gitlab.example.com */
  host: string;
  /** 接口地址前缀，缺省 https://<host>/api/v4 */
  apiBaseUrl?: string;
  /** git 地址前缀，缺省 https://<host>；仓库地址为 <gitBaseUrl>/<命名空间>/<项目>.git（测试中可指向 file://） */
  gitBaseUrl?: string;
  /** 项目访问令牌 */
  token: string;
  /** 自建实例的 CA 证书文件（PEM），在系统根证书之外追加信任 */
  caFile?: string;
  /** 存放「系统根证书 + 内部 CA」合并文件的目录（git 推送时使用） */
  dataDir?: string;
}

/** 令牌与项目访问的检查结果（接入页「检查访问」与到期提醒共用） */
export interface GitLabAccess {
  ok: boolean;
  message: string;
  /** 令牌到期日（YYYY-MM-DD）；读不到时为 undefined */
  expiresAt?: string;
}

/** GitLab 的 MR（接口返回的部分字段） */
interface GitLabMergeRequest {
  target_branch: string;
  iid: number;
  web_url: string;
  state: 'opened' | 'closed' | 'merged' | 'locked';
  draft?: boolean;
  work_in_progress?: boolean;
  sha: string;
  merge_commit_sha?: string | null;
  squash_commit_sha?: string | null;
  title: string;
  /** MR 头提交的流水线（含运行在临时合并提交上的「合并结果」流水线） */
  head_pipeline?: GitLabPipeline | null;
}

/** GitLab 的流水线（接口返回的部分字段） */
interface GitLabPipeline {
  id: number;
  sha: string;
  ref: string;
  status: string;
  source?: string;
  web_url?: string;
}

/**
 * 流水线状态 → 检查结论（与 summarizeChecks 的约定一致）：
 * - 仍在进行（含等待手动作业的 manual、定时的 scheduled）→ pending，超时后由 CI 核对转待人处理；
 * - success → success；skipped → skipped（视为通过）；failed、canceled → 未通过。
 * 允许失败（allow_failure）的作业不影响流水线结论，由 GitLab 自己汇总。
 */
function pipelineConclusion(status: string): string {
  if (status === 'success') return 'success';
  if (status === 'skipped') return 'skipped';
  if (status === 'failed' || status === 'canceled') return status === 'failed' ? 'failure' : 'cancelled';
  return 'pending';
}

/** 尚未支持的方法统一的错误（以被拒绝的 Promise 返回，与其他方法一致）：说明由哪个 Issue 实现 */
const notYet = (what: string, issue: string): Promise<never> =>
  Promise.reject(new CodeHostError(501, `GitLab 尚未支持${what}（见 ${issue}）`));

export class GitLabCodeHost implements CodeHost {
  private readonly apiBaseUrl: string;
  private readonly gitBaseUrl: string;
  /** 追加了内部 CA 的信任列表；没有配置 CA 时为 undefined（用系统根证书） */
  private readonly ca?: string[];

  constructor(private readonly options: GitLabHostOptions) {
    this.apiBaseUrl = (options.apiBaseUrl ?? `https://${options.host}/api/v4`).replace(/\/+$/, '');
    this.gitBaseUrl = (options.gitBaseUrl ?? `https://${options.host}`).replace(/\/+$/, '');
    this.ca = options.caFile ? [...rootCertificates, readFileSync(options.caFile, 'utf8')] : undefined;
  }

  /** 项目在接口路径里的标识：URL 编码后的「命名空间/项目」 */
  private projectPath(repo: RepoRef): string {
    return `/projects/${encodeURIComponent(`${repo.owner}/${repo.repo}`)}`;
  }

  /**
   * 调用 GitLab REST API；404 由调用方按需处理，其余非 2xx 抛出可展示的错误（不含令牌）。
   * 用 node:https 而不是 fetch，以便在系统根证书之外追加内部 CA。
   */
  private api<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
    const url = new URL(`${this.apiBaseUrl}${path}`);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = send(url, {
        method,
        headers: { 'private-token': this.options.token, accept: 'application/json', ...(payload ? { 'content-type': 'application/json' } : {}) },
        ...(this.ca && url.protocol === 'https:' ? { ca: this.ca } : {}),
        timeout: 30_000,
      }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          let data: unknown;
          try { data = text ? JSON.parse(text) : undefined; } catch { data = text; }
          if (status >= 200 && status < 300 || status === 404) return resolve({ status, data: data as T });
          const detail = typeof data === 'object' && data ? JSON.stringify((data as { message?: unknown; error?: unknown }).message ?? (data as { error?: unknown }).error ?? data) : String(data ?? '');
          const reason = status === 401 ? `GitLab 令牌无效或已过期（${this.options.host}）`
            : status === 403 ? `GitLab 令牌权限不足（${this.options.host}），需要 Maintainer 角色与 api 权限范围`
            : `GitLab API ${method} ${url.pathname} 失败（${status}）：${detail.replaceAll(this.options.token, '***').slice(0, 300)}`;
          reject(new CodeHostError(status, reason));
        });
      });
      req.on('timeout', () => req.destroy(new Error('请求超时')));
      req.on('error', error => reject(new CodeHostError(502, `无法访问 GitLab（${this.options.host}）：${error.message}`)));
      if (payload) req.write(payload);
      req.end();
    });
  }

  async repositoryId(repo: RepoRef): Promise<string> {
    const { status, data } = await this.api<{ id: number }>('GET', this.projectPath(repo));
    if (status === 404) throw new CodeHostError(404, `GitLab 项目不存在或令牌无权访问：${repo.owner}/${repo.repo}`);
    return String(data.id);
  }

  async branchHead(repo: RepoRef, branch: string): Promise<string | undefined> {
    const { status, data } = await this.api<{ commit: { id: string } }>('GET', `${this.projectPath(repo)}/repository/branches/${encodeURIComponent(branch)}`);
    return status === 404 ? undefined : data.commit.id;
  }

  async pushBranch(repo: RepoRef, mirror: string, branch: string, head?: string): Promise<void> {
    await this.git(repo, mirror, url => ['push', '--quiet', '--no-follow-tags', '--recurse-submodules=no', url, `${head ?? `refs/heads/${branch}`}:refs/heads/${branch}`], `推送 ${branch}`);
  }

  async fetchBranches(repo: RepoRef, gitDir: string): Promise<void> {
    await this.git(repo, gitDir, url => ['fetch', '--quiet', '--prune', url, '+refs/heads/*:refs/heads/*'], `同步 ${repo.owner}/${repo.repo}`);
  }

  async fetchBranchObjects(repo: RepoRef, gitDir: string, branch: string): Promise<void> {
    await this.git(repo, gitDir, url => ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', url, `refs/heads/${branch}`], `读取目标分支 ${branch}`);
  }

  async findOpenPullRequest(repo: RepoRef, branch: string, base?: string): Promise<PullRequestInfo | undefined> {
    const { data } = await this.api<GitLabMergeRequest[]>('GET', `${this.projectPath(repo)}/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}${base ? `&target_branch=${encodeURIComponent(base)}` : ''}`);
    const [first] = Array.isArray(data) ? data : [];
    return first ? { number: first.iid, url: first.web_url } : undefined;
  }

  async createDraftPullRequest(repo: RepoRef, input: { branch: string; base: string; title: string; body: string }): Promise<PullRequestInfo> {
    const { data } = await this.api<GitLabMergeRequest>('POST', `${this.projectPath(repo)}/merge_requests`, {
      source_branch: input.branch, target_branch: input.base, title: `${DRAFT_PREFIX}${input.title}`, description: input.body, remove_source_branch: false,
    });
    return { number: data.iid, url: data.web_url };
  }

  /** 更新标题与正文；仍是草稿时保留 Draft: 前缀，已转为可审阅的不再加回 */
  async updatePullRequest(repo: RepoRef, number: number, input: { title: string; body: string }): Promise<PullRequestInfo> {
    const current = await this.mergeRequest(repo, number);
    const { data } = await this.api<GitLabMergeRequest>('PUT', `${this.projectPath(repo)}/merge_requests/${number}`, {
      title: isDraft(current) ? `${DRAFT_PREFIX}${input.title}` : input.title, description: input.body,
    });
    return { number: data.iid, url: data.web_url };
  }

  async getPullRequest(repo: RepoRef, number: number): Promise<PullRequestState> {
    const mr = await this.mergeRequest(repo, number);
    const mergeCommitSha = mr.state === 'merged' ? mergedSha(mr) : undefined;
    return {
      number: mr.iid, url: mr.web_url, state: mr.state === 'opened' || mr.state === 'locked' ? 'open' : 'closed', merged: mr.state === 'merged',
      baseBranch: mr.target_branch, draft: isDraft(mr), headSha: mr.sha, ...(mergeCommitSha ? { mergeCommitSha } : {}),
    };
  }

  async commentOnPullRequest(repo: RepoRef, number: number, body: string): Promise<void> {
    await this.api('POST', `${this.projectPath(repo)}/merge_requests/${number}/notes`, { body });
  }

  async closePullRequest(repo: RepoRef, number: number): Promise<void> {
    await this.api('PUT', `${this.projectPath(repo)}/merge_requests/${number}`, { state_event: 'close' });
  }

  /** 删除远端分支；分支已不存在（404）时视为成功 */
  async deleteBranch(repo: RepoRef, branch: string): Promise<void> {
    await this.api('DELETE', `${this.projectPath(repo)}/repository/branches/${encodeURIComponent(branch)}`);
  }

  /**
   * 头提交的 CI 状态（#100）：该提交上每种来源（push、merge_request_event、external 等）最新一次流水线各算一项检查；
   * 再加上 MR 的头流水线，覆盖运行在临时合并提交上的「合并结果」流水线。外部系统写入的提交状态也归在 external 流水线里。
   * 没有任何流水线时为 none，由 CI 核对按宽限期放行；YAML 写错的流水线以 failed 出现，不会被当成没有 CI。
   */
  async ciStatus(repo: RepoRef, sha: string): Promise<CiStatus> {
    const { data } = await this.api<GitLabPipeline[]>('GET', `${this.projectPath(repo)}/pipelines?sha=${encodeURIComponent(sha)}&order_by=id&sort=desc&per_page=50`);
    const latest = new Map<string, GitLabPipeline>();
    for (const pipeline of Array.isArray(data) ? data : []) {
      const key = `${pipeline.source ?? 'unknown'}:${pipeline.ref}`;
      if (!latest.has(key)) latest.set(key, pipeline);
    }
    for (const pipeline of await this.mergeRequestHeadPipelines(repo, sha)) {
      if (![...latest.values()].some(item => item.id === pipeline.id)) latest.set(`head:${pipeline.id}`, pipeline);
    }
    const checks = [...latest.values()].map(pipeline => ({
      name: `流水线 #${pipeline.id}（${pipeline.source ?? pipeline.ref}）`,
      conclusion: pipelineConclusion(pipeline.status),
      ...(pipeline.web_url ? { url: pipeline.web_url } : {}),
    }));
    const status = summarizeChecks(checks);
    const previewUrl = status.state === 'success' ? await this.previewUrl(repo, sha) : undefined;
    return previewUrl ? { ...status, previewUrl } : status;
  }

  /** 头提交为 sha 的打开 MR 的头流水线（合并结果流水线的提交是临时合并提交，按 sha 查不到） */
  private async mergeRequestHeadPipelines(repo: RepoRef, sha: string): Promise<GitLabPipeline[]> {
    const { data } = await this.api<Array<{ iid: number; sha: string; state: string }>>('GET', `${this.projectPath(repo)}/repository/commits/${encodeURIComponent(sha)}/merge_requests`);
    const pipelines: GitLabPipeline[] = [];
    for (const mr of (Array.isArray(data) ? data : []).filter(item => item.state === 'opened' && item.sha === sha)) {
      const detail = await this.mergeRequest(repo, mr.iid);
      if (detail.head_pipeline && detail.sha === sha) pipelines.push(detail.head_pipeline);
    }
    return pipelines;
  }

  /** 预览环境：该提交成功部署、名称含 preview 或 review 的环境地址；读不到时不影响 CI 结论 */
  private async previewUrl(repo: RepoRef, sha: string): Promise<string | undefined> {
    try {
      const { data } = await this.api<Array<{ sha: string; status: string; environment?: { name: string; external_url?: string | null } }>>(
        'GET', `${this.projectPath(repo)}/deployments?status=success&order_by=id&sort=desc&per_page=50`);
      const hit = (Array.isArray(data) ? data : []).find(item => item.sha === sha && /preview|review/i.test(item.environment?.name ?? '') && item.environment?.external_url);
      return hit?.environment?.external_url ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** 草稿转可审阅：去掉标题里的草稿前缀（GitLab 以标题前缀标记草稿）；已可审阅时不做任何事 */
  async markReadyForReview(repo: RepoRef, pr: PullRequestState): Promise<void> {
    if (!pr.draft) return;
    const current = await this.mergeRequest(repo, pr.number);
    if (!isDraft(current)) return;
    let title = current.title;
    while (DRAFT_TITLE.test(title)) title = title.replace(DRAFT_TITLE, '');
    await this.api('PUT', `${this.projectPath(repo)}/merge_requests/${pr.number}`, { title: title || current.title });
    if (isDraft(await this.mergeRequest(repo, pr.number))) throw new CodeHostError(422, `MR !${pr.number} 转为可审阅失败：GitLab 仍把它标为草稿`);
  }

  /**
   * 带期望头提交合并（#100）：sha 与 MR 当前头提交不一致时 GitLab 返回 409，不会合并别的提交。
   * GitLab 的合并方式（合并提交 / 半线性 / 快进）是项目设置，请求只能选是否压缩：squash → 压缩，merge → 不压缩；
   * rebase 无法按请求选择，配置校验已拒绝。返回目标分支上的结果提交：合并提交，没有时为压缩提交，快进合并时为头提交。
   */
  async mergePullRequest(repo: RepoRef, number: number, expectedHeadSha: string, method: MergeMethod): Promise<{ sha: string }> {
    if (method === 'rebase') throw new CodeHostError(422, 'GitLab 不支持按请求选择 rebase 合并，请在项目配置里改用 merge 或 squash，并在 GitLab 项目设置里选择合并方式');
    let merged: GitLabMergeRequest;
    try {
      ({ data: merged } = await this.api<GitLabMergeRequest>('PUT', `${this.projectPath(repo)}/merge_requests/${number}/merge`, {
        sha: expectedHeadSha, squash: method === 'squash',
      }));
    } catch (error) {
      if (!(error instanceof CodeHostError)) throw error;
      const reason = error.status === 409 ? '头提交已变化，GitLab 拒绝合并旧提交'
        : error.status === 405 ? 'MR 当前不可合并（可能仍是草稿、流水线未通过、缺少审批或分支受保护）'
        : error.status === 406 ? 'MR 有冲突，无法合并'
        : error.status === 422 ? `GitLab 拒绝合并：${error.message}`
        : undefined;
      if (!reason || error.status === 401 || error.status === 403) throw error;
      throw new CodeHostError(error.status, `合并 MR !${number} 失败：${reason}`);
    }
    // 合并通常同步完成；偶尔接口先返回、状态稍后才变为 merged，短暂等待后再确认
    for (let attempt = 0; merged?.state !== 'merged' && attempt < 5; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 1_000));
      merged = await this.mergeRequest(repo, number);
    }
    if (merged?.state !== 'merged') throw new CodeHostError(409, `合并 MR !${number} 失败：GitLab 没有完成合并（当前状态 ${merged?.state ?? '未知'}）`);
    return { sha: mergedSha(merged) };
  }

  // —— 以下由 #101、#102 实现 ——
  verifyMergeCandidate(): Promise<string> { return notYet('发布门禁', '#101'); }
  pinRelease(): Promise<string> { return notYet('发布门禁', '#101'); }
  listWorkflows(): Promise<WorkflowInfo[]> { return notYet('发布门禁', '#101'); }
  getWorkflowFile(): Promise<WorkflowFile | undefined> { return notYet('发布门禁', '#101'); }
  dispatchWorkflow(): Promise<DispatchReceipt> { return notYet('发布门禁', '#101'); }
  deploymentReceipt(): Promise<number | undefined> { return notYet('发布门禁', '#101'); }
  getWorkflowRun(): Promise<WorkflowRun> { return notYet('发布门禁', '#101'); }
  listIssuesUpdatedSince(): Promise<IssueFeed> { return notYet('Issue 收录', '#102'); }
  userRole(): Promise<RepoRole> { return notYet('Issue 收录的来源授权', '#102'); }

  /**
   * 「检查访问」（D23）：令牌有效、未过期，角色为 Maintainer 及以上，权限范围含 api 与 write_repository，
   * 项目与目标分支都能读到；同时给出令牌到期日。读不到令牌信息时只核对项目与分支。
   */
  async inspectAccess(repo: RepoRef, baseBranch: string): Promise<GitLabAccess> {
    const label = `${repo.owner}/${repo.repo}`;
    try {
      const self = await this.api<{ active?: boolean; revoked?: boolean; scopes?: string[]; expires_at?: string | null; user_id?: number }>('GET', '/personal_access_tokens/self');
      const token = self.status === 404 ? undefined : self.data;
      const expiresAt = token?.expires_at ?? undefined;
      const problems: string[] = [];
      if (token && (token.active === false || token.revoked)) problems.push('令牌已失效或已吊销');
      const missing = REQUIRED_SCOPES.filter(scope => token?.scopes && !token.scopes.includes(scope));
      if (missing.length) problems.push(`缺少权限范围 ${missing.join('、')}`);
      const project = await this.api<{ id: number }>('GET', this.projectPath(repo));
      if (project.status === 404) return { ok: false, message: `找不到 GitLab 项目 ${label}，或令牌无权访问`, ...(expiresAt ? { expiresAt } : {}) };
      if (token?.user_id !== undefined) {
        const member = await this.api<{ access_level?: number }>('GET', `${this.projectPath(repo)}/members/all/${token.user_id}`);
        const level = member.status === 404 ? undefined : member.data.access_level;
        if (level === undefined || level < 40) problems.push(`令牌角色为 ${level === undefined ? '非成员' : ACCESS_LEVELS[level] ?? level}，需要 Maintainer 及以上`);
      }
      if (!(await this.branchHead(repo, baseBranch))) problems.push(`目标分支 ${baseBranch} 不存在`);
      const expiry = expiresAt ? `，令牌 ${expiresAt} 到期` : token ? '' : '（读不到令牌信息，请在接入页填写到期日）';
      return problems.length
        ? { ok: false, message: `GitLab 项目 ${label}：${problems.join('；')}${expiry}`, ...(expiresAt ? { expiresAt } : {}) }
        : { ok: true, message: `可以访问 GitLab 项目 ${label}${expiry}`, ...(expiresAt ? { expiresAt } : {}) };
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
  }

  /** 令牌的到期日（YYYY-MM-DD）；读不到令牌信息或没有到期日时为 undefined */
  async tokenExpiry(): Promise<string | undefined> {
    const { status, data } = await this.api<{ expires_at?: string | null }>('GET', '/personal_access_tokens/self');
    return status === 404 ? undefined : data.expires_at ?? undefined;
  }

  private async mergeRequest(repo: RepoRef, number: number): Promise<GitLabMergeRequest> {
    const { status, data } = await this.api<GitLabMergeRequest>('GET', `${this.projectPath(repo)}/merge_requests/${number}`);
    if (status === 404) throw new CodeHostError(404, `MR !${number} 不存在`);
    return data;
  }

  /**
   * 带令牌执行 git：令牌经 http.extraHeader 注入（Basic，用户名任意、密码为令牌），不进命令行与仓库配置；
   * 配置了内部 CA 时，只对这个实例的地址指定「系统根证书 + 内部 CA」的合并证书文件。
   */
  private git(repo: RepoRef, cwd: string, args: (url: string) => string[], action: string): Promise<void> {
    const url = `${this.gitBaseUrl}/${repo.owner}/${repo.repo}.git`;
    const header = `AUTHORIZATION: basic ${Buffer.from(`oauth2:${this.options.token}`).toString('base64')}`;
    const config: Array<[string, string]> = [['http.extraHeader', header]];
    const bundle = this.caBundle();
    if (bundle) config.push([`http.${this.gitBaseUrl}/.sslCAInfo`, bundle]);
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: String(config.length) };
    config.forEach(([key, value], index) => { env[`GIT_CONFIG_KEY_${index}`] = key; env[`GIT_CONFIG_VALUE_${index}`] = value; });
    return new Promise((resolve, reject) => {
      execFile('git', args(url), { cwd, env }, (error, _stdout, stderr) => {
        if (error) reject(new Error(`${action} 失败：${String(stderr).replaceAll(this.options.token, '***').trim() || error.message}`));
        else resolve();
      });
    });
  }

  /** 「系统根证书 + 内部 CA」的合并证书文件（按内容摘要命名，写一次复用）；没有配置 CA 时为 undefined */
  private caBundle(): string | undefined {
    if (!this.ca) return undefined;
    const content = this.ca.join('\n');
    const dir = join(this.options.dataDir ?? process.cwd(), 'gitlab-ca');
    const path = join(dir, `${createHash('sha256').update(content).digest('hex').slice(0, 16)}.pem`);
    if (!existsSync(path)) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path, content, { mode: 0o644 });
    }
    return path;
  }
}

/** GitLab 识别的草稿标题前缀 */
const DRAFT_TITLE = /^\s*(draft:|\[draft\]|\(draft\)|draft\s*-)\s*/i;

/** MR 是否为草稿：新版接口有 draft 字段，旧版为 work_in_progress，再旧的只看标题前缀 */
function isDraft(mr: Pick<GitLabMergeRequest, 'draft' | 'work_in_progress' | 'title'>): boolean {
  return mr.draft ?? mr.work_in_progress ?? DRAFT_TITLE.test(mr.title);
}

/** 已合并 MR 在目标分支上的结果提交：合并提交，没有时为压缩提交，快进合并时就是头提交 */
function mergedSha(mr: Pick<GitLabMergeRequest, 'merge_commit_sha' | 'squash_commit_sha' | 'sha'>): string {
  return mr.merge_commit_sha ?? mr.squash_commit_sha ?? mr.sha;
}

/** GitLab 项目的仓库配置（只取适配器需要的字段） */
interface GitLabRepositoryConfig {
  platform?: 'github' | 'gitlab';
  owner: string;
  repo: string;
  host?: string;
  apiBaseUrl?: string;
  caFile?: string;
  tokenEnv?: string;
}

/**
 * 按配置为每个 GitLab 项目准备适配器（同一项目复用一个）：令牌按项目的 tokenEnv 从 env 读取。
 * @param env 含桌面托管令牌的环境（见 config.ts 的 codeHostEnvironment）
 * @returns 给 CodeHostRouter 的取适配器函数；令牌未设置或 CA 文件读不出时返回可展示的原因（只提变量名）
 */
export function gitlabHostsFromConfig(projects: ReadonlyArray<{ id: string; repository?: GitLabRepositoryConfig }>, env: NodeJS.ProcessEnv, dataDir?: string): (repo: RepoRef) => CodeHost | string {
  const cache = new Map<string, CodeHost | string>();
  return repo => {
    const host = repo.host ?? 'gitlab.com';
    const key = `${host}/${repo.owner}/${repo.repo}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const project = projects.find(item => item.repository?.platform === 'gitlab' && (item.repository.host ?? 'gitlab.com') === host
      && item.repository.owner === repo.owner && item.repository.repo === repo.repo);
    let result: CodeHost | string;
    if (!project?.repository?.tokenEnv) result = `GitLab 项目 ${key} 没有配置项目访问令牌`;
    else if (!env[project.repository.tokenEnv]) result = `GitLab 令牌未设置：项目 ${project.id} 的环境变量 ${project.repository.tokenEnv}`;
    else {
      try {
        result = new GitLabCodeHost({ host, token: env[project.repository.tokenEnv]!, dataDir,
          ...(project.repository.apiBaseUrl ? { apiBaseUrl: project.repository.apiBaseUrl } : {}),
          ...(project.repository.caFile ? { caFile: project.repository.caFile } : {}) });
      } catch (error) {
        result = `项目 ${project.id} 的 GitLab CA 证书文件读不出：${(error as Error).message}`;
      }
    }
    cache.set(key, result);
    return result;
  };
}
