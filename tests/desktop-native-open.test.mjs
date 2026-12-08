import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { desktopOpener, isLoopbackCoreUrl } from '../desktop/src/native-open.ts';

test('isLoopbackCoreUrl recognises local loopback core URLs and rejects remote or invalid inputs', () => {
  for (const ok of [
    'http://127.0.0.1:7420',
    'https://127.0.0.1:8443/',
    'http://127.0.0.2:7420',
    'http://localhost:7420',
    'https://LOCALHOST:7420/api',
    'http://[::1]:7420',
    'http://[0:0:0:0:0:0:0:1]:7420',
    '  http://127.0.0.1:7420  ',
  ]) {
    assert.equal(isLoopbackCoreUrl(ok), true, ok);
  }

  for (const bad of [
    '',
    '   ',
    'not-a-url',
    'http://127.0.0.1.evil.com:7420',
    'http://localhost.evil.com:7420',
    'http://192.168.1.10:7420',
    'https://core.example.com',
    'http://0.0.0.0:7420',
    'ftp://127.0.0.1:7420',
    'javascript:alert(1)',
    'file:///Users/me/project',
  ]) {
    assert.equal(isLoopbackCoreUrl(bad), false, bad);
  }
});

test('desktopOpener falls back cleanly with descriptive errors outside Tauri', async () => {
  const opener = desktopOpener();
  assert.equal(opener.canOpenPaths, false);
  await assert.rejects(() => opener.pickFolders(), /只有 Armil App/);
  await assert.rejects(() => opener.openProjectInFinder('/tmp'), /只有 Armil App/);
  await assert.rejects(() => opener.openProjectInTerminal('/tmp'), /只有 Armil App/);
});

test('Tauri security boundaries stay narrow: dragDropEnabled remains false and capabilities stay minimal', () => {
  const conf = JSON.parse(readFileSync('desktop/src-tauri/tauri.conf.json', 'utf8'));
  assert.equal(conf.app.windows[0].dragDropEnabled, false);

  const capabilities = JSON.parse(readFileSync('desktop/src-tauri/capabilities/default.json', 'utf8'));
  assert.deepEqual(capabilities.permissions, ['core:default', 'deep-link:default', 'notification:default']);
  assert.equal(capabilities.permissions.some(p => p.startsWith('fs:') || p.startsWith('dialog:')), false);
});
