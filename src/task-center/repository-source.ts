/**
 * 自动克隆的项目仓库 (Managed Repository Source)
 *
 * 没有配置本机仓库路径（workspaceDir）的项目，由核心用代码平台凭证（GitHub App 或 GitLab 项目令牌）把 repository 同步到数据目录下的裸仓库
 * （managedSourcePath），再把它当作「本机仓库」交给 GitWorkspaces：镜像、worktree 与讨论区只读查看的逻辑都不变。
 *
 * - 每次同步镜像前先从远端拉取全部分支，HEAD 指向项目的目标分支，因此 baseRef 默认的 HEAD 即目标分支的最新提交；
 * - 裸仓库没有远端配置，令牌只在拉取时经环境变量交给 git，不写入仓库配置；
 * - 本机路径的项目不受影响。
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { codeHostUnavailable, repoRefOf, type CodeHost } from './code-host.js';
import type { ProjectConfig } from './config.js';

/** 执行 git 命令；失败时抛出带 stderr 的错误 */
function git(args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd }, (error, stdout, stderr) => {
      if (error) reject(new Error(`git ${args.join(' ')} 失败：${String(stderr).trim() || error.message}`));
      else resolve(String(stdout));
    });
  });
}

export class ManagedSources {
  /** 每个项目的同步串行执行，避免并发拉取同一裸仓库时争用引用锁 */
  private readonly queues = new Map<string, Promise<void>>();

  /**
   * @param projects 全部项目；只处理 managedSource 为 true 的项目
   * @param codeHost 代码平台适配器；字符串表示不可用原因（如未配置 GitHub App）
   */
  constructor(private readonly projects: readonly ProjectConfig[], private readonly codeHost: CodeHost | string) {}

  /** 自动克隆的项目 */
  get managed(): ProjectConfig[] {
    return this.projects.filter(project => project.managedSource);
  }

  /**
   * 同步项目的自动克隆仓库；本机路径的项目直接返回。
   * 供 GitWorkspaces 在同步镜像前调用。
   * @throws 代码平台不可用、拉取失败或远端没有目标分支时抛出可展示的错误
   */
  refresh(projectId: string): Promise<void> {
    const project = this.projects.find(item => item.id === projectId);
    if (!project?.managedSource) return Promise.resolve();
    const previous = this.queues.get(projectId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.sync(project));
    this.queues.set(projectId, next);
    return next;
  }

  private async sync(project: ProjectConfig): Promise<void> {
    const repository = project.repository;
    // 配置校验保证自动克隆的项目一定有 repository；这里防御手工构造的配置
    if (!repository) throw new Error(`项目 ${project.id} 没有配置本机仓库路径，也没有配置 GitHub 仓库，无法获取代码`);
    const repo = repoRefOf(repository);
    const unavailable = codeHostUnavailable(this.codeHost, repo);
    if (unavailable || typeof this.codeHost === 'string') throw new Error(`项目 ${project.id} 需要由核心自动克隆仓库，但${unavailable ?? String(this.codeHost)}`);
    const dir = project.workspaceDir;
    if (!existsSync(dir)) {
      await mkdir(dirname(dir), { recursive: true });
      await git(['init', '--bare', '--quiet', dir]);
    }
    await this.codeHost.fetchBranches(repo, dir);
    const branch = `refs/heads/${repository.baseBranch}`;
    const exists = await git(['rev-parse', '--verify', '--quiet', branch], dir).then(() => true, () => false);
    if (!exists) throw new Error(`仓库 ${repository.owner}/${repository.repo} 没有目标分支 ${repository.baseBranch}`);
    await git(['symbolic-ref', 'HEAD', branch], dir);
  }
}
