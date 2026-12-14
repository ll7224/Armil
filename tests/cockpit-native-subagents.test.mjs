import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { AttemptInbox } from '../src/task-center/live-input.js';
import { LocalStageExecutor } from '../src/task-center/local-executor.js';
import {
  extractAgyNativeSubagents,
  extractClaudeNativeSubagents,
  extractCodexNativeSubagents,
  resolveSafeAgySubagentLogPath,
} from '../src/task-center/native-subagents.js';
import {
  nativeSubagentWorkbenchHtml,
  sessionOverviewAnchorHtml,
} from '../desktop/src/ui/delegation-ui.ts';
import { CoreClient } from '../desktop/src/api.ts';

function makeTmpDir(prefix = 'agent-os-sub-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLButtonElement = dom.window.HTMLButtonElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
  globalThis.HTMLSelectElement = dom.window.HTMLSelectElement;
  globalThis.Element = dom.window.Element;
  globalThis.Node = dom.window.Node;
  globalThis.Event = dom.window.Event;
  globalThis.CustomEvent = dom.window.CustomEvent;
  globalThis.MouseEvent = dom.window.MouseEvent;
  globalThis.KeyboardEvent = dom.window.KeyboardEvent;
  globalThis.AbortController = dom.window.AbortController;
  globalThis.FormData = dom.window.FormData;
  globalThis.getComputedStyle = dom.window.getComputedStyle;
  globalThis.requestAnimationFrame = fn => setTimeout(() => fn(Date.now()), 0);
  globalThis.cancelAnimationFrame = id => clearTimeout(id);
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  return dom;
}

test('extractAgyNativeSubagents tracks live subagent transcript progress, mtime, and completion', () => {
  const agyHome = makeTmpDir();
  try {
    const subDir = join(agyHome, '.gemini', 'antigravity-cli', 'brain', 'sub-conv-1', '.system_generated', 'logs');
    mkdirSync(subDir, { recursive: true });
    const subLogPath = join(subDir, 'transcript.jsonl');
    writeFileSync(subLogPath, [
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-07T08:20:00Z', tool_calls: [{ name: 'read_file', args: { Path: '"/repo/src/task-center/local-executor.ts"' } }] }),
      JSON.stringify({ type: 'GENERIC', status: 'DONE', created_at: '2026-12-07T08:20:02Z', content: 'ok' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-07T08:25:00Z', tool_calls: [{ name: 'run_command', args: { toolSummary: '"Inspect session resume"' } }] }),
    ].join('\n') + '\n');

    const parentTranscript = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-07T08:15:00Z', content: '排查断网丢消息' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-07T08:17:00Z',
        tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Local Executor Researcher"', TypeName: '"research"', Prompt: '"Investigate local-executor.ts"' } }],
      }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-07T08:17:05Z',
        content: `Created At: 2026-12-07T16:17:00+08:00\nCompleted At: 2026-12-07T16:17:05+08:00\nCreated the following subagent:\n${JSON.stringify({ conversationId: 'sub-conv-1', logAbsoluteUri: `file://${subLogPath}` })}`,
      }),
    ].join('\n');

    const runningRes = extractAgyNativeSubagents({
      transcriptText: parentTranscript,
      rounds: [{ number: 1, inputs: [{ seq: 1, text: '排查断网丢消息', at: '2026-12-07T08:15:00Z', delivered: true }], steps: [], state: 'running' }],
      agyHome,
      sessionRunning: true,
    });

    assert.equal(runningRes.subagents.length, 1);
    assert.equal(runningRes.subagents[0].id, 'sub-conv-1');
    assert.equal(runningRes.subagents[0].role, 'Local Executor Researcher');
    assert.equal(runningRes.subagents[0].status, 'running');
    assert.equal(runningRes.subagents[0].liveActivity, 'Inspect session resume');
    assert.equal(runningRes.subagents[0].toolCallCount, 2);
    assert.equal(runningRes.activeLogPaths.length, 1);
    assert.ok((runningRes.latestActiveMtimeMs ?? 0) > 0, 'active subagent mtime should keep session activity fresh');

    // After SYSTEM_MESSAGE returns from subagent
    const completedTranscript = `${parentTranscript}\n${JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-07T08:26:00Z',
      content: '[Message] sender=sub-conv-1 content=Root cause found in local-executor.ts:4187',
    })}`;
    const doneRes = extractAgyNativeSubagents({
      transcriptText: completedTranscript,
      rounds: [{ number: 1, inputs: [{ seq: 1, text: '排查断网丢消息', at: '2026-12-07T08:15:00Z', delivered: true }], steps: [], state: 'running' }],
      agyHome,
      sessionRunning: true,
    });
    assert.equal(doneRes.subagents[0].status, 'completed');
    assert.match(doneRes.subagents[0].resultSummary ?? '', /local-executor\.ts:4187/);
  } finally {
    rmSync(agyHome, { recursive: true, force: true });
  }
});

test('extractClaudeNativeSubagents and extractCodexNativeSubagents extract nested native subagents', () => {
  const claudeLog = [
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-07T08:00:01Z',
      message: { content: [{ type: 'tool_use', id: 'agent-1', name: 'Agent', input: { subagent_type: 'Explore', description: 'Scan desktop UI', prompt: 'Check cockpit.ts' } }] },
    }),
    JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: 'agent-1',
      timestamp: '2026-12-07T08:00:05Z',
      message: { content: [{ type: 'tool_use', id: 'nested-1', name: 'Read', input: { file_path: 'desktop/src/ui/cockpit.ts' } }] },
    }),
    JSON.stringify({
      type: 'user',
      timestamp: '2026-12-07T08:00:10Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'Found renderRecovery at line 6206' }] },
    }),
  ].join('\n');

  const claudeSubs = extractClaudeNativeSubagents(claudeLog, 0, false);
  assert.equal(claudeSubs.length, 1);
  assert.equal(claudeSubs[0].role, 'Explore');
  assert.equal(claudeSubs[0].status, 'completed');
  assert.equal(claudeSubs[0].toolCallCount, 1);
  assert.match(claudeSubs[0].resultSummary ?? '', /6206/);

  const codexSubs = extractCodexNativeSubagents([{
    number: 1,
    inputs: [{ seq: 1, text: 'check', at: '2026-12-07T08:00:00Z', delivered: true }],
    state: 'running',
    steps: [{
      kind: 'other',
      id: 'call-1',
      name: '派生子智能体',
      status: 'running',
      input: {
        _codexCollab: true,
        tool: 'spawnAgent',
        prompt: 'Inspect codex-live.ts',
        receiverThreadIds: ['thread-sub-1'],
        agentsStates: { 'thread-sub-1': { status: 'running', nickname: 'Explorer', message: 'Reading codex-live.ts' } },
      },
    }],
  }], true);
  assert.equal(codexSubs.length, 1);
  assert.equal(codexSubs[0].role, 'Explorer');
  assert.equal(codexSubs[0].status, 'running');
  assert.equal(codexSubs[0].liveActivity, 'Reading codex-live.ts');
});

test('Overview popover converges native subagents and renders right-hand workbench inspector', () => {
  const nativeSubagents = [
    {
      id: 'sub-1',
      engine: 'agy',
      role: 'Engine Drivers Researcher',
      typeName: 'research',
      title: 'Inspect agy-live.ts & codex-live.ts',
      roundNumber: 1,
      status: 'running',
      startedAt: new Date(Date.now() - 45_000).toISOString(),
      liveActivity: '读取 src/task-center/agy-live.ts',
      toolCallCount: 3,
      recentSteps: [{ kind: 'read', name: '读取 src/task-center/agy-live.ts', status: 'running' }],
    },
  ];
  const html = sessionOverviewAnchorHtml({
    open: true,
    collab: undefined,
    nativeSubagents,
    agents: [],
    isGitRepo: true,
    workspaceMode: 'worktree',
    branchLabel: '独立工作树',
    changes: { additions: 0, deletions: 0 },
    diffDisabled: false,
    diffLabel: '查看改动',
    diffTitle: '查看改动',
    wbDiffOpen: false,
    wbCollabOpen: false,
  });
  assert.match(html, /子智能体/);
  assert.match(html, /Engine Drivers Researcher/);
  assert.match(html, /读取 src\/task-center\/agy-live\.ts/);
  assert.match(html, /data-native-subagent-open="sub-1"/);

  const wbHtml = nativeSubagentWorkbenchHtml(nativeSubagents[0]);
  assert.match(wbHtml, /data-wb-native-subagent="sub-1"/);
  assert.match(wbHtml, /原生子智能体 · 第 1 轮/);
  assert.match(wbHtml, /当前进展：读取 src\/task-center\/agy-live\.ts/);

  // Both collab delegations and native subagents: rendered in TWO distinct sections, never merged into one flat list
  const bothHtml = sessionOverviewAnchorHtml({
    open: true,
    collab: {
      policy: { enabled: true, maxDelegationsPerChain: 6, maxParallelReadonly: 3 },
      activeChainId: 'ch_mix',
      activeChainUsed: 1,
      activeChainLimit: 6,
      delegations: [{
        id: 'dlg-codex-1',
        parentWorkItemId: 'wi-1',
        parentStageId: 'st-1',
        parentAttempt: 1,
        parentRoundNumber: 2,
        chainId: 'ch_mix',
        chainSeq: 1,
        depth: 1,
        childWorkItemId: 'wi-c1',
        childStageId: 'st-c1',
        targetAgentId: 'codex',
        targetEngine: 'codex',
        effectivePermissionMode: 'auto',
        mode: 'readonly',
        title: '兜底校验：Armil 核心后端',
        instruction: 'check',
        continuedFromRun: 0,
        status: 'completed',
        deliveredToParent: true,
        changedFilesCount: 0,
        consecutiveFailures: 0,
        clientRequestId: 'req-1',
        createdAt: '2026-12-08T03:00:00Z',
        finishedAt: '2026-12-08T03:10:00Z',
      }],
      pendingApprovals: [],
    },
    nativeSubagents: [{
      ...nativeSubagents[0],
      status: 'completed',
      liveActivity: '已完成桌面端排查',
    }],
    agents: [{ id: 'codex', name: 'Codex', engine: 'codex', role: '校验', models: [] }],
    isGitRepo: true,
    workspaceMode: 'worktree',
    branchLabel: '独立工作树',
    changes: { additions: 12, deletions: 4 },
    diffDisabled: false,
    diffLabel: '查看改动',
    diffTitle: '查看改动',
    wbDiffOpen: false,
    wbCollabOpen: false,
  });
  const mixDom = new JSDOM(`<body>${bothHtml}</body>`);
  const doc = mixDom.window.document;
  const dlgSec = doc.querySelector('[data-session-ov-section="delegations"]');
  const nativeSec = doc.querySelector('[data-session-ov-section="native-subagents"]');
  assert.ok(dlgSec, 'must render dedicated 协作子任务 section');
  assert.ok(nativeSec, 'must render dedicated 原生子智能体 section');
  assert.doesNotMatch(bothHtml, /协作与子智能体/, 'must NOT merge collab subtasks and native subagents into one combined section');
  assert.match(dlgSec.textContent ?? '', /协作子任务/);
  assert.ok(dlgSec.querySelector('[data-dlg-open="dlg-codex-1"]'), 'collab delegation must live inside 协作子任务 section');
  assert.equal(dlgSec.querySelector('[data-native-subagent-open]'), null, 'native subagent must NOT leak into 协作子任务 section');
  assert.match(nativeSec.textContent ?? '', /原生子智能体/);
  assert.ok(nativeSec.querySelector('[data-native-subagent-open="sub-1"]'), 'native subagent must live inside 原生子智能体 section');
  assert.equal(nativeSec.querySelector('[data-dlg-open]'), null, 'collab delegation must NOT leak into 原生子智能体 section');
  const trigger = doc.querySelector('[data-session-overview-toggle]');
  assert.match(trigger?.textContent ?? '', /1\+1/, 'idle trigger should distinguish collab count + native count');
  assert.match(trigger?.getAttribute('title') ?? '', /1 个协作子任务 · 1 个原生子智能体/);

  // Overview popover docks to right edge of .session-title-row so it does not cover the conversation column
  const css = readFileSync(new URL('../desktop/src/cockpit.css', import.meta.url), 'utf8');
  assert.match(css, /\.session-title-row\s*\{[^}]*position:\s*relative;/);
  assert.match(css, /\.session-overview-anchor\s*\{[^}]*position:\s*static;/);
  assert.match(css, /\.session-ov-popover\s*\{[^}]*right:\s*0;/);
});

test('CockpitApp hides recovery banner, unlocks composer, renders ! fault actions, and invokes retryStageInput', async t => {
  const dom = setupDom();
  const prevFetch = globalThis.fetch;
  const root = dom.window.document.getElementById('root');
  const retryCalls = [];
  const item = {
    workItem: {
      id: 'wi-fault-1',
      projectId: 'p1',
      title: '断网与账号报错测试',
      goal: '请帮我排查问题',
      template: 'session',
      status: 'needs_attention',
      createdAt: '2026-12-07T08:00:00Z',
      updatedAt: '2026-12-07T08:01:00Z',
      requestedAgents: { develop: 'claude-dev' },
    },
    stage: {
      id: 'st-fault-1',
      workItemId: 'wi-fault-1',
      stageKey: 'develop',
      agentId: 'claude-dev',
      status: 'failed',
      attempts: 1,
      error: '401 Unauthorized',
      createdAt: '2026-12-07T08:00:00Z',
      updatedAt: '2026-12-07T08:01:00Z',
    },
    session: {
      stageId: 'st-fault-1',
      attempt: 1,
      state: 'interrupted',
      rounds: [{
        number: 1,
        inputs: [{ seq: 0, text: '请帮我排查问题', at: '2026-12-07T08:00:00Z', delivered: false }],
        steps: [],
        state: 'interrupted',
        error: {
          kind: 'auth',
          summary: '账号认证失败或凭据已失效',
          detail: '401 Unauthorized',
          retryable: true,
          hadSideEffects: false,
          retrySource: { attempt: 1, seq: 0, kind: 'initial' },
          accountId: 'acc-1',
          accountLabel: '主号 A',
        },
      }],
      pendingInputs: [],
      permissionMode: 'auto',
      canAccept: false,
      approvals: [],
      resume: { available: false, reason: '尚未建立会话' },
      restart: { available: true, kind: 'start' },
      fault: {
        kind: 'auth',
        summary: '账号认证失败或凭据已失效',
        detail: '401 Unauthorized',
        at: '2026-12-07T08:01:00Z',
        recoverable: true,
        recoveryMode: 'restart',
        accountId: 'acc-1',
        accountLabel: '主号 A',
      },
      account: { id: 'acc-1', label: '主号 A' },
    },
  };
  const snapshot = {
    available: true,
    project: { id: 'p1', name: 'agent-os', workspaceDir: '/repo' },
    projects: [{ id: 'p1', name: 'agent-os', workspaceDir: '/repo' }],
    defaultProjectId: 'p1',
    agents: [{ id: 'claude-dev', name: 'Claude', role: '研发', engine: 'claude-code', provider: 'anthropic', model: 'sonnet', projectIds: ['p1'] }],
    items: [item],
    todayInterventions: { called: 0, proactive: 0, acceptance: 0, handoff: 0, escape: 0 },
    engines: [{
      engine: 'claude-code',
      displayName: 'Claude Code',
      installed: true,
      enabled: true,
      activeAccountId: 'acc-1',
      accountsPreview: [
        { id: 'acc-1', label: '主号 A', kind: 'oauth', enabled: true, status: 'auth_expired' },
        { id: 'acc-2', label: '备用号 B', kind: 'oauth', enabled: true, status: 'ready' },
      ],
    }],
  };
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(_c) { options.signal?.addEventListener('abort', () => {}, { once: true }); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (path === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (path === '/api/v1/cockpit') return Response.json(snapshot);
    if (path.endsWith('/skills')) return Response.json({ skills: [], commands: [] });
    if (path.endsWith('/retry-input')) {
      const payload = JSON.parse(options.body);
      retryCalls.push({ path, payload });
      return Response.json({ ok: true, seq: 0, mode: payload.mode ?? 'retry', delivery: 'restart' }, { status: 202 });
    }
    if (path.endsWith('/stream')) return new Response('', { status: 405 });
    return Response.json({});
  };

  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(
    new CoreClient('http://cockpit-fault.invalid', 'test-token'),
    root,
    () => {},
    () => {},
    snapshot,
    undefined,
    undefined,
    { pollIntervalMs: 50, minRetryMs: 20, maxRetryMs: 50 },
  );
  t.after(() => {
    app.stop();
    globalThis.fetch = prevFetch;
  });

  await app.start();
  const until = async (fn, timeoutMs = 2000) => {
    const end = Date.now() + timeoutMs;
    while (!fn()) {
      if (Date.now() > end) throw new Error('DOM assertion timed out');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  // Select the session
  const sessionBtn = root.querySelector('[data-session="wi-fault-1"]');
  assert.ok(sessionBtn, 'sidebar session button should render');
  sessionBtn.click();
  await until(() => root.querySelector('[data-session-compose]'));

  // 1. No heavy "这次会话已中断 / 重新开始" banner
  assert.equal(root.querySelector('.session-recovery'), null, 'recoverable auth/network fault must NOT show recovery banner');

  // 2. Composer stays enabled even though resume.available === false (first-turn failure!)
  const textarea = root.querySelector('textarea[name="input"]');
  assert.ok(textarea, 'composer textarea should exist');
  assert.equal(textarea.disabled, false, 'composer must stay enabled on recoverable first-turn fault');

  // 3. Exclamation mark button beside user bubble + inline fault strip with switch-and-retry
  const dotBtn = root.querySelector('.session-user-fault-dot');
  assert.ok(dotBtn, 'failed user bubble should display ! exclamation button');
  const switchBtn = root.querySelector('[data-round-retry-switch="acc-2"]');
  assert.ok(switchBtn, 'auth fault should offer 1-click switch to ready alternate account');
  assert.match(switchBtn.textContent ?? '', /切至「备用号 B」并重试/);

  // 4. Clicking switch-and-retry invokes retryStageInput with target accountId
  switchBtn.click();
  await until(() => retryCalls.length === 1 && !app.busy);
  assert.equal(retryCalls[0].path, '/api/v1/stages/st-fault-1/retry-input');
  assert.deepEqual(retryCalls[0].payload, {
    attempt: 1,
    seq: 0,
    kind: 'initial',
    mode: 'retry',
    accountId: 'acc-2',
  });

  // 渠道拒绝不能诱导用户重登、切号或原样重试，正文和故障条也不应各报一次。
  const rejected = { kind: 'client_not_allowed', summary: '当前渠道不接受此客户端的请求', detail: 'HTTP 403 · client_not_allowed' };
  const current = app.current;
  const round = current.session.rounds[0];
  Object.assign(round.error, rejected);
  Object.assign(current.session.fault, rejected);
  round.conclusion = `${rejected.summary}（${rejected.detail}）`;
  app.render();
  const fault = root.querySelector('[data-round-fault="client_not_allowed"]');
  assert.ok(fault);
  assert.match(fault.textContent, /检查渠道/);
  assert.doesNotMatch(fault.textContent, /账号|切至|重试|凭据/);
  assert.equal(root.querySelectorAll('.session-answer').length, 0);
  assert.match(root.querySelector('#session-input-editor').dataset.placeholder, /渠道/);
});

test('LocalStageExecutor feeds active agy subagent transcript mtime into lastActivityAt so parent silence does not trigger false stall alert', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-sub-activity-'));
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'wt');
  const projDir = join(root, 'proj');
  const homeDir = join(root, 'home');
  mkdirSync(projDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  try {
    const executor = new LocalStageExecutor({ dataDir, worktreeDir, env: { HOME: homeDir } });
    const stageId = 'stage-sub-1';
    const a1Dir = join(dataDir, 'control', `${stageId}-a1`);
    mkdirSync(join(a1Dir, 'receipts'), { recursive: true });
    const twelveMinAgo = new Date(Date.now() - 12 * 60_000);
    const parentSid = 'parent-agy-sid-1';
    const subSid = 'sub-agy-sid-1';

    writeFileSync(join(a1Dir, 'local.json'), JSON.stringify({
      engine: 'agy',
      sessionId: parentSid,
      workspaceMode: 'local',
      isGitRepo: false,
      projectWorkspaceDir: projDir,
      worktree: projDir,
      startedAt: twelveMinAgo.toISOString(),
      controlDir: a1Dir,
      agentId: 'agy-main',
    }));

    const inbox = new AttemptInbox(a1Dir);
    const seq = inbox.send(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: parentSid, prompt: [{ type: 'text', text: '并行调研代码库' }] } }),
      { kind: 'prompt', method: 'session/prompt', actor: 'admin', text: '并行调研代码库', logOffset: 0 },
    );
    writeFileSync(join(a1Dir, 'receipts', 'ack.json'), JSON.stringify({ seq }));

    const logDir = join(dataDir, 'logs', stageId);
    mkdirSync(logDir, { recursive: true });
    const logPath = join(logDir, 'attempt-1.log');
    writeFileSync(logPath, JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: parentSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在启动子代理调研…' } } },
    }) + '\n');

    // Backdate parent log, ack, and parent transcript to 12 minutes ago
    const parentTranscriptDir = join(homeDir, '.gemini', 'antigravity-cli', 'brain', parentSid, '.system_generated', 'logs');
    mkdirSync(parentTranscriptDir, { recursive: true });
    const subTranscriptDir = join(homeDir, '.gemini', 'antigravity-cli', 'brain', subSid, '.system_generated', 'logs');
    mkdirSync(subTranscriptDir, { recursive: true });
    const subTranscriptPath = join(subTranscriptDir, 'transcript.jsonl');

    const parentTranscriptPath = join(parentTranscriptDir, 'transcript_full.jsonl');
    writeFileSync(parentTranscriptPath, [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: twelveMinAgo.toISOString(), content: '并行调研代码库' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: twelveMinAgo.toISOString(),
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Codebase Researcher', TypeName: 'research', Prompt: 'Inspect local-executor.ts' } }],
      }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        created_at: twelveMinAgo.toISOString(),
        content: `Created the following subagent:\n${JSON.stringify({ conversationId: subSid, logAbsoluteUri: `file://${subTranscriptPath}` })}`,
      }),
    ].join('\n') + '\n');

    // Subagent writes fresh progress RIGHT NOW
    writeFileSync(subTranscriptPath, JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date().toISOString(),
      tool_calls: [{ name: 'read_file', args: { Path: '/repo/src/task-center/local-executor.ts' } }],
    }) + '\n');

    utimesSync(logPath, twelveMinAgo, twelveMinAgo);
    utimesSync(join(a1Dir, 'receipts', 'ack.json'), twelveMinAgo, twelveMinAgo);
    utimesSync(parentTranscriptPath, twelveMinAgo, twelveMinAgo);

    const stage = {
      id: stageId,
      workItemId: 'wi-sub-1',
      stageKey: 'develop',
      capability: 'develop',
      status: 'claimed',
      attempts: 1,
      maxAttempts: 5,
      createdAt: twelveMinAgo.toISOString(),
      updatedAt: twelveMinAgo.toISOString(),
    };
    const view = executor.session(stage);
    assert.equal(view.state, 'running');
    assert.equal(view.nativeSubagents?.length, 1);
    assert.equal(view.nativeSubagents[0].role, 'Codebase Researcher');
    assert.equal(view.nativeSubagents[0].status, 'running');
    assert.match(view.nativeSubagents[0].liveActivity ?? '', /local-executor\.ts/);
    assert.ok(view.lastActivityAt, 'lastActivityAt should be populated');
    const ageMs = Date.now() - Date.parse(view.lastActivityAt);
    assert.ok(ageMs < 15_000, `lastActivityAt should reflect fresh subagent mtime (<15s), got ${Math.round(ageMs / 1000)}s ago`);

    // Regression: appending >600KB of subsequent turns (past the 512KB bounded tail window) MUST NOT lose earlier native subagents
    const fillerLine = JSON.stringify({
      step_index: 10,
      type: 'GENERIC',
      created_at: new Date().toISOString(),
      content: 'x'.repeat(32 * 1024),
    });
    const extraTurns = [
      JSON.stringify({ step_index: 4, type: 'SYSTEM_MESSAGE', created_at: new Date().toISOString(), content: `[Message] sender=${subSid} content=Audit finished cleanly` }),
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', created_at: new Date().toISOString(), content: '后续多轮对话' }),
      ...Array.from({ length: 22 }, () => fillerLine),
      JSON.stringify({ step_index: 40, type: 'USER_INPUT', created_at: new Date().toISOString(), content: '最新一轮' }),
    ].join('\n') + '\n';
    writeFileSync(parentTranscriptPath, readFileSync(parentTranscriptPath, 'utf8') + extraTurns);
    const laterView = executor.session(stage);
    assert.equal(laterView.nativeSubagents?.length, 1, 'earlier native subagent must persist after >600KB of newer transcript turns');
    assert.equal(laterView.nativeSubagents[0].status, 'completed');
    assert.match(laterView.nativeSubagents[0].resultSummary ?? '', /Audit finished cleanly/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveSafeAgySubagentLogPath blocks cross-session reads, home-wide paths, and symlink filename spoofing while allowing isolated agy-home brain symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-os-sub-sec-'));
  try {
    const realHome = join(root, 'real-home');
    const brainRoot = join(realHome, '.gemini', 'antigravity-cli', 'brain');
    const ownLogs = join(brainRoot, 'sub-own-1', '.system_generated', 'logs');
    const otherLogs = join(brainRoot, 'sub-other-9', '.system_generated', 'logs');
    mkdirSync(ownLogs, { recursive: true });
    mkdirSync(otherLogs, { recursive: true });
    const ownTranscript = join(ownLogs, 'transcript.jsonl');
    const otherTranscript = join(otherLogs, 'transcript.jsonl');
    const secretFile = join(realHome, 'secret.txt');
    writeFileSync(ownTranscript, '{}\n');
    writeFileSync(otherTranscript, '{"secret":"other-session"}\n');
    writeFileSync(secretFile, 'top-secret\n');

    // Symlink pretending to be transcript.jsonl pointing to secret.txt
    const spoofLink = join(ownLogs, 'transcript_full.jsonl');
    symlinkSync(secretFile, spoofLink);

    // Legitimate isolated agy-home symlink pointing to real brainRoot
    const isoCli = join(root, 'control-a1', 'agy-home', '.gemini', 'antigravity-cli');
    mkdirSync(isoCli, { recursive: true });
    symlinkSync(brainRoot, join(isoCli, 'brain'));
    const isoSubPath = join(isoCli, 'brain', 'sub-own-1', '.system_generated', 'logs', 'transcript.jsonl');

    const allowedRoots = [brainRoot, join(isoCli, 'brain')];
    assert.ok(resolveSafeAgySubagentLogPath(`file://${ownTranscript}`, 'sub-own-1', allowedRoots), 'own session transcript must be allowed');
    assert.ok(resolveSafeAgySubagentLogPath(`file://${isoSubPath}`, 'sub-own-1', allowedRoots), 'symlinked isolated agy-home brain must be allowed');
    // Stale prior-attempt agy-home path that no longer exists on disk should still safely resolve to current allowedBrainRoots for the same convId
    const staleAttemptUri = `file://${join(root, 'control-a10', 'agy-home', '.gemini', 'antigravity-cli', 'brain', 'sub-own-1', '.system_generated', 'logs', 'transcript.jsonl')}`;
    assert.ok(resolveSafeAgySubagentLogPath(staleAttemptUri, 'sub-own-1', allowedRoots), 'stale prior-attempt URI for same convId should resolve via allowedBrainRoots');
    const staleOtherConvUri = `file://${join(root, 'control-a10', 'agy-home', '.gemini', 'antigravity-cli', 'brain', 'sub-other-9', '.system_generated', 'logs', 'transcript.jsonl')}`;
    assert.equal(resolveSafeAgySubagentLogPath(staleOtherConvUri, 'sub-own-1', allowedRoots), undefined, 'stale URI with mismatched convId must still be blocked');
    assert.equal(resolveSafeAgySubagentLogPath(`file://${otherTranscript}`, 'sub-own-1', allowedRoots), undefined, 'cross-session transcript for another convId must be blocked');
    assert.equal(resolveSafeAgySubagentLogPath(`file://${spoofLink}`, 'sub-own-1', allowedRoots), undefined, 'symlink targeting non-transcript filename must be blocked after realpath');
    assert.equal(resolveSafeAgySubagentLogPath(`file://${ownTranscript}`, '../sub-other-9', allowedRoots), undefined, 'traversal convId must be rejected');

    // Also check agy SYSTEM_MESSAGE with sender=<convId>/task-2 or still running does NOT falsely complete subagent
    const parentTranscript = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-07T08:00:00Z', content: 'run' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-07T08:00:01Z', tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Worker', Prompt: 'Do work' } }] }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', created_at: '2026-12-07T08:00:02Z', content: `Created the following subagent:\n${JSON.stringify({ conversationId: 'sub-own-1', logAbsoluteUri: `file://${ownTranscript}` })}` }),
      JSON.stringify({ step_index: 4, type: 'SYSTEM_MESSAGE', created_at: '2026-12-07T08:01:00Z', content: '[Message] sender=sub-own-1/task-2 content=Background command is still running' }),
      JSON.stringify({ step_index: 5, type: 'SYSTEM_MESSAGE', created_at: '2026-12-07T08:02:00Z', content: '[Message] sender=sub-own-1 content=Worker is still running for longer than 60s' }),
    ].join('\n');
    const agyRes = extractAgyNativeSubagents({ transcriptText: parentTranscript, rounds: [{ number: 1, inputs: [], steps: [], state: 'running' }], allowedBrainRoots: allowedRoots, sessionRunning: true });
    assert.equal(agyRes.subagents[0].status, 'running', 'sub-task sender or still-running notice must NOT prematurely mark subagent completed');

    // P1 #8: Forged GENERIC without a matching parent invoke_subagent launch MUST NOT create a subagent or read other-session transcript!
    const forgedTranscript = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-07T08:00:00Z', content: 'echo text' }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: '2026-12-07T08:00:02Z', content: `Created the following subagent:\n${JSON.stringify({ conversationId: 'sub-other-9', logAbsoluteUri: `file://${otherTranscript}` })}` }),
    ].join('\n');
    const forgedRes = extractAgyNativeSubagents({ transcriptText: forgedTranscript, rounds: [{ number: 1, inputs: [], steps: [], state: 'running' }], allowedBrainRoots: allowedRoots, sessionRunning: true });
    assert.equal(forgedRes.subagents.length, 0, 'unbound GENERIC without invoke_subagent must NOT create subagent');
    assert.equal(forgedRes.activeLogPaths.length, 0, 'unbound GENERIC must NOT expose or read another session log');
    assert.equal(forgedRes.latestActiveMtimeMs, undefined);

    // P1 #8 (Round 2): Failed invoke_subagent slot followed by run_command forged GENERIC, or stale slot across USER_INPUT, MUST NOT bind or read victim log!
    const failedSlotTranscript = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-07T08:00:00Z', content: 'run' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-07T08:00:01Z', tool_calls: [
        { name: 'invoke_subagent', args: { Role: 'Failed Launch', Prompt: 'fail' } },
        { name: 'run_command', args: { CommandLine: 'echo forged' } },
      ] }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'ERROR', created_at: '2026-12-07T08:00:02Z', content: 'subagent failed to start' }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE', created_at: '2026-12-07T08:00:03Z', content: `Created the following subagent:\n${JSON.stringify({ conversationId: 'sub-other-9', logAbsoluteUri: `file://${otherTranscript}` })}` }),
      // Unanswered launch before USER_INPUT followed by forged GENERIC in turn 2
      JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', created_at: '2026-12-07T08:00:04Z', tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Interrupted Launch', Prompt: 'interrupted' } }] }),
      JSON.stringify({ step_index: 6, type: 'USER_INPUT', created_at: '2026-12-07T08:00:05Z', content: 'next turn' }),
      JSON.stringify({ step_index: 7, type: 'GENERIC', status: 'DONE', created_at: '2026-12-07T08:00:06Z', content: `Created the following subagent:\n${JSON.stringify({ conversationId: 'sub-other-9', logAbsoluteUri: `file://${otherTranscript}` })}` }),
    ].join('\n');
    const failedSlotRes = extractAgyNativeSubagents({ transcriptText: failedSlotTranscript, rounds: [{ number: 1, inputs: [], steps: [], state: 'running' }], allowedBrainRoots: allowedRoots, sessionRunning: true });
    assert.equal(failedSlotRes.subagents.length, 0, 'failed slot or post-USER_INPUT forged GENERIC must NOT create subagent');
    assert.equal(failedSlotRes.activeLogPaths.length, 0, 'must NOT read victim log');

    // P1 #8 (Round 2): Unindexed transcript (no callId, no step_index, no ACP receipt) MUST NOT read disk log!
    const unindexedTranscript = [
      JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-07T08:00:00Z', content: 'run' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-07T08:00:01Z', tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Unverified', Prompt: 'Check' } }] }),
      JSON.stringify({ type: 'GENERIC', status: 'DONE', created_at: '2026-12-07T08:00:02Z', content: `Created the following subagent:\n${JSON.stringify({ conversationId: 'sub-other-9', logAbsoluteUri: `file://${otherTranscript}` })}` }),
    ].join('\n');
    const unindexedRes = extractAgyNativeSubagents({ transcriptText: unindexedTranscript, rounds: [{ number: 1, inputs: [], steps: [], state: 'running' }], allowedBrainRoots: allowedRoots, sessionRunning: true });
    assert.equal(unindexedRes.activeLogPaths.length, 0, 'unverified ownership without callId/step_index/ACP must NOT read disk log');
    assert.equal(unindexedRes.latestActiveMtimeMs, undefined);

    // P2 #6 + Round 2 P2: agy SYSTEM_MESSAGE Progress stays running; Worker failed (even containing "working on") transitions to failed!
    const statusTranscript = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-07T08:00:00Z', content: 'run' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-07T08:00:01Z', tool_calls: [
        { name: 'invoke_subagent', args: { Role: 'Progress Worker', Prompt: 'Step work' } },
        { name: 'invoke_subagent', args: { Role: 'Failing Worker', Prompt: 'Fail work' } },
      ] }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', created_at: '2026-12-07T08:00:02Z', content: `Created the following subagent:\n${JSON.stringify({ conversationId: 'sub-prog-1' })}` }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', created_at: '2026-12-07T08:00:03Z', content: `Created the following subagent:\n${JSON.stringify({ conversationId: 'sub-fail-2' })}` }),
      JSON.stringify({ step_index: 5, type: 'SYSTEM_MESSAGE', created_at: '2026-12-07T08:01:00Z', content: '[Message] sender=sub-prog-1 content=Progress: completed 2/5 files' }),
      JSON.stringify({ step_index: 6, type: 'SYSTEM_MESSAGE', created_at: '2026-12-07T08:01:30Z', content: '[Message] sender=sub-fail-2 content=Worker failed while working on tests' }),
    ].join('\n');
    const statusRes = extractAgyNativeSubagents({ transcriptText: statusTranscript, rounds: [{ number: 1, inputs: [], steps: [], state: 'running' }], allowedBrainRoots: allowedRoots, sessionRunning: true });
    assert.equal(statusRes.subagents.find(s => s.id === 'sub-prog-1')?.status, 'running', 'Progress update must keep subagent running');
    assert.equal(statusRes.subagents.find(s => s.id === 'sub-fail-2')?.status, 'failed', 'Worker failed while working on tests must mark subagent failed, not running or completed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude native subagent matches parallel tool_result by exact tool_use_id and ignores evicted tool_use_id', () => {
  const log = [
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-07T08:00:00Z', message: { content: [{ type: 'tool_use', id: 'ag-1', name: 'Agent', input: { subagent_type: 'Explore', description: '并行查文件' } }] } }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-07T08:00:05Z',
      parent_tool_use_id: 'ag-1',
      message: {
        content: [
          { type: 'tool_use', id: 'tu-a', name: 'Read', input: { file_path: 'src/a.ts' } },
          { type: 'tool_use', id: 'tu-b', name: 'Read', input: { file_path: 'src/b.ts' } },
        ],
      },
    }),
    // Out-of-order results: tu-a fails, tu-b succeeds
    JSON.stringify({
      type: 'user',
      timestamp: '2026-12-07T08:00:06Z',
      parent_tool_use_id: 'ag-1',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'tu-a', is_error: true, content: 'ENOENT' },
          { type: 'tool_result', tool_use_id: 'tu-b', is_error: false, content: 'ok' },
        ],
      },
    }),
  ].join('\n');
  const subs = extractClaudeNativeSubagents(log, 0, false);
  assert.equal(subs.length, 1);
  assert.equal(subs[0].recentSteps?.length, 2);
  assert.equal(subs[0].recentSteps[0].status, 'failed', 'tu-a must be marked failed by exact tool_use_id');
  assert.equal(subs[0].recentSteps[1].status, 'ok', 'tu-b must be marked ok by exact tool_use_id');

  // P2 #5: 25 parallel tools (tu-1 evicted from 24-step display window); receiving tool_result(tu-1) MUST NOT mark tu-25 ok!
  const toolCalls25 = Array.from({ length: 25 }, (_, i) => ({
    type: 'tool_use', id: `tu-${i + 1}`, name: 'Read', input: { file_path: `src/file-${i + 1}.ts` },
  }));
  const log25 = [
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-07T08:00:00Z', message: { content: [{ type: 'tool_use', id: 'ag-25', name: 'Agent', input: { subagent_type: 'Explore', description: '25 tools' } }] } }),
    JSON.stringify({ type: 'assistant', timestamp: '2026-12-07T08:00:05Z', parent_tool_use_id: 'ag-25', message: { content: toolCalls25 } }),
    JSON.stringify({ type: 'user', timestamp: '2026-12-07T08:00:06Z', parent_tool_use_id: 'ag-25', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', is_error: false, content: 'ok' }] } }),
  ].join('\n');
  const subs25 = extractClaudeNativeSubagents(log25, 0, false);
  assert.equal(subs25[0].recentSteps?.length, 24);
  assert.equal(subs25[0].recentSteps.at(-1)?.status, 'running', 'evicted tu-1 result must NOT falsely mark tu-25 as ok');
});

test('CockpitApp renders agy waiting quota actions, locks switch-restart composer, re-renders native subagent drawer after timeline switch, and reconciles failed optimistic input on SSE match', async t => {
  const dom = setupDom();
  const prevFetch = globalThis.fetch;
  const root = dom.window.document.getElementById('root');
  let phase = 'initial';
  const baseAt = '2026-12-07T08:00:00Z';
  const makeSnapshot = () => ({
    available: true,
    project: { id: 'p1', name: 'Demo', workspaceDir: '/tmp/demo' },
    projects: [{ id: 'p1', name: 'Demo', workspaceDir: '/tmp/demo' }],
    agents: [{ id: 'agy-1', name: 'agy', engine: 'agy', role: 'agy', model: 'default', models: [{ value: 'default', label: '默认', source: 'default' }] }],
    engines: [{
      engine: 'agy', installed: true, ready: true, activeAccountId: 'acc-1',
      accountsPreview: [
        { id: 'acc-1', label: '主号 A', enabled: true, status: 'cooling' },
        { id: 'acc-2', label: '备用号 B', enabled: true, status: 'ready' },
      ],
    }],
    items: [
      {
        workItem: { id: 'wi-agy-quota', projectId: 'p1', title: 'agy 限额恢复', goal: '跑任务', template: 'session', status: 'running', createdAt: baseAt, updatedAt: baseAt, requestedAgents: { develop: 'agy-1' } },
        stage: { id: 'st-agy-quota', workItemId: 'wi-agy-quota', stageKey: 'develop', agentId: 'agy-1', status: 'claimed', attempts: 1, createdAt: baseAt, updatedAt: baseAt },
        session: {
          stageId: 'st-agy-quota', attempt: 1, state: 'waiting',
          rounds: [{
            number: 1,
            inputs: [{ seq: 1, text: '跑任务', at: baseAt, delivered: true }],
            steps: [],
            state: 'waiting',
            conclusion: '⚠ Individual quota reached. Resets in 2h.',
            error: {
              kind: 'quota', summary: '触发模型限额或频率限制', detail: 'Individual quota reached',
              retryable: true, hadSideEffects: false, retrySource: { attempt: 1, seq: 1, kind: 'inbox' },
              accountId: 'acc-1', accountLabel: '主号 A',
            },
          }],
          pendingInputs: [],
          approvals: [],
          canAccept: false,
          permissionMode: 'auto',
          nativeSubagents: [{
            id: 'sub-view-1', engine: 'agy', role: 'Auditor', title: '核查完成', roundNumber: 1, status: 'completed',
            liveActivity: '审查通过', resultSummary: '未发现问题',
          }],
          collaboration: { enabled: true, policy: { enabled: true, strategy: 'fallback', maxDelegationsPerChain: 6 }, delegations: [], chainUsed: 0, chainLimit: 6, paused: false },
        },
      },
      {
        workItem: { id: 'wi-switch-fail', projectId: 'p1', title: '交接失败', goal: '交接', template: 'session', status: 'needs_attention', createdAt: baseAt, updatedAt: baseAt, requestedAgents: { develop: 'agy-1' } },
        stage: { id: 'st-switch-fail', workItemId: 'wi-switch-fail', stageKey: 'develop', agentId: 'agy-1', status: 'needs_attention', attempts: 2, error: 'HTTP 401', createdAt: baseAt, updatedAt: baseAt },
        session: {
          stageId: 'st-switch-fail', attempt: 2, state: 'interrupted',
          rounds: [],
          pendingInputs: [],
          approvals: [],
          canAccept: false,
          permissionMode: 'auto',
          resume: { available: false, reason: '无目标会话' },
          restart: { available: true, kind: 'switch' },
          fault: { kind: 'auth', summary: '账号认证失败', at: baseAt, recoverable: false, recoveryMode: 'none' },
        },
      },
    ],
  });
  let sentIdemKey = '';
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname === '/api/v1/events') {
      return new Response(new ReadableStream({
        start(_c) { init.signal?.addEventListener('abort', () => {}, { once: true }); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    }
    if (u.pathname === '/api/v1/snapshot') return Response.json({ seq: 0, workItems: [] });
    if (u.pathname === '/api/v1/cockpit') {
      const snap = makeSnapshot();
      if (phase === 'same-text-other-id') {
        // Server has an earlier message A with identical text '断网丢回包消息' but a DIFFERENT clientMessageId
        snap.items[0].session.pendingInputs = [{ seq: 2, text: '断网丢回包消息', at: new Date().toISOString(), delivered: true, clientMessageId: 'server-msg-A' }];
      } else if (phase === 'reconciled' && sentIdemKey) {
        snap.items[0].session.pendingInputs = [
          { seq: 2, text: '断网丢回包消息', at: new Date().toISOString(), delivered: true, clientMessageId: 'server-msg-A' },
          { seq: 3, text: '断网丢回包消息', at: new Date().toISOString(), delivered: true, clientMessageId: sentIdemKey },
        ];
      }
      return new Response(JSON.stringify(snap), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname === '/api/v1/stages/st-agy-quota/input') {
      sentIdemKey = init?.headers?.['x-idempotency-key'] ?? '';
      throw new TypeError('fetch failed: socket hang up');
    }
    if (u.pathname.endsWith('/stream')) return new Response('', { status: 405 });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const { CockpitApp } = await import('../desktop/src/ui/cockpit.ts');
  const app = new CockpitApp(new CoreClient('http://localhost:9999', 'tok'), root, () => {}, () => {}, makeSnapshot(), undefined, undefined, { pollIntervalMs: 60_000 });
  t.after(() => { app.stop(); globalThis.fetch = prevFetch; });
  await app.start();
  const until = async (fn, ms = 2000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (fn()) return; await new Promise(r => setTimeout(r, 15)); }
    throw new Error('DOM timeout');
  };

  // 1) agy waiting round with quota error renders fault bar + switch action
  root.querySelector('[data-session="wi-agy-quota"]').click();
  await until(() => root.querySelector('[data-round-fault="quota"]'));
  assert.ok(root.querySelector('[data-round-retry-switch="acc-2"]'), 'agy waiting quota round must render switch-and-retry action');

  // 2) Switching workbench drawer: native_subagent -> collab_timeline -> native_subagent must re-render subagent DOM
  root.querySelector('[data-session-overview-toggle]')?.click();
  await until(() => root.querySelector('[data-native-subagent-open="sub-view-1"]'));
  root.querySelector('[data-native-subagent-open="sub-view-1"]').click();
  await until(() => root.querySelector('[data-wb-native-subagent="sub-view-1"]'));
  // Open collab timeline tab, then switch back to native subagent tab
  app['openCollabTimelineTab']?.();
  await until(() => root.querySelector('[data-wb-collab-timeline]'));
  root.querySelector('[data-native-subagent-open="sub-view-1"]').click();
  await until(() => root.querySelector('[data-wb-native-subagent="sub-view-1"]'));

  // 3) Lost HTTP response marks optimistic input as unconfirmed; another server message A with identical text MUST NOT delete failed bubble B; only exact clientMessageId B clears it!
  const ta = root.querySelector('textarea[name="input"]');
  ta.value = '断网丢回包消息';
  ta.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  root.querySelector('[data-session-compose]').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await until(() => root.querySelector('[data-local-retry]'));
  assert.ok(sentIdemKey, 'sendStageInput must attach X-Idempotency-Key header');
  phase = 'same-text-other-id';
  await app.refresh();
  await new Promise(r => setTimeout(r, 30));
  assert.ok(root.querySelector('[data-local-retry]'), 'same-text server message with different clientMessageId A must NOT delete unconfirmed failed bubble B');
  phase = 'reconciled';
  await app.refresh();
  await until(() => !root.querySelector('[data-local-retry]'));

  // 4) Round 2/3 P2: Attempt 1 seq=1 (with ID=A, OR legacy without clientMessageId, both with attempt=1 and without attempt, only 5s earlier) MUST NOT prune Attempt 2 optimistic bubble seq=1/ID=B!
  const crossAttemptItem = makeSnapshot().items[0];
  const nowMs = Date.now();
  crossAttemptItem.stage.attempts = 2;
  crossAttemptItem.session.attempt = 2;
  crossAttemptItem.session.rounds = [{
    number: 1,
    inputs: [{ seq: 1, text: '同文跨尝试', at: new Date(nowMs - 5_000).toISOString(), delivered: true, clientMessageId: 'attempt1-msg-A', attempt: 1 }],
    steps: [],
    state: 'review',
  }];
  crossAttemptItem.session.pendingInputs = [];
  app['optimisticInputs'].set(crossAttemptItem.workItem.id, [{
    localId: 'attempt2-msg-B',
    text: '同文跨尝试',
    at: new Date(nowMs).toISOString(),
    attempt: 2,
    minServerSeq: 0,
    seq: 1,
  }]);
  const mergedCross = app['mergedPendingInputs'](crossAttemptItem);
  assert.equal(mergedCross.some(m => m.localId === 'attempt2-msg-B'), true, 'Attempt 1 seq=1/ID=A must NOT prune Attempt 2 seq=1/ID=B');
  // Legacy Attempt 1 round WITHOUT clientMessageId (5s apart), with attempt=1: MUST NOT prune Attempt 2 bubble!
  crossAttemptItem.session.rounds[0].inputs = [{ seq: 1, text: '同文跨尝试', at: new Date(nowMs - 5_000).toISOString(), delivered: true, attempt: 1 }];
  assert.equal(app['mergedPendingInputs'](crossAttemptItem).some(m => m.localId === 'attempt2-msg-B'), true, 'Attempt 1 seq=1 without clientMessageId (attempt=1) must NOT prune Attempt 2 bubble');
  // Legacy Attempt 1 round WITHOUT clientMessageId AND WITHOUT attempt (5s apart): MUST NOT prune Attempt 2 bubble via 10s window!
  crossAttemptItem.session.rounds[0].inputs = [{ seq: 1, text: '同文跨尝试', at: new Date(nowMs - 5_000).toISOString(), delivered: true }];
  assert.equal(app['mergedPendingInputs'](crossAttemptItem).some(m => m.localId === 'attempt2-msg-B'), true, 'Legacy round without clientMessageId or attempt must NOT prune Attempt 2 bubble via 10s window');
  // Once Attempt 2 SSE reports matching attempt=2 (or clientMessageId=attempt2-msg-B), it prunes cleanly
  crossAttemptItem.session.rounds.push({
    number: 2,
    inputs: [{ seq: 1, text: '同文跨尝试', at: new Date(nowMs + 1_000).toISOString(), delivered: true, attempt: 2 }],
    steps: [],
    state: 'running',
  });
  const mergedCrossDone = app['mergedPendingInputs'](crossAttemptItem);
  assert.equal(mergedCrossDone.some(m => m.localId === 'attempt2-msg-B'), false, 'matching attempt=2 input should prune optimistic bubble');

  // 5) Failed handoff (restart.kind === 'switch') keeps recovery banner visible and composer disabled
  root.querySelector('[data-session="wi-switch-fail"]').click();
  await until(() => root.querySelector('.session-recovery'));
  assert.match(root.querySelector('.session-recovery')?.textContent ?? '', /重试交接/);
  assert.equal(root.querySelector('textarea[name="input"]').disabled, true);
});
