import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WORKER_GIT_INSPECTION } from '../../src/task-center/worker-git.ts';

/** 只给测试生成的可信仓库使用，远端协议测试可以脱离 Docker 运行。 */
export async function fixtureGitReader(repo, base, bundle) {
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', WORKER_GIT_INSPECTION, base, bundle], { cwd: repo });
  return JSON.parse(stdout);
}
