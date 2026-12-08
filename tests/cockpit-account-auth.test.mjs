import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { AccountAuthManager, extractAuthUrl, formatOutputTail } from '../src/task-center/account-auth.ts';
import { accountIsolationDir } from '../src/task-center/account-isolation.ts';

function fakeJwt(payload) {
  const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64(payload)}.sig`;
}

async function waitForStatus(auth, loginId, expected, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = auth.getLoginSession(loginId);
    if (view && expected.includes(view.status)) return view;
    await delay(25);
  }
  return auth.getLoginSession(loginId);
}

test('AP-03: AccountAuthManager captures OAuth URL, accepts PTY input fallback, resolves identity, and cleans up on cancel', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-ap03-auth-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const hostHome = join(root, 'host-home');
  const binDir = join(root, 'bin');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(hostHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const registry = new EngineAccountRegistry({ db, dataDir, store });

  // Fake agy CLI: prints Google OAuth URL, waits for stdin line, writes token file into isolated $HOME
  const agyJwt = fakeJwt({ sub: 'google-sub-123', email: 'alice@example.com' });
  const fakeAgy = join(binDir, 'fake-agy');
  writeFileSync(fakeAgy, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (!process.stdin.isTTY || !process.stdout.isTTY) process.exit(42);
console.log('Please open: https://accounts.google.com/o/oauth2/auth?client_id=test&state=xyz');
process.stdin.setEncoding('utf8');
process.stdin.once('data', () => {
  const dir = path.join(process.env.HOME, '.gemini', 'antigravity-cli');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), JSON.stringify({
    access_token: 'at-1',
    id_token: ${JSON.stringify(agyJwt)},
  }));
  process.exit(0);
});
`, { mode: 0o755 });
  chmodSync(fakeAgy, 0o755);

  const auth = new AccountAuthManager({
    dataDir,
    registry,
    env: { HOME: hostHome, PATH: process.env.PATH },
    resolveBaseCommand: engine => (engine === 'agy' ? [fakeAgy, 'acp'] : [fakeAgy]),
  });
  t.after(() => auth.stop());

  // 1. Start OAuth login -> wait for URL capture -> send PTY input -> verify succeeded + identity parsed
  const started = auth.startOAuthLogin({ engine: 'agy', label: 'Google 主号' });
  const waiting = await waitForStatus(auth, started.loginId, ['waiting_browser']);
  assert.equal(waiting.status, 'waiting_browser');
  assert.equal(waiting.authUrl, 'https://accounts.google.com/o/oauth2/auth?client_id=test&state=xyz');

  auth.sendInput(started.loginId, 'done');
  const finished = await waitForStatus(auth, started.loginId, ['succeeded', 'failed']);
  assert.equal(finished.status, 'succeeded');
  assert.equal(finished.account?.accountLabel, 'a***@example.com');
  assert.ok(finished.account?.accountKey?.startsWith('sub:'));
  assert.equal(finished.account?.status, 'ready');
  assert.equal(registry.getEngine('agy').activeAccountId, finished.account?.id);

  const duplicate = auth.startOAuthLogin({ engine: 'agy', label: '重复身份' });
  await waitForStatus(auth, duplicate.loginId, ['waiting_browser']);
  auth.sendInput(duplicate.loginId, 'done');
  const merged = await waitForStatus(auth, duplicate.loginId, ['succeeded', 'failed']);
  assert.equal(merged.accountId, finished.accountId);
  assert.equal(registry.listAccounts('agy').length, 1);
  assert.ok(existsSync(accountIsolationDir(dataDir, 'agy', merged.account.credentialSlot)));

  // 2. Cancel removes newly created unauthenticated slot and isolated dir
  const toCancel = auth.startOAuthLogin({ engine: 'agy', label: '取消测试' });
  await waitForStatus(auth, toCancel.loginId, ['waiting_browser']);
  const cancelled = auth.cancelLogin(toCancel.loginId);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(registry.getAccount(toCancel.accountId), undefined);
  for (let i = 0; i < 100 && existsSync(accountIsolationDir(dataDir, 'agy', toCancel.accountId)); i++) await delay(20);
  assert.equal(existsSync(accountIsolationDir(dataDir, 'agy', toCancel.accountId)), false);
});

test('AP-03: AccountAuthManager strips OSC-8 hyperlinks and reconstructs chunk-split OAuth URLs cleanly', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-ap03-osc8-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const hostHome = join(root, 'host-home');
  const binDir = join(root, 'bin');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(hostHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const { db } = openDatabase(join(dataDir, 'task-center.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const registry = new EngineAccountRegistry({ db, dataDir, store });

  const fullUrl = 'https://claude.com/cai/oauth/authorize?code=true&client_id=abc123&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=LONG_STATE_TOKEN_987654321';
  const fakeClaude = join(binDir, 'fake-claude');
  writeFileSync(fakeClaude, `#!/usr/bin/env node
const url = ${JSON.stringify(fullUrl)};
const part1 = url.slice(0, 65);
const part2 = url.slice(65);
process.stdout.write('If the browser did not open, visit: \\x1b]8;;' + part1);
setTimeout(() => {
  process.stdout.write(part2 + '\\x07\\x1b[94m' + url + '\\x1b[0m\\x1b]8;;\\x07\\n');
}, 40);
setTimeout(() => process.exit(0), 3000);
`, { mode: 0o755 });
  chmodSync(fakeClaude, 0o755);

  const auth = new AccountAuthManager({
    dataDir,
    registry,
    env: { HOME: hostHome, PATH: process.env.PATH },
    resolveBaseCommand: () => [fakeClaude],
  });
  t.after(() => auth.stop());

  const started = auth.startOAuthLogin({ engine: 'claude-code', label: 'Claude OSC8' });
  const deadline = Date.now() + 3000;
  let captured;
  while (Date.now() < deadline) {
    captured = auth.getLoginSession(started.loginId);
    if (captured?.authUrl === fullUrl) break;
    await delay(30);
  }
  assert.equal(captured?.authUrl, fullUrl);
  assert.doesNotMatch(captured?.outputTail ?? '', /\x1b\]8;;|\x07/);
  auth.cancelLogin(started.loginId);
});

test('AP-03: formatOutputTail preserves multi-line agy OAuth prompt beyond 160 chars while redacting secrets', () => {
  const longUrl = 'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&code_challenge=ATtKM7TFy3e7f8YmxsA8hhMB9lGjDz09F4y0RuRabrw&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.email+openid&state=VtUlvslmXaIakUx3-qR0Sw';
  const raw = [
    'Open this link in a browser to log in with Google:',
    '',
    `  ${longUrl}`,
    '',
    'Then paste the authorization code, or the full URL of the page you land on, and press Enter:',
    'debug header Bearer secret-jwt-token-12345 api_key=sk-test1234567890',
  ].join('\r\n');

  const tail = formatOutputTail(raw);
  assert.ok(tail.includes('\n'), 'must preserve newlines instead of collapsing to single line');
  assert.match(tail, /Then paste the authorization code, or the full URL of the page you land on, and press Enter:/);
  assert.doesNotMatch(tail, /secret-jwt-token-12345|sk-test1234567890/);
  assert.match(tail, /Bearer \*\*\*/);

  // Unterminated half-chunk URL should not be published prematurely unless allowUnterminated is set
  const halfChunk = `Open this link: ${longUrl.slice(0, 70)}`;
  assert.equal(extractAuthUrl(halfChunk), undefined);
  assert.equal(extractAuthUrl(halfChunk, { allowUnterminated: true }), longUrl.slice(0, 70));
  assert.equal(extractAuthUrl(`${raw}\r\n`), longUrl);
});
