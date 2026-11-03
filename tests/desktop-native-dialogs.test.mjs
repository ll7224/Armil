import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** desktop/src 下的全部 TypeScript 源文件 */
function sources(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
  });
}

test('desktop never relies on native confirm / alert / prompt dialogs (they do not show in the Tauri WKWebView)', () => {
  const offenders = [];
  for (const file of sources('desktop/src')) {
    readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      // 注释里提到原因是允许的；调用才算
      const code = line.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, '');
      if (/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(code)) offenders.push(`${file}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], '改用界面内确认（见 app.ts 的 archiveConfirm 与 revokeMachine）');
});
