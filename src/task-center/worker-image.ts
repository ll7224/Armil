/**
 * Worker 镜像的构建参数与用户核对。
 *
 * 镜像以 node 用户运行 CLI，worktree 按宿主路径挂载进容器。Docker Desktop（macOS）不按 uid 判断挂载目录的权限，
 * Linux 上却按宿主 uid 判断：核心用户（例如 agent-os，uid 992）建的 worktree 是 755，容器里 uid 1000 的 node 只能读、
 * 不能写，研发阶段会以「worktree 只读」申请越界。所以 Linux 上构建时把 node 用户换成执行构建的用户的 uid / gid，
 * 应由运行核心（或远端守护进程）的用户执行构建。
 */

/** 镜像里 node 用户的默认 uid / gid（node 官方镜像） */
export const DEFAULT_WORKER_ID = 1000;

/** 当前进程的平台与用户：抽出来便于测试 */
export interface BuildHost {
  platform: NodeJS.Platform;
  uid?: number;
  gid?: number;
}

/**
 * docker build 的参数（不含 docker 本身）。Linux 上附带 WORKER_UID / WORKER_GID；
 * 以 root 构建时拒绝——容器里的 CLI 不应以 root 运行，而核心也不应以 root 运行。
 */
export function workerImageBuildArgs(host: BuildHost, tag: string, context: string, extra: string[] = []): string[] {
  const args = ['build', '-t', tag];
  if (host.platform === 'linux' && host.uid !== undefined && host.gid !== undefined) {
    if (host.uid === 0) throw new Error('不要以 root 构建 Worker 镜像：请用运行核心（或远端守护进程）的用户执行，例如 sudo -u agent-os pnpm center:worker-image');
    args.push('--build-arg', `WORKER_UID=${host.uid}`, '--build-arg', `WORKER_GID=${host.gid}`);
  }
  return [...args, ...extra, context];
}

/**
 * 核对镜像里 node 用户与当前用户是否一致；只在 Linux 上有意义，其他平台返回 undefined。
 * imageUid / imageGid 为在镜像里执行 `id -u` / `id -g` 的结果。
 */
export function workerImageUserMismatch(host: BuildHost, imageUid: number, imageGid: number): string | undefined {
  if (host.platform !== 'linux' || host.uid === undefined || host.gid === undefined) return undefined;
  if (imageUid === host.uid && imageGid === host.gid) return undefined;
  return `Worker 镜像里的 node 用户是 ${imageUid}:${imageGid}，当前用户是 ${host.uid}:${host.gid}：Linux 上 worktree 对容器只读，研发阶段无法改代码。请用运行核心的用户重新执行 pnpm center:worker-image`;
}
