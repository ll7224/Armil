import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AccountPoolSelector } from '../src/task-center/account-pool.js';
import { AdminTokenStore } from '../src/task-center/auth.js';
import { AttachmentStore } from '../src/task-center/attachments.js';
import { buildOpenApiDocument } from '../src/task-center/api-contract.js';
import { openDatabase } from '../src/task-center/db.js';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.js';
import { createTaskCenterHandler } from '../src/task-center/http.js';
import { AttemptInbox } from '../src/task-center/live-input.js';
import { AgyDriver, agyPromptLine, parseAgyGoalPrompt, parseAgySessionRounds } from '../src/task-center/agy-live.js';
import { createPiRpcReplayParser, piPromptLine } from '../src/task-center/engines/drivers/pi-rpc-driver.js';
import { codexBusy, CodexDriver, readCodexState, saveCodexPrompt } from '../src/task-center/codex-live.js';
import { parseCodexSessionRounds } from '../src/task-center/codex-session.js';
import { classifyRuntimeAlert } from '../src/task-center/session-model.js';
import { classifySessionFault, createClaudeReplayParser, parseSessionRounds, redactSessionErrorDetail, redactSessionSecrets } from '../src/task-center/session.js';
import { LocalStageExecutor } from '../src/task-center/local-executor.js';
import { TaskStore } from '../src/task-center/store.js';

function makeTmpDir(prefix = 'agent-os-fault-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeStage(overrides = {}) {
  return {
    id: 'stage-1',
    workItemId: 'wi-1',
    stage: 'develop',
    capability: 'develop',
    status: 'needs_attention',
    attempts: 1,
    maxAttempts: 5,
    createdAt: '2026-12-07T08:00:00Z',
    updatedAt: '2026-12-07T08:01:00Z',
    ...overrides,
  };
}

test('classifySessionFault distinguishes auth, quota, and network faults cleanly', () => {
  assert.equal(classifySessionFault('HTTP 401 Unauthorized: invalid_api_key')?.kind, 'auth');
  assert.equal(classifySessionFault('HTTP 403 Forbidden: check your billing permissions')?.kind, 'forbidden');
  assert.equal(classifySessionFault('forbidden')?.detail, 'Forbidden');
  assert.equal(classifySessionFault('PERMISSION_DENIED (code 403): api_key_expired')?.kind, 'auth');
  assert.equal(classifySessionFault('PERMISSION_DENIED (code 403): insufficient_quota')?.kind, 'quota');
  assert.equal(classifySessionFault('HTTP 404: model_not_found')?.kind, 'model_unavailable');
  assert.equal(classifySessionFault('HTTP 503: billing upstream unavailable')?.kind, 'network');
  assert.equal(classifySessionFault('authenticate 失败: token_expired')?.kind, 'auth');
  assert.equal(classifySessionFault('没有处于就绪状态的账号，请先完成登录')?.kind, 'auth');
  assert.equal(classifySessionFault('429 Too Many Requests: rate_limit exceeded')?.kind, 'quota');
  assert.equal(classifySessionFault('⚠ Individual quota reached. Resets in 2h')?.kind, 'quota');
  assert.equal(classifySessionFault('fetch failed: ECONNRESET socket hang up')?.kind, 'network');
  assert.equal(classifySessionFault('503 Service Unavailable upstream timeout')?.kind, 'network');
  assert.equal(classifySessionFault('网络连接中断，无法连接上游')?.kind, 'network');
  const notFound = classifySessionFault('⚠ NOT_FOUND (code 404): Requested entity was not found.');
  assert.equal(notFound?.kind, 'network');
  assert.equal(notFound?.recoverable, true);
  assert.match(notFound?.summary ?? '', /404/);
  const notFoundBilling = classifySessionFault('⚠ NOT_FOUND (code 404): billing profile not found.');
  assert.equal(notFoundBilling?.kind, 'network', 'structured 404 must take precedence over prose billing keyword');
  assert.match(notFoundBilling?.summary ?? '', /404/);
  assert.equal(classifySessionFault('transport error (NotFound, HTTP 404): Requested entity was not found.')?.kind, 'network');
  assert.equal(classifySessionFault('⚠ INTERNAL (code 500): Internal error encountered.')?.kind, 'network');
  assert.equal(classifySessionFault('⚠ UNIMPLEMENTED (code 501): Method not implemented.')?.kind, 'network');
  assert.equal(classifySessionFault('⚠ INVALID_ARGUMENT (code 400): invalid token field'), undefined, 'structured 400 must not fall through to auth keyword match');
  assert.equal(classifySessionFault('Requested entity was not found.'), undefined, 'bare phrase without structured 404 status must not match');
  assert.equal(classifySessionFault('PR #404 不存在'), undefined);
  assert.equal(classifySessionFault('HTTP 404 Not Found on localhost:3000/foo'), undefined);
  assert.equal(classifySessionFault('everything looks fine'), undefined);
});

const rejectedClient = 'unexpected status 403 Forbidden: xingchi: 本站仅支持编程客户端使用：'
  + 'Codex、Claude Code、OpenCode、ZCode、DeepSeek Harness、Hermes Agent、Minis、WorkBuddy、Cursor、pi/omp、Qoder、Kilo、Cline、Roo、Trae、GitHub Copilot、Grok CLI。脚本、SDK 直连和第三方聊天客户端暂不支持 '
  + '(HTTP 403, client_not_allowed, request id: abc), url: http://127.0.0.1:3425/v1/responses';

test('AC-01: client rejection after the display cutoff is a channel fault, not expired credentials or a cancellation', () => {
  assert.ok(rejectedClient.indexOf('client_not_allowed') > 160);
  const entries = [{ seq: 1, kind: 'prompt', method: 'turn/start', actor: 'core', text: '核对状态', at: '2026-12-13T13:18:05Z' }];
  const log = [
    { id: 1, result: { turn: { id: 't1' } } },
    { method: 'turn/started', params: { turn: { id: 't1' } } },
    { method: 'turn/completed', params: { turn: { id: 't1', status: 'failed', error: { message: rejectedClient } } } },
  ].map(line => JSON.stringify(line)).join('\n');
  const [round] = parseCodexSessionRounds(log, entries, 1).rounds;
  assert.equal(round.error?.kind, 'client_not_allowed');
  assert.match(round.error.summary, /渠道.*客户端/);
  assert.match(round.error.detail, /403.*client_not_allowed/);
  assert.doesNotMatch(JSON.stringify(round), /127\.0\.0\.1|认证失败|凭据已失效/);
  assert.deepEqual(classifyRuntimeAlert(rejectedClient), { code: 'provider_error', summary: round.error.summary });
  const rpc = { code: -32000, data: { status: 403, error: { code: 'client_not_allowed' } }, message: 'Forbidden' };
  const late = parseCodexSessionRounds(JSON.stringify({ id: 1, error: rpc }), [{ ...entries[0], kind: undefined }], 1);
  assert.equal(late.rounds[0].error.kind, 'client_not_allowed');
  assert.deepEqual(late.pendingInputs, []);
  const completedLog = log.split('\n').slice(0, 2).concat(JSON.stringify({
    method: 'turn/completed', params: { turn: { id: 't1', status: 'completed', error: rpc } },
  })).join('\n');
  assert.equal(parseCodexSessionRounds(completedLog, entries, 1).rounds[0].error.kind, 'client_not_allowed');
  const acpEntries = [{ ...entries[0], method: 'session/prompt', line: agyPromptLine(1, 's1', '核对状态') }];
  const acp = parseAgySessionRounds(JSON.stringify({ id: 1, error: rpc }), acpEntries, 1);
  assert.equal(acp.rounds[0].error.kind, 'client_not_allowed');
  const acpReply = parseAgySessionRounds(JSON.stringify({ id: 1, result: { stopReason: 'end_turn', modelId: 'reported-by-acp' } }), acpEntries, 1);
  assert.equal(acpReply.rounds[0].reportedModel, 'reported-by-acp');
  const pi = createPiRpcReplayParser();
  pi.feedLines([JSON.stringify({ type: 'response', id: 'pi-1', command: 'prompt', success: false, error: rpc })],
    [{ ...entries[0], method: 'prompt', line: piPromptLine(1, '核对状态') }], 1);
  assert.equal(pi.stableRounds[0].error.kind, 'client_not_allowed');
  const claude = parseSessionRounds(JSON.stringify({ type: 'result', is_error: true, errors: [rejectedClient] }), [{ ...entries[0], method: undefined }], 1);
  assert.equal(claude.rounds[0].error.kind, 'client_not_allowed');
});

test('parseAgySessionRounds records structured round.error on NOT_FOUND (code 404) and other terminal warnings without prose poisoning', () => {
  const entries = [
    {
      seq: 5,
      at: '2026-12-09T07:44:25Z',
      actor: 'admin',
      kind: 'prompt',
      method: 'session/prompt',
      text: '排查图片报错',
      line: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: 's-404', prompt: [{ type: 'text', text: '排查图片报错' }] } }),
    },
  ];
  // Case 1: zero-side-effect 404 with preceding prose mentioning 401 -> must classify from terminal warning line, not prose
  const logZeroSideEffect = [
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-404', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '先检查 401 鉴权配置。' } } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-404', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n' } } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 5, result: { stopReason: 'end_turn' } }),
  ].join('\n');
  const parsed1 = parseAgySessionRounds(logZeroSideEffect, entries, 5);
  assert.equal(parsed1.rounds.length, 1);
  assert.equal(parsed1.rounds[0].state, 'waiting');
  assert.equal(parsed1.rounds[0].error?.kind, 'network');
  assert.match(parsed1.rounds[0].error?.summary ?? '', /404/);
  assert.equal(parsed1.rounds[0].error?.detail, '⚠ NOT_FOUND (code 404): Requested entity was not found.');
  assert.equal(parsed1.rounds[0].error?.retryable, true);
  assert.equal(parsed1.rounds[0].error?.hadSideEffects, false);
  assert.equal(classifyRuntimeAlert(parsed1.rounds[0].error?.detail), undefined, 'transient 404 must not trigger account auth/quota cooldown');
  assert.equal(classifyRuntimeAlert('⚠ NOT_FOUND (code 404): billing profile not found.'), undefined, 'structured 404 with billing text must not trigger quota_exceeded cooldown');
  assert.equal(classifyRuntimeAlert('⚠ UNIMPLEMENTED (code 501): token error'), undefined, 'structured 5xx must not trigger auth_expired cooldown');
  assert.equal(classifyRuntimeAlert('⚠ UNAUTHENTICATED (code 401): missing credentials')?.code, 'auth_expired');
  assert.equal(classifyRuntimeAlert('⚠ RESOURCE_EXHAUSTED (code 429): rate limit')?.code, 'rate_limited');
  assert.equal(classifyRuntimeAlert('⚠ PERMISSION_DENIED (code 403): insufficient_quota: credit balance is too low')?.code, 'quota_exceeded');
  assert.equal(classifySessionFault('⚠ PERMISSION_DENIED (code 403): insufficient_quota: credit balance is too low')?.kind, 'quota');
  assert.equal(classifyRuntimeAlert('⚠ PERMISSION_DENIED (code 403): api_key_expired')?.code, 'auth_expired');
  assert.equal(classifySessionFault('⚠ PERMISSION_DENIED (code 403): api_key_expired')?.kind, 'auth');

  // Case 2: 404 after a command tool call -> hadSideEffects=true, retryable=false (UI offers "继续执行")
  const logAfterTool = [
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-404', update: { sessionUpdate: 'tool_call', toolCallId: 'c1', kind: 'execute', title: 'run_command', status: 'in_progress' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-404', update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', rawOutput: { output: 'ok', exit_code: 0 } } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-404', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n' } } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 5, result: { stopReason: 'end_turn' } }),
  ].join('\n');
  const parsed2 = parseAgySessionRounds(logAfterTool, entries, 5);
  assert.equal(parsed2.rounds[0].error?.kind, 'network');
  assert.equal(parsed2.rounds[0].error?.hadSideEffects, true);
  assert.equal(parsed2.rounds[0].error?.retryable, false);

  // Case 3: unknown agy terminal warning (e.g. INVALID_ARGUMENT code 400) still produces structured round.error
  const log400 = [
    JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-404', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ INVALID_ARGUMENT (code 400): Bad request payload.\n' } } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 5, result: { stopReason: 'end_turn' } }),
  ].join('\n');
  const parsed3 = parseAgySessionRounds(log400, entries, 5);
  assert.equal(parsed3.rounds[0].error?.kind, 'process_fatal');
  assert.match(parsed3.rounds[0].error?.summary ?? '', /上游接口返回异常/);
  assert.equal(parsed3.rounds[0].error?.detail, '⚠ INVALID_ARGUMENT (code 400): Bad request payload.');

  // Case 4: quoting 404 inside a fenced code block or earlier prose followed by normal completion must NOT mark error
  const logQuotedSuccess = [
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 's-404',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: '已复现日志中的报错：\n```text\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n```\n已定位并修复完成。\n\n状态：完成',
          },
        },
      },
    }),
    JSON.stringify({ jsonrpc: '2.0', id: 5, result: { stopReason: 'end_turn' } }),
  ].join('\n');
  const parsed4 = parseAgySessionRounds(logQuotedSuccess, entries, 5);
  assert.equal(parsed4.rounds[0].state, 'review');
  assert.equal(parsed4.rounds[0].error, undefined, 'quoted 404 inside successful reply must not produce round.error');
});

test('AgyDriver stays alive on session/prompt JSON-RPC error and parser records structured round.error', () => {
  const dir = makeTmpDir();
  try {
    const inbox = new AttemptInbox(dir);
    const driver = new AgyDriver(inbox, dir, {
      cwd: dir,
      permissionMode: 'auto',
      authMethod: 'oauth-personal',
      promptText: '检查断网恢复',
      promptLabel: '检查断网恢复',
    });
    driver.start();
    const initSeq = inbox.entries().find(e => e.method === 'initialize').seq;
    driver.line(JSON.stringify({ jsonrpc: '2.0', id: initSeq, result: { authMethods: [{ id: 'oauth-personal' }] } }));
    const authSeq = inbox.entries().find(e => e.method === 'authenticate').seq;
    driver.line(JSON.stringify({ jsonrpc: '2.0', id: authSeq, result: {} }));
    const newSeq = inbox.entries().find(e => e.method === 'session/new').seq;
    driver.line(JSON.stringify({ jsonrpc: '2.0', id: newSeq, result: { sessionId: 'agy-sess-1' } }));
    const modeSeq = inbox.entries().find(e => e.method === 'session/set_mode').seq;
    driver.line(JSON.stringify({ jsonrpc: '2.0', id: modeSeq, result: {} }));

    const promptEntry = inbox.entries().find(e => e.method === 'session/prompt');
    assert.ok(promptEntry, 'session/prompt should be queued after handshake');

    const errorLine = JSON.stringify({ jsonrpc: '2.0', id: promptEntry.seq, error: { code: -32000, message: 'fetch failed: ECONNRESET' } });
    driver.line(errorLine);

    assert.equal(inbox.closed(), false, 'AgyDriver must NOT close inbox on session/prompt error');
    assert.equal(driver.fatal(), undefined, 'session/prompt error must NOT set fatal');

    const parsed = parseAgySessionRounds(errorLine, inbox.entries(), promptEntry.seq);
    assert.equal(parsed.rounds.length, 1);
    assert.equal(parsed.rounds[0].state, 'interrupted');
    assert.equal(parsed.rounds[0].error?.kind, 'network');
    assert.equal(parsed.rounds[0].error?.retryable, true);
    assert.equal(parsed.rounds[0].error?.hadSideEffects, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CodexDriver keeps process alive on recoverable turn/start error once threadId is established', () => {
  const dir = makeTmpDir();
  try {
    const inbox = new AttemptInbox(dir);
    inbox.markTakenOver('admin');
    const driver = new CodexDriver(inbox, dir, {
      approvalPolicy: () => 'on-request',
      sandboxPolicy: () => ({ type: 'workspaceWrite' }),
    });
    const threadStartSeq = inbox.send(seq => JSON.stringify({ id: seq, method: 'thread/start', params: {} }), {
      actor: 'core', kind: 'protocol', method: 'thread/start',
    });
    driver.line(JSON.stringify({ id: threadStartSeq, result: { thread: { id: 'thread-1' } } }));

    const promptSeq = inbox.send(seq => JSON.stringify({ id: seq, method: 'turn/start', params: { threadId: 'thread-1' } }), {
      actor: 'admin', kind: 'prompt', method: 'turn/start', text: '测试网络错误保活',
    });
    const errLine = JSON.stringify({ id: promptSeq, error: { message: 'HTTP 401 Unauthorized: invalid_api_key' } });
    driver.line(errLine);

    assert.equal(inbox.closed(), false, 'CodexDriver must NOT close inbox on recoverable turn/start error');
    assert.equal(driver.fatal(), undefined);

    const parsed = parseCodexSessionRounds(errLine, inbox.entries(), promptSeq);
    assert.equal(parsed.rounds.length, 1);
    assert.equal(parsed.rounds[0].error?.kind, 'auth');
    assert.equal(parsed.rounds[0].error?.retryable, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ClaudeReplayParser classifies network/auth errors vs user cancellation and side effects', () => {
  const entries = [
    { seq: 1, at: '2026-12-07T08:00:00Z', actor: 'admin', kind: 'prompt', text: '先查文件再改', line: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '先查文件再改' }] } }) },
    { seq: 2, at: '2026-12-07T08:01:00Z', actor: 'admin', text: '继续执行', line: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '继续执行' }] } }) },
  ];
  const log = [
    JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: '先查文件再改' }] } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Edit', input: { file_path: 'a.ts' } }] } }),
    JSON.stringify({ type: 'result', is_error: true, result: 'API Error: ECONNRESET socket hang up', duration_ms: 1200 }),
    JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: '继续执行' }] } }),
    JSON.stringify({ type: 'result', is_error: false, terminal_reason: 'aborted_by_user', duration_ms: 500 }),
  ].join('\n');

  const parsed = parseSessionRounds(log, entries, 2);
  assert.equal(parsed.rounds.length, 2);
  assert.equal(parsed.rounds[0].error?.kind, 'network');
  assert.equal(parsed.rounds[0].error?.hadSideEffects, true);
  assert.equal(parsed.rounds[0].error?.retryable, false);
  assert.equal(parsed.rounds[1].state, 'interrupted');
  assert.equal(parsed.rounds[1].cancelledByUser, true);
  assert.equal(parsed.rounds[1].error, undefined, 'manual user cancellation should not emit a fault alert');
});

test('LocalStageExecutor preserves orphaned sending inputs across attempts and supports in-place retry suppression', () => {
  const dataDir = makeTmpDir('agent-os-data-');
  const worktreeDir = makeTmpDir('agent-os-wt-');
  const projectDir = makeTmpDir('agent-os-proj-');
  try {
    const executor = new LocalStageExecutor({ dataDir, worktreeDir, env: { HOME: dataDir, CLAUDE_CONFIG_DIR: join(dataDir, '.claude') } });

    // Attempt 1: Claude session had a settled round 1, then user sent follow-up seq=2 and CLI died on ECONNRESET before echo
    const a1Dir = join(dataDir, 'control', 'stage-1-a1');
    mkdirSync(join(a1Dir, 'receipts'), { recursive: true });
    const claudeProjectsDir = join(dataDir, '.claude', 'projects', 'p');
    mkdirSync(claudeProjectsDir, { recursive: true });
    writeFileSync(join(claudeProjectsDir, 'sess-1.jsonl'), '{}\n');
    writeFileSync(join(a1Dir, 'local.json'), JSON.stringify({
      engine: 'claude-code',
      sessionId: 'sess-1',
      relayPid: 999999,
      relayIdentity: 'dead-relay',
      cliPid: 999998,
      cliIdentity: 'dead-cli',
      workspaceMode: 'local',
      isGitRepo: false,
      projectWorkspaceDir: projectDir,
      worktree: projectDir,
      startedAt: '2026-12-07T08:00:00Z',
      controlDir: a1Dir,
      agentId: 'claude-dev',
      exitError: 'fetch failed: ECONNRESET',
      exitAt: '2026-12-07T08:02:00Z',
    }));
    writeFileSync(join(a1Dir, 'receipts', 'state.json'), JSON.stringify({
      pid: 999998,
      pidIdentity: 'dead-cli',
      exitedAt: '2026-12-07T08:02:00Z',
      exitCode: 1,
      error: 'fetch failed: ECONNRESET',
    }));
    const inbox1 = new AttemptInbox(a1Dir);
    const seq1 = inbox1.send(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '第一轮问题' }] } }), {
      kind: 'prompt', actor: 'admin', text: '第一轮问题',
    });
    const seq2 = inbox1.send(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '断网时正在发的消息' }] } }), {
      actor: 'admin', text: '断网时正在发的消息',
    });
    const logDir = join(dataDir, 'logs', 'stage-1');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, 'attempt-1.log'), [
      JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: '第一轮问题' }] } }),
      JSON.stringify({ type: 'result', is_error: false, result: '第一轮完成\n状态：完成', duration_ms: 300 }),
    ].join('\n') + '\n');

    const stageA1 = makeStage({ attempts: 1, status: 'needs_attention', attentionReason: 'fetch failed: ECONNRESET' });
    const viewA1 = executor.session(stageA1);
    assert.equal(viewA1.rounds.length, 2, 'orphaned pending input must be materialized as round 2');
    assert.equal(viewA1.rounds[1].inputs[0].text, '断网时正在发的消息');
    assert.equal(viewA1.rounds[1].error?.kind, 'network');
    assert.equal(viewA1.rounds[1].error?.retryable, true);
    assert.deepEqual(viewA1.rounds[1].error?.retrySource, { attempt: 1, seq: seq2, kind: 'inbox' });
    assert.equal(viewA1.pendingInputs.length, 0, 'failed attempt orphan should not duplicate in pendingInputs');
    assert.equal(viewA1.resume?.available, true, `expected resumable, got reason: ${viewA1.resume?.reason}`);
    assert.equal(viewA1.fault?.kind, 'network');
    assert.equal(viewA1.fault?.recoverable, true);
    assert.equal(viewA1.fault?.recoveryMode, 'resume');

    // Attempt 2 starts (e.g. user resumed session): Attempt 1's failed message MUST NOT vanish!
    const a2Dir = join(dataDir, 'control', 'stage-1-a2');
    mkdirSync(join(a2Dir, 'receipts'), { recursive: true });
    writeFileSync(join(a2Dir, 'local.json'), JSON.stringify({
      engine: 'claude-code',
      sessionId: 'sess-1',
      resumedFrom: 1,
      workspaceMode: 'local',
      isGitRepo: false,
      projectWorkspaceDir: projectDir,
      worktree: projectDir,
      startedAt: '2026-12-07T08:03:00Z',
      controlDir: a2Dir,
      agentId: 'claude-dev',
    }));
    writeFileSync(join(logDir, 'attempt-2.log'), '');
    const stageA2 = makeStage({ attempts: 2, resumedFrom: 1, status: 'claimed' });
    const viewA2 = executor.session(stageA2);
    assert.equal(viewA2.rounds.length, 2, 'Attempt 1 failed message must survive into Attempt 2');
    assert.equal(viewA2.rounds[1].inputs[0].text, '断网时正在发的消息');
    assert.equal(seq1, 1);

    // Marking the failed input as retried in-place removes the superseded duplicate cleanly
    executor.markInputRetried(stageA2, { attempt: 1, seq: seq2, kind: 'inbox' });
    const viewAfterRetry = executor.session(stageA2);
    assert.equal(viewAfterRetry.rounds.length, 1, 'superseded zero-side-effect failed bubble should hide after in-place retry');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(worktreeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test('LocalStageExecutor preserves initial prompt and allows transparent restart when attempt 1 fails before local.json', () => {
  const dataDir = makeTmpDir('agent-os-data-');
  const worktreeDir = makeTmpDir('agent-os-wt-');
  try {
    const executor = new LocalStageExecutor({ dataDir, worktreeDir, env: { HOME: dataDir, CLAUDE_CONFIG_DIR: join(dataDir, '.claude') } });
    const stage = makeStage({
      attempts: 1,
      status: 'failed',
      error: 'Claude Code 没有处于就绪状态的账号，请先完成登录或重新认证',
    });
    const view = executor.session(stage, 'auto', 'default', 'default', {
      mode: 'local',
      initialPrompt: { text: '帮我重构登录流程', at: '2026-12-07T08:00:00Z' },
    });
    assert.equal(view.rounds.length, 1);
    assert.equal(view.rounds[0].inputs[0].text, '帮我重构登录流程');
    assert.equal(view.rounds[0].error?.kind, 'auth');
    assert.deepEqual(view.rounds[0].error?.retrySource, { attempt: 1, seq: 0, kind: 'initial' });
    assert.equal(view.fault?.kind, 'auth');
    assert.equal(view.fault?.recoverable, true);
    assert.equal(view.fault?.recoveryMode, 'restart');
    assert.equal(executor.canRestartWithInput(stage), true);

    // resolveRetryPayload recovers initial prompt & queueRestartInput writes restartPrompt wakeup safely
    const workItem = { id: 'wi-1', projectId: 'p', title: 't', goal: '帮我重构登录流程', template: 'session', status: 'needs_attention', createdAt: '2026-12-07T08:00:00Z', updatedAt: '2026-12-07T08:01:00Z' };
    const resolved = executor.resolveRetryPayload(stage, workItem, { attempt: 1, seq: 0, kind: 'initial' });
    assert.equal(resolved.text, '帮我重构登录流程');
    executor.queueRestartInput(stage, '改用新提示继续排查', 'admin', 'claude-code');
    const viewAfterQueue = executor.session(stage, 'auto', 'default', 'default', {
      mode: 'local',
      initialPrompt: { text: '帮我重构登录流程', at: '2026-12-07T08:00:00Z' },
    });
    assert.equal(viewAfterQueue.rounds.length, 1);
    const queuedInputId = viewAfterQueue.rounds[0].error?.retrySource?.inputId;
    assert.ok(queuedInputId, 'restart input must carry immutable inputId');

    // Consecutive pre-local.json failure (attempt 2 fails before local.json too): user's new prompt MUST survive!
    const stageA2Failed = makeStage({
      attempts: 2,
      status: 'failed',
      error: 'Claude Code 账号冷却中',
    });
    const viewA2 = executor.session(stageA2Failed, 'auto', 'default', 'default', {
      mode: 'local',
      initialPrompt: { text: '帮我重构登录流程', at: '2026-12-07T08:00:00Z' },
    });
    assert.equal(viewA2.rounds.length, 1);
    assert.equal(viewA2.rounds[0].inputs[0].text, '改用新提示继续排查', 'consecutive pre-local.json failure must preserve user new prompt instead of reverting to old goal');
    assert.equal(viewA2.rounds[0].error?.retrySource?.inputId, queuedInputId);
    const resolvedNew = executor.resolveRetryPayload(stageA2Failed, workItem, viewA2.rounds[0].error.retrySource);
    assert.equal(resolvedNew.text, '改用新提示继续排查');

    // resolveRetryPayload must NOT guess workItem.goal for a non-existent inbox seq on attempt 1
    assert.throws(
      () => executor.resolveRetryPayload(stage, workItem, { attempt: 1, seq: 999, kind: 'inbox' }),
      /找不到要重试的原始消息记录/,
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(worktreeDir, { recursive: true, force: true });
  }
});

test('redactSessionSecrets redacts JSON-quoted token/password/api_key and Bearer credentials', () => {
  const raw = 'HTTP 401 {"token":"tok_secret_123","password":"my pass 456","api_key":"sk_live_abcdefghijkl","authorization":"Bearer eyJ.abc.def"}';
  const redacted = redactSessionSecrets(raw);
  assert.doesNotMatch(redacted, /tok_secret_123/);
  assert.doesNotMatch(redacted, /my pass 456/);
  assert.doesNotMatch(redacted, /sk_live_abcdefghijkl/);
  assert.doesNotMatch(redacted, /eyJ\.abc\.def/);
  assert.match(redacted, /401/, 'error classification code must remain intact after redaction');
  assert.doesNotMatch(redactSessionErrorDetail(raw), /tok_secret_123|my pass 456/);
});

test('Claude boundary-less early is_error attaches acked prompt, clears pendingInputs, and does not steal round 2 diff snapshot', () => {
  const entries = [
    { seq: 1, at: '2026-12-07T08:00:00Z', actor: 'admin', kind: 'prompt', text: '首轮报错消息', line: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '首轮报错消息' }] } }) },
    { seq: 2, at: '2026-12-07T08:01:00Z', actor: 'admin', text: '第二轮成功消息', line: JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '第二轮成功消息' }] } }) },
  ];
  const log = [
    JSON.stringify({ type: 'result', is_error: true, result: 'API Error: ECONNRESET socket hang up', duration_ms: 120 }),
    JSON.stringify({ type: 'control_request', request_id: 'h2', request: { subtype: 'hook_callback', callback_id: 'cb', input: { hook_event_name: 'UserPromptSubmit', prompt: '第二轮成功消息' } } }),
    JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: '第二轮成功消息' }] } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: '第二轮已完成\n状态：完成' }] } }),
    JSON.stringify({ type: 'result', is_error: false, result: '第二轮已完成\n状态：完成', duration_ms: 400 }),
  ].join('\n');

  const parser = createClaudeReplayParser();
  parser.feedLines(log.split('\n'), entries, 2);
  assert.equal(parser.stableRounds.length, 2);
  assert.equal(parser.stableRounds[0].inputs.length, 1, 'early is_error must attach acked prompt');
  assert.equal(parser.stableRounds[0].inputs[0].text, '首轮报错消息');
  assert.equal(parser.stableRounds[0].error?.kind, 'network');
  assert.equal(parser.stableSnapshotKeys?.[0], undefined, 'boundary-less early error must NOT consume round snapshot slot');
  assert.equal(parser.stableSnapshotKeys?.[1], 'claude:1', 'real round 2 gets claude:1 snapshot key');

  // Also check single early error leaves zero pendingInputs
  const onlyFirst = parseSessionRounds(log.split('\n')[0], [entries[0]], 1);
  assert.equal(onlyFirst.pendingInputs.length, 0);
  assert.equal(onlyFirst.rounds[0].inputs[0].seq, 1);
});

test('Multi-input merged failed round is not single-message retryable and manual interrupt history is not overwritten by later exitError', () => {
  const dataDir = makeTmpDir('agent-os-multi-');
  const worktreeDir = makeTmpDir('agent-os-wt-');
  const projectDir = makeTmpDir('agent-os-proj-');
  try {
    const executor = new LocalStageExecutor({ dataDir, worktreeDir, env: { HOME: dataDir, CLAUDE_CONFIG_DIR: join(dataDir, '.claude') } });
    const a1Dir = join(dataDir, 'control', 'stage-m-a1');
    mkdirSync(join(a1Dir, 'receipts'), { recursive: true });
    writeFileSync(join(a1Dir, 'local.json'), JSON.stringify({
      engine: 'claude-code',
      sessionId: 'sess-m',
      relayPid: 999999,
      relayIdentity: 'dead-r',
      cliPid: 999998,
      cliIdentity: 'dead-c',
      workspaceMode: 'local',
      isGitRepo: false,
      projectWorkspaceDir: projectDir,
      worktree: projectDir,
      startedAt: '2026-12-07T08:00:00Z',
      controlDir: a1Dir,
      agentId: 'claude-dev',
      exitError: 'fetch failed: ECONNRESET',
      exitAt: '2026-12-07T08:05:00Z',
    }));
    writeFileSync(join(a1Dir, 'receipts', 'state.json'), JSON.stringify({ pid: 999998, pidIdentity: 'dead-c', exitedAt: '2026-12-07T08:05:00Z', exitCode: 1, error: 'fetch failed: ECONNRESET' }));
    const inbox = new AttemptInbox(a1Dir);
    inbox.send(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '第1轮手动打断' }] } }), { kind: 'prompt', actor: 'admin', text: '第1轮手动打断' });
    inbox.send(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '第2轮第一句' }] } }), { actor: 'admin', text: '第2轮第一句' });
    inbox.send(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '第2轮补充纠正' }] } }), { actor: 'admin', text: '第2轮补充纠正' });
    const logDir = join(dataDir, 'logs', 'stage-m');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, 'attempt-1.log'), [
      JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: '第1轮手动打断' }] } }),
      JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'interrupt-1', response: { still_queued: [] } } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }),
      JSON.stringify({ type: 'result', is_error: true, result: '', duration_ms: 100 }),
      JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: '第2轮第一句' }] } }),
      JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: '第2轮补充纠正' }] } }),
      JSON.stringify({ type: 'result', is_error: true, result: 'fetch failed: ECONNRESET', duration_ms: 200 }),
    ].join('\n') + '\n');

    const stage = makeStage({ id: 'stage-m', attempts: 1, status: 'needs_attention', attentionReason: 'fetch failed: ECONNRESET' });
    const view = executor.session(stage);
    assert.equal(view.rounds.length, 2);
    assert.equal(view.rounds[0].state, 'interrupted');
    assert.equal(view.rounds[0].error, undefined, 'earlier manually interrupted round must NOT be stamped with later exitError');
    assert.equal(view.rounds[1].inputs.length, 2);
    assert.equal(view.rounds[1].error?.kind, 'network');
    assert.equal(view.rounds[1].error?.retryable, false, 'multi-input merged round must NOT allow single-message in-place retry');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(worktreeDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test('CodexDriver persists rejectedStartSeqs so codexBusy returns false after recoverable turn/start rejection', () => {
  const dir = makeTmpDir();
  try {
    const inbox = new AttemptInbox(dir);
    inbox.markTakenOver('admin');
    const driver = new CodexDriver(inbox, dir, {
      approvalPolicy: () => 'on-request',
      sandboxPolicy: () => ({ type: 'workspaceWrite' }),
    });
    const tsSeq = inbox.send(seq => JSON.stringify({ id: seq, method: 'thread/start', params: {} }), { actor: 'core', kind: 'protocol', method: 'thread/start' });
    driver.line(JSON.stringify({ id: tsSeq, result: { thread: { id: 'thr-busy-1' } } }));
    const pSeq = inbox.send(seq => JSON.stringify({ id: seq, method: 'turn/start', params: { threadId: 'thr-busy-1' } }), { actor: 'admin', kind: 'prompt', method: 'turn/start', text: '切号测试' });
    assert.equal(codexBusy(inbox, readCodexState(dir)), true, 'in-flight turn/start should mark codex busy');
    driver.line(JSON.stringify({ id: pSeq, error: { message: 'HTTP 401 Unauthorized' } }));
    const persisted = readCodexState(dir);
    assert.ok(persisted.rejectedStartSeqs?.includes(pSeq), 'rejected turn/start seq must persist in codex.json');
    assert.equal(codexBusy(inbox, persisted), false, 'codexBusy must become false once turn/start is rejected so parkSession can switch account');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenAPI document exports /api/v1/stages/{id}/retry-input and StageRetryInput schemas', () => {
  const doc = buildOpenApiDocument('1.0.0');
  assert.ok(doc.paths['/api/v1/stages/{id}/retry-input'], 'OpenAPI paths must include /retry-input');
  assert.ok(doc.components.schemas.StageRetryInput, 'OpenAPI components.schemas must include StageRetryInput');
  assert.ok(doc.components.schemas.StageRetryInputResult, 'OpenAPI components.schemas must include StageRetryInputResult');
  assert.ok(doc.components.schemas.Session.properties.fault, 'Session schema must expose fault');
  assert.ok(doc.components.schemas.Session.properties.nativeSubagents, 'Session schema must expose nativeSubagents');
});

test('HTTP E2E: /input idempotency & concurrent wakeup race safety, /retry-input strict validation & account switch rollback', async t => {
  const root = makeTmpDir('agent-os-http-fault-');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'wt');
  const projDir = join(root, 'proj');
  mkdirSync(projDir, { recursive: true });
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const executor = new LocalStageExecutor({ dataDir, worktreeDir, env: { HOME: dataDir, CLAUDE_CONFIG_DIR: join(dataDir, '.claude') } });
  const workItem = store.createWorkItem({
    projectId: 'p1',
    template: 'session',
    title: 'HTTP 并发与重试校验',
    goal: '初始提示词',
    requestedAgents: { develop: 'claude-dev' },
  });
  const stage = store.listStageTasks(workItem.id)[0];
  store.updateWorkItemAccount(workItem.id, 'acc-1', false);

  // Set stage to failed attempt 1 before local.json (restartable)
  db.prepare('UPDATE stage_tasks SET status = ?, attempts = 1, error = ? WHERE id = ?').run('failed', 'HTTP 401 Unauthorized', stage.id);

  let controlCalls = 0;
  let releaseControl;
  const controlGate = new Promise(resolve => { releaseControl = resolve; });
  const mockControls = {
    async controlWorkItem(_wiId, action) {
      controlCalls++;
      if (action === 'retry') await controlGate;
      db.prepare('UPDATE stage_tasks SET status = ? WHERE id = ?').run('ready', stage.id);
      return { ok: true };
    },
  };
  const fakeAccounts = {
    getAccount(id) {
      if (id === 'acc-2') return { id: 'acc-2', engine: 'claude-code', label: '备用号 B', enabled: true, status: 'ready' };
      return undefined;
    },
  };
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const handler = createTaskCenterHandler({
    store,
    tokens,
    projects: [{ id: 'p1', name: 'P1', workspaceDir: projDir, maxConcurrency: 2 }],
    controls: mockControls,
    liveInput: executor,
    cockpit: {
      executor,
      agents: [{ id: 'claude-dev', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p1'] }],
      projectIds: ['p1'],
      engineAccounts: fakeAccounts,
    },
  });

  // Helper to invoke RequestListener in-memory without binding a network port (works inside sandbox!)
  const callApi = async (method, path, body, headers = {}) => {
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0);
    const req = {
      method,
      url: path,
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json', ...headers },
      async *[Symbol.asyncIterator]() { if (payload.length) yield payload; },
    };
    let statusCode = 200;
    const chunks = [];
    const res = {
      statusCode: 200,
      setHeader() {},
      writeHead(code) { statusCode = code; this.statusCode = code; },
      end(chunk) { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); resolveRes(); },
    };
    let resolveRes;
    const done = new Promise(r => { resolveRes = r; });
    handler(req, res);
    await done;
    return { status: statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') };
  };

  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  // 1) /retry-input rejects fabricated non-existent source with 409 (no fallback guessing!)
  const badSrc = await callApi('POST', `/api/v1/stages/${stage.id}/retry-input`, { attempt: 1, seq: 99, kind: 'inbox', mode: 'retry' });
  assert.equal(badSrc.status, 409);

  // 2) Concurrent /input requests on same failed attempt: A holds restart-input.json while controlWorkItem waits,
  //    B must NOT overwrite/delete A's restart-input.json!
  const pA = callApi('POST', `/api/v1/stages/${stage.id}/input`, { body: '用户消息 A' }, { 'x-idempotency-key': 'idem-A' });
  await new Promise(r => setTimeout(r, 20));
  const restartFile = join(dataDir, 'control', `${stage.id}-restart-input.json`);
  assert.equal(existsSync(restartFile), true, 'Request A must have written restart-input.json');
  const savedA = JSON.parse(readFileSync(restartFile, 'utf8'));
  assert.equal(savedA.label, '用户消息 A');

  // Fire B concurrently while A is inside controlWorkItem; B queues behind mutex, then sees status=ready -> cannot double-enqueue
  const pB = callApi('POST', `/api/v1/stages/${stage.id}/input`, { body: '用户消息 B' }, { 'x-idempotency-key': 'idem-B' });
  releaseControl();
  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(resA.status, 202);
  assert.equal(resB.status, 409, 'second concurrent request after A transitioned stage to ready must be rejected instead of overwriting A');
  assert.equal(existsSync(restartFile), true, 'A restart-input.json must remain intact');
  assert.equal(JSON.parse(readFileSync(restartFile, 'utf8')).id, savedA.id);
  assert.equal(controlCalls, 1);

  // 3) Replaying A's X-Idempotency-Key (lost HTTP response scenario) returns 202 deduplicated without re-dispatching
  const replayA = await callApi('POST', `/api/v1/stages/${stage.id}/input`, { body: '用户消息 A' }, { 'x-idempotency-key': 'idem-A' });
  assert.equal(replayA.status, 202);
  assert.equal(replayA.body.deduplicated, true);
  assert.equal(controlCalls, 1, 'idempotent replay must not trigger a second controlWorkItem');

  // 4) Account switch rollback when parkSession fails on a claimed stage
  db.prepare('UPDATE stage_tasks SET status = ?, attempts = 2 WHERE id = ?').run('claimed', stage.id);
  const a2Dir = join(dataDir, 'control', `${stage.id}-a2`);
  mkdirSync(join(a2Dir, 'receipts'), { recursive: true });
  writeFileSync(join(a2Dir, 'local.json'), JSON.stringify({
    engine: 'claude-code', sessionId: 'sess-live-2', workspaceMode: 'local', isGitRepo: false,
    projectWorkspaceDir: projDir, worktree: projDir, startedAt: '2026-12-07T08:10:00Z', controlDir: a2Dir, agentId: 'claude-dev', accountId: 'acc-1',
  }));
  const inbox2 = new AttemptInbox(a2Dir);
  const seq2 = inbox2.send(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '鉴权报错轮' }] } }), { kind: 'prompt', actor: 'admin', text: '鉴权报错轮' });
  const logDir = join(dataDir, 'logs', stage.id);
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, 'attempt-2.log'), [
    JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: '鉴权报错轮' }] } }),
    JSON.stringify({ type: 'result', is_error: true, result: 'HTTP 401 Unauthorized', duration_ms: 80 }),
  ].join('\n') + '\n');
  // Since no activeRuns entry exists in executor, parkSession throws -> account MUST stay acc-1!
  const switchFail = await callApi('POST', `/api/v1/stages/${stage.id}/retry-input`, { attempt: 2, seq: seq2, kind: 'inbox', mode: 'retry', accountId: 'acc-2' });
  assert.equal(switchFail.status, 409);
  assert.equal(store.getWorkItem(workItem.id)?.accountId, 'acc-1', 'failed parkSession must NOT partially commit account switch');
});

test('P1 #9: redaction covers JSON escaped quotes, Basic Authorization, classifyRuntimeAlert, and persisted SQLite last_error', () => {
  const root = makeTmpDir('agent-os-redact-db-');
  const { db } = openDatabase(join(root, 'state.db'));
  try {
    const rawEscaped = 'HTTP 401 {"password":"a\\"secret_pass_99","token":"tok_secret_marker_42"} Authorization: Basic dXNlcjpwYXNzMTIz';
    const redacted = redactSessionSecrets(rawEscaped);
    assert.ok(!redacted.includes('secret_pass_99'), `escaped JSON password leaked: ${redacted}`);
    assert.ok(!redacted.includes('tok_secret_marker_42'), `JSON token leaked: ${redacted}`);
    assert.ok(!redacted.includes('dXNlcjpwYXNzMTIz'), `Basic auth credential leaked: ${redacted}`);
    assert.match(redacted, /401/);

    const alert = classifyRuntimeAlert(rawEscaped);
    assert.equal(alert?.code, 'auth_expired');
    assert.ok(!alert.summary.includes('tok_secret_marker_42'), `classifyRuntimeAlert leaked token: ${alert.summary}`);
    assert.ok(!alert.summary.includes('secret_pass_99'), `classifyRuntimeAlert leaked password: ${alert.summary}`);
    assert.ok(!alert.summary.includes('dXNlcjpwYXNzMTIz'), `classifyRuntimeAlert leaked Basic auth: ${alert.summary}`);

    const registry = new EngineAccountRegistry({ db, dataDir: root });
    const acct = registry.createAccount({ engine: 'claude-code', kind: 'api_key', label: '测试号', apiKey: 'sk-ant-test-initial-key-123456' });
    const pool = new AccountPoolSelector({ registry });
    pool.recordRuntimeFailure('claude-code', acct.id, rawEscaped);

    const row = db.prepare('SELECT status, last_error, cooldown_reason FROM local_accounts WHERE id = ?').get(acct.id);
    assert.equal(row.status, 'auth_expired');
    assert.ok(row.last_error, 'last_error should be stored');
    assert.ok(!String(row.last_error).includes('tok_secret_marker_42'), `SQLite last_error leaked token: ${row.last_error}`);
    assert.ok(!String(row.last_error).includes('secret_pass_99'), `SQLite last_error leaked password: ${row.last_error}`);
    assert.ok(!String(row.last_error).includes('dXNlcjpwYXNzMTIz'), `SQLite last_error leaked Basic auth: ${row.last_error}`);

    // Direct registry write also enforces redaction defense-in-depth
    registry.markAccountCooling(acct.id, '2026-12-07T09:00:00Z', '429 rate limit {"api_key":"raw_leak_xyz"} Bearer b_secret_xyz');
    const row2 = db.prepare('SELECT last_error, cooldown_reason FROM local_accounts WHERE id = ?').get(acct.id);
    assert.ok(!String(row2.last_error).includes('raw_leak_xyz'));
    assert.ok(!String(row2.last_error).includes('b_secret_xyz'));
    assert.ok(!String(row2.cooldown_reason).includes('raw_leak_xyz'));
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1 #5: Claude synthetic assistant error does not steal claude:1 snapshot and zero-side-effect first-turn error keeps restart available', () => {
  const parser = createClaudeReplayParser();
  const entries = [
    { seq: 1, at: '2026-12-07T08:00:00Z', kind: 'prompt', text: '首轮报错' },
    { seq: 2, at: '2026-12-07T08:01:00Z', kind: 'prompt', text: '重试成功' },
  ];
  parser.feedLines([
    JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Invalid API key' }] } }),
    JSON.stringify({ type: 'result', is_error: true, result: 'HTTP 401 Invalid API key', duration_ms: 40 }),
    JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: '重试成功' }] } }),
    JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-6', content: [{ type: 'text', text: '完成' }] } }),
    JSON.stringify({ type: 'result', is_error: false, result: '完成', duration_ms: 200 }),
  ], entries, 2);
  assert.equal(parser.stableRounds.length, 2);
  assert.equal(parser.stableRounds[0].reportedModel, undefined);
  assert.equal(parser.stableRounds[1].reportedModel, 'claude-opus-4-6');
  assert.equal(parser.stableSnapshotKeys[0], undefined, 'synthetic assistant error must NOT consume claude:1');
  assert.equal(parser.stableSnapshotKeys[1], 'claude:1', 'real round 2 must align with relay snapshot claude:1');

  // Verify LocalStageExecutor keeps restart available when attempt 1 only has zero-side-effect is_error and no native session
  const root = makeTmpDir('agent-os-p1-5-');
  try {
    const dataDir = join(root, 'data');
    const worktreeDir = join(root, 'wt');
    const projDir = join(root, 'proj');
    mkdirSync(projDir, { recursive: true });
    const stageId = 'st-p1-5';
    const a1Dir = join(dataDir, 'control', `${stageId}-a1`);
    mkdirSync(join(a1Dir, 'receipts'), { recursive: true });
    writeFileSync(join(a1Dir, 'local.json'), JSON.stringify({
      engine: 'claude-code',
      relayPid: 999998,
      cliPid: 999999,
      workspaceMode: 'local',
      isGitRepo: false,
      projectWorkspaceDir: projDir,
      worktree: projDir,
      startedAt: '2026-12-07T08:00:00Z',
      lastTurnEndedAt: '2026-12-07T08:00:05Z',
      controlDir: a1Dir,
      agentId: 'claude-dev',
    }));
    const inbox = new AttemptInbox(a1Dir);
    inbox.send(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '首轮报错' }] } }), { kind: 'prompt', actor: 'admin', text: '首轮报错' });
    writeFileSync(join(a1Dir, 'receipts', 'ack.json'), JSON.stringify({ seq: 1 }));
    writeFileSync(join(a1Dir, 'receipts', 'state.json'), JSON.stringify({ pid: 999999, exitedAt: '2026-12-07T08:00:06Z', exitCode: 1, error: 'HTTP 401 Invalid API key' }));
    const logDir = join(dataDir, 'logs', stageId);
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, 'attempt-1.log'), [
      JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Invalid API key' }] } }),
      JSON.stringify({ type: 'result', is_error: true, result: 'HTTP 401 Invalid API key', duration_ms: 40 }),
    ].join('\n') + '\n');

    const executor = new LocalStageExecutor({ dataDir, worktreeDir, env: { HOME: root, CLAUDE_CONFIG_DIR: join(root, '.claude') } });
    const stage = makeStage({ id: stageId, attempts: 1, status: 'needs_attention', attentionReason: 'HTTP 401 Invalid API key' });
    const view = executor.session(stage);
    assert.equal(view.restart?.available, true, 'zero-side-effect first-turn error without native session must keep restart available');
    assert.equal(view.restart?.kind, 'start');
    assert.equal(executor.canRestartWithInput(stage), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1 #6: mixed failure chains preserve new restart inputs alongside prior attempt failures, and agy restart handshake failures preserve promptText', () => {
  const root = makeTmpDir('agent-os-p1-6-');
  try {
    const dataDir = join(root, 'data');
    const worktreeDir = join(root, 'wt');
    const projDir = join(root, 'proj');
    mkdirSync(projDir, { recursive: true });
    const executor = new LocalStageExecutor({ dataDir, worktreeDir, env: { HOME: root, CLAUDE_CONFIG_DIR: join(root, '.claude') } });

    // Case A: Attempt 1 left a failed round; user sent a new prompt -> Attempt 2 failed BEFORE writing local.json
    const stageId = 'st-mix-chain';
    const a1Dir = join(dataDir, 'control', `${stageId}-a1`);
    mkdirSync(join(a1Dir, 'receipts'), { recursive: true });
    writeFileSync(join(a1Dir, 'local.json'), JSON.stringify({
      engine: 'claude-code', relayPid: 999998, cliPid: 999999, workspaceMode: 'local', isGitRepo: false,
      projectWorkspaceDir: projDir, worktree: projDir, startedAt: '2026-12-07T08:00:00Z', controlDir: a1Dir, agentId: 'claude-dev',
    }));
    const inbox1 = new AttemptInbox(a1Dir);
    inbox1.send(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '第一条失败消息' }] } }), { kind: 'prompt', actor: 'admin', text: '第一条失败消息', clientMessageId: 'cm-1' });
    writeFileSync(join(a1Dir, 'receipts', 'ack.json'), JSON.stringify({ seq: 1 }));
    writeFileSync(join(a1Dir, 'receipts', 'state.json'), JSON.stringify({ pid: 999999, exitedAt: '2026-12-07T08:00:05Z', exitCode: 1, error: 'HTTP 401' }));
    const logDir = join(dataDir, 'logs', stageId);
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, 'attempt-1.log'), JSON.stringify({ type: 'result', is_error: true, result: 'HTTP 401', duration_ms: 30 }) + '\n');

    const stageA1 = makeStage({ id: stageId, attempts: 1, status: 'needs_attention', attentionReason: 'HTTP 401' });
    const restartId = executor.queueRestartInput(stageA1, '第二条新提示词', 'admin', 'claude-code', [], [], 'cm-2');
    // Attempt 2 failed during account selection before creating stage-a2/local.json
    const stageA2 = makeStage({ id: stageId, attempts: 2, status: 'needs_attention', attentionReason: '没有处于就绪状态的账号' });
    const mixView = executor.session(stageA2);
    assert.equal(mixView.rounds.length, 2, 'must preserve both attempt 1 failed round AND attempt 2 unconsumed restart input');
    assert.equal(mixView.rounds[0].inputs[0].text, '第一条失败消息');
    assert.equal(mixView.rounds[1].inputs[0].text, '第二条新提示词');
    assert.equal(mixView.rounds[1].inputs[0].clientMessageId, 'cm-2');
    assert.equal(mixView.rounds[1].error?.retrySource?.inputId, restartId);

    const wi = { id: 'wi-mix', projectId: 'p1', title: 'mix', goal: '第一条失败消息', template: 'session', status: 'running', createdAt: '2026-12-07T08:00:00Z', updatedAt: '2026-12-07T08:01:00Z' };
    const resolvedMix = executor.resolveRetryPayload(stageA2, wi, mixView.rounds[1].error.retrySource);
    assert.equal(resolvedMix.text, '第二条新提示词');

    // Case B: agy transparent restart fails handshake before session/prompt (restart-input.json already unlinked; promptText only in agy.json)
    const agyStageId = 'st-agy-restart';
    const agyDir = join(dataDir, 'control', `${agyStageId}-a2`);
    mkdirSync(join(agyDir, 'receipts'), { recursive: true });
    writeFileSync(join(agyDir, 'local.json'), JSON.stringify({
      engine: 'agy', relayPid: 999998, cliPid: 999999, workspaceMode: 'local', isGitRepo: false,
      projectWorkspaceDir: projDir, worktree: projDir, startedAt: '2026-12-07T08:02:00Z', controlDir: agyDir, agentId: 'agy-dev',
    }));
    const agyInbox = new AttemptInbox(agyDir);
    const agyDriver = new AgyDriver(agyInbox, agyDir, {
      cwd: projDir,
      permissionMode: 'auto',
      authMethod: 'oauth-personal',
      promptText: '重启后新指令',
      promptLabel: '重启后新指令',
      promptInputId: 'wk-agy-restart-7',
      promptClientMessageId: 'cm-agy-restart-7',
    });
    agyDriver.start();
    // Simulate handshake failure before session/prompt is sent
    writeFileSync(join(agyDir, 'receipts', 'state.json'), JSON.stringify({ pid: 999999, exitedAt: '2026-12-07T08:02:04Z', exitCode: 1, error: 'authenticate 失败: token_expired' }));
    const agyStage = makeStage({ id: agyStageId, attempts: 2, status: 'needs_attention', attentionReason: 'authenticate 失败: token_expired' });
    const agyView = executor.session(agyStage);
    assert.equal(agyView.rounds.length, 1, 'agy restart handshake failure must materialize promptText from agy.json');
    assert.equal(agyView.rounds[0].inputs[0].text, '重启后新指令');
    assert.equal(agyView.rounds[0].inputs[0].clientMessageId, 'cm-agy-restart-7');
    assert.equal(agyView.rounds[0].error?.retrySource?.inputId, 'wk-agy-restart-7');
    assert.equal(executor.resolveRetryPayload(agyStage, wi, agyView.rounds[0].error.retrySource).text, '重启后新指令');
    assert.ok(executor.lookupClientInput(agyStageId, 'cm-agy-restart-7', agyStage), 'durable lookupClientInput must recover agy promptClientMessageId');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P2 #4: CodexDriver supports >64 consecutive rejected turn/start calls without false busy and prunes on turn/completed', () => {
  const dir = makeTmpDir('agent-os-codex-65-');
  try {
    const inbox = new AttemptInbox(dir);
    inbox.markTakenOver('admin');
    const driver = new CodexDriver(inbox, dir, {
      approvalPolicy: () => 'on-request',
      sandboxPolicy: () => ({ type: 'workspaceWrite' }),
    });
    const tsSeq = inbox.send(seq => JSON.stringify({ id: seq, method: 'thread/start', params: {} }), { actor: 'core', kind: 'protocol', method: 'thread/start' });
    driver.line(JSON.stringify({ id: tsSeq, result: { thread: { id: 'thr-65' }, model: 'gpt-5.4' } }));
    for (let i = 0; i < 68; i++) {
      const seq = inbox.send(nextSeq => JSON.stringify({ id: nextSeq, method: 'turn/start', params: { threadId: 'thr-65', input: [{ type: 'text', text: `msg-${i}` }] } }), { kind: 'prompt', method: 'turn/start', actor: 'admin', text: `msg-${i}` });
      driver.line(JSON.stringify({ id: seq, error: { code: -32000, message: '429 Too Many Requests' } }));
    }
    const stateAfter68 = readCodexState(dir);
    assert.equal(stateAfter68.rejectedStartSeqs?.length, 68, 'must not truncate rejectedStartSeqs at 64');
    assert.equal(codexBusy(inbox, stateAfter68), false, 'codexBusy must stay false after 68 consecutive rejected starts');

    // Now one succeeds and completes -> settledStartSeq advances and prunes all earlier rejectedStartSeqs
    const okSeq = inbox.send(nextSeq => JSON.stringify({ id: nextSeq, method: 'turn/start', params: { threadId: 'thr-65', input: [{ type: 'text', text: 'ok' }] } }), { kind: 'prompt', method: 'turn/start', actor: 'admin', text: 'ok' });
    driver.line(JSON.stringify({ id: okSeq, result: { turn: { id: 'turn-ok' } } }));
    driver.line(JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'turn-ok', status: 'completed' } } }));
    const statePruned = readCodexState(dir);
    assert.equal(statePruned.settledStartSeq, okSeq);
    assert.equal(statePruned.rejectedStartSeqs, undefined, 'settled turn/completed must prune obsolete rejectedStartSeqs');
    assert.equal(driver['rejected'].size, 0, 'in-memory driver.rejected set must also prune settled seqs');
    assert.equal(codexBusy(inbox, statePruned), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 #1/#2/#4/#7/#10 HTTP & Executor E2E: strict inputId retry, legacy wakeup migration, Codex Goal Mode preservation, durable idempotency, and conditional switch rollback', async t => {
  const root = makeTmpDir('agent-os-r2-e2e-');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'wt');
  const projDir = join(root, 'proj');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(projDir, { recursive: true });
  const { db } = openDatabase(join(dataDir, 'state.db'));
  const store = new TaskStore(db);
  const executor = new LocalStageExecutor({ dataDir, worktreeDir, env: { HOME: root, CLAUDE_CONFIG_DIR: join(root, '.claude') } });
  const registry = new EngineAccountRegistry({ db, dataDir });
  const accA = registry.createAccount({ engine: 'codex', kind: 'api_key', label: '账号 A', apiKey: 'sk-codex-a-1111111111' });
  const accB = registry.createAccount({ engine: 'codex', kind: 'api_key', label: '账号 B', apiKey: 'sk-codex-b-2222222222' });
  const accC = registry.createAccount({ engine: 'codex', kind: 'api_key', label: '账号 C', apiKey: 'sk-codex-c-3333333333' });
  const pool = new AccountPoolSelector({ registry });

  const workItem = store.createWorkItem({
    projectId: 'p1',
    title: 'Codex Goal 重试',
    goal: '把全部单测修绿',
    template: 'session',
    requestedAgents: { develop: 'codex-dev' },
    goalMode: { enabled: true, objective: '把全部单测修绿', tokenBudget: 50000 },
  });
  store.updateWorkItemAccount(workItem.id, accA.id, false);
  const stage = store.listStageTasks(workItem.id)[0];
  db.prepare('UPDATE stage_tasks SET status = ?, attempts = 1, attention_reason = ? WHERE id = ?').run('needs_attention', 'HTTP 401 Unauthorized', stage.id);

  // Attempt 1: Codex Goal Mode failed before thread/start (prompt.json has goalAction: set + tokenBudget: 50000)
  // AND an additional wakeup with the same label and a distinct inputId exists on the same attempt
  const a1Dir = join(dataDir, 'control', `${stage.id}-a1`);
  mkdirSync(join(a1Dir, 'receipts'), { recursive: true });
  writeFileSync(join(a1Dir, 'local.json'), JSON.stringify({
    engine: 'codex', relayPid: 999998, cliPid: 999999, workspaceMode: 'local', isGitRepo: false,
    projectWorkspaceDir: projDir, worktree: projDir, startedAt: '2026-12-07T08:00:00Z', controlDir: a1Dir, agentId: 'codex-dev', accountId: accA.id,
    goal: { objective: '把全部单测修绿', status: 'active', tokenBudget: 50000 },
  }));
  saveCodexPrompt(a1Dir, '把全部单测修绿', '把全部单测修绿', [], [], 'admin', undefined, {
    kind: 'set', objective: '把全部单测修绿', tokenBudget: 50000,
  }, 'cm-codex-goal-1');
  writeFileSync(join(a1Dir, 'pending-wakeup.json'), JSON.stringify({
    id: 'wk-distinct-2',
    queuedForAttempt: 1,
    kind: 'prompt',
    actor: 'admin',
    at: '2026-12-07T08:00:02Z',
    label: '把全部单测修绿',
    promptText: '把全部单测修绿',
  }));
  writeFileSync(join(a1Dir, 'receipts', 'state.json'), JSON.stringify({ pid: 999999, exitedAt: '2026-12-07T08:00:05Z', exitCode: 1, error: 'HTTP 401 Unauthorized' }));

  let controlAction = async () => {
    db.prepare('UPDATE stage_tasks SET status = ? WHERE id = ?').run('ready', stage.id);
    return { action: 'retry', workItem };
  };
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const handler = createTaskCenterHandler({
    store,
    tokens,
    projects: [{ id: 'p1', name: 'Demo', workspaceDir: projDir, maxConcurrency: 2 }],
    liveInput: executor,
    controls: { controlWorkItem: async (...args) => controlAction(...args) },
    cockpit: {
      projectIds: ['p1'], executor,
      agents: [{ id: 'codex-dev', name: 'Codex', engine: 'codex', role: 'codex', model: 'default' }],
      engineAccounts: registry,
      accountPool: pool,
    },
  });
  const callApi = async (method, path, body, headers = {}) => {
    const raw = body !== undefined ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0);
    const req = {
      method, url: path,
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json', ...headers },
      async *[Symbol.asyncIterator]() { if (raw.length) yield raw; },
    };
    let statusCode = 200;
    const chunks = [];
    const res = {
      writeHead(code) { statusCode = code; },
      end(chunk) { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); resolveRes(); },
    };
    let resolveRes;
    const done = new Promise(r => { resolveRes = r; });
    handler(req, res);
    await done;
    return { status: statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') };
  };
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

  // 1) Distinct inputIds with identical text on same attempt MUST NOT merge
  const view = executor.session(store.getStageTask(stage.id));
  assert.equal(view.rounds.length, 2, 'codex-prompt:a1 and wk-distinct-2 must both remain distinct failed rounds');
  assert.equal(view.rounds[0].error?.retrySource?.inputId, 'codex-prompt:a1');
  assert.equal(view.rounds[1].error?.retrySource?.inputId, 'wk-distinct-2');

  // 2) Durable idempotency lookup recovers clientMessageId from Codex prompt.json even without client-inputs.json
  const dupCodex = await callApi('POST', `/api/v1/stages/${stage.id}/input`, { body: '把全部单测修绿' }, { 'x-idempotency-key': 'cm-codex-goal-1' });
  assert.equal(dupCodex.status, 202);
  assert.equal(dupCodex.body.deduplicated, true, 'must deduplicate via persisted prompt.json even without client-inputs.json');

  // 3) Strict inputId matching: omitting inputId when persisted source has inputId MUST return 409
  const missingId = await callApi('POST', `/api/v1/stages/${stage.id}/retry-input`, { attempt: 1, seq: 0, kind: 'wakeup', mode: 'retry' });
  assert.equal(missingId.status, 409, 'omitting inputId when persisted round has inputId must return 409');

  // 4) cancelWakeup with empty ID is a strict no-op (never deletes pending files)
  executor.cancelWakeup(store.getStageTask(stage.id), '');
  assert.equal(existsSync(join(a1Dir, 'pending-wakeup.json')), true, 'cancelWakeup without ID must NOT delete pending-wakeup.json');

  // 5) P1 #4 conditional rollback: if another switch commits account C while retry-input switching A->B fails dispatch, C MUST survive!
  controlAction = async () => {
    // Simulate concurrent switch committing accC while B is awaiting dispatch
    store.updateWorkItemAccount(workItem.id, accC.id, true);
    throw new Error('simulated dispatch failure');
  };
  const raceRes = await callApi('POST', `/api/v1/stages/${stage.id}/retry-input`, {
    attempt: 1, seq: 0, kind: 'wakeup', inputId: 'codex-prompt:a1', mode: 'retry', accountId: accB.id,
  });
  assert.equal(raceRes.status, 409);
  assert.equal(store.getWorkItem(workItem.id)?.accountId, accC.id, 'conditional rollback must NOT overwrite newer switch C back to A');
  assert.equal(store.getWorkItem(workItem.id)?.accountPinned, true);

  // 6) P1 #7: retrying original Codex Goal Mode (codex-prompt:a1) preserves goalAction + tokenBudget in restart-input.json!
  store.updateWorkItemAccount(workItem.id, accA.id, false);
  controlAction = async () => {
    db.prepare('UPDATE stage_tasks SET status = ? WHERE id = ?').run('ready', stage.id);
    return { action: 'retry', workItem };
  };
  const retryGoalRes = await callApi('POST', `/api/v1/stages/${stage.id}/retry-input`, {
    attempt: 1, seq: 0, kind: 'wakeup', inputId: 'codex-prompt:a1', mode: 'retry',
  });
  assert.equal(retryGoalRes.status, 202);
  assert.equal(retryGoalRes.body.delivery, 'restart');
  const savedRestart = JSON.parse(readFileSync(join(dataDir, 'control', `${stage.id}-restart-input.json`), 'utf8'));
  assert.deepEqual(savedRestart.goalAction, { kind: 'set', objective: '把全部单测修绿', tokenBudget: 50000 }, 'retrying original Codex goal must preserve goalAction and tokenBudget');

  // 6b) Brand-new /input on a failed Goal Mode stage creates restart-input.json WITHOUT goalAction (does not falsely re-arm Goal Mode)
  unlinkSyncSafe(join(dataDir, 'control', `${stage.id}-restart-input.json`));
  db.prepare('UPDATE stage_tasks SET status = ? WHERE id = ?').run('needs_attention', stage.id);
  const freshInputRes = await callApi('POST', `/api/v1/stages/${stage.id}/input`, { body: '改做普通提问' }, { 'x-idempotency-key': 'cm-fresh-normal-1' });
  assert.equal(freshInputRes.status, 202);
  const savedFresh = JSON.parse(readFileSync(join(dataDir, 'control', `${stage.id}-restart-input.json`), 'utf8'));
  assert.equal(savedFresh.label, '改做普通提问');
  assert.equal(savedFresh.goalAction, undefined, 'brand-new /input must NOT carry old goalAction');

  // 7) P1 #2: legacy pre-upgrade pending-wakeup.json without queuedForAttempt from a provably ended prior attempt is migrated cleanly (no permanent EEXIST)
  const legStageId = 'st-legacy-wk';
  const legA1Dir = join(dataDir, 'control', `${legStageId}-a1`);
  mkdirSync(join(legA1Dir, 'receipts'), { recursive: true });
  writeFileSync(join(legA1Dir, 'local.json'), JSON.stringify({
    engine: 'claude-code', relayPid: 999998, cliPid: 999999, sessionId: 'sess-legacy-1', workspaceMode: 'local', isGitRepo: false,
    projectWorkspaceDir: projDir, worktree: projDir, startedAt: '2026-12-07T07:00:00Z', controlDir: legA1Dir, agentId: 'claude-dev',
  }));
  writeFileSync(join(legA1Dir, 'receipts', 'state.json'), JSON.stringify({ pid: 999999, exitedAt: '2026-12-07T07:04:00Z', exitCode: 1 }));
  // Fake Claude native session file so resumeState is available
  const claudeProjDir = join(root, '.claude', 'projects', 'demo');
  mkdirSync(claudeProjDir, { recursive: true });
  writeFileSync(join(claudeProjDir, 'sess-legacy-1.jsonl'), '{}\n');
  // Legacy wakeup written in old version (NO queuedForAttempt) during attempt 1; now stage is at attempt 2 failed
  writeFileSync(join(legA1Dir, 'pending-wakeup.json'), JSON.stringify({
    kind: 'prompt', actor: 'admin', at: '2026-12-07T07:05:00Z', label: '旧版失败唤醒', promptText: '旧版失败唤醒',
  }));
  const legStage = makeStage({ id: legStageId, attempts: 2, status: 'needs_attention', updatedAt: '2026-12-07T07:10:00Z' });
  const newWakeId = executor.queueWakeupInput(legStage, '新版唤醒', 'admin');
  assert.ok(newWakeId, 'legacy stale wakeup from dead attempt must be archived instead of throwing permanent EEXIST');
  const archived = JSON.parse(readFileSync(join(legA1Dir, 'failed-wakeups.json'), 'utf8'));
  assert.equal(archived.length, 1);
  assert.equal(archived[0].label, '旧版失败唤醒');

  // Fresh legacy-format wakeup written AFTER stage.updatedAt in older dir a1 (even when stage.attempts === 2!) must NOT be archived!
  writeFileSync(join(legA1Dir, 'pending-wakeup.json'), JSON.stringify({
    kind: 'prompt', actor: 'admin', at: '2026-12-07T07:12:00Z', label: '在途唤醒', promptText: '在途唤醒',
  }));
  assert.throws(() => executor.queueWakeupInput(legStage, '并发唤醒', 'admin'), /会话正在唤醒中/);
  assert.equal(JSON.parse(readFileSync(join(legA1Dir, 'pending-wakeup.json'), 'utf8')).label, '在途唤醒', 'must preserve newer legacy wakeup even when targetDir attempt < stage.attempts');

  // Verify queueWakeupGoal & queueRotationConfirmation return non-empty wakeupId
  unlinkSyncSafe(join(legA1Dir, 'pending-wakeup.json'));
  const goalRes = executor.queueWakeupGoal(legStage, { kind: 'set', objective: '新目标' }, 'admin');
  assert.ok(goalRes.wakeupId, 'queueWakeupGoal must return wakeupId');

  const rotExecutor = new LocalStageExecutor({ dataDir, worktreeDir, accountPool: pool, env: { HOME: root, CLAUDE_CONFIG_DIR: join(root, '.claude') } });
  const claudeAcc = registry.createAccount({ engine: 'claude-code', kind: 'api_key', label: 'Claude 备用号', apiKey: 'sk-ant-rot-99999999' });
  const rotStageId = 'st-rot-wk';
  const rotA1Dir = join(dataDir, 'control', `${rotStageId}-a1`);
  mkdirSync(join(rotA1Dir, 'receipts'), { recursive: true });
  writeFileSync(join(rotA1Dir, 'local.json'), JSON.stringify({
    engine: 'claude-code', relayPid: 999998, cliPid: 999999, sessionId: 'sess-legacy-1', workspaceMode: 'local', isGitRepo: false,
    projectWorkspaceDir: projDir, worktree: projDir, startedAt: '2026-12-07T07:00:00Z', controlDir: rotA1Dir, agentId: 'claude-dev',
    rotationNotice: { reason: 'rate_limited', fromAccountId: 'old', targetAccountId: claudeAcc.id, targetAccountLabel: claudeAcc.label, hadSideEffects: true, at: '2026-12-07T07:05:00Z' },
  }));
  const rotStage = makeStage({ id: rotStageId, attempts: 1, status: 'needs_attention', updatedAt: '2026-12-07T07:10:00Z' });
  const rotId = rotExecutor.queueRotationConfirmation(rotStage, { ...workItem, accountId: claudeAcc.id, accountPinned: false }, 1);
  assert.ok(rotId, 'queueRotationConfirmation must return wakeupId');
});

function unlinkSyncSafe(p) {
  try { rmSync(p, { force: true }); } catch { /* ignore */ }
}

test('Round 2 P1 #9: Digest response redaction into SQLite and Codex goalError redaction in codex.json & session.goal.error', () => {
  const root = makeTmpDir('agent-os-r2-redact-');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'wt');
  const projDir = join(root, 'proj');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(projDir, { recursive: true });
  const { db } = openDatabase(join(dataDir, 'state.db'));
  try {
    const digestErr = 'HTTP 401 Unauthorized; Authorization: Digest username="Mufasa", realm="api", nonce="NONCE_SYN_1", uri="/v1/run", qop=auth, nc=00000001, cnonce="CN_2", response="DIGEST_RESPONSE_SECRET_999", opaque="OPAQUE_SECRET_888"';
    const redacted = redactSessionSecrets(digestErr);
    assert.ok(!redacted.includes('DIGEST_RESPONSE_SECRET_999'), `Digest response leaked: ${redacted}`);
    assert.ok(!redacted.includes('OPAQUE_SECRET_888'), `Digest opaque leaked: ${redacted}`);
    assert.ok(!redacted.includes('NONCE_SYN_1'), `Digest nonce leaked: ${redacted}`);

    const registry = new EngineAccountRegistry({ db, dataDir });
    const acct = registry.createAccount({ engine: 'codex', kind: 'api_key', label: 'Digest测试号', apiKey: 'sk-digest-test-123456' });
    const pool = new AccountPoolSelector({ registry });
    pool.recordRuntimeFailure('codex', acct.id, digestErr);
    const row = db.prepare('SELECT status, last_error FROM local_accounts WHERE id = ?').get(acct.id);
    assert.equal(row.status, 'auth_expired');
    assert.ok(!String(row.last_error).includes('DIGEST_RESPONSE_SECRET_999'), `SQLite last_error leaked Digest response: ${row.last_error}`);
    assert.ok(!String(row.last_error).includes('OPAQUE_SECRET_888'));

    // Codex goalError redaction in codex.json AND session().goal.error
    const stageId = 'st-codex-goal-err';
    const a1Dir = join(dataDir, 'control', `${stageId}-a1`);
    mkdirSync(join(a1Dir, 'receipts'), { recursive: true });
    writeFileSync(join(a1Dir, 'local.json'), JSON.stringify({
      engine: 'codex', relayPid: 999998, cliPid: 999999, sessionId: 'thr-gerr', workspaceMode: 'local', isGitRepo: false,
      projectWorkspaceDir: projDir, worktree: projDir, startedAt: '2026-12-07T08:00:00Z', controlDir: a1Dir, agentId: 'codex-dev',
      goal: { objective: '修绿单测', status: 'active', startedAt: '2026-12-07T08:00:00Z', updatedAt: '2026-12-07T08:00:00Z', source: 'user', capabilities: { supported: true, canEdit: true, canPauseResume: true, supportsTokenBudget: true } },
    }));
    const inbox = new AttemptInbox(a1Dir);
    const driver = new CodexDriver(inbox, a1Dir);
    const tsSeq = inbox.send(seq => JSON.stringify({ id: seq, method: 'thread/start', params: {} }), { actor: 'core', kind: 'protocol', method: 'thread/start' });
    driver.line(JSON.stringify({ id: tsSeq, result: { thread: { id: 'thr-gerr' } } }));
    driver.line(JSON.stringify({ method: 'thread/goal/updated', params: { goal: { objective: '修绿单测', status: 'active' } } }));
    const gsSeq = inbox.send(seq => JSON.stringify({ id: seq, method: 'thread/goal/set', params: { threadId: 'thr-gerr', objective: '修绿单测', status: 'active' } }), { actor: 'admin', kind: 'protocol', method: 'thread/goal/set' });
    driver.line(JSON.stringify({ id: gsSeq, error: { message: `RPC 401 {"token":"CODEX_GOAL_TOKEN_777"} ${digestErr}` } }));

    const rawCodexJson = readFileSync(join(a1Dir, 'codex.json'), 'utf8');
    assert.ok(!rawCodexJson.includes('CODEX_GOAL_TOKEN_777'), `codex.json leaked token: ${rawCodexJson}`);
    assert.ok(!rawCodexJson.includes('DIGEST_RESPONSE_SECRET_999'), `codex.json leaked Digest response: ${rawCodexJson}`);

    const executor = new LocalStageExecutor({ dataDir, worktreeDir, env: { HOME: root } });
    const view = executor.session(makeStage({ id: stageId, status: 'claimed', attempts: 1 }));
    assert.ok(view.goal?.error, 'session.goal.error should be exposed');
    assert.ok(!view.goal.error.includes('CODEX_GOAL_TOKEN_777'), `session.goal.error leaked token: ${view.goal.error}`);
    assert.ok(!view.goal.error.includes('DIGEST_RESPONSE_SECRET_999'), `session.goal.error leaked Digest response: ${view.goal.error}`);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Round 2 P1 #10: crash after writing restart/wakeup file completes single dispatch on same-key retry and actually transitions stage to ready', async t => {
  const root = makeTmpDir('agent-os-r2-idem-crash-');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'wt');
  const projDir = join(root, 'proj');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(projDir, { recursive: true });
  const { db } = openDatabase(join(dataDir, 'state.db'));
  const store = new TaskStore(db);
  const executor = new LocalStageExecutor({ dataDir, worktreeDir, env: { HOME: root, CLAUDE_CONFIG_DIR: join(root, '.claude') } });
  const wi = store.createWorkItem({ projectId: 'p1', title: '崩溃补调度', goal: '初始', template: 'session', requestedAgents: { develop: 'claude-dev' } });
  const stage = store.listStageTasks(wi.id)[0];
  db.prepare('UPDATE stage_tasks SET status = ?, attempts = 1, attention_reason = ? WHERE id = ?').run('needs_attention', 'HTTP 401', stage.id);

  // Simulate core crash RIGHT AFTER queueRestartInput wrote restart-input.json and BEFORE controlWorkItem('retry') ran!
  const originalWakeupId = executor.queueRestartInput(store.getStageTask(stage.id), '断网消息', 'admin', 'claude-code', [], [], 'cm-crash-recover-1');
  assert.equal(store.getStageTask(stage.id)?.status, 'needs_attention');

  let dispatchCount = 0;
  const dispatchModes = [];
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const handler = createTaskCenterHandler({
    store,
    tokens,
    projects: [{ id: 'p1', name: 'Demo', workspaceDir: projDir, maxConcurrency: 2 }],
    liveInput: executor,
    controls: {
      async controlWorkItem(_wiId, mode) {
        dispatchCount++;
        dispatchModes.push(mode);
        db.prepare('UPDATE stage_tasks SET status = ? WHERE id = ?').run('ready', stage.id);
        return { ok: true };
      },
    },
    cockpit: {
      executor,
      agents: [{ id: 'claude-dev', name: 'Claude', engine: 'claude-code', role: 'claude', model: 'default' }],
    },
  });
  const callApi = async (path, body, headers = {}) => {
    const raw = Buffer.from(JSON.stringify(body));
    const req = {
      method: 'POST', url: path,
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json', ...headers },
      async *[Symbol.asyncIterator]() { yield raw; },
    };
    let statusCode = 200;
    const chunks = [];
    const res = {
      writeHead(code) { statusCode = code; },
      end(chunk) { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); resolveRes(); },
    };
    let resolveRes;
    const done = new Promise(r => { resolveRes = r; });
    handler(req, res);
    await done;
    return { status: statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') };
  };
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

  // 1st retry with same clientMessageId MUST recover uncommitted scheduling and move stage to ready!
  const r1 = await callApi(`/api/v1/stages/${stage.id}/input`, { body: '断网消息' }, { 'x-idempotency-key': 'cm-crash-recover-1' });
  assert.equal(r1.status, 202);
  assert.equal(store.getStageTask(stage.id)?.status, 'ready', 'stage MUST actually transition to ready on uncommitted-file idempotent retry');
  assert.equal(dispatchCount, 1, 'must dispatch exactly once');
  assert.deepEqual(dispatchModes, ['retry']);
  const savedRestart = JSON.parse(readFileSync(join(dataDir, 'control', `${stage.id}-restart-input.json`), 'utf8'));
  assert.equal(savedRestart.id, originalWakeupId, 'must reuse original persisted wakeup file ID');

  // 2nd retry with same clientMessageId MUST deduplicate without dispatching again!
  const r2 = await callApi(`/api/v1/stages/${stage.id}/input`, { body: '断网消息' }, { 'x-idempotency-key': 'cm-crash-recover-1' });
  assert.equal(r2.status, 202);
  assert.equal(r2.body.deduplicated, true);
  assert.equal(dispatchCount, 1, 'subsequent same-key retry MUST NOT dispatch a second time');
});

test('Round 2 P1 #6: archived failed-restarts.json (B) remains visible and ordered before C across ready, claimed, and completed states', () => {
  const root = makeTmpDir('agent-os-r2-hist-');
  try {
    const dataDir = join(root, 'data');
    const worktreeDir = join(root, 'wt');
    const projDir = join(root, 'proj');
    mkdirSync(projDir, { recursive: true });
    const executor = new LocalStageExecutor({ dataDir, worktreeDir, env: { HOME: root } });
    const stageId = 'st-hist-bc';

    // Simulate attempt 1 failed before local.json -> user sent B at 08:01:00Z -> attempt 2 failed before local.json
    writeFileSync(join(dataDir, 'control', `${stageId}-failed-restarts.json`).replace(/\/[^/]+$/, '') && (() => {
      mkdirSync(join(dataDir, 'control'), { recursive: true });
      return join(dataDir, 'control', `${stageId}-failed-restarts.json`);
    })(), JSON.stringify([{
      id: 'wk-B',
      queuedForAttempt: 1,
      clientMessageId: 'cm-B',
      restartPrompt: true,
      kind: 'prompt',
      actor: 'admin',
      at: '2026-12-07T08:01:00Z',
      label: '失败输入 B',
      promptText: '失败输入 B',
      failedError: '没有处于就绪状态的账号',
    }]));
    // User then sent C at 08:02:00Z -> restart-input.json queued, stage becomes ready (waking)
    writeFileSync(join(dataDir, 'control', `${stageId}-restart-input.json`), JSON.stringify({
      id: 'wk-C',
      queuedForAttempt: 2,
      clientMessageId: 'cm-C',
      restartPrompt: true,
      kind: 'prompt',
      actor: 'admin',
      at: '2026-12-07T08:02:00Z',
      label: '新输入 C',
      promptText: '新输入 C',
    }));

    // 1) While C is ready (waking): B MUST remain visible in rounds and C in pendingInputs
    const readyStage = makeStage({ id: stageId, status: 'ready', attempts: 2 });
    const readyView = executor.session(readyStage);
    assert.equal(readyView.rounds.length, 1, 'archived B must stay visible while C is ready');
    assert.equal(readyView.rounds[0].inputs[0].text, '失败输入 B');
    assert.equal(readyView.pendingInputs[0]?.text, '新输入 C');

    // 2) After attempt 3 starts (claimed) and finishes (completed) for C at 08:02:05Z (fresh transparent restart, no resumedFrom):
    rmSync(join(dataDir, 'control', `${stageId}-restart-input.json`), { force: true });
    const a3Dir = join(dataDir, 'control', `${stageId}-a3`);
    mkdirSync(join(a3Dir, 'receipts'), { recursive: true });
    writeFileSync(join(a3Dir, 'local.json'), JSON.stringify({
      engine: 'claude-code', relayPid: 999998, cliPid: 999999, sessionId: 'sess-c-3', workspaceMode: 'local', isGitRepo: false,
      projectWorkspaceDir: projDir, worktree: projDir, startedAt: '2026-12-07T08:02:05Z', controlDir: a3Dir, agentId: 'claude-dev',
    }));
    const inbox3 = new AttemptInbox(a3Dir);
    inbox3.send(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '新输入 C' }] } }), { kind: 'prompt', actor: 'admin', text: '新输入 C', clientMessageId: 'cm-C' });
    writeFileSync(join(a3Dir, 'receipts', 'ack.json'), JSON.stringify({ seq: 1 }));
    const logDir = join(dataDir, 'logs', stageId);
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, 'attempt-3.log'), [
      JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: '新输入 C' }] } }),
      JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-4-6', content: [{ type: 'text', text: '已完成 C' }] } }),
      JSON.stringify({ type: 'result', is_error: false, result: '已完成 C', duration_ms: 100 }),
    ].join('\n') + '\n');

    const claimedView = executor.session(makeStage({ id: stageId, status: 'claimed', attempts: 3 }));
    assert.equal(claimedView.rounds.length, 2, 'archived B must stay visible after C is claimed');
    assert.equal(claimedView.rounds[0].inputs[0].text, '失败输入 B', 'B must stay ordered BEFORE C');
    assert.equal(claimedView.rounds[1].inputs[0].text, '新输入 C');

    const completedView = executor.session(makeStage({ id: stageId, status: 'completed', attempts: 3 }));
    assert.equal(completedView.rounds.length, 2, 'archived B must stay visible after stage completes');
    assert.equal(completedView.rounds[0].inputs[0].text, '失败输入 B');
    assert.equal(completedView.rounds[0].error?.retryable, false, 'completed stage must not expose active retry on historical B');
    assert.equal(completedView.rounds[1].inputs[0].text, '新输入 C');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Round 2 P1 #7: live and resume Goal Mode retries preserve goalAction, tokenBudget, attachments, and wire /goal commands across engines', async t => {
  const root = makeTmpDir('agent-os-r2-goal-');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'wt');
  const projDir = join(root, 'proj');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(projDir, { recursive: true });
  const { db } = openDatabase(join(dataDir, 'state.db'));
  const store = new TaskStore(db);
  const attachments = new AttachmentStore(dataDir);
  const savedAtt = attachments.save('spec.txt', 'text/plain', Buffer.from('goal attachment spec\n'));
  const executor = new LocalStageExecutor({ dataDir, worktreeDir, attachments, env: { HOME: root, CODEX_HOME: join(root, '.codex'), CLAUDE_CONFIG_DIR: join(root, '.claude') } });
  const tokens = new AdminTokenStore(db);
  const adminToken = tokens.issue();
  const handler = createTaskCenterHandler({
    store,
    tokens,
    projects: [{ id: 'p1', name: 'Demo', workspaceDir: projDir, maxConcurrency: 2 }],
    attachments,
    liveInput: executor,
    controls: {
      async controlWorkItem(_wiId) {
        return { ok: true };
      },
    },
    cockpit: {
      executor,
      agents: [
        { id: 'codex-dev', name: 'Codex', engine: 'codex', role: 'codex', model: 'default' },
        { id: 'claude-dev', name: 'Claude', engine: 'claude-code', role: 'claude', model: 'default' },
      ],
    },
  });
  const callApi = async (path, body) => {
    const raw = Buffer.from(JSON.stringify(body));
    const req = {
      method: 'POST', url: path,
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() { yield raw; },
    };
    let statusCode = 200;
    const chunks = [];
    const res = {
      writeHead(code) { statusCode = code; },
      end(chunk) { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); resolveRes(); },
    };
    let resolveRes;
    const done = new Promise(r => { resolveRes = r; });
    handler(req, res);
    await done;
    return { status: statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') };
  };
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

  // 1) Codex LIVE retry WITH attachment: must send BOTH turn/start (with attachment) AND thread/goal/set (with objective & tokenBudget)!
  const codexWi = store.createWorkItem({
    projectId: 'p1', title: 'Codex Live Goal', goal: '带附件修绿测试', template: 'session',
    requestedAgents: { develop: 'codex-dev' },
    attachments: [savedAtt],
    goalMode: { enabled: true, objective: '带附件修绿测试', tokenBudget: 66000 },
  });
  const codexStage = store.listStageTasks(codexWi.id)[0];
  db.prepare('UPDATE stage_tasks SET status = ?, attempts = 1 WHERE id = ?').run('claimed', codexStage.id);
  const cDir = join(dataDir, 'control', `${codexStage.id}-a1`);
  mkdirSync(join(cDir, 'receipts'), { recursive: true });
  writeFileSync(join(cDir, 'local.json'), JSON.stringify({
    engine: 'codex', sessionId: 'thr-live-goal', workspaceMode: 'local', isGitRepo: false,
    projectWorkspaceDir: projDir, worktree: projDir, startedAt: '2026-12-07T08:00:00Z', controlDir: cDir, agentId: 'codex-dev',
    goal: { objective: '带附件修绿测试', status: 'active', tokenBudget: 66000, startedAt: '2026-12-07T08:00:00Z', updatedAt: '2026-12-07T08:00:00Z', source: 'user', capabilities: { supported: true, canEdit: true, canPauseResume: true, supportsTokenBudget: true } },
  }));
  const deliveredAtt = attachments.deliver(codexWi.id, [savedAtt]);
  saveCodexPrompt(cDir, '带附件修绿测试', '带附件修绿测试', deliveredAtt, [], 'admin', undefined, {
    kind: 'set', objective: '带附件修绿测试', tokenBudget: 66000, withInitialPrompt: true,
  });
  const cInbox = new AttemptInbox(cDir);
  cInbox.markTakenOver('admin');
  const cDriver = new CodexDriver(cInbox, cDir);
  const tsSeq = cInbox.send(seq => JSON.stringify({ id: seq, method: 'thread/start', params: {} }), { actor: 'core', kind: 'protocol', method: 'thread/start' });
  cDriver.line(JSON.stringify({ id: tsSeq, result: { thread: { id: 'thr-live-goal' } } }));
  const failedPromptEntry = cInbox.entries().find(e => e.method === 'turn/start');
  assert.ok(failedPromptEntry, 'CodexDriver should have queued initial turn/start');
  cDriver.line(JSON.stringify({ id: failedPromptEntry.seq, error: { message: '429 Too Many Requests' } }));
  const cLogDir = join(dataDir, 'logs', codexStage.id);
  mkdirSync(cLogDir, { recursive: true });
  writeFileSync(join(cLogDir, 'attempt-1.log'), [
    JSON.stringify({ id: tsSeq, result: { thread: { id: 'thr-live-goal' } } }),
    JSON.stringify({ id: failedPromptEntry.seq, error: { message: '429 Too Many Requests' } }),
  ].join('\n') + '\n');

  const liveRetry = await callApi(`/api/v1/stages/${codexStage.id}/retry-input`, {
    attempt: 1, seq: failedPromptEntry.seq, kind: 'inbox', mode: 'retry',
  });
  assert.equal(liveRetry.status, 202);
  assert.equal(liveRetry.body.delivery, 'live');
  const entriesAfterLive = new AttemptInbox(cDir).entries();
  const retryTurnStart = entriesAfterLive.find(e => e.method === 'turn/start' && e.seq > failedPromptEntry.seq);
  const retryGoalSet = entriesAfterLive.find(e => e.method === 'thread/goal/set' && e.seq > failedPromptEntry.seq);
  assert.ok(retryTurnStart, 'Codex live retry with attachment must send turn/start');
  assert.equal(retryTurnStart.attachments?.length, 1, 'Codex live retry turn/start must preserve attachment');
  assert.ok(retryGoalSet, 'Codex live retry with attachment must ALSO send thread/goal/set');
  const goalRpc = JSON.parse(retryGoalSet.line);
  assert.equal(goalRpc.params.objective, '带附件修绿测试');
  assert.equal(goalRpc.params.tokenBudget, 66000);

  // 2) Codex RESUME retry WITH attachment: pending-wakeup.json must carry BOTH attachment AND goalAction(withInitialPrompt: true, tokenBudget: 66000)!
  const codexResWi = store.createWorkItem({
    projectId: 'p1', title: 'Codex Resume Goal', goal: '带附件续接目标', template: 'session',
    requestedAgents: { develop: 'codex-dev' },
    attachments: [savedAtt],
    goalMode: { enabled: true, objective: '带附件续接目标', tokenBudget: 77000 },
  });
  const codexResStage = store.listStageTasks(codexResWi.id)[0];
  db.prepare('UPDATE stage_tasks SET status = ?, attempts = 1, attention_reason = ? WHERE id = ?').run('needs_attention', '429 Too Many Requests', codexResStage.id);
  const crDir = join(dataDir, 'control', `${codexResStage.id}-a1`);
  mkdirSync(join(crDir, 'receipts'), { recursive: true });
  // Create fake codex rollout file so resumeState is available
  const codexRolloutDir = join(root, '.codex', 'sessions', '2026', '12', '07');
  mkdirSync(codexRolloutDir, { recursive: true });
  writeFileSync(join(codexRolloutDir, 'rollout-2026-12-07T08-00-00-thr-res-goal.jsonl'), '{}\n');
  writeFileSync(join(crDir, 'local.json'), JSON.stringify({
    engine: 'codex', relayPid: 999998, cliPid: 999999, sessionId: 'thr-res-goal', workspaceMode: 'local', isGitRepo: false,
    projectWorkspaceDir: projDir, worktree: projDir, startedAt: '2026-12-07T08:00:00Z', controlDir: crDir, agentId: 'codex-dev',
  }));
  writeFileSync(join(crDir, 'receipts', 'state.json'), JSON.stringify({ pid: 999999, exitedAt: '2026-12-07T08:00:05Z', exitCode: 1, error: '429 Too Many Requests' }));
  const deliveredAtt2 = attachments.deliver(codexResWi.id, [savedAtt]);
  saveCodexPrompt(crDir, '带附件续接目标', '带附件续接目标', deliveredAtt2, [], 'admin', undefined, {
    kind: 'set', objective: '带附件续接目标', tokenBudget: 77000, withInitialPrompt: true,
  });
  const resRetry = await callApi(`/api/v1/stages/${codexResStage.id}/retry-input`, {
    attempt: 1, seq: 0, kind: 'wakeup', inputId: 'codex-prompt:a1', mode: 'retry',
  });
  assert.equal(resRetry.status, 202, `expected 202, got ${resRetry.status}: ${JSON.stringify(resRetry.body)}`);
  assert.equal(resRetry.body.delivery, 'resume');
  const wakeFile = JSON.parse(readFileSync(join(crDir, 'pending-wakeup.json'), 'utf8'));
  assert.equal(wakeFile.attachments?.length, 1, 'Codex resume wakeup must preserve attachments');
  assert.deepEqual(wakeFile.goalAction, { kind: 'set', objective: '带附件续接目标', tokenBudget: 77000, withInitialPrompt: true });

  // 3) Claude Code LIVE retry of Goal Mode: wire message sent to Claude inbox MUST start with `/goal ...` (not plain display text)!
  const claudeWi = store.createWorkItem({
    projectId: 'p1', title: 'Claude Live Goal', goal: '跑通所有单测', template: 'session',
    requestedAgents: { develop: 'claude-dev' },
    goalMode: { enabled: true, objective: '跑通所有单测' },
  });
  const claudeStage = store.listStageTasks(claudeWi.id)[0];
  db.prepare('UPDATE stage_tasks SET status = ?, attempts = 1 WHERE id = ?').run('claimed', claudeStage.id);
  const clDir = join(dataDir, 'control', `${claudeStage.id}-a1`);
  mkdirSync(join(clDir, 'receipts'), { recursive: true });
  writeFileSync(join(clDir, 'local.json'), JSON.stringify({
    engine: 'claude-code', sessionId: 'sess-cl-goal', workspaceMode: 'local', isGitRepo: false,
    projectWorkspaceDir: projDir, worktree: projDir, startedAt: '2026-12-07T08:00:00Z', controlDir: clDir, agentId: 'claude-dev',
    goal: { objective: '跑通所有单测', status: 'active', startedAt: '2026-12-07T08:00:00Z', updatedAt: '2026-12-07T08:00:00Z', source: 'user', capabilities: { supported: true, canEdit: false, canPauseResume: false, supportsTokenBudget: false } },
  }));
  const clInbox = new AttemptInbox(clDir);
  const clSeq1 = clInbox.send(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '/goal 跑通所有单测' }] } }), { kind: 'prompt', actor: 'admin', text: '跑通所有单测' });
  writeFileSync(join(clDir, 'receipts', 'ack.json'), JSON.stringify({ seq: clSeq1 }));
  const clLogDir = join(dataDir, 'logs', claudeStage.id);
  mkdirSync(clLogDir, { recursive: true });
  writeFileSync(join(clLogDir, 'attempt-1.log'), [
    JSON.stringify({ type: 'user', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: '/goal 跑通所有单测' }] } }),
    JSON.stringify({ type: 'result', is_error: true, result: '429 Too Many Requests', duration_ms: 40 }),
  ].join('\n') + '\n');

  const clRetry = await callApi(`/api/v1/stages/${claudeStage.id}/retry-input`, {
    attempt: 1, seq: clSeq1, kind: 'inbox', mode: 'retry',
  });
  assert.equal(clRetry.status, 202);
  assert.equal(clRetry.body.delivery, 'live');
  const clEntry2 = new AttemptInbox(clDir).entries().find(e => e.seq > clSeq1);
  assert.ok(clEntry2, 'Claude live retry must write new inbox line');
  const clWire = JSON.parse(clEntry2.line);
  const clWireText = typeof clWire.message.content === 'string' ? clWire.message.content : clWire.message.content[0]?.text;
  assert.match(clWireText, /^\/goal 跑通所有单测/, 'Claude live Goal retry MUST send wire /goal command, not plain display text');
});

test('P1 #1 (Round 3): Claude <synthetic> assistant error text with secret is redacted in round.steps even when result text differs', () => {
  const parser = createClaudeReplayParser();
  const entries = [{ seq: 1, at: '2026-12-07T08:00:00Z', kind: 'prompt', text: '测试脱敏' }];
  parser.feedLines([
    JSON.stringify({
      type: 'assistant',
      message: {
        id: 'msg-syn-1',
        model: '<synthetic>',
        content: [{ type: 'text', text: 'Auth error payload: {"token":"synthetic_secret_98765"} Authorization: Digest username="u", response="syn_digest_54321"' }],
      },
    }),
    JSON.stringify({ type: 'result', is_error: true, result: 'HTTP 401 Unauthorized', duration_ms: 25 }),
  ], entries, 1);
  assert.equal(parser.stableRounds.length, 1);
  const round = parser.stableRounds[0];
  const stepTexts = round.steps.map(s => s.text ?? '').join('\n');
  assert.ok(!stepTexts.includes('synthetic_secret_98765'), `round.steps leaked synthetic JSON token: ${stepTexts}`);
  assert.ok(!stepTexts.includes('syn_digest_54321'), `round.steps leaked synthetic Digest response: ${stepTexts}`);
  assert.ok(!(round.conclusion ?? '').includes('synthetic_secret_98765'));
  assert.equal(parser.stableSnapshotKeys[0], undefined, 'synthetic error still must not steal claude:1');
});

test('P1 #2 (Round 3): agy resume Goal wakeup with collaboration enabled preserves leading /goal and does not prematurely set collabHintInjected', async t => {
  const root = makeTmpDir('agent-os-agy-goal-collab-');
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'wt');
  const projDir = join(root, 'proj');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(projDir, { recursive: true });
  // Tiny stub agy script that immediately exits after start so run() writes local.json & agy.json deterministically
  const stubAgy = join(root, 'stub-agy.mjs');
  writeFileSync(stubAgy, 'process.exit(1);\n');
  const executor = new LocalStageExecutor({
    dataDir,
    worktreeDir,
    agyCommand: [process.execPath, stubAgy],
    env: { HOME: root },
  });
  executor.setDelegationHooks({
    attachParentSession: (_wiId, stageId) => ({
      collabDir: join(dataDir, 'collab'),
      nonce: 'nonce-1',
      stageId,
      hintText: '【协作编排能力已开启】不要破坏行首 /goal',
      policySignature: 'sig-1',
    }),
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const stageId = 'st-agy-goal-collab';
  const a1Dir = join(dataDir, 'control', `${stageId}-a1`);
  mkdirSync(join(a1Dir, 'receipts'), { recursive: true });
  writeFileSync(join(a1Dir, 'local.json'), JSON.stringify({
    engine: 'agy',
    relayPid: 999998,
    cliPid: 999999,
    sessionId: 'agy-sess-collab-1',
    workspaceMode: 'local',
    isGitRepo: false,
    projectWorkspaceDir: projDir,
    worktree: projDir,
    startedAt: '2026-12-07T08:00:00Z',
    controlDir: a1Dir,
    agentId: 'agy-dev',
    collaborationEnabled: true,
    collabHintInjected: false,
  }));
  writeFileSync(join(a1Dir, 'receipts', 'state.json'), JSON.stringify({ pid: 999999, exitedAt: '2026-12-07T08:00:05Z', exitCode: 1 }));
  // Queue a Goal Mode wakeup via queueWakeupInput with goalAction
  const stageA1 = makeStage({ id: stageId, attempts: 1, status: 'needs_attention' });
  executor.queueWakeupInput(stageA1, '把单测修绿', 'admin', [], [], 'cm-agy-goal-1', { kind: 'set', objective: '把单测修绿' });

  const stageA2 = makeStage({ id: stageId, attempts: 2, status: 'claimed', resumedFrom: 1 });
  const workItem = {
    id: 'wi-1',
    projectId: 'p1',
    title: 'agy 协作+目标续接',
    goal: '把单测修绿',
    template: 'session',
    status: 'running',
    createdAt: '2026-12-07T08:00:00Z',
    updatedAt: '2026-12-07T08:01:00Z',
    collaboration: { enabled: true },
  };
  const ac = new AbortController();
  await executor.run({
    project: { id: 'p1', name: 'Demo', workspaceDir: projDir, maxConcurrency: 2 },
    workItem,
    stage: stageA2,
    agent: { id: 'agy-dev', name: 'agy', engine: 'agy', role: 'agy', capabilities: ['develop'], model: 'default' },
    approvals: [],
    signal: ac.signal,
  });

  const a2Dir = join(dataDir, 'control', `${stageId}-a2`);
  const agyJson = JSON.parse(readFileSync(join(a2Dir, 'agy.json'), 'utf8'));
  const localJson = JSON.parse(readFileSync(join(a2Dir, 'local.json'), 'utf8'));
  assert.equal(parseAgyGoalPrompt(agyJson.wakeupPromptText), '把单测修绿', `wakeupPromptText must start with /goal without collab prefix, got: ${agyJson.wakeupPromptText}`);
  assert.equal(Boolean(localJson.collabHintInjected), false, 'collabHintInjected must NOT be marked true when Goal wakeup skipped prefix injection');
});
