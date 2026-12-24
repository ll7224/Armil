import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyHref, isImagePath, linkifyText, looksLikeFilePath, parseFileRef, pathCrumbs, resolveRelativePath, stepFilePaths } from '../desktop/src/links.ts';

test('file references carry optional line ranges in the common CLI spellings', () => {
  assert.deepEqual(parseFileRef('src/a.ts'), { path: 'src/a.ts' });
  assert.deepEqual(parseFileRef('src/a.ts:12'), { path: 'src/a.ts', line: 12 });
  assert.deepEqual(parseFileRef('src/a.ts:12:3'), { path: 'src/a.ts', line: 12, column: 3 });
  assert.deepEqual(parseFileRef('src/a.ts:12-20'), { path: 'src/a.ts', line: 12, endLine: 20 });
  assert.deepEqual(parseFileRef('src/a.ts#L12-L20'), { path: 'src/a.ts', line: 12, endLine: 20 });
  assert.deepEqual(parseFileRef('src/a.ts#L5C2'), { path: 'src/a.ts', line: 5, column: 2 });
  assert.deepEqual(parseFileRef('src/a.ts#L5C2-L10C7'), { path: 'src/a.ts', line: 5, column: 2, endLine: 10 });
  assert.deepEqual(parseFileRef('a.ts:0:3'), { path: 'a.ts' });
  assert.deepEqual(parseFileRef('a.ts:4:0'), { path: 'a.ts', line: 4 });
  assert.deepEqual(parseFileRef('a.ts#L10000001C2'), { path: 'a.ts' });
  assert.deepEqual(parseFileRef('a.ts#L1C10000001'), { path: 'a.ts', line: 1 });
  assert.equal(parseFileRef('a.ts#C2').column, undefined);
  assert.equal(parseFileRef(''), undefined);
  assert.equal(parseFileRef(':12'), undefined);
});

test('links are split into web pages, worktree files, and nothing', () => {
  assert.deepEqual(classifyHref('https://example.com/a?b=1'), { kind: 'web', url: 'https://example.com/a?b=1' });
  assert.deepEqual(classifyHref('mailto:a@example.com'), { kind: 'web', url: 'mailto:a@example.com' });
  assert.deepEqual(classifyHref('src/%E4%B8%AD%E6%96%87.md'), { kind: 'file', path: 'src/中文.md' });
  assert.deepEqual(classifyHref('/Users/me/wt/src/a.ts:42'), { kind: 'file', path: '/Users/me/wt/src/a.ts', line: 42 });
  assert.deepEqual(classifyHref('file:///Users/me/wt/a.ts#L3'), { kind: 'file', path: '/Users/me/wt/a.ts', line: 3 });
  assert.deepEqual(classifyHref('file:///wt/a.ts#L3C8'), { kind: 'file', path: '/wt/a.ts', line: 3, column: 8 });
  assert.deepEqual(classifyHref('http://user@localhost:3000/'), { kind: 'none' });
  assert.equal(classifyHref('https://example.com/@armil').kind, 'web');
  assert.deepEqual(classifyHref('README.md:7'), { kind: 'file', path: 'README.md', line: 7 }, 'a line suffix is not a URL scheme');
  for (const none of ['javascript:alert(1)', 'vscode://file/a.ts', 'data:text/html,x', '#heading', '', 'http://', 'smb://host/x']) assert.deepEqual(classifyHref(none), { kind: 'none' }, none);
});

test('inline code only becomes a file link when it looks like a path', () => {
  for (const yes of ['src/a.ts', 'src/a.ts:12', 'README.md', 'package.json', 'desktop/src/ui/cockpit.ts#L30', '/abs/path/x.rs', 'docs/', 'docs/中文说明.md']) assert.equal(looksLikeFilePath(yes), true, yes);
  for (const no of ['item.workItem', 'node:fs', '1.5.12', 'pnpm build', '@types/node', '--flag', 'https://x.com/a.js', 'a/b', '$HOME/x.ts', 'src/*.ts', '~/.claude/settings.json', 'v2.0']) assert.equal(looksLikeFilePath(no), false, no);
});

test('user text gets clickable URLs without swallowing trailing punctuation or HTML', () => {
  assert.equal(linkifyText('看 https://example.com/a?x=1&y=2。然后'),
    '看 <a href="https://example.com/a?x=1&amp;y=2" data-link-kind="web" title="https://example.com/a?x=1&amp;y=2">https://example.com/a?x=1&amp;y=2</a>。然后');
  assert.equal(linkifyText('<b>(https://a.dev)</b>'), '&lt;b&gt;(<a href="https://a.dev/" data-link-kind="web" title="https://a.dev/">https://a.dev</a>)&lt;/b&gt;');
  assert.equal(linkifyText('没有链接 <x>'), '没有链接 &lt;x&gt;');
});

test('tool inputs, crumbs and relative paths', () => {
  assert.deepEqual(stepFilePaths({ file_path: '/wt/a.ts', path: '/wt/a.ts' }), ['/wt/a.ts']);
  assert.deepEqual(stepFilePaths({ changes: [{ path: 'a.ts', kind: 'update' }, { path: 'b.ts' }, {}] }), ['a.ts', 'b.ts']);
  assert.deepEqual(stepFilePaths({ command: 'ls' }), []);
  assert.deepEqual(pathCrumbs('src/ui/a.ts'), [{ name: 'src', path: 'src' }, { name: 'ui', path: 'src/ui' }, { name: 'a.ts', path: 'src/ui/a.ts' }]);
  assert.deepEqual(pathCrumbs('.'), []);
  assert.equal(resolveRelativePath('docs/guide', '../img/a.png'), 'docs/img/a.png');
  assert.equal(resolveRelativePath('.', './a.md'), 'a.md');
  assert.equal(resolveRelativePath('src', '..'), '.');
  assert.equal(resolveRelativePath('a', '../../../x'), 'x');
  assert.equal(resolveRelativePath('docs', '/abs/x.md'), '/abs/x.md');
  assert.equal(isImagePath('a/b.PNG'), true); assert.equal(isImagePath('a.ts'), false);
});
