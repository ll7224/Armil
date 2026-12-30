// Standalone local relay support. Also read by the core; no model or CLI dependency.
const { execFile, execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const GIT_ENV_STRIP = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_SUPER_PREFIX',
];
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of GIT_ENV_STRIP) delete env[key];
  return { ...env, GIT_OPTIONAL_LOCKS: '0', ...extra };
}
const run = (cwd, args, env = {}, input) => execFileSync('git', ['-C', cwd, '--literal-pathspecs', ...args], {
  encoding: 'utf8', env: cleanEnv(env), input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024,
});
const fileAt = dir => path.join(dir, 'round-snapshots.json');
function readLedger(dir) {
  try { return JSON.parse(fs.readFileSync(fileAt(dir), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}
function saveLedger(dir, ledger) {
  const file = fileAt(dir); const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ledger), { mode: 0o600 }); fs.renameSync(tmp, file);
}
// 只在入箱前的预览允许异步等待，实际落链与交付核查保持同步。
const routingConfig = ['-c', 'core.ignoreStat=false', '-c', 'core.trustctime=true',
  '-c', 'core.checkStat=default', '-c', 'core.fsmonitor=false', '-c', 'core.splitIndex=false'];
function* snapshotCommands(worktree, env, ref, onlyTree, inspectIndex) {
  // HEAD, rather than the task base, keeps newly committed ignored files tracked.
  // Do not inherit assume-unchanged or a filesystem monitor in a temporary routing index.
  const config = onlyTree ? routingConfig : [];
  yield [[...config, 'read-tree', 'HEAD'], env];
  yield [[...config, 'add', '-A', '--', '.'], env];
  inspectIndex?.();
  // Include force-staged ignored files by working contents without touching the real index.
  const raw = yield [['ls-files', '--cached', '--ignored', '--exclude-standard', '-z']];
  const ignoredTracked = raw.split('\0').filter(name => {
    if (!name) return false;
    try { fs.lstatSync(path.join(worktree, name)); return true; }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false; throw error; }
  });
  if (ignoredTracked.length) yield [['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], env, ignoredTracked.join('\0') + '\0'];
  const tree = (yield [['write-tree'], env]).trim();
  if (ref) yield [['update-ref', ref, tree]];
  return onlyTree ? { tree } : { tree, head: (yield [['rev-parse', 'HEAD']]).trim() };
}
// An unchanged stat says nothing about newly applicable clean filters, encoding or CRLF rules.
// Ask Git on both sides of delivery. Use a fresh index if any conversion could be involved.
const crlf = ['config', '--default', 'false', '--get', 'core.autocrlf'];
const attributes = ['check-attr', '-a', '-z', '--stdin'];
// Only skip restaging when Git verifies that the private index AND the working
// directory are clean against the current HEAD. Compute the tree from HEAD again.
// Changed paths, untracked files, force-staged ignored files and attributes all
// produce NUL-delimited output, which cannot be mistaken for two clean lines.
const checkIndex = `
  failed=0; index=$1; repo=$2; shift 2
  GIT_INDEX_FILE="$index" git -C "$repo" --literal-pathspecs "$@" status -z --porcelain=v1 --untracked-files=all --ignore-submodules=none & state=$!
  git -C "$repo" rev-parse --verify 'HEAD^{tree}' & tree=$!
  git -C "$repo" --literal-pathspecs ls-files --cached --ignored --exclude-standard -z & ignored=$!
  git -C "$repo" --literal-pathspecs config --default false --get core.autocrlf & config=$!
  git -C "$repo" --literal-pathspecs check-attr -a -z --stdin || failed=1
  wait "$state" || failed=1
  wait "$tree" || failed=1
  wait "$ignored" || failed=1
  wait "$config" || failed=1
  exit "$failed"`;

function checkedIndex(worktree, index, hints) {
  if (!hints || process.platform === 'win32') return false;
  fs.writeFileSync(index, hints.index, { flag: 'wx', mode: 0o600 });
  // Round down, never up: a same-tick edit must still trigger Git's racy-file checks.
  const mtime = Math.floor(hints.mtimeMs / 1000);
  fs.utimesSync(index, mtime, mtime);
  try {
    const result = execFileSync('/bin/sh', ['-c', checkIndex, 'snapshot', index, worktree, ...routingConfig], {
      input: hints.paths, maxBuffer: 32 * 1024 * 1024, stdio: 'pipe',
      env: cleanEnv({ ENV: '', BASH_ENV: '' }),
    });
    const lines = result.toString().split('\n');
    if (lines.length === 3 && !lines[2] && lines.includes('false')) {
      const head = lines.find(row => /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(row));
      if (head && head === hints.expected) return head;
    }
  } catch { /* old Git: start over without hints */ }
  fs.rmSync(index, { force: true });
  return false;
}

function captureTree(worktree, dir, ref, onlyTree = false, hints) {
  const index = path.join(dir, `snapshot-index-${randomUUID()}`);
  const env = { GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: '0' };
  try {
    const clean = onlyTree && !ref && checkedIndex(worktree, index, hints);
    if (clean) return { tree: clean };
    const commands = snapshotCommands(worktree, env, ref, onlyTree);
    let step = commands.next();
    while (!step.done) step = commands.next(run(worktree, ...step.value));
    return step.value;
  } finally { fs.rmSync(index, { force: true }); fs.rmSync(`${index}.lock`, { force: true }); }
}
async function previewTree(worktree, dir) {
  const index = path.join(dir, 'snapshot-index-' + randomUUID());
  const env = { GIT_INDEX_FILE: index };
  const read = (args, extra, input) => new Promise((resolve, reject) => {
    const child = execFile('git', ['-C', worktree, '--literal-pathspecs', ...args], {
      encoding: 'utf8', env: cleanEnv(extra), maxBuffer: 32 * 1024 * 1024,
    }, (error, output) => error ? reject(error) : resolve(output));
    child.stdin.on('error', () => { /* the process completion reports any failure */ });
    // check-attr 可以先启动等待 ls-files；失败时关闭 stdin，不留悬挂的 Git 进程。
    if (input instanceof Promise) input.then(paths => child.stdin.end(paths), () => child.stdin.end());
    else child.stdin.end(input);
  });
  // Only inspect the immutable file list. write-tree may refresh Git's cache-tree
  // extension. Read the actual index bytes after it exits, never while holding its lock.
  const eligiblePaths = async () => {
    const size = fs.statSync(index).size;
    if (process.platform === 'win32' || size <= 16384 || size > 4 * 1024 * 1024) return;
    const listing = read(['ls-files', '--cached', '-z'], env);
    const [paths, conversion, attrs] = await Promise.all([listing, read(crlf), read(attributes, env, listing)]);
    if (paths && !paths.includes('\uFFFD') && Buffer.byteLength(paths) + size <= 4 * 1024 * 1024
      && conversion.trim() === 'false' && !attrs) return paths;
  };
  let proof;
  try {
    const commands = snapshotCommands(worktree, env, undefined, true, () => {
      proof = eligiblePaths().catch(() => undefined);
    });
    let step = commands.next(), forced = false;
    while (!step.done) {
      if (step.value[2] !== undefined) forced = true; // force-staged files change the list
      step = commands.next(await read(...step.value));
    }
    const paths = await proof;
    if (paths && !forced) {
      const stat = fs.statSync(index);
      if (Buffer.byteLength(paths) + stat.size <= 4 * 1024 * 1024) {
        return { ...step.value, hints: { index: fs.readFileSync(index), mtimeMs: stat.mtimeMs, paths, expected: step.value.tree } };
      }
    }
    return step.value;
  } finally {
    await proof;
    fs.rmSync(index, { force: true });
    fs.rmSync(index + '.lock', { force: true });
  }
}
function diffFiles(worktree, base, tree) {
  const status = run(worktree, ['diff', '--name-status', '-z', '--no-renames', base, tree, '--']).split('\0');
  const counts = new Map(run(worktree, ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', base, tree, '--']).split('\0').flatMap(row => {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(row);
    return match ? [[match[3], { additions: match[1] === '-' ? 0 : Number(match[1]), deletions: match[2] === '-' ? 0 : Number(match[2]), ...(match[1] === '-' ? { binary: true } : {}) }]] : [];
  }));
  const files = [];
  for (let i = 0; i + 1 < status.length; i += 2) files.push({ status: status[i], path: status[i + 1], ...counts.get(status[i + 1]) });
  return files;
}
function refFor(dir, name) { return `refs/agent-os/snapshots/${path.basename(dir)}/${name}`; }
function initialize(dir, worktree, base, options = {}) {
  const previous = readLedger(dir);
  if (previous) return previous;
  if (options.isGitRepo === false) {
    const ledger = { version: 1, nonGit: true, rounds: [] };
    saveLedger(dir, ledger); return ledger;
  }
  try {
    const snapshot = captureTree(worktree, dir, refFor(dir, 'initial'));
    const ledger = { version: 1, initialTree: snapshot.tree, base: base ?? snapshot.head, rounds: [] };
    saveLedger(dir, ledger); return ledger;
  } catch (error) {
    // 仅在确认目录不是有效 Git 仓库或尚未产生任何提交（unborn HEAD）时降级为纯计时账本
    if (!base) {
      let hasHeadCommit = false;
      try {
        run(worktree, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
        hasHeadCommit = true;
      } catch {
        hasHeadCommit = false;
      }
      if (!hasHeadCommit) {
        const ledger = { version: 1, nonGit: true, rounds: [] };
        saveLedger(dir, ledger); return ledger;
      }
    }
    throw error;
  }
}
function recordRound(dir, worktree, key, offset) {
  const ledger = readLedger(dir);
  if (!ledger) throw new Error('本轮开始前没有记录基线，不能重建历史快照');
  if (ledger.rounds.some(round => round.key === key)) return;
  if (ledger.nonGit) {
    ledger.rounds.push({ key, offset, at: new Date().toISOString(), files: [] });
    saveLedger(dir, ledger);
    return;
  }
  const base = ledger.rounds.at(-1)?.tree ?? (ledger.rounds.length ? undefined : ledger.initialTree);
  let snapshot;
  try {
    snapshot = captureTree(worktree, dir, refFor(dir, `round-${ledger.rounds.length + 1}`));
    const totalFiles = diffFiles(worktree, ledger.base ?? ledger.initialTree, snapshot.tree);
    snapshot = { ...snapshot, totalFiles, ...(base ? { base, files: diffFiles(worktree, base, snapshot.tree) } : { files: [], error: '前一轮快照失败，无法精确比较本轮改动' }) };
    // 累计 totalFiles 只保留在最新一轮，避免历史每轮重复写入全量清单导致账本随轮次二次膨胀
    for (const prev of ledger.rounds) {
      if (prev && Object.prototype.hasOwnProperty.call(prev, 'totalFiles')) delete prev.totalFiles;
    }
  } catch (error) { snapshot = { files: [], error: `无法保存本轮快照：${error.message}` }; }
  ledger.rounds.push({ key, offset, at: new Date().toISOString(), ...snapshot });
  saveLedger(dir, ledger);
}
function refreshLastRound(dir, worktree, offset, nextKey) {
  const ledger = readLedger(dir);
  if (!ledger || !ledger.rounds.length) return false;
  const last = ledger.rounds[ledger.rounds.length - 1];
  const resolvedKey = typeof nextKey === 'string' && nextKey ? nextKey : last.key;
  if (ledger.nonGit) {
    ledger.rounds[ledger.rounds.length - 1] = { key: resolvedKey, offset, at: new Date().toISOString(), files: [] };
    saveLedger(dir, ledger);
    return true;
  }
  const ref = refFor(dir, `round-${ledger.rounds.length}`);
  const base = last.base ?? (ledger.rounds.length === 1 ? ledger.initialTree : ledger.rounds[ledger.rounds.length - 2]?.tree);
  let snapshot;
  try {
    snapshot = captureTree(worktree, dir, ref);
    snapshot = {
      ...snapshot,
      totalFiles: diffFiles(worktree, ledger.base ?? ledger.initialTree, snapshot.tree),
      ...(base ? { base, files: diffFiles(worktree, base, snapshot.tree) } : { files: [], error: '前一轮快照失败，无法精确比较本轮改动' }),
    };
    for (let i = 0; i < ledger.rounds.length - 1; i++) {
      const prev = ledger.rounds[i];
      if (prev && Object.prototype.hasOwnProperty.call(prev, 'totalFiles')) delete prev.totalFiles;
    }
  } catch (error) {
    snapshot = { files: [], error: `无法更新本轮快照：${error.message}` };
  }
  ledger.rounds[ledger.rounds.length - 1] = { key: resolvedKey, offset, at: new Date().toISOString(), ...snapshot };
  saveLedger(dir, ledger);
  return true;
}
module.exports = { captureTree, previewTree, diffFiles, readLedger, initialize, recordRound, refreshLastRound };
