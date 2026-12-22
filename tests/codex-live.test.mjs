import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { codexApprovalLine, CodexDriver, codexServerRequest, codexSessionExists, readCodexState } from '../src/task-center/codex-live.ts';

const THREAD = '01a1de63-8f1a-7801-abbb-ea17df7f1ff4';
const out = {
  threadReply: seq => ({ id: seq, result: { thread: { id: THREAD } } }),
  turnReply: (seq, turn) => ({ id: seq, result: { turn: { id: turn, status: 'inProgress' } } }),
  turnStarted: turn => ({ method: 'turn/started', params: { threadId: THREAD, turn: { id: turn, status: 'inProgress' } } }),
  turnCompleted: (turn, status = 'completed') => ({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: turn, status, error: status === 'failed' ? { message: '上游 500' } : null } } }),
  approval: (id, command) => ({ method: 'item/commandExecution/requestApproval', id, params: { threadId: THREAD, turnId: 't2', itemId: 'call_9', command, cwd: '/w', reason: '要写仓库外的文件' } }),
};

test('approval requests from Codex become cards; answers match the request id type and only allow once', () => {
  const request = codexServerRequest(JSON.stringify(out.approval(0, 'touch /etc/x')));
  assert.deepEqual([request.id, request.rpcId, request.tool, request.input.command], ['0', 0, '运行命令', 'touch /etc/x']);
  assert.deepEqual(JSON.parse(codexApprovalLine(request, true, '')), { id: 0, result: { decision: 'accept' } });
  assert.deepEqual(JSON.parse(codexApprovalLine(request, false, '')), { id: 0, result: { decision: 'decline' } });
  const files = codexServerRequest(JSON.stringify({ method: 'item/fileChange/requestApproval', id: 1, params: { itemId: 'fc1', threadId: THREAD, turnId: 't' } }), new Map([['fc1', ['a.txt', 'b.txt']]]));
  assert.deepEqual([files.tool, files.input.file_path], ['修改文件', 'a.txt、b.txt']);
  const permissions = codexServerRequest(JSON.stringify({ method: 'item/permissions/requestApproval', id: 2, params: { permissions: { network: { enabled: true } } } }));
  assert.deepEqual(JSON.parse(codexApprovalLine(permissions, true, '')).result, { permissions: { network: { enabled: true } }, scope: 'turn' });
  assert.deepEqual(JSON.parse(codexApprovalLine(permissions, false, '')).result, { permissions: {} });
  const ask = codexServerRequest(JSON.stringify({ method: 'item/tool/requestUserInput', id: 3, params: {} }));
  assert.equal(ask.unsupported, true);
  assert.equal(JSON.parse(codexApprovalLine(ask, false, '不支持')).error.message, '不支持');
});

test('Codex driver: a rejected steer is sent again as a new turn; replaying the log after a restart neither resends nor closes early', t => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-driver-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = new AttemptInbox(dir);
  inbox.send(seq => JSON.stringify({ id: seq, method: 'thread/start', params: {} }), { kind: 'protocol', method: 'thread/start' });
  const log = [];
  const feed = (driver, message) => { log.push(JSON.stringify(message)); return driver.line(JSON.stringify(message)); };
  const driver = new CodexDriver(inbox, dir);
  feed(driver, out.threadReply(1));
  assert.equal(inbox.entries().length, 1, 'no saved prompt (resuming a session): nothing is sent');
  feed(driver, out.turnStarted('t0'));
  inbox.markTakenOver('admin');
  inbox.send(seq => JSON.stringify({ id: seq, method: 'turn/steer', params: {} }), { actor: 'admin', text: '再看看', method: 'turn/steer' });
  assert.equal(feed(driver, out.turnCompleted('t0')), false, 'taken over: keep input open');
  feed(driver, { id: 2, error: { code: -32600, message: 'no active turn to steer' } });
  const retry = inbox.entries().at(-1);
  assert.deepEqual([retry.kind, retry.retryOf, retry.method, retry.text], ['retry', 2, 'turn/start', '再看看']);
  feed(driver, out.turnReply(retry.seq, 't1'));
  feed(driver, out.turnStarted('t1'));
  assert.equal(readCodexState(dir).turnId, 't1');
  inbox.releaseTakeover();
  const replay = new CodexDriver(inbox, dir);
  const closes = log.map(text => replay.line(text));
  assert.deepEqual(closes, closes.map(() => false));
  assert.equal(inbox.entries().filter(entry => entry.kind === 'retry').length, 1);
  assert.equal(feed(replay, out.turnCompleted('t1')), true, 'the latest turn ended with nobody in control: close now');
});

test('Codex driver persists successful acquisition time and preserves it when replaying a resumed thread', t => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-acquired-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const inbox = new AttemptInbox(dir);
  inbox.send(seq => JSON.stringify({ id: seq, method: 'thread/resume', params: { threadId: THREAD } }), { kind: 'protocol', method: 'thread/resume' });
  const driver = new CodexDriver(inbox, dir);
  const started = Date.now();
  driver.line(JSON.stringify(out.threadReply(1)));
  const state = readCodexState(dir);
  assert.equal(state.threadId, THREAD);
  assert.ok(Date.parse(state.acquiredAt) >= started);
  const acquiredAt = '2026-11-20T20:01:02.345Z';
  writeFileSync(join(dir, 'codex.json'), JSON.stringify({ ...state, acquiredAt }));
  const replay = new CodexDriver(inbox, dir);
  replay.line(JSON.stringify(out.threadReply(1)));
  assert.equal(readCodexState(dir).acquiredAt, acquiredAt);
  replay.line(JSON.stringify(out.turnStarted('next')));
  assert.equal(readCodexState(dir).acquiredAt, acquiredAt);
});

test('codexSessionExists finds the rollout file of the thread under the dated session folders', t => {
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(codexSessionExists(home, THREAD), false);
  const day = join(home, 'sessions', '2026', '11', '15');
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, 'rollout-2026-11-15T09-31-08-other-thread.jsonl'), '{}\n');
  assert.equal(codexSessionExists(home, THREAD), false);
  writeFileSync(join(day, `rollout-2026-11-15T09-31-08-${THREAD}.jsonl`), '{}\n');
  assert.equal(codexSessionExists(home, THREAD), true);
  rmSync(join(day, `rollout-2026-11-15T09-31-08-${THREAD}.jsonl`));
  writeFileSync(join(day, `rollout-2026-11-15T09-31-08-${THREAD}_01234567-89ab-cdef-0123-456789abcdef.jsonl`), '{}\n');
  assert.equal(codexSessionExists(home, THREAD), true, 'revert rollouts retain the thread id before the rollout suffix');
});
