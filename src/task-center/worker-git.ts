/** Worker Git 边界。宿主 Git 只操作新建的仓库、自己的镜像和 bundle。 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { processAlive } from '../core/process-identity.js';
import type { DockerCli } from './docker.js';

const exec = promisify(execFile);
const oid = /^[0-9a-f]{40}$/;
export interface WorkerGitState { head: string; dirty: boolean; preserve: boolean; modified: string[] }
export type ReadWorkerGit = (repo: string, base: string, bundle: string) => Promise<WorkerGitState>;

/**
 * Worker 仓库里的数据无法读取或核对（HEAD 写坏、对象通不过 fsck、提交包与 HEAD 不符、读取超时等）。
 * 这类错误由 Worker 写入的内容造成，重试不会好转；Docker 本身不可用时抛普通 Error。
 */
export class WorkerGitError extends Error {}

/** docker run 自身失败的退出码：守护进程出错 125、无法执行 126、找不到命令 127 */
const DOCKER_FAILURE_CODES = new Set([125, 126, 127]);

/** 在全新的目录内经 Git 传输协议取这次需要的历史。没有本地克隆的硬链接、alternates 或指向核心的 remote。 */
export async function createWorkerRepo(repo: string, source: string, branch: string, base: string): Promise<void> {
  await mkdir(repo); // 已存在的目录可能曾由 Worker 写入，不能在里面运行宿主 Git。
  await exec('git', ['init', '-q', '-b', branch], { cwd: repo });
  await exec('git', ['fetch', '-q', '--no-tags', '--no-recurse-submodules', source, base], { cwd: repo });
  await exec('git', ['reset', '-q', '--hard', base], { cwd: repo });
}

// 在无网络、无凭证的容器里运行。唯一可写的宿主文件是核心预先打开的单个空 bundle，目录没有挂入。
// HEAD 在读取期间可能变化（接管交还），调用方会把回报的 head 同 bundle 中的实际提交核对。
export const WORKER_GIT_INSPECTION = `
const {execFileSync, spawnSync} = require('node:child_process');
const {openSync, closeSync} = require('node:fs');
const [base, bundle] = process.argv.slice(1);
const opts = ['--no-optional-locks', '--no-replace-objects', '-c', 'safe.directory=/workspace', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.untrackedCache=false'];
const run = (...args) => execFileSync('git', [...opts, ...args], {encoding:'utf8', maxBuffer:16*1024*1024});
const head = run('rev-parse', '--verify', 'HEAD^{commit}').trim();
const status = run('status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignored=matching');
const visible = run('status', '--porcelain=v1', '-z', '--untracked-files=normal');
const modified = run('diff', '--no-ext-diff', '--name-only', '-z', 'HEAD', '--').split('\\0').filter(Boolean);
if (head !== base && bundle) {
  const ff = spawnSync('git', [...opts, 'merge-base', '--is-ancestor', base, head]).status === 0;
  const fd = openSync(bundle, 'w');
  try { execFileSync('git', [...opts, 'bundle', 'create', '-', 'HEAD', ...(ff ? ['^'+base] : [])], {stdio:['ignore',fd,'pipe']}); } finally { closeSync(fd); }
}
console.log(JSON.stringify({head, dirty:!!visible, preserve:!!status, modified}));`;

/** 读取容器的标签：超时或失败后按名字强制删除，标签便于人工排查遗留的读取容器 */
export const GIT_INSPECT_LABEL = 'agent-os.git-inspect';

export function dockerGitReader(docker: Pick<DockerCli, 'exec'>, image: string): ReadWorkerGit {
  return async (repo, base, bundle) => {
    // 每次读取一个唯一的容器名：超时时 execFile 只杀掉 docker 客户端，--rm 的容器可能还在运行，需要按名字删除
    const name = `aos-git-inspect-${randomUUID()}`;
    const { code, stdout, stderr } = await docker.exec(['run', '--rm', '--name', name, '--label', `${GIT_INSPECT_LABEL}=true`, '--pull=never', '--network', 'none', '--read-only', '--cap-drop=ALL',
      '--security-opt=no-new-privileges', '--tmpfs', '/tmp', '--workdir', '/workspace', '--volume', `${repo}:/workspace:ro`,
      ...(bundle ? ['--volume', `${bundle}:/result.bundle:rw`] : []), '--entrypoint', 'node', image, '-e', WORKER_GIT_INSPECTION, base, bundle ? '/result.bundle' : ''], 120_000);
    // 尽力删除（容器已随 --rm 消失时 docker 报 No such container，忽略）；不掩盖原来的错误
    if (code !== 0) await docker.exec(['rm', '--force', name], 30_000).catch(() => undefined);
    if (DOCKER_FAILURE_CODES.has(code)) throw new Error(`无法启动读取隔离工作区的容器：${stderr.trim()}`);
    if (code !== 0) throw new WorkerGitError(`无法读取隔离工作区：${stderr.trim()}`);
    let state: WorkerGitState;
    try { state = JSON.parse(stdout); } catch { throw new WorkerGitError('隔离工作区返回的 Git 状态无效'); }
    if (!oid.test(state?.head) || typeof state.dirty !== 'boolean' || typeof state.preserve !== 'boolean' || !Array.isArray(state.modified) || !state.modified.every(p => typeof p === 'string')) throw new WorkerGitError('隔离工作区返回的 Git 状态无效');
    return state;
  };
}

/** 数据目录下专供宿主 Git 核对用的临时目录名：不挂进任何容器，崩溃后留下的内容在下次启动时清掉 */
export const GIT_TEMP_DIR = 'git-tmp';

/** 每个临时根目录在本进程里只清理一次（同一进程里的多个实例共用），清理完才在其中新建目录 */
const sweeps = new Map<string, Promise<void>>();

/**
 * 在临时根目录里新建一个本进程专属的临时目录（0700，名字以 pid 开头）。
 * 本进程第一次使用某个根目录时，先删掉其中属于已退出进程的目录，以及带本进程 pid 的目录
 * （本进程刚启动、还没建过，带同一 pid 的只能是 pid 被复用前的旧进程留下的）。
 * 仍在运行的其他进程的目录保留不动；pid 被无关进程复用时只是暂时多留一份，不会误删。
 */
export async function gitTempDir(root: string, kind: 'import' | 'inspect'): Promise<string> {
  let sweep = sweeps.get(root);
  if (!sweep) {
    sweep = (async () => {
      await mkdir(root, { recursive: true, mode: 0o700 });
      for (const entry of await readdir(root)) {
        const pid = Number(/^(\d+)-/.exec(entry)?.[1]);
        if (!pid || pid === process.pid || !processAlive(pid)) await rm(join(root, entry), { recursive: true, force: true });
      }
    })();
    sweeps.set(root, sweep);
    // 清理失败（权限等）下次再试，不让一次失败永久卡住
    sweep.catch(() => sweeps.delete(root));
  }
  await sweep;
  return mkdtemp(join(root, `${process.pid}-${kind}-`));
}

/**
 * 先在核心私有的临时仓库验证。只把目标提交可达的快进历史交给镜像，拒绝的提交和包内额外对象留在临时仓库。
 * @param tempRoot 核心私有的临时根目录（数据目录下的 git-tmp），不在镜像或 worktree 旁边：崩溃时不会把残留留在工作区目录里
 */
export async function importCandidate(tempRoot: string, mirror: string, bundle: string, ref: string, base: string, expected?: string) {
  const quarantine = await gitTempDir(tempRoot, 'import');
  const git = async (cwd: string, args: string[]) => (await exec('git', args, { cwd })).stdout.trim();
  try {
    await git(quarantine, ['init', '--bare', '--quiet']);
    // 只有核心进程可以访问 quarantine。Git 在这里读基准对象，写入只落到临时对象库。
    const objects = await git(mirror, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
    await writeFile(join(quarantine, 'objects/info/alternates'), objects + '\n');
    const fetchArgs = ['-c', 'fetch.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head'];
    const candidate = 'refs/heads/candidate';
    // 提交包与其中的对象都来自 Worker：校验不过属于 Worker 数据的问题
    const fromWorker = async <T>(step: () => Promise<T>): Promise<T> => {
      try { return await step(); }
      catch (error) { throw error instanceof WorkerGitError ? error : new WorkerGitError(`提交包未通过核对：${(error as Error).message}`, { cause: error }); }
    };
    const { head, containsBase } = await fromWorker(async () => {
      await git(quarantine, ['bundle', 'verify', '--quiet', bundle]);
      await git(quarantine, [...fetchArgs, bundle, `${ref}:${candidate}`]);
      const head = await git(quarantine, ['rev-parse', '--verify', candidate]);
      if (!oid.test(head) || (expected !== undefined && head !== expected)) throw new WorkerGitError('工作区 HEAD 与提交包不符，请重试');
      const containsBase = await git(quarantine, ['merge-base', '--is-ancestor', base, head]).then(() => true, err => {
        if (err.code === 1) return false;
        throw err;
      });
      return { head, containsBase };
    });
    if (containsBase) await git(mirror, [...fetchArgs, quarantine, candidate]);
    return { head, containsBase };
  } finally { await rm(quarantine, { recursive: true, force: true }); }
}

/** @param tempRoot 核心（或守护进程）私有的临时根目录；只有其中的单个 bundle 文件挂进读取容器 */
export async function inspectWorkerRepo(read: ReadWorkerGit, tempRoot: string, mirror: string, repo: string, base: string): Promise<WorkerGitState & { containsBase: boolean }> {
  const temp = await gitTempDir(tempRoot, 'inspect');
  const bundle = join(temp, 'result.bundle');
  try {
    await writeFile(bundle, '', { mode: 0o600, flag: 'wx' });
    const state = await read(repo, base, bundle);
    if (state.head === base) return { ...state, containsBase: true };
    const { containsBase } = await importCandidate(tempRoot, mirror, bundle, 'HEAD', base, state.head);
    return { ...state, containsBase };
  } finally { await rm(temp, { recursive: true, force: true }); }
}
