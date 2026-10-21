/**
 * Worker 的 Git 工作区 (Git Workspace)
 *
 * 结构（都在 dataDir 下，不动用户自己的工作目录）：
 * - repos/<projectId>.git：项目仓库的本地裸镜像。origin 指向用户的本地目录，配置里没有任何远端凭证，
 *   因此挂进容器后容器也拿不到 GitHub Token；
 * - worktrees/<workItemId>/<attemptKey>：每次执行尝试独立的 worktree，检出工作项分支 agent-os/<workItemId>。
 *
 * 同一工作项的各阶段共用一条分支（研发的提交对测试阶段可见）；git 保证一条分支同时只能被一个 worktree 检出，
 * 新尝试开始前会移除旧 worktree，因此一条开发分支同时只有一个写入者。
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

/** 执行 git 命令；失败时抛出带 stderr 的错误 */
function git(args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`git ${args.join(' ')} 失败：${String(stderr).trim() || error.message}`));
      else resolve(String(stdout));
    });
  });
}

/** 一次执行尝试的工作区 */
export interface AttemptWorkspace {
  /** worktree 绝对路径（容器内挂载到同一路径） */
  worktree: string;
  /** 裸镜像绝对路径（worktree 的 .git 文件指向这里，容器内同样要挂载到同一路径） */
  mirror: string;
  /** 工作项分支名 */
  branch: string;
  /** 本次尝试开始时分支的提交；之后的提交即本次尝试的产物 */
  baseCommit: string;
}

/** worktree 中的一个提交 */
export interface WorktreeCommit {
  sha: string;
  subject: string;
}

/** 工作项分支名 */
export function workItemBranch(workItemId: string): string {
  return `agent-os/${workItemId}`;
}

export class GitWorkspaces {
  /** @param dataDir 任务中心数据目录 */
  constructor(private readonly dataDir: string) {}

  /** 项目裸镜像路径 */
  mirrorPath(projectId: string): string {
    return join(this.dataDir, 'repos', `${projectId}.git`);
  }

  /**
   * 准备一次尝试的 worktree：同步镜像 → 必要时从 baseRef 建工作项分支 → 移除该分支的旧 worktree → 新建 worktree。
   * @param sourceDir 项目在本机的仓库目录（只读取已提交的内容，未提交的改动不会进入 Worker）
   * @param baseRef 首次建分支时的起点，例如 HEAD 或 main
   */
  async prepare(projectId: string, sourceDir: string, baseRef: string, workItemId: string, attemptKey: string): Promise<AttemptWorkspace> {
    const mirror = this.mirrorPath(projectId);
    if (!existsSync(mirror)) {
      await mkdir(join(this.dataDir, 'repos'), { recursive: true });
      await git(['clone', '--bare', '--quiet', sourceDir, mirror]);
    }
    // 把用户仓库最新的分支同步到镜像的 refs/remotes/origin/*，不会覆盖 agent-os/* 工作分支
    await git(['fetch', '--quiet', sourceDir, '+refs/heads/*:refs/remotes/origin/*'], mirror);

    const branch = workItemBranch(workItemId);
    const exists = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], mirror).then(() => true, () => false);
    if (!exists) {
      const baseSha = (await git(['rev-parse', '--verify', `${baseRef}^{commit}`], sourceDir)).trim();
      await git(['fetch', '--quiet', sourceDir, baseSha], mirror);
      await git(['branch', branch, baseSha], mirror);
    }

    await this.removeWorktreesOf(mirror, branch);
    const worktree = join(this.dataDir, 'worktrees', workItemId, attemptKey);
    await mkdir(join(this.dataDir, 'worktrees', workItemId), { recursive: true });
    await git(['worktree', 'add', '--quiet', worktree, branch], mirror);
    const baseCommit = (await git(['rev-parse', 'HEAD'], worktree)).trim();
    // git 在 .git 文件里记录的是解析符号链接后的真实路径（例如 macOS 的 /var → /private/var），
    // 容器必须按真实路径挂载，否则容器内的 git 找不到仓库
    return { worktree: await realpath(worktree), mirror: await realpath(mirror), branch, baseCommit };
  }

  /** 本次尝试新增的提交（baseCommit 之后，按时间从旧到新） */
  async commitsSince(worktree: string, baseCommit: string): Promise<WorktreeCommit[]> {
    const out = await git(['log', '--reverse', '--format=%H%x09%s', `${baseCommit}..HEAD`], worktree);
    return out.trim().split('\n').filter(Boolean).map(line => {
      const [sha, ...subject] = line.split('\t');
      return { sha, subject: subject.join('\t') };
    });
  }

  /** worktree 中是否还有未提交的改动 */
  async hasUncommittedChanges(worktree: string): Promise<boolean> {
    return (await git(['status', '--porcelain'], worktree)).trim().length > 0;
  }

  /** 移除检出了该分支的所有 worktree（上一次尝试留下的），并清理失效记录 */
  private async removeWorktreesOf(mirror: string, branch: string): Promise<void> {
    const listing = await git(['worktree', 'list', '--porcelain'], mirror);
    let current: string | undefined;
    for (const line of listing.split('\n')) {
      if (line.startsWith('worktree ')) current = line.slice('worktree '.length);
      if (line === `branch refs/heads/${branch}` && current) await git(['worktree', 'remove', '--force', current], mirror);
    }
    await git(['worktree', 'prune'], mirror);
  }
}
