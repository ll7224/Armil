// Standalone local relay support. Also read by the core; no model or CLI dependency.
const { execFileSync } = require('node:child_process');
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
function captureTree(worktree, dir, ref) {
  const index = path.join(dir, `snapshot-index-${randomUUID()}`);
  const env = { GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: '0' };
  try {
    // HEAD, rather than the task base, keeps newly committed ignored files tracked.
    run(worktree, ['read-tree', 'HEAD'], env);
    run(worktree, ['add', '-A', '--', '.'], env);
    // A force-staged ignored file is tracked by the real index even before its
    // first commit. Include its working contents without touching that index.
    const ignoredTracked = run(worktree, ['ls-files', '--cached', '--ignored', '--exclude-standard', '-z']).split('\0').filter(name => {
      if (!name) return false;
      try { fs.lstatSync(path.join(worktree, name)); return true; } catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false; throw error; }
    });
    if (ignoredTracked.length) run(worktree, ['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], env, `${ignoredTracked.join('\0')}\0`);
    const tree = run(worktree, ['write-tree'], env).trim();
    if (ref) run(worktree, ['update-ref', ref, tree]);
    return { tree, head: run(worktree, ['rev-parse', 'HEAD']).trim() };
  } finally { fs.rmSync(index, { force: true }); fs.rmSync(`${index}.lock`, { force: true }); }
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
module.exports = { captureTree, diffFiles, readLedger, initialize, recordRound, refreshLastRound };
