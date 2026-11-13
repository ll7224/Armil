/**
 * Worker 的 Git 工作区 (Git Workspace)
 *
 * 结构（都在 dataDir 下，不动用户自己的工作目录）：
 * - repos/<projectId>.git：项目仓库的本地裸镜像。origin 指向用户的本地目录（自动克隆的项目则是核心同步的
 *   sources/<projectId>.git，见 repository-source.ts），配置里没有任何远端凭证，因此挂进容器后容器也拿不到 GitHub Token；
 * - worktrees/<workItemId>/<attemptKey>：每次执行尝试独立的 worktree，检出工作项分支 agent-os/<workItemId>。
 *
 * 同一工作项的各阶段共用一条分支（研发的提交对测试阶段可见）；git 保证一条分支同时只能被一个 worktree 检出，
 * 新尝试开始前会移除旧 worktree，因此一条开发分支同时只有一个写入者。
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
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
  /** 先前尝试的未提交文件保留位置，位于常规 worktree 清理目录之外。 */
  recoveryPaths?: string[];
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

/** 记录工作项分支起点的引用：交付检查以「起点..分支头」为范围，覆盖该工作项的全部改动 */
export function workItemBaseRef(workItemId: string): string {
  return `refs/agent-os-base/${workItemId}`;
}

/** 改动的文件（相对仓库根目录的路径） */
export interface ChangedFile {
  /** git 的状态字母：A 新增、M 修改、D 删除等 */
  status: string;
  path: string;
}

/** 新增的一行代码及其位置 */
export interface AddedLine {
  path: string;
  /** 新文件中的行号，从 1 开始 */
  line: number;
  text: string;
}

/** 工作项的交付范围 */
export interface DeliveryRange {
  mirror: string;
  branch: string;
  /** 分支起点 */
  base: string;
  /** 分支当前的提交 */
  head: string;
}

export class GitWorkspaces {
  /**
   * @param dataDir 任务中心数据目录
   * @param refreshSource 同步镜像前先更新项目源仓库（自动克隆的项目从远端拉取）；本机路径的项目无需传入
   */
  constructor(private readonly dataDir: string, private readonly refreshSource?: (projectId: string) => Promise<void>) {}

  /** 项目裸镜像路径 */
  mirrorPath(projectId: string): string {
    return join(this.dataDir, 'repos', `${projectId}.git`);
  }

  /** 确保项目裸镜像存在，并把用户仓库最新的分支同步到镜像的 refs/remotes/origin/*（不会覆盖 agent-os/* 工作分支） */
  async syncMirror(projectId: string, sourceDir: string): Promise<string> {
    await this.refreshSource?.(projectId);
    const mirror = this.mirrorPath(projectId);
    if (!existsSync(mirror)) {
      await mkdir(join(this.dataDir, 'repos'), { recursive: true });
      await git(['clone', '--bare', '--quiet', sourceDir, mirror]);
    }
    await git(['fetch', '--quiet', sourceDir, '+refs/heads/*:refs/remotes/origin/*'], mirror);
    return mirror;
  }

  /**
   * 准备一次尝试的 worktree：同步镜像 → 必要时从 baseRef 建工作项分支 → 移除该分支的旧 worktree → 新建 worktree。
   * @param sourceDir 项目在本机的仓库目录（只读取已提交的内容，未提交的改动不会进入 Worker）
   * @param baseRef 首次建分支时的起点，例如 HEAD 或 main
   */
  async prepare(projectId: string, sourceDir: string, baseRef: string, workItemId: string, attemptKey: string): Promise<AttemptWorkspace> {
    const mirror = await this.syncMirror(projectId, sourceDir);
    const branch = workItemBranch(workItemId);
    const exists = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], mirror).then(() => true, () => false);
    if (!exists) {
      const baseSha = (await git(['rev-parse', '--verify', `${baseRef}^{commit}`], sourceDir)).trim();
      await git(['fetch', '--quiet', sourceDir, baseSha], mirror);
      await git(['branch', branch, baseSha], mirror);
      await git(['update-ref', workItemBaseRef(workItemId), baseSha], mirror);
    }

    await this.removeWorktreesOf(mirror, branch);
    const recoveryPaths = await this.recoveryWorktrees(workItemId);
    const worktree = join(this.dataDir, 'worktrees', workItemId, attemptKey);
    await mkdir(join(this.dataDir, 'worktrees', workItemId), { recursive: true });
    await git(['worktree', 'add', '--quiet', worktree, branch], mirror);
    const baseCommit = (await git(['rev-parse', 'HEAD'], worktree)).trim();
    // git 在 .git 文件里记录的是解析符号链接后的真实路径（例如 macOS 的 /var → /private/var），
    // 容器必须按真实路径挂载，否则容器内的 git 找不到仓库
    return { worktree: await realpath(worktree), mirror: await realpath(mirror), branch, baseCommit, ...(recoveryPaths.length ? { recoveryPaths } : {}) };
  }

  /** 本次尝试新增的提交（baseCommit 之后，按时间从旧到新） */
  async commitsSince(worktree: string, baseCommit: string): Promise<WorktreeCommit[]> {
    const out = await git(['log', '--reverse', '--format=%H%x09%s', `${baseCommit}..HEAD`], worktree);
    return out.trim().split('\n').filter(Boolean).map(line => {
      const [sha, ...subject] = line.split('\t');
      return { sha, subject: subject.join('\t') };
    });
  }

  /** worktree 中未提交改动的已跟踪文件（已暂存与未暂存；不含未跟踪文件） */
  async modifiedFiles(worktree: string): Promise<string[]> {
    return (await git(['diff', '--name-only', '-z', 'HEAD'], worktree)).split('\0').filter(Boolean);
  }

  /** worktree 中是否还有未提交的改动 */
  async hasUncommittedChanges(worktree: string): Promise<boolean> {
    return (await git(['status', '--porcelain'], worktree)).trim().length > 0;
  }

  /**
   * 交还接管时核对基线（PC-07）：当前头提交，以及这次尝试开始时的提交是否仍在分支历史里（没有被 reset / rebase 改写）。
   */
  async baseline(worktree: string, baseCommit: string): Promise<{ head: string; containsBase: boolean }> {
    const head = (await git(['rev-parse', 'HEAD'], worktree)).trim();
    const containsBase = await new Promise<boolean>((resolve, reject) => {
      execFile('git', ['merge-base', '--is-ancestor', baseCommit, 'HEAD'], { cwd: worktree }, (error, _stdout, stderr) => {
        if (!error) resolve(true);
        else if (error.code === 1) resolve(false);
        else reject(new Error(`核对基线失败：${String(stderr).trim() || error.message}`));
      });
    });
    return { head, containsBase };
  }

  /**
   * 工作项分支的交付范围（起点与当前提交）。
   * @returns 分支不存在（还没有 Worker 在这个工作项上执行过）时返回 undefined
   * @throws 分支存在但缺少起点记录时抛错
   */
  async deliveryRange(projectId: string, workItemId: string): Promise<DeliveryRange | undefined> {
    const mirror = this.mirrorPath(projectId);
    const branch = workItemBranch(workItemId);
    const resolve = (ref: string) => git(['rev-parse', '--verify', `${ref}^{commit}`], mirror).then(out => out.trim());
    const head = await resolve(`refs/heads/${branch}`).catch(() => undefined);
    if (!head) return undefined;
    const base = await resolve(workItemBaseRef(workItemId)).catch(() => undefined);
    if (!base) throw new Error(`缺少工作项分支 ${branch} 的起点记录，无法确定交付范围`);
    return { mirror, branch, base, head };
  }

  /** 范围内的提交（从旧到新） */
  async commitsInRange(range: DeliveryRange): Promise<WorktreeCommit[]> {
    const out = await git(['log', '--reverse', '--format=%H%x09%s', `${range.base}..${range.head}`], range.mirror);
    return out.trim().split('\n').filter(Boolean).map(line => {
      const [sha, ...subject] = line.split('\t');
      return { sha, subject: subject.join('\t') };
    });
  }

  /** 范围内改动的文件（不识别重命名：重命名视为删除 + 新增，两个路径都会被检查） */
  async changedFiles(range: DeliveryRange): Promise<ChangedFile[]> {
    const out = await git(['diff', '--name-status', '--no-renames', range.base, range.head], range.mirror);
    return out.trim().split('\n').filter(Boolean).map(line => {
      const [status, ...path] = line.split('\t');
      return { status, path: path.join('\t') };
    });
  }

  /** 范围内新增的每一行（不含删除行与上下文），用于疑似密钥扫描 */
  async addedLines(range: DeliveryRange): Promise<AddedLine[]> {
    const out = await git(['diff', '--unified=0', '--no-color', '--no-renames', range.base, range.head], range.mirror);
    const lines: AddedLine[] = [];
    let path = '';
    let next = 0;
    for (const raw of out.split('\n')) {
      if (raw.startsWith('+++ ')) {
        path = raw === '+++ /dev/null' ? '' : raw.replace(/^\+\+\+ b\//, '');
      } else if (raw.startsWith('@@')) {
        next = Number(/\+(\d+)/.exec(raw)?.[1] ?? 0);
      } else if (raw.startsWith('+') && path) {
        lines.push({ path, line: next, text: raw.slice(1) });
        next++;
      }
    }
    return lines;
  }

  /**
   * 工作项分支相对起点的改动规模（审批规则「低风险合并」用）：文件数、新增 + 删除行数、是否含二进制文件。
   * @returns 镜像或分支不存在时 undefined
   */
  async diffSize(projectId: string, workItemId: string): Promise<{ headSha: string; files: number; lines: number; binary: boolean } | undefined> {
    if (!existsSync(this.mirrorPath(projectId))) return undefined;
    const range = await this.deliveryRange(projectId, workItemId).catch(() => undefined);
    if (!range) return undefined;
    const out = range.base === range.head ? '' : await git(['diff', '--numstat', '--no-renames', range.base, range.head], range.mirror);
    let lines = 0; let files = 0; let binary = false;
    for (const row of out.trim().split('\n').filter(Boolean)) {
      const [added, removed] = row.split('\t');
      files++;
      // 二进制文件的 numstat 是「-」
      if (added === '-' || removed === '-') binary = true;
      else lines += Number(added) + Number(removed);
    }
    return { headSha: range.head, files, lines, binary };
  }

  /** 某工作项全部 worktree 所在目录 */
  worktreeDir(workItemId: string): string {
    return join(this.dataDir, 'worktrees', workItemId);
  }

  /**
   * 工作项的提交与 diff 摘要（从镜像读取，不依赖 worktree）。
   * @returns 镜像或分支不存在（工作项没有代码）时返回 undefined
   */
  async diffSummary(projectId: string, workItemId: string): Promise<{
    branch: string; base: string; head: string; commits: WorktreeCommit[]; files: ChangedFile[]; stat: string;
  } | undefined> {
    if (!existsSync(this.mirrorPath(projectId))) return undefined;
    const range = await this.deliveryRange(projectId, workItemId).catch(() => undefined);
    if (!range) return undefined;
    const stat = range.base === range.head ? '' : (await git(['diff', '--stat', '--no-color', range.base, range.head], range.mirror)).trimEnd();
    return {
      branch: range.branch, base: range.base, head: range.head,
      commits: await this.commitsInRange(range), files: await this.changedFiles(range), stat,
    };
  }

  /**
   * 删除工作项的全部 worktree（分支与提交仍保留在镜像中）。重复调用无副作用。
   * @returns 是否实际删除了目录
   */
  async removeWorkItemWorktrees(projectId: string, workItemId: string): Promise<boolean> {
    const dir = this.worktreeDir(workItemId);
    if (!existsSync(dir)) return false;
    const mirror = this.mirrorPath(projectId);
    if (existsSync(mirror)) {
      for (const entry of await readdir(dir)) {
        await git(['worktree', 'remove', '--force', join(dir, entry)], mirror).catch(() => undefined);
      }
    }
    await rm(dir, { recursive: true, force: true });
    if (existsSync(mirror)) await git(['worktree', 'prune'], mirror);
    return true;
  }

  /** 全部 worktree 占用的字节数 */
  async worktreesSize(): Promise<number> {
    return directorySize(join(this.dataDir, 'worktrees'));
  }

  /** 恢复目录独立于自动删除和普通工作区限额，供管理员了解与处置。 */
  async recoverySize(): Promise<number> {
    return directorySize(join(this.dataDir, 'worktree-recovery'));
  }

  /** 即使上次在分离 HEAD 后崩溃，也能在新尝试记录中重新关联实际存在的恢复目录。 */
  async recoveryWorktrees(workItemId: string): Promise<string[]> {
    const dir = join(this.dataDir, 'worktree-recovery', workItemId);
    if (!existsSync(dir)) return [];
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter(entry => entry.isDirectory()).map(entry => join(dir, entry.name, 'worktree'))
      .filter(path => existsSync(join(path, '.git'))).sort();
  }

  /** 旧 worktree 有未提交或忽略文件时移到清理范围之外并分离 HEAD；新尝试只从已提交基线开始。 */
  private async removeWorktreesOf(mirror: string, branch: string): Promise<string[]> {
    const listing = await git(['worktree', 'list', '--porcelain'], mirror);
    const recoveryPaths: string[] = [];
    let current: string | undefined;
    for (const line of listing.split('\n')) {
      if (line.startsWith('worktree ')) current = line.slice('worktree '.length);
      if (line === `branch refs/heads/${branch}` && current) {
        const dirty = await git(['status', '--porcelain=v1', '--untracked-files=normal', '--ignored=matching'], current);
        if (dirty.trim()) {
          const workItemId = branch.slice('agent-os/'.length);
          const recovery = join(this.dataDir, 'worktree-recovery', workItemId, randomUUID());
          await mkdir(recovery, { recursive: true, mode: 0o700 });
          const preserved = join(recovery, 'worktree');
          const baseCommit = (await git(['rev-parse', 'HEAD'], current)).trim();
          await writeFile(join(recovery, 'recovery.json'), JSON.stringify({ branch, baseCommit, originalWorktree: current, preservedWorktree: preserved, createdAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
          await git(['worktree', 'move', current, preserved], mirror);
          await git(['switch', '--detach'], preserved);
          recoveryPaths.push(preserved);
        } else {
          await git(['worktree', 'remove', current], mirror);
        }
      }
    }
    await git(['worktree', 'prune'], mirror);
    return recoveryPaths;
  }
}

/** 讨论区只读工具的输出上限 */
const READ_LIMITS = { entries: 500, fileBytes: 200_000, lines: 400, matches: 100 } as const;

/**
 * 只读查看项目某个提交里已提交的代码（讨论区产品经理的工具）：只读 git 对象，不检出、不执行任何代码，
 * 工作区里未提交的文件（如本地 .env）不可见。敏感文件不读取，读到的内容先打码疑似密钥。
 */
export class GitRepoReader {
  /**
   * @param mirror 项目裸镜像
   * @param commit 查看的提交（研发起点 baseRef 解析出的提交）
   * @param mask 输出前的打码函数（delivery-checks 的 maskSecrets）
   * @param sensitive 判断敏感文件，返回说明或 undefined
   */
  constructor(
    private readonly mirror: string,
    readonly commit: string,
    private readonly mask: (text: string) => string,
    private readonly sensitive: (path: string) => string | undefined,
  ) {}

  /**
   * 同步镜像后，按研发起点（与 Worker 建分支时相同的 baseRef，在本机仓库解析）创建读取器。
   * @param baseRef 例如 HEAD 或 main
   */
  static async open(workspaces: GitWorkspaces, projectId: string, sourceDir: string, baseRef: string,
    mask: (text: string) => string, sensitive: (path: string) => string | undefined): Promise<GitRepoReader> {
    const mirror = await workspaces.syncMirror(projectId, sourceDir);
    const commit = (await git(['rev-parse', '--verify', `${baseRef}^{commit}`], sourceDir)
      .catch(() => { throw new Error(`本机仓库里找不到 ${baseRef}`); })).trim();
    // baseRef 可能是分离的提交或标签，确保镜像里有这个对象
    await git(['fetch', '--quiet', sourceDir, commit], mirror);
    return new GitRepoReader(mirror, commit, mask, sensitive);
  }

  /** 列出目录下的条目（目录以 / 结尾）；path 为空表示仓库根 */
  async list(path = ''): Promise<string> {
    const dir = normalizeRepoPath(path);
    const out = await git(['ls-tree', '--name-only', this.commit, '--', dir ? `${dir}/` : '.'], this.mirror);
    const types = await git(['ls-tree', this.commit, '--', dir ? `${dir}/` : '.'], this.mirror);
    const isTree = new Set(types.split('\n').filter(line => line.includes(' tree ')).map(line => line.split('\t')[1]));
    const entries = out.split('\n').filter(Boolean).map(name => isTree.has(name) ? `${name}/` : name);
    if (entries.length === 0) throw new Error(`目录不存在或为空：${dir || '/'}`);
    const shown = entries.slice(0, READ_LIMITS.entries);
    return shown.join('\n') + (entries.length > shown.length ? `\n…（共 ${entries.length} 项，只列出前 ${shown.length} 项）` : '');
  }

  /** 读取文件（可指定起止行，从 1 开始）；过长时截断并说明 */
  async read(path: string, startLine = 1, endLine?: number): Promise<string> {
    const file = normalizeRepoPath(path);
    if (!file) throw new Error('请给出文件路径');
    const label = this.sensitive(file);
    if (label) throw new Error(`${file} 是${label}，不读取`);
    const content = await git(['show', `${this.commit}:${file}`], this.mirror).catch(() => { throw new Error(`文件不存在：${file}`); });
    if (content.includes('\0')) throw new Error(`${file} 是二进制文件，不读取`);
    if (/-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/.test(content)) throw new Error(`${file} 包含私钥，不读取`);
    const lines = content.slice(0, READ_LIMITS.fileBytes).split('\n');
    const from = Math.max(1, Math.floor(startLine));
    const to = Math.min(lines.length, endLine ? Math.floor(endLine) : lines.length, from + READ_LIMITS.lines - 1);
    const body = lines.slice(from - 1, to).map((line, index) => `${from + index}\t${line}`).join('\n');
    const more = to < lines.length || content.length > READ_LIMITS.fileBytes ? `\n…（只显示第 ${from}～${to} 行，可指定行号继续读）` : '';
    return this.mask(body) + more;
  }

  /** 按字面量搜索（不区分大小写），返回「路径:行号:内容」；敏感文件里的匹配不返回 */
  async search(query: string, path = ''): Promise<string> {
    if (!query.trim()) throw new Error('请给出要搜索的内容');
    const dir = normalizeRepoPath(path);
    const out = await gitGrep(['grep', '-n', '-I', '-i', '-F', '-e', query, this.commit, '--', dir || '.'], this.mirror);
    const prefix = `${this.commit}:`;
    // 不返回包含 PEM 私钥的文件里的任何搜索行，避免只隐藏头部却泄露正文。
    const privateKeyFiles = await gitGrep(['grep', '-l', '-I', '-e', '-----BEGIN .*PRIVATE KEY-----', this.commit, '--', dir || '.'], this.mirror);
    const excluded = new Set(privateKeyFiles.split('\n').filter(Boolean).map(line => line.startsWith(prefix) ? line.slice(prefix.length) : line));
    const matches = out.split('\n').filter(Boolean).map(line => line.startsWith(prefix) ? line.slice(prefix.length) : line)
      .filter(line => !this.sensitive(line.split(':')[0]) && !excluded.has(line.split(':')[0]));
    if (matches.length === 0) return '没有找到匹配';
    const shown = matches.slice(0, READ_LIMITS.matches).map(line => line.length > 300 ? `${line.slice(0, 300)}…` : line);
    return this.mask(shown.join('\n')) + (matches.length > shown.length ? `\n…（共 ${matches.length} 处，只列出前 ${shown.length} 处）` : '');
  }
}

/** 仓库内相对路径：去掉首尾斜杠与 ./，拒绝绝对路径与 .. */
export function normalizeRepoPath(path: string): string {
  const trimmed = path.trim().replace(/^\.\/+/, '').replace(/^\/+|\/+$/g, '');
  if (trimmed === '' || trimmed === '.') return '';
  if (trimmed.split('/').some(part => part === '..' || part === '') || trimmed.startsWith('-')) throw new Error(`路径无效：${path}`);
  return trimmed;
}

/** git grep：没有匹配时退出码为 1，不算错误 */
function gitGrep(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error && error.code !== 1) reject(new Error(`搜索失败：${String(stderr).trim() || error.message}`));
      else resolve(String(stdout));
    });
  });
}

/** 目录总大小（字节），不跟随符号链接；目录不存在时为 0 */
export async function directorySize(dir: string): Promise<number> {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await directorySize(path);
    else total += (await lstat(path)).size;
  }
  return total;
}
