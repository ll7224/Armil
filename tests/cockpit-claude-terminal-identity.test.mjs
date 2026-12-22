import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { processStartedAt } from '../src/task-center/process-identity.ts';

test('Claude terminal writer identity accepts native UTC and legacy local ps timestamps without mistaking a timezone change for PID reuse', { skip: process.platform !== 'darwin' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-native-identity-'));
  const oldTz = process.env.TZ;
  process.env.TZ = 'Asia/Singapore';
  t.after(() => { if (oldTz === undefined) delete process.env.TZ; else process.env.TZ = oldTz; rmSync(root, { recursive: true, force: true }); });
  const worktree = join(root, 'worktree'); mkdirSync(worktree);
  const home = join(root, 'claude'); mkdirSync(join(home, 'sessions'), { recursive: true });
  const registry = join(home, 'sessions', 'terminal.json');
  const sessionId = 'terminal-identity-regression';
  const nativeUtc = execFileSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' } }).trim();
  const localIdentity = processStartedAt(process.pid);
  assert.ok(localIdentity);
  assert.notEqual(nativeUtc, localIdentity, 'the fixture reproduces Claude UTC versus the core’s local timezone');
  const executor = new LocalStageExecutor({ dataDir: join(root, 'data'), worktreeDir: root, env: { CLAUDE_CONFIG_DIR: home } });
  const record = { sessionId, worktree };
  for (const procStart of [nativeUtc, localIdentity, undefined]) {
    writeFileSync(registry, JSON.stringify({ pid: process.pid, sessionId, cwd: worktree, procStart }));
    assert.throws(() => executor.assertNoExternalSessionProcess(record), /仍在终端/, `a live terminal writer must block resume: ${procStart}`);
  }
  writeFileSync(registry, JSON.stringify({ pid: process.pid, sessionId, cwd: worktree, procStart: 'Mon Jan 1 00:00:00 2001' }));
  assert.doesNotThrow(() => executor.assertNoExternalSessionProcess(record), 'a genuinely reused PID remains reclaimable');
  writeFileSync(registry, JSON.stringify({ pid: process.pid, sessionId: 'other-session', cwd: worktree, procStart: nativeUtc }));
  assert.doesNotThrow(() => executor.assertNoExternalSessionProcess(record), 'unrelated terminal sessions do not block this one');
});
