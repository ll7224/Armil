import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_TEXT_BYTES, readWorktreeFile, readWorktreeImage, WorktreeFileError } from '../src/task-center/session-files.ts';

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

test('reads text, directories, images and binaries inside the worktree with normalized relative paths', t => {
  const { worktree } = fixture(t);
  assert.deepEqual(readWorktreeFile(worktree, 'README.md'), { kind: 'text', path: 'README.md', size: Buffer.byteLength('# 标题\n第二行\n'), content: '# 标题\n第二行\n' });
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
  assert.deepEqual(readWorktreeFile(worktree, 'bin.dat'), { kind: 'binary', path: 'bin.dat', size: 4 });
});

test('large text is truncated at the limit and flagged', t => {
  const { worktree } = fixture(t);
  writeFileSync(join(worktree, 'big.log'), 'x'.repeat(MAX_TEXT_BYTES + 10));
  const file = readWorktreeFile(worktree, 'big.log');
  assert.equal(file.truncated, true); assert.equal(file.content.length, MAX_TEXT_BYTES); assert.equal(file.size, MAX_TEXT_BYTES + 10);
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
