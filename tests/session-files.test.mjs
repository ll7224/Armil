import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_TEXT_BYTES,
  readGitTreeFile,
  readGitTreeRecursive,
  readWorktreeFile,
  readWorktreeImage,
  readWorktreeTree,
  WorktreeFileError,
  writeWorktreeFile,
} from '../src/task-center/session-files.ts';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'session-files-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const worktree = join(root, 'work tree');
  mkdirSync(join(worktree, 'src', 'deep'), { recursive: true });
  writeFileSync(join(worktree, 'README.md'), '# 标题\n第二行\n');
  writeFileSync(join(worktree, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(worktree, 'bin.dat'), Buffer.from([1, 2, 0, 3]));
  writeFileSync(join(worktree, 'shot.png'), Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  writeFileSync(join(worktree, 'diagram.svg'), '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  writeFileSync(join(worktree, 'fake.svg'), 'not an svg');
  writeFileSync(join(root, 'secret.txt'), 'outside');
  symlinkSync(join(root, 'secret.txt'), join(worktree, 'escape.txt'));
  symlinkSync(join(worktree, 'src', 'a.ts'), join(worktree, 'alias.ts'));
  return { root, worktree };
}

const rejects = (fn, status, pattern) => assert.throws(fn, error => error instanceof WorktreeFileError && error.status === status && pattern.test(error.message));

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
}).trim();

test('reads text, directories, images and binaries inside the worktree with normalized relative paths and etag metadata', t => {
  const { worktree } = fixture(t);
  const readme = readWorktreeFile(worktree, 'README.md');
  assert.equal(readme.kind, 'text');
  assert.equal(readme.path, 'README.md');
  assert.equal(readme.size, Buffer.byteLength('# 标题\n第二行\n'));
  assert.equal(readme.content, '# 标题\n第二行\n');
  assert.equal(readme.writable, true);
  assert.equal(readme.readOnlyReason, undefined);
  assert.match(readme.etag, /^\d+-\d+-[0-9a-f]{16}$/);
  assert.equal(typeof readme.mtimeMs, 'number');

  assert.equal(readWorktreeFile(worktree, './src/../src/a.ts').path, 'src/a.ts');
  assert.equal(readWorktreeFile(worktree, join(worktree, 'src', 'a.ts')).path, 'src/a.ts', 'absolute path inside the worktree');
  assert.equal(readWorktreeFile(worktree, join(realpathSync(worktree), 'src', 'a.ts')).path, 'src/a.ts', 'realpath spelling (macOS /private/var) is accepted');
  assert.equal(readWorktreeFile(worktree, 'alias.ts').path, 'src/a.ts', 'symlinks inside the worktree resolve to their target');
  const root = readWorktreeFile(worktree, '');
  assert.equal(root.kind, 'directory'); assert.equal(root.path, '.');
  assert.deepEqual(root.entries.slice(0, 1), [{ name: 'src', type: 'directory' }], 'directories are listed first');
  assert.ok(root.entries.some(entry => entry.name === 'README.md' && entry.type === 'file' && entry.size > 0));
  assert.equal(readWorktreeFile(worktree, 'src').entries[0].name, 'deep');
  assert.deepEqual(readWorktreeFile(worktree, 'shot.png'), { kind: 'image', path: 'shot.png', size: 16, mediaType: 'image/png' });
  assert.equal(readWorktreeFile(worktree, 'diagram.svg').kind, 'image');
  assert.equal(readWorktreeFile(worktree, 'fake.svg').kind, 'text', 'an .svg without svg markup stays text');
  assert.deepEqual(readWorktreeFile(worktree, 'bin.dat'), { kind: 'binary', path: 'bin.dat', size: 4, writable: false, readOnlyReason: 'binary' });
});

test('large text is truncated at the limit and flagged read-only', t => {
  const { worktree } = fixture(t);
  writeFileSync(join(worktree, 'big.log'), 'x'.repeat(MAX_TEXT_BYTES + 10));
  const file = readWorktreeFile(worktree, 'big.log');
  assert.equal(file.truncated, true);
  assert.equal(file.writable, false);
  assert.equal(file.readOnlyReason, 'truncated');
  assert.equal(file.content.length, MAX_TEXT_BYTES);
  assert.equal(file.size, MAX_TEXT_BYTES + 10);
});

test('paths outside the worktree, symlink escapes and missing files are rejected', t => {
  const { root, worktree } = fixture(t);
  rejects(() => readWorktreeFile(worktree, '../secret.txt'), 400, /worktree 里/);
  rejects(() => readWorktreeFile(worktree, join(root, 'secret.txt')), 400, /worktree 里/);
  rejects(() => readWorktreeFile(worktree, '/etc/hosts'), 400, /worktree 里/);
  rejects(() => readWorktreeFile(worktree, 'escape.txt'), 400, /符号链接/);
  rejects(() => readWorktreeFile(worktree, 'nope.md'), 404, /找不到/);
  rejects(() => readWorktreeFile(worktree, 'a\0b'), 400, /无效/);
  rejects(() => readWorktreeFile(join(root, 'gone'), 'README.md'), 404, /worktree/);
});

test('raw bytes are only served for recognized images', t => {
  const { worktree } = fixture(t);
  const image = readWorktreeImage(worktree, 'shot.png');
  assert.equal(image.mediaType, 'image/png'); assert.equal(image.bytes.length, 16);
  assert.equal(readWorktreeImage(worktree, 'diagram.svg').mediaType, 'image/svg+xml');
  rejects(() => readWorktreeImage(worktree, 'README.md'), 415, /图片/);
  rejects(() => readWorktreeImage(worktree, 'fake.svg'), 415, /图片/);
  rejects(() => readWorktreeImage(worktree, 'src'), 415, /图片/);
  rejects(() => readWorktreeImage(worktree, 'escape.txt'), 400, /符号链接/);
});

test('writeWorktreeFile enforces optimistic locking, atomic mode-preserving writes, and security boundaries', t => {
  const { root, worktree } = fixture(t);
  mkdirSync(join(worktree, '.git'), { recursive: true });
  writeFileSync(join(worktree, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n');
  symlinkSync(join(worktree, '.git', 'config'), join(worktree, 'git-config-link'));
  const scriptPath = join(worktree, 'run.sh');
  writeFileSync(scriptPath, '#!/bin/sh\necho v1\n');
  chmodSync(scriptPath, 0o755);

  // 1. Happy path: matching etag atomically updates content and preserves executable permissions
  const before = readWorktreeFile(worktree, 'run.sh');
  assert.equal(before.writable, true);
  const saved = writeWorktreeFile(worktree, { path: 'run.sh', content: '#!/bin/sh\necho v2\n', expectedEtag: before.etag });
  assert.equal(saved.ok, true);
  assert.equal(saved.path, 'run.sh');
  assert.notEqual(saved.etag, before.etag);
  assert.equal(readFileSync(scriptPath, 'utf8'), '#!/bin/sh\necho v2\n');
  assert.equal(statSync(scriptPath).mode & 0o777, 0o755, 'atomic write preserves original file mode');
  assert.equal(readdirSync(worktree).some(name => name.startsWith('.agent-os-edit.')), false, 'no leftover temp files');

  // 2. Concurrent edit conflict: stale etag returns conflict + latest content without clobbering disk
  writeFileSync(scriptPath, '#!/bin/sh\necho agent-update\n');
  const conflict = writeWorktreeFile(worktree, { path: 'run.sh', content: '#!/bin/sh\necho user-stale\n', expectedEtag: saved.etag });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.currentContent, '#!/bin/sh\necho agent-update\n');
  assert.notEqual(conflict.currentEtag, saved.etag);
  assert.equal(readFileSync(scriptPath, 'utf8'), '#!/bin/sh\necho agent-update\n', 'conflict must never overwrite disk');

  // 3. Re-saving with fresh etag succeeds; writing via in-worktree symlink updates canonical target and preserves symlink
  const aliasBefore = readWorktreeFile(worktree, 'alias.ts');
  const aliasSaved = writeWorktreeFile(worktree, { path: 'alias.ts', content: 'export const a = 2;\n', expectedEtag: aliasBefore.etag });
  assert.equal(aliasSaved.ok, true);
  assert.equal(aliasSaved.path, 'src/a.ts');
  assert.equal(lstatSync(join(worktree, 'alias.ts')).isSymbolicLink(), true, 'symlink itself remains intact');
  assert.equal(readFileSync(join(worktree, 'src', 'a.ts'), 'utf8'), 'export const a = 2;\n');

  // 4. .git metadata reads as git_internal read-only and writes are rejected with 403
  const gitConfig = readWorktreeFile(worktree, '.git/config');
  assert.equal(gitConfig.writable, false);
  assert.equal(gitConfig.readOnlyReason, 'git_internal');
  rejects(() => writeWorktreeFile(worktree, { path: '.git/config', content: 'hacked', expectedEtag: gitConfig.etag }), 403, /\.git/);
  rejects(() => writeWorktreeFile(worktree, { path: 'git-config-link', content: 'hacked', expectedEtag: gitConfig.etag }), 403, /\.git/);

  // 5. Path escape, symlink escape, binary, image, NUL content, oversized content, missing file, directory
  rejects(() => writeWorktreeFile(worktree, { path: '../secret.txt', content: 'x', expectedEtag: 'e' }), 400, /worktree 里/);
  rejects(() => writeWorktreeFile(worktree, { path: join(root, 'secret.txt'), content: 'x', expectedEtag: 'e' }), 400, /worktree 里/);
  rejects(() => writeWorktreeFile(worktree, { path: 'escape.txt', content: 'x', expectedEtag: 'e' }), 400, /符号链接/);
  rejects(() => writeWorktreeFile(worktree, { path: 'bin.dat', content: 'x', expectedEtag: 'e' }), 415, /二进制/);
  rejects(() => writeWorktreeFile(worktree, { path: 'shot.png', content: 'x', expectedEtag: 'e' }), 415, /图片/);
  rejects(() => writeWorktreeFile(worktree, { path: 'README.md', content: 'a\0b', expectedEtag: 'e' }), 415, /空字节/);
  rejects(() => writeWorktreeFile(worktree, { path: 'README.md', content: 'x'.repeat(MAX_TEXT_BYTES + 1), expectedEtag: 'e' }), 413, /1 MB/);
  rejects(() => writeWorktreeFile(worktree, { path: 'missing.ts', content: 'x', expectedEtag: 'e' }), 404, /找不到/);
  rejects(() => writeWorktreeFile(worktree, { path: 'src', content: 'x', expectedEtag: 'e' }), 415, /普通文本/);
  writeFileSync(join(worktree, 'huge.txt'), 'x'.repeat(MAX_TEXT_BYTES + 10));
  rejects(() => writeWorktreeFile(worktree, { path: 'huge.txt', content: 'small', expectedEtag: 'e' }), 413, /1 MB/);
});

test('readWorktreeTree and readGitTreeRecursive filter, ignore build dirs, overlay git status, and handle truncation & snapshots', t => {
  const root = mkdtempSync(join(tmpdir(), 'session-tree-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'src', 'ui'), { recursive: true });
  mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(join(repo, 'dist'), { recursive: true });
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\ndist/\n*.tmp\n');
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  writeFileSync(join(repo, 'src', 'keep.ts'), 'export const keep = 1;\n');
  writeFileSync(join(repo, 'src', 'ui', 'panel.ts'), 'export const panel = 1;\n');
  writeFileSync(join(repo, 'src', 'remove-me.ts'), 'bye\n');
  writeFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'ignored\n');
  writeFileSync(join(repo, 'dist', 'bundle.js'), 'ignored\n');
  writeFileSync(join(repo, '.DS_Store'), 'junk');
  writeFileSync(join(root, 'outside.txt'), 'secret');
  symlinkSync(join(root, 'outside.txt'), join(repo, 'escape.txt'));

  git(repo, 'init');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  const base = git(repo, 'rev-parse', 'HEAD');

  // Create session changes: modified, committed added, deleted, untracked, plus ignored file
  writeFileSync(join(repo, 'src', 'added.ts'), 'export const added = 1;\n');
  git(repo, 'add', 'src/added.ts');
  git(repo, 'commit', '-m', 'add file');
  writeFileSync(join(repo, 'src', 'ui', 'panel.ts'), 'export const panel = 2;\n');
  unlinkSync(join(repo, 'src', 'remove-me.ts'));
  writeFileSync(join(repo, 'notes.md'), 'untracked note\n');
  writeFileSync(join(repo, 'scratch.tmp'), 'gitignored\n');

  const full = readWorktreeTree(repo, { base, isGitRepo: true });
  assert.equal(full.root, '.');
  assert.equal(full.fromArchive, undefined);
  assert.equal(full.changedCount, 4, 'added + modified + deleted + untracked');
  const byPath = new Map(full.entries.map(e => [e.path, e]));
  assert.equal(byPath.has('node_modules'), false, 'node_modules ignored');
  assert.equal(byPath.has('dist'), false, 'dist ignored');
  assert.equal(byPath.has('.git'), false, '.git ignored');
  assert.equal(byPath.has('.DS_Store'), false, '.DS_Store ignored');
  assert.equal(byPath.has('escape.txt'), false, 'escaping symlink omitted');
  assert.equal(byPath.get('src/added.ts')?.gitStatus, 'A');
  assert.equal(byPath.get('src/ui/panel.ts')?.gitStatus, 'M');
  assert.equal(byPath.get('src/remove-me.ts')?.gitStatus, 'D');
  assert.equal(byPath.get('notes.md')?.gitStatus, '?');
  assert.equal(byPath.get('README.md')?.gitStatus, undefined);
  // Pre-order directory-first check: src comes before README.md, src/ui comes before src/added.ts
  const paths = full.entries.map(e => e.path);
  assert.ok(paths.indexOf('src') < paths.indexOf('README.md'));
  assert.ok(paths.indexOf('src/ui') < paths.indexOf('src/added.ts'));

  // onlyChanged returns only changed files + ancestor directories
  const onlyChanged = readWorktreeTree(repo, { base, isGitRepo: true, onlyChanged: true });
  assert.deepEqual(
    onlyChanged.entries.filter(e => e.type === 'file').map(e => `${e.path}:${e.gitStatus}`),
    ['src/ui/panel.ts:M', 'src/added.ts:A', 'src/remove-me.ts:D', 'notes.md:?'],
  );
  assert.ok(onlyChanged.entries.some(e => e.path === 'src/ui' && e.type === 'directory'));
  assert.equal(onlyChanged.entries.some(e => e.path === 'README.md'), false);

  // Query filter keeps matching files and ancestor directories
  const queried = readWorktreeTree(repo, { base, isGitRepo: true, query: 'PANEL' });
  assert.deepEqual(queried.entries.map(e => e.path), ['src', 'src/ui', 'src/ui/panel.ts']);

  // Truncation guard respects maxEntries
  const capped = readWorktreeTree(repo, { base, isGitRepo: true, maxEntries: 3 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.entries.length, 3);

  // Unloaded snapshot tree via readGitTreeRecursive & readGitTreeFile
  git(repo, 'add', '-A');
  const treeSha = git(repo, 'write-tree');
  const snapFile = readGitTreeFile(repo, treeSha, repo, 'src/ui/panel.ts');
  assert.equal(snapFile.kind, 'text');
  assert.equal(snapFile.writable, false);
  assert.equal(snapFile.readOnlyReason, 'unloaded');
  assert.match(snapFile.etag, /^git-[0-9a-f]{16}$/);

  const snapTree = readGitTreeRecursive(repo, treeSha, { base, onlyChanged: true });
  assert.equal(snapTree.fromArchive, true);
  const snapByPath = new Map(snapTree.entries.map(e => [e.path, e]));
  assert.equal(snapByPath.get('src/ui/panel.ts')?.gitStatus, 'M');
  assert.equal(snapByPath.get('src/added.ts')?.gitStatus, 'A');
  assert.equal(snapByPath.get('src/remove-me.ts')?.gitStatus, 'D');
  assert.equal(snapByPath.get('notes.md')?.gitStatus, 'A');
});
