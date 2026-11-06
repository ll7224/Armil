/**
 * 构建 Worker 镜像 (`pnpm center:worker-image`)
 *
 * 等价于 docker build -t agent-os-worker:latest docker/worker；Linux 上另外按当前用户的 uid / gid 传 WORKER_UID / WORKER_GID，
 * 让容器里的 node 用户能写核心建的 worktree（原因见 src/task-center/worker-image.ts）。所以要用运行核心的用户执行。
 * 用法：pnpm center:worker-image [--tag <镜像名>] [其余参数原样交给 docker build]
 */
import { spawnSync } from 'node:child_process';
import { workerImageBuildArgs } from '../../src/task-center/worker-image.js';

const argv = process.argv.slice(2);
const tagAt = argv.indexOf('--tag');
const tag = tagAt >= 0 ? argv[tagAt + 1] : 'agent-os-worker:latest';
const extra = tagAt >= 0 ? [...argv.slice(0, tagAt), ...argv.slice(tagAt + 2)] : argv;
if (!tag) {
  console.error('用法：pnpm center:worker-image [--tag <镜像名>] [docker build 参数]');
  process.exit(2);
}

let args: string[];
try {
  args = workerImageBuildArgs({ platform: process.platform, uid: process.getuid?.(), gid: process.getgid?.() }, tag, 'docker/worker', extra);
} catch (error) {
  console.error((error as Error).message);
  process.exit(2);
}
if (args.some(arg => arg.startsWith('WORKER_UID='))) console.log(`[worker-image] Linux：node 用户换成当前用户 ${process.getuid?.()}:${process.getgid?.()}`);
const result = spawnSync('docker', args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
