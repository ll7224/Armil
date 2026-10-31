/**
 * GitLab 代码平台适配器 (GitLab Code Host)
 *
 * 按设计文档 D23 以项目访问令牌（Maintainer，权限范围 api + write_repository）操作单个 GitLab 项目：
 * - 支持 GitLab.com 与自建实例；自建实例可指定内部 CA 证书文件，只在系统根证书之外追加信任，不跳过校验；
 * - 令牌只在核心使用：接口请求放在 PRIVATE-TOKEN 头里，git 推送 / 拉取经环境变量注入 HTTP 头，
 *   不出现在命令行参数、仓库配置或 Worker 容器里；
 * - 「PR」在 GitLab 上是 MR（以 iid 编号）；草稿用标题前缀 Draft: 表示，更新正文时保持草稿状态。
 * #99 实现交付与清理用到的方法；CI 核对、合并、发布与 Issue 收录见 #100～#102，在那之前调用会给出明确的「尚未支持」。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import {
  CodeHostError,
  type CiStatus, type CodeHost, type IssueInfo, type MergeMethod, type PullRequestInfo, type PullRequestState, type RepoRef, type RepoRole,
  type WorkflowFile, type WorkflowInfo, type WorkflowRun,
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
  iid: number;
  web_url: string;
  state: 'opened' | 'closed' | 'merged' | 'locked';
  draft?: boolean;
  work_in_progress?: boolean;
  sha: string;
  merge_commit_sha?: string | null;
  squash_commit_sha?: string | null;
  title: string;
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

  async pushBranch(repo: RepoRef, mirror: string, branch: string): Promise<void> {
    await this.git(repo, mirror, url => ['push', '--quiet', url, `refs/heads/${branch}:refs/heads/${branch}`], `推送 ${branch}`);
  }

  async fetchBranches(repo: RepoRef, gitDir: string): Promise<void> {
    await this.git(repo, gitDir, url => ['fetch', '--quiet', '--prune', url, '+refs/heads/*:refs/heads/*'], `同步 ${repo.owner}/${repo.repo}`);
  }

  async findOpenPullRequest(repo: RepoRef, branch: string): Promise<PullRequestInfo | undefined> {
    const { data } = await this.api<GitLabMergeRequest[]>('GET', `${this.projectPath(repo)}/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}`);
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
    const mergeCommitSha = mr.merge_commit_sha ?? mr.squash_commit_sha ?? undefined;
    return {
      number: mr.iid, url: mr.web_url, state: mr.state === 'opened' || mr.state === 'locked' ? 'open' : 'closed', merged: mr.state === 'merged',
      draft: isDraft(mr), headSha: mr.sha, ...(mergeCommitSha ? { mergeCommitSha } : {}),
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

  // —— 以下由 #100～#102 实现 ——
  markReadyForReview(): Promise<void> { return notYet('把草稿 MR 转为可审阅', '#100'); }
  mergePullRequest(_repo: RepoRef, _number: number, _sha: string, _method: MergeMethod): Promise<{ sha: string }> { return notYet('合并 MR', '#100'); }
  ciStatus(): Promise<CiStatus> { return notYet('CI 核对', '#100'); }
  listWorkflows(): Promise<WorkflowInfo[]> { return notYet('发布门禁', '#101'); }
  getWorkflowFile(): Promise<WorkflowFile | undefined> { return notYet('发布门禁', '#101'); }
  dispatchWorkflow(): Promise<void> { return notYet('发布门禁', '#101'); }
  listDispatchRuns(): Promise<WorkflowRun[]> { return notYet('发布门禁', '#101'); }
  getWorkflowRun(): Promise<WorkflowRun> { return notYet('发布门禁', '#101'); }
  listIssuesUpdatedSince(): Promise<IssueInfo[]> { return notYet('Issue 收录', '#102'); }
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

/** MR 是否为草稿：新版接口有 draft 字段，旧版为 work_in_progress，再旧的只看标题前缀 */
function isDraft(mr: Pick<GitLabMergeRequest, 'draft' | 'work_in_progress' | 'title'>): boolean {
  return mr.draft ?? mr.work_in_progress ?? /^(draft:|\[draft\]|\(draft\))/i.test(mr.title);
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
