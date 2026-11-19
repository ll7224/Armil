/** 离线迁移旧 Worker 写过的镜像。旧配置只由断网容器读取，核心只接收核准的分支和对象。 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { DockerCli } from './docker.js';

const exec = promisify(execFile);
const heads = 'refs/heads/agent-os/';
const bases = 'refs/agent-os-base/';
export type Inventory = Record<string, string>;

function inventory(text: string): Inventory {
  const result: Inventory = {};
  for (const row of text.trim().split('\n').filter(Boolean)) {
    const match = /^([a-f0-9]{40}) (refs\/(?:heads\/agent-os|agent-os-base)\/[\w-]+)$/.exec(row);
    if (!match || Object.hasOwn(result, match[2])) throw new Error('工作项引用格式无效或重复');
    result[match[2]] = match[1];
  }
  return result;
}

/** 核对清单文件（git-review 写出、人工核对后交给 git-import） */
export interface LegacyReview {
  /** 旧镜像里的工作项分支与起点 */
  refs: Inventory;
  /** 起点与核心写下的尝试记录对不上（或没有记录）的工作项 → 原因 */
  flagged: Record<string, string>;
  /** 无法读取的尝试记录文件：其中可能就有某个工作项最早的记录 */
  unreadableRecords: string[];
  /** 人工核对过、确认仍要导入的被标记工作项 ID；git-review 写出时为空 */
  acknowledged: string[];
}

/**
 * 用核心自己写下的尝试记录核对旧镜像里的起点。`refs/agent-os-base/*` 来自旧的 `repos/`，那里曾允许 Worker 写入，
 * 起点可能被改过（把别的提交算进「起点之前」，交付检查就看不到它们）。尝试记录在 `attempts/` 与 `remote-attempts/`，
 * 从来不挂进容器：同一分支最早一次尝试的 baseCommit 就是核心建分支时的起点。
 * 对不上或找不到记录的工作项都标记出来，由人核对后在清单的 acknowledged 里逐个确认。
 */
export async function crossCheckBases(dataDir: string, refs: Inventory): Promise<Pick<LegacyReview, 'flagged' | 'unreadableRecords'>> {
  /** 分支 → 最早一次尝试的起点与开始时间 */
  const earliest = new Map<string, { baseCommit: string; startedAt: string; path: string }>();
  const unreadableRecords: string[] = [];
  for (const kind of ['attempts', 'remote-attempts']) {
    const root = join(dataDir, kind);
    if (!existsSync(root)) continue;
    for (const stage of await readdir(root, { withFileTypes: true })) {
      if (!stage.isDirectory()) continue;
      for (const name of (await readdir(join(root, stage.name))).filter(name => /^attempt-\d+\.json$/.test(name))) {
        const path = join(root, stage.name, name);
        let record: { branch?: unknown; baseCommit?: unknown; startedAt?: unknown };
        try { record = JSON.parse(await readFile(path, 'utf8')); } catch { unreadableRecords.push(path); continue; }
        const { branch, baseCommit, startedAt } = record ?? {};
        if (typeof branch !== 'string' || typeof baseCommit !== 'string' || typeof startedAt !== 'string') { unreadableRecords.push(path); continue; }
        const seen = earliest.get(branch);
        if (!seen || startedAt < seen.startedAt) earliest.set(branch, { baseCommit, startedAt, path });
      }
    }
  }
  const flagged: Record<string, string> = {};
  for (const ref of Object.keys(refs).filter(ref => ref.startsWith(heads))) {
    const id = ref.slice(heads.length);
    const base = refs[bases + id];
    const record = earliest.get(`agent-os/${id}`);
    if (!record) flagged[id] = '没有核心写下的尝试记录，无法核对起点';
    else if (record.baseCommit !== base) flagged[id] = `镜像里的起点 ${base ?? '（缺失）'} 与最早的尝试记录（${record.startedAt}，${record.path}）里的 ${record.baseCommit} 不符`;
  }
  return { flagged, unreadableRecords: unreadableRecords.sort() };
}

/** 被标记的工作项都要在核对清单的 acknowledged 里确认过，否则拒绝导入 */
export function assertAcknowledged(flagged: Record<string, string>, acknowledged: unknown): void {
  if (!Array.isArray(acknowledged) || !acknowledged.every(id => typeof id === 'string')) throw new Error('核对清单的 acknowledged 必须是工作项 ID 的数组');
  const missing = Object.keys(flagged).filter(id => !acknowledged.includes(id));
  if (missing.length) {
    throw new Error(`以下工作项的起点未能与尝试记录对上，核对后把 ID 加进清单的 acknowledged 再导入：\n${missing.map(id => `- ${id}：${flagged[id]}`).join('\n')}`);
  }
}

/** reviewed 为空参数时只列清单。传入人工核对过的完整清单才构建新镜像。 */
export async function migrateLegacyMirror(dataDir: string, project: string, image: string, reviewed?: Inventory): Promise<Inventory> {
  const source = join(dataDir, 'repos', `${project}.git`);
  const target = join(dataDir, 'core-repos', `${project}.git`);
  if (!existsSync(source)) throw new Error(`找不到旧镜像 ${source}`);
  if (existsSync(target)) throw new Error(`核心镜像已经存在：${target}`);
  const docker = new DockerCli();
  const run = async (entrypoint: string, args: string[], bundle?: string) => {
    const result = await docker.exec(['run', '--rm', '--pull=never', '--network', 'none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--volume', `${source}:/old:ro`, ...(bundle ? ['--volume', `${bundle}:/out.bundle:rw`] : []), '--workdir', '/old', '--entrypoint', entrypoint, image, ...args], 600_000);
    if (result.code !== 0) throw new Error(`旧镜像导出失败：${result.stderr}`);
    return result.stdout;
  };
  const list = inventory(await run('git', ['--no-replace-objects', '-c', 'safe.directory=/old', 'for-each-ref', '--format=%(objectname) %(refname)', heads, bases]));
  if (reviewed === undefined) return list;
  if (!reviewed || typeof reviewed !== 'object' || Array.isArray(reviewed)) throw new Error('核对清单格式无效');
  const check = (got: Inventory) => {
    const refs = Object.keys(got);
    if (refs.length !== Object.keys(reviewed).length || !refs.every(ref => reviewed[ref] === got[ref])) throw new Error('引用与已核对清单不符，请重新核对');
  };
  check(list);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(dirname(target), '.migration-'));
  const fresh = join(temp, 'mirror.git');
  try {
    await exec('git', ['init', '--bare', '--quiet', fresh]);
    const git = (args: string[]) => exec('git', args, { cwd: fresh });
    if (Object.keys(list).length) {
      const bundle = join(temp, 'old.bundle');
      // git bundle 输出到 stdout（由容器内 sh 的固定重定向写入单个挂载文件），不会在挂载点旁创建锁文件。
      await writeFile(bundle, '', { mode: 0o600, flag: 'wx' });
      await run('sh', ['-ec',
        'git --no-replace-objects -c safe.directory=/old -c core.hooksPath=/dev/null bundle create - "--glob=refs/heads/agent-os/*" "--glob=refs/agent-os-base/*" > /out.bundle'], bundle);
      check(inventory((await git(['bundle', 'list-heads', bundle])).stdout));
      await git(['bundle', 'verify', bundle]);
      await git(['-c', 'fetch.fsckObjects=true', 'fetch', '--no-tags', '--no-recurse-submodules', bundle, `${heads}*:${heads}*`, `${bases}*:${bases}*`]);
      for (const ref of Object.keys(list).filter(ref => ref.startsWith(heads))) {
        if (!list[bases + ref.slice(heads.length)]) throw new Error(`分支 ${ref} 缺少可核对的工作项起点`);
      }
      for (const [ref, base] of Object.entries(list).filter(([ref]) => ref.startsWith(bases))) {
        const head = list[heads + ref.slice(bases.length)];
        if (!head) throw new Error(`起点 ${ref} 缺少对应工作项分支`);
        await git(['merge-base', '--is-ancestor', base, head]);
      }
    }
    await rename(fresh, target);
    return list;
  } finally { await rm(temp, { recursive: true, force: true }); }
}
