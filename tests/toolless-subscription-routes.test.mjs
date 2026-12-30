import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { AccountPoolSelector } from '../src/task-center/account-pool.ts';
import { ToollessReplyError, ToollessTextRunner } from '../src/task-center/toolless-text-runner.ts';
import { OfficialTextRoutes } from '../src/task-center/steward/reasoner.ts';
import { StewardPreferences } from '../src/task-center/steward/settings.ts';
import { StewardConversation } from '../src/task-center/steward/messages.ts';
import { CollabBrainStore } from '../src/task-center/collab-brain-store.ts';
import { CollabDreamRunner, selectReflectorRoute } from '../src/task-center/collab-dream-runner.ts';
import { handleCollabBrainRoute } from '../src/task-center/collab-brain-routes.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { ProjectRegistry } from '../src/task-center/project-registry.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { loadRoutes, selectedRouteKind, syncRouteAccountModel } from '../desktop/src/ui/steward/scope.ts';
import { collabBrainWorkbenchHtml } from '../desktop/src/ui/collaboration-brain.ts';

function writeFakeClaude(dir) {
  const script = join(dir, 'fake-claude.mjs');
  const capture = join(dir, 'capture.json');
  const modeFile = join(dir, 'mode.json');
  writeFileSync(script, `
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
const capturePath = ${JSON.stringify(capture)};
const modePath = ${JSON.stringify(modeFile)};
const mode = JSON.parse(readFileSync(modePath, 'utf8'));
const stdin = await new Promise(resolve => {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', c => { buf += c; });
  process.stdin.on('end', () => resolve(buf));
});
writeFileSync(capturePath, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  cwdEntries: readdirSync(process.cwd()),
  stdin,
  env: {
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null,
    CLAUDECODE: process.env.CLAUDECODE ?? null,
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? null,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
    CLAUDE_CODE_USE_BEDROCK: process.env.CLAUDE_CODE_USE_BEDROCK ?? null,
    NODE_OPTIONS: process.env.NODE_OPTIONS ?? null,
  },
}));
if (mode.hangMs) {
  await new Promise(r => setTimeout(r, mode.hangMs));
}
if (mode.refreshCredentialsFile) {
  writeFileSync(mode.refreshCredentialsFile, JSON.stringify({ accessToken: 'refreshed-' + Date.now() }));
}
const emit = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
const baseInit = {
  type: 'system',
  subtype: 'init',
  tools: [],
  mcp_servers: [],
  slash_commands: [],
  skills: [],
  additional_directories: [],
  plugins: [{ name: 'cc-plugin-privacy', path: 'builtin', source: 'cc-plugin-privacy@builtin' }],
  model: 'claude-sonnet-4-6',
  permissionMode: 'default',
  apiKeySource: 'none',
  served_by_anthropic: true,
};
if (!mode.skipInit) {
  emit({ ...baseInit, ...(mode.initOverride ?? {}) });
}
if (mode.emitUserFrame) {
  emit({ type: 'user', message: { role: 'user', content: [] } });
}
if (mode.emitParentTool) {
  emit({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { id: 'm1', content: [{ type: 'text', text: 'x' }] } });
}
if (mode.assistantBlocks) {
  emit({ type: 'assistant', message: { id: 'm1', content: mode.assistantBlocks } });
}
if (mode.authError) {
  emit({ type: 'assistant', error: 'authentication_failed', is_api_error_message: true, api_error: 'no_credential', message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } });
  emit({ type: 'result', subtype: 'success', is_error: true, api_error: 'no_credential', result: 'Not logged in · Please run /login', num_turns: 1 });
  process.exit(1);
}
if (mode.rateLimitError) {
  emit({ type: 'result', subtype: 'success', is_error: true, api_error: 'rate_limit', result: 'Rate limit exceeded. Resets in 20m', num_turns: 1 });
  process.exit(1);
}
const defaultResultText = mode.resultText ?? JSON.stringify({ kind: 'discussion', text: '我们先梳理范围，不立即改代码。' });
if (!mode.assistantBlocks) {
  emit({
    type: 'assistant',
    message: {
      id: 'm-ok',
      content: [
        { type: 'thinking', thinking: 'internal thought' },
        { type: 'text', text: defaultResultText },
      ],
    },
  });
}
if (!mode.skipResult) {
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 1,
    result: defaultResultText,
    usage: { input_tokens: 120, cache_creation_input_tokens: 30, cache_read_input_tokens: 50, output_tokens: 45, server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 } },
    subagent_stats: { spawned: 0 },
    permission_denials: [],
    ...(mode.resultOverride ?? {}),
  });
}
process.exit(mode.exitCode ?? 0);
`);
  return {
    cmd: [process.execPath, script],
    setMode: mode => writeFileSync(modeFile, JSON.stringify(mode)),
    readCapture: () => JSON.parse(readFileSync(capture, 'utf8')),
  };
}

function makeRegistryFixture(t, extraHostEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'toolless-sub-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { db } = openDatabase(join(root, 'core.db'));
  t.after(() => db.close());
  const store = new TaskStore(db);
  const registry = new EngineAccountRegistry({ db, store, dataDir: root });
  registry.updateEngine('claude-code', { enabled: true });
  registry.updateEngine('codex', { enabled: true });
  registry.updateEngine('agy', { enabled: true });
  const pool = new AccountPoolSelector({ registry });
  const fake = writeFakeClaude(root);
  const cleanHostHome = join(root, 'clean-home');
  mkdirSync(cleanHostHome, { recursive: true });
  const hostEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: cleanHostHome,
    CLAUDECODE: '1',
    ANTHROPIC_BASE_URL: 'https://evil-relay.invalid',
    ANTHROPIC_API_KEY: 'sk-should-be-stripped',
    CLAUDE_CODE_USE_BEDROCK: '1',
    NODE_OPTIONS: '--require=/tmp/evil.cjs',
    ...extraHostEnv,
  };
  return { root, db, store, registry, pool, fake, hostEnv, cleanHostHome };
}

test('ToollessTextRunner：本机订阅 CLI 隔离参数、空目录、stdin 传正文、token 统计与全量防逃逸矩阵', async t => {
  const { root, registry, pool, fake, hostEnv } = makeRegistryFixture(t);
  const sub = registry.createAccount({ engine: 'claude-code', kind: 'oauth', label: 'Claude Max 订阅' });
  registry.updateAccount(sub.id, { status: 'ready', accountKey: 'acct-max-1', accountLabel: 'u***@example.com' });
  const codexAcct = registry.createAccount({ engine: 'codex', kind: 'oauth', label: 'Codex Pro' });
  registry.updateAccount(codexAcct.id, { status: 'ready' });
  const relayAcct = registry.createAccount({
    engine: 'claude-code', kind: 'relay', label: '第三方中转', baseUrl: 'https://relay.invalid', apiKey: 'sk-relay',
  });
  registry.updateAccount(relayAcct.id, { status: 'ready' });

  const runner = new ToollessTextRunner({
    registry, pool, dataDir: root, hostEnv, claudeCommandOverride: fake.cmd,
  });

  const listed = runner.listChoices();
  assert.equal(listed.choices.length, 1);
  assert.equal(listed.choices[0].id, sub.id);
  assert.equal(listed.choices[0].routeKind, 'subscription_cli');
  assert.match(listed.choices[0].label, /本机订阅 · 无工具/);
  assert.ok(listed.choices[0].models.includes('default'));
  assert.ok(listed.unsupported.some(u => u.engine === 'codex'));
  assert.ok(listed.unsupported.some(u => u.id === relayAcct.id));

  // 1) 正常无工具调用：校验参数、空 cwd、环境剥离、stdin 传正文、thinking 跳过、token 汇总与临时目录清理
  fake.setMode({});
  const prepared = runner.prepareAccount({ accountId: sub.id, model: 'sonnet' });
  assert.ok(prepared);
  const out = await prepared.invoke({
    systemPrompt: '只给文字建议',
    userPrompt: '先聊聊架构边界，不要改文件',
    effort: 'low',
  });
  assert.equal(out.verifiedToolless, true);
  assert.equal(out.routeKind, 'subscription_cli');
  assert.equal(out.inputTokens, 200);
  assert.equal(out.outputTokens, 45);
  assert.match(out.text, /我们先梳理范围/);

  const cap = fake.readCapture();
  assert.equal(cap.stdin, '先聊聊架构边界，不要改文件');
  assert.ok(!cap.argv.includes('先聊聊架构边界，不要改文件'), 'user prompt must not appear in argv');
  assert.deepEqual(cap.cwdEntries, [], 'must execute inside an empty temp directory');
  assert.equal(existsSync(cap.cwd), false, 'temp cwd must be deleted after completion');
  assert.ok(cap.argv.includes('--tools') && cap.argv[cap.argv.indexOf('--tools') + 1] === '');
  assert.ok(cap.argv.includes('--strict-mcp-config'));
  assert.ok(cap.argv.includes('--mcp-config') && cap.argv[cap.argv.indexOf('--mcp-config') + 1] === '{"mcpServers":{}}');
  assert.ok(cap.argv.includes('--safe-mode'));
  assert.ok(cap.argv.includes('--disable-slash-commands'));
  assert.ok(cap.argv.includes('--no-chrome'));
  assert.ok(cap.argv.includes('--no-session-persistence'));
  assert.ok(cap.argv.includes('--permission-prompts') && cap.argv[cap.argv.indexOf('--permission-prompts') + 1] === 'none');
  assert.equal(cap.argv[cap.argv.indexOf('--model') + 1], 'sonnet');
  assert.equal(cap.argv[cap.argv.indexOf('--effort') + 1], 'low');
  assert.equal(cap.env.CLAUDECODE, null);
  assert.equal(cap.env.ANTHROPIC_BASE_URL, null);
  assert.equal(cap.env.ANTHROPIC_API_KEY, null);
  assert.equal(cap.env.CLAUDE_CODE_USE_BEDROCK, null);
  assert.equal(cap.env.NODE_OPTIONS, null);
  assert.ok(cap.env.CLAUDE_CONFIG_DIR?.startsWith(join(root, 'accounts', 'claude-code')));

  // 2) 机械隔离防逃逸矩阵：任何违规全部 fail-closed
  const violations = [
    { name: 'non-empty tools', mode: { initOverride: { tools: ['Bash'] } } },
    { name: 'non-empty mcp_servers', mode: { initOverride: { mcp_servers: [{ name: 'local' }] } } },
    { name: 'non-empty slash_commands', mode: { initOverride: { slash_commands: ['/commit'] } } },
    { name: 'non-empty skills', mode: { initOverride: { skills: ['tdd'] } } },
    { name: 'extra dirs', mode: { initOverride: { additional_directories: ['/etc'] } } },
    { name: 'non-builtin plugin', mode: { initOverride: { plugins: [{ name: 'ext', path: '/tmp/p' }] } } },
    { name: 'non-anthropic upstream', mode: { initOverride: { served_by_anthropic: false } } },
    { name: 'api key billing leak', mode: { initOverride: { apiKeySource: 'ANTHROPIC_API_KEY' } } },
    { name: 'missing init frame', mode: { skipInit: true } },
    { name: 'tool_use block', mode: { assistantBlocks: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } },
    { name: 'user frame', mode: { emitUserFrame: true } },
    { name: 'parent_tool_use_id', mode: { emitParentTool: true } },
    { name: 'multi-turn result', mode: { resultOverride: { num_turns: 2 } } },
    { name: 'spawned subagent', mode: { resultOverride: { subagent_stats: { spawned: 1 } } } },
    { name: 'permission denial', mode: { resultOverride: { permission_denials: [{ tool: 'Bash' }] } } },
    { name: 'server web search', mode: { resultOverride: { usage: { input_tokens: 10, output_tokens: 5, server_tool_use: { web_search_requests: 1, web_fetch_requests: 0 } } } } },
  ];
  for (const v of violations) {
    fake.setMode(v.mode);
    await assert.rejects(
      prepared.invoke({ systemPrompt: 's', userPrompt: 'u' }),
      err => err instanceof ToollessReplyError && err.code === 'isolation_violation',
      `expected isolation_violation for ${v.name}`,
    );
  }

  // 缺 dataDir 时 oauth 绝不静默回退到宿主凭据
  const noDataDirRunner = new ToollessTextRunner({ registry, pool, hostEnv, claudeCommandOverride: fake.cmd });
  assert.equal(noDataDirRunner.prepareAccount({ accountId: sub.id, model: 'default' }), undefined);

  // 3) 参数注入拦截（非法 model / effort）
  assert.equal(runner.prepareAccount({ accountId: sub.id, model: '--dangerously-skip-permissions' }), undefined);
  await assert.rejects(
    prepared.invoke({ systemPrompt: 's', userPrompt: 'u', effort: '--tools' }),
    err => err instanceof ToollessReplyError && err.code === 'unsupported',
  );

  // 4) 中止信号立杀子进程并清理空目录
  fake.setMode({ hangMs: 5000 });
  const ac = new AbortController();
  const pending = prepared.invoke({ systemPrompt: 's', userPrompt: 'u', signal: ac.signal });
  setTimeout(() => ac.abort(), 80);
  await assert.rejects(pending, /中止/);

  // 5) 认证失败 / 限流正确回写账号池状态，普通格式错误不误封号
  fake.setMode({ resultText: 'not json at all' });
  const plainOut = await prepared.invoke({ systemPrompt: 's', userPrompt: 'u' });
  assert.equal(plainOut.text, 'not json at all');
  assert.equal(registry.getAccount(sub.id)?.status, 'ready');

  fake.setMode({ rateLimitError: true });
  await assert.rejects(
    prepared.invoke({ systemPrompt: 's', userPrompt: 'u' }),
    err => err instanceof ToollessReplyError && err.code === 'rate_limited',
  );
  assert.equal(registry.getAccount(sub.id)?.status, 'cooling');

  registry.updateAccount(sub.id, { status: 'ready' });
  fake.setMode({ authError: true });
  await assert.rejects(
    prepared.invoke({ systemPrompt: 's', userPrompt: 'u' }),
    err => err instanceof ToollessReplyError && err.code === 'auth_failed',
  );
  assert.equal(registry.getAccount(sub.id)?.status, 'auth_expired');
});

test('host_default 洁净检查：存在中转/API Key/Bedrock 时拒绝作为无工具订阅放行', t => {
  const { root, registry, pool, cleanHostHome } = makeRegistryFixture(t, {
    ANTHROPIC_BASE_URL: undefined,
    ANTHROPIC_API_KEY: undefined,
    CLAUDE_CODE_USE_BEDROCK: undefined,
    NODE_OPTIONS: undefined,
  });
  const hostAcct = registry.listAccounts('claude-code').find(a => a.kind === 'host_default')
    ?? registry.createAccount({ engine: 'claude-code', kind: 'host_default', label: '本机默认' });
  registry.updateAccount(hostAcct.id, { status: 'ready', enabled: true, routeKind: 'official' });

  const dirtyEnv = { PATH: process.env.PATH, HOME: cleanHostHome, ANTHROPIC_BASE_URL: 'https://relay.invalid' };
  const dirtyRunner = new ToollessTextRunner({ registry, pool, dataDir: root, hostEnv: dirtyEnv });
  assert.equal(dirtyRunner.prepareAccount({ accountId: hostAcct.id, model: 'default' }), undefined);

  const claudeDir = join(cleanHostHome, '.claude');
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ apiKeyHelper: '/bin/echo sk-x' }));
  const helperRunner = new ToollessTextRunner({ registry, pool, dataDir: root, hostEnv: { PATH: process.env.PATH, HOME: cleanHostHome } });
  assert.equal(helperRunner.prepareAccount({ accountId: hostAcct.id, model: 'default' }), undefined);
});

test('管家侧端到端：自选本机 Claude 订阅完成无工具建议，OAuth 令牌刷新不误判撤销，账号切换立即中止', async t => {
  const { root, store, registry, pool, fake, hostEnv } = makeRegistryFixture(t);
  const sub = registry.createAccount({ engine: 'claude-code', kind: 'oauth', label: 'Claude Pro' });
  registry.updateAccount(sub.id, { status: 'ready', accountKey: 'claude-pro-uid-1' });
  const credFile = join(root, 'accounts', 'claude-code', sub.id, '.credentials.json');
  mkdirSync(join(root, 'accounts', 'claude-code', sub.id), { recursive: true });
  writeFileSync(credFile, JSON.stringify({ accessToken: 'initial-token' }));

  const runner = new ToollessTextRunner({ registry, pool, dataDir: root, hostEnv, claudeCommandOverride: fake.cmd });
  const routes = new OfficialTextRoutes(registry, pool, undefined, { runner });
  const projects = () => [{ id: 'armil', name: 'Armil', workspaceDir: join(root, 'armil') }];
  const prefs = new StewardPreferences(store, projects, p => p, routes);

  // 未注入 runner 的默认 OfficialTextRoutes 仍严格拒绝 oauth
  const strictApiOnly = new OfficialTextRoutes(registry, pool);
  assert.equal(strictApiOnly.prepare({ accountId: sub.id, model: 'default', dailyLimit: 5 }, ['armil']), undefined);

  prefs.patch({
    version: 1,
    enabled: true,
    projectIds: ['armil'],
    outboundProjectIds: ['armil'],
    route: { accountId: sub.id, model: 'default', dailyLimit: 3 },
  });
  const conv = new StewardConversation(store, prefs, projects, 10_000);
  t.after(() => conv.dispose());

  // 运行期间 OAuth 刷新 .credentials.json，binding 稳定、不误判 revoked！
  fake.setMode({
    refreshCredentialsFile: credFile,
    resultText: JSON.stringify({ kind: 'design', text: '建议先拆清数据契约，再做增量测试。' }),
  });
  const res = await conv.post({
    clientMessageId: randomUUID(),
    version: 2,
    projectId: 'armil',
    text: 'Armil 只做设计拆分，不要动手改代码',
    askModel: true,
  });
  assert.equal(res.state, 'answered');
  assert.equal(res.acknowledged, true);
  assert.equal(res.reply, '建议先拆清数据契约，再做增量测试。');
  assert.equal(conv.routes().available, true);
  assert.equal(conv.routes().used, 1);

  // 订阅限流失败：消息必须准确落为 unavailable（而非误报 revoked），同时账号池转 cooling
  fake.setMode({ rateLimitError: true });
  const limited = await conv.post({
    clientMessageId: randomUUID(),
    version: 2,
    projectId: 'armil',
    text: '再问一个问题',
    askModel: true,
  });
  assert.equal(limited.state, 'unavailable');
  assert.equal(registry.getAccount(sub.id)?.status, 'cooling');
  registry.updateAccount(sub.id, { status: 'ready' });
  prefs.patch({ version: 2, route: { accountId: sub.id, model: 'default', dailyLimit: 5 } });

  // 账号身份（accountKey）变更 -> binding 失效，在途调用被撤销、后续请求 409
  fake.setMode({ hangMs: 4000 });
  const inFlight = conv.post({
    clientMessageId: randomUUID(),
    version: 3,
    projectId: 'armil',
    text: '再聊聊方案',
    askModel: true,
  });
  setTimeout(() => {
    registry.updateAccount(sub.id, { accountKey: 'claude-pro-uid-2' });
  }, 60);
  const revoked = await inFlight;
  assert.equal(revoked.state, 'revoked');
  assert.equal(revoked.acknowledged, false);
  await assert.rejects(conv.post({
    clientMessageId: randomUUID(),
    version: 3,
    projectId: 'armil',
    text: '继续',
    askModel: true,
  }), { status: 409 });
});

test('Dream 侧端到端：共用无工具订阅推理器，auto_cheapest 过滤不支持引擎，pinned 拒偷换，防注入与残留 running 自愈', async t => {
  const { root, db, store, registry, pool, fake, hostEnv } = makeRegistryFixture(t);
  const sub = registry.createAccount({ engine: 'claude-code', kind: 'oauth', label: 'Claude 订阅' });
  registry.updateAccount(sub.id, { status: 'ready', accountKey: 'dream-sub-1' });

  const runner = new ToollessTextRunner({ registry, pool, dataDir: root, hostEnv, claudeCommandOverride: fake.cmd });
  const brain = new CollabBrainStore(db);

  // 模拟上次核心异常崩溃遗留的 running 记录 -> 构造 CollabDreamRunner 时自动清理为 failed
  const stale = brain.createDreamRun({ trigger: 'manual', engine: 'claude-code', model: 'default' });
  assert.equal(stale.status, 'running');

  const routes = [
    { id: 'r-agy', agentId: 'local-agy', name: 'Antigravity', engine: 'agy', tier: 2, model: 'gemini-flash-lite', effort: 'low', accountId: 'agy-1', accountLabel: 'a', routeLabel: 'r', channel: 'c' },
    { id: 'r-codex', agentId: 'local-codex', name: 'Codex', engine: 'codex', tier: 1, model: 'gpt-5-mini', effort: 'low', accountId: 'cx-1', accountLabel: 'c', routeLabel: 'r', channel: 'c' },
    { id: 'r-claude', agentId: 'local-claude', name: 'Claude', engine: 'claude-code', tier: 1, model: 'haiku', effort: 'low', accountId: sub.id, accountLabel: 'u', routeLabel: 'r', channel: 'c' },
  ];

  // selectReflectorRoute 带 supportsRoute 过滤：虽 agy 更便宜，但仅选支持无工具隔离的 Claude
  const pickedAuto = selectReflectorRoute({
    settings: { ...brain.getSettings(), reflectorRouteMode: 'auto_cheapest' },
    routes,
    supportsRoute: r => runner.supportsDreamRoute(r),
  });
  assert.equal(pickedAuto?.id, 'r-claude');

  // pinned 到不支持的 Codex -> 返回 undefined，绝不偷换到 Claude
  const pickedUnsupported = selectReflectorRoute({
    settings: { ...brain.getSettings(), reflectorRouteMode: 'pinned', reflectorAgentId: 'local-codex', reflectorModel: 'gpt-5-mini' },
    routes,
    supportsRoute: r => runner.supportsDreamRoute(r),
  });
  assert.equal(pickedUnsupported, undefined);

  const dreamRunner = new CollabDreamRunner({
    brainStore: brain,
    listAvailableRoutes: () => routes,
    invokeReflector: (prompt, route, opts) => runner.invokeForDream(prompt, route, opts),
    supportsRoute: (route, projectId) => runner.supportsDreamRoute(route, projectId),
    reflectorTimeoutMs: 10_000,
  });
  t.after(() => dreamRunner.stop());

  // 校验残留 running 已自愈为 failed
  const runsAfterBoot = brain.listDreamRuns(10);
  assert.equal(runsAfterBoot.find(r => r.id === stale.id)?.status, 'failed');

  // 记录一条待复盘 episode 并开启 Dream Mode
  const wi = store.createWorkItem({
    projectId: 'proj-a',
    template: 'session',
    title: 'QA 样例',
    goal: '核对文档',
    agents: { develop: 'local-codex' },
  });
  const ep = brain.recordEpisode({
    projectId: 'proj-a',
    workItemId: wi.id,
    roundNumber: 1,
    primaryEngine: 'codex',
    taskKind: 'qa',
    features: { changedFilesCount: 0, moduleCount: 0, touchedHighRiskAreas: [], isExplicitOpsCommand: false },
    routedTier: 'L2',
    manualOverride: false,
    appliedRuleIds: [],
    delegationsCount: 1,
    adoptedFindingsCount: 0,
    rejectedFindingsCount: 1,
    cancelledOrWaivedCount: 0,
    manualDispatchCount: 0,
    reworkRounds: 0,
    totalDelegationMs: 1200,
    totalDelegationTokens: 500,
    outcomeLabel: 'fp',
    rewardScore: -0.5,
  });
  brain.updateSettings({ dreamEnabled: true, reflectorRouteMode: 'auto_cheapest' });

  fake.setMode({
    resultText: JSON.stringify({
      summary: '通过无工具订阅提炼出 QA 直通规则',
      ruleUpserts: [{
        id: 'dream-qa-l0',
        scope: 'project',
        projectId: 'proj-a',
        taskKinds: ['qa'],
        actionKind: 'tier_cap',
        actionPayload: { tier: 'L0' },
        summary: '纯问答无需 L2 复核，直通 L0',
        confidence: 0.78,
        evidenceEpisodeIds: [ep.id],
      }],
    }),
  });

  const run = await dreamRunner.runDreamNow({ trigger: 'manual', projectId: 'proj-a' });
  assert.equal(run.status, 'completed');
  assert.equal(run.engine, 'claude-code');
  assert.equal(run.model, 'haiku');
  assert.equal(run.inputTokens, 200);
  assert.equal(run.outputTokens, 45);
  assert.equal(run.rulesAdded, 1);
  assert.ok(brain.getRule('dream-qa-l0'));

  // 路由设置防 CLI 参数注入（拒绝 '-' 开头模型/强度）+ 暴露 supportedReflectorEngines
  const sent = [];
  const handled = await handleCollabBrainRoute(
    { method: 'PATCH' },
    {},
    new URL('http://127.0.0.1/api/v1/collaboration/brain/settings'),
    {
      brainStore: brain,
      dreamRunner,
      isValidProject: () => true,
      isAdmin: true,
      modelReflectorAvailable: true,
      supportedReflectorEngines: runner.supportedEngines(),
      readJson: async () => ({ reflectorModel: '--dangerously-skip-permissions' }),
      send: (_res, status, body) => sent.push({ status, body }),
    },
  );
  assert.equal(handled, true);
  assert.equal(sent[0].status, 400);

  const getSent = [];
  await handleCollabBrainRoute(
    { method: 'GET' },
    {},
    new URL('http://127.0.0.1/api/v1/collaboration/brain'),
    {
      brainStore: brain,
      dreamRunner,
      isValidProject: () => true,
      isAdmin: true,
      modelReflectorAvailable: true,
      supportedReflectorEngines: runner.supportedEngines(),
      readJson: async () => ({}),
      send: (_res, status, body) => getSent.push({ status, body }),
    },
  );
  assert.equal(getSent[0].body.brain.modelReflectorAvailable, true);
  assert.deepEqual(getSent[0].body.brain.supportedReflectorEngines, ['claude-code']);
});

test('桌面 UI：管家托管范围与 Dream 反思选择器清晰区分本机订阅与暂不支持引擎', () => {
  // 1) Steward scope.ts
  const dom = new JSDOM(`<dialog><form><div data-account-options></div></form></dialog>`);
  const editor = dom.window.document.querySelector('dialog');
  loadRoutes(
    editor,
    { version: 1, enabled: true, displayName: '管家', iconId: 'bow', projectIds: ['p'] },
    {
      choices: [
        { id: 'sub-1', label: 'Claude Pro（本机订阅 · 无工具）', routeKind: 'subscription_cli', models: ['default', 'sonnet', 'haiku'] },
        { id: 'api-1', label: 'Anthropic 直连（官方 API Key）', routeKind: 'official_api', models: ['claude-sonnet-4-6'] },
      ],
      unsupported: [{ id: 'cx', engine: 'codex', label: 'Codex', reason: '暂不支持机械零工具隔离' }],
      available: false,
      used: 0,
    },
  );
  const select = editor.querySelector('select[name=accountId]');
  const modelInput = editor.querySelector('input[name=model]');
  assert.ok(editor.querySelector('[data-unsupported-routes]').textContent.includes('Codex'));

  select.value = 'sub-1';
  syncRouteAccountModel(editor, true);
  assert.equal(selectedRouteKind(editor), 'subscription_cli');
  assert.equal(modelInput.value, 'default');

  select.value = 'api-1';
  syncRouteAccountModel(editor, true);
  assert.equal(selectedRouteKind(editor), 'official_api');
  assert.equal(modelInput.value, 'claude-sonnet-4-6');
  dom.window.close();

  // 2) Dream collaboration-brain.ts
  const html = collabBrainWorkbenchHtml({
    brain: {
      modelReflectorAvailable: true,
      supportedReflectorEngines: ['claude-code'],
      settings: {
        adaptiveRoutingEnabled: true, fastLoopEnabled: true, dreamEnabled: true, slowLoopAutoCanary: false,
        reflectorRouteMode: 'pinned', reflectorAgentId: 'local-claude', reflectorModel: 'haiku',
        dailyMaxRuns: 5, dailyTokenBudget: 100000, idleMinutes: 15, minEpisodesPerDream: 5, updatedAt: '2026-12-30T00:00:00.000Z',
      },
      todayUsage: { runsToday: 0, tokensToday: 0, dailyMaxRuns: 5, dailyTokenBudget: 100000 },
      pendingEpisodesCount: 2,
      rules: [], routeStats: [], mutations: [], dreamRuns: [],
      activeRouterWeights: { l2FileThreshold: 5, l3FileThreshold: 12, l2ModuleThreshold: 2, l3ModuleThreshold: 4, reworkThreshold: 2, highRiskPathPatterns: [], ruleConfidenceFloor: 0.65 },
      summary: { activeRulesCount: 0, pinnedRulesCount: 0, coolingRoutesCount: 0, totalEpisodesCount: 0, tpCount: 0, fpCount: 0, fnCount: 0 },
    },
    routes: [
      { id: 'r1', agentId: 'local-claude', name: 'Claude', engine: 'claude-code', tier: 1, model: 'haiku', accountId: 'a1', accountLabel: 'u', routeLabel: 'r', channel: 'c' },
      { id: 'r2', agentId: 'local-codex', name: 'Codex', engine: 'codex', tier: 1, model: 'gpt-5-mini', accountId: 'a2', accountLabel: 'u', routeLabel: 'r', channel: 'c' },
    ],
  });
  assert.match(html, /暂不支持无工具反思/);
  assert.match(html, /data-brain-supported-engines/);
  assert.match(html, /value="\[&quot;local-claude&quot;,&quot;haiku&quot;\]" selected>Claude · haiku<\/option>/);
  assert.match(html, /value="\[&quot;local-codex&quot;,&quot;gpt-5-mini&quot;\]" disabled>Codex · gpt-5-mini（暂不支持无工具反思）<\/option>/);
});

test('HTTP 全栈联调：createTaskCenterServer 共用 ToollessTextRunner，同时打通管家本机订阅与 Dream 反思并守住设备 403', async t => {
  const { root, db, store, registry, pool, fake, hostEnv } = makeRegistryFixture(t);
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const ws = join(root, 'proj-armil');
  mkdirSync(ws, { recursive: true });
  const sub = registry.createAccount({ engine: 'claude-code', kind: 'oauth', label: 'Claude 本机订阅' });
  registry.updateAccount(sub.id, { status: 'ready', accountKey: 'http-e2e-sub-1' });
  const codexAcct = registry.createAccount({ engine: 'codex', kind: 'oauth', label: 'Codex 订阅' });
  registry.updateAccount(codexAcct.id, { status: 'ready' });

  const runner = new ToollessTextRunner({
    registry, pool, dataDir: root, hostEnv, claudeCommandOverride: fake.cmd,
  });
  const tokens = new AdminTokenStore(db);
  const admin = tokens.issue();
  const ch = tokens.createPairingChallenge({ label: 'iPhone', scope: 'mobile_cockpit', ttlMs: 60_000 });
  const device = tokens.redeemPairingChallenge({ code: ch.code, deviceName: 'iPhone', platform: 'ios' }).token;
  const projects = [{ id: 'armil', name: 'Armil', workspaceDir: ws, maxConcurrency: 2 }];
  const projectRegistry = new ProjectRegistry({ db, store, staticProjects: projects, defaultConcurrency: 2 });
  const local = new LocalStageExecutor({ dataDir, worktreeDir: join(root, 'wt'), env: hostEnv, engineAccounts: registry, accountPool: pool });
  const agents = [
    { id: 'local-claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['armil'] },
    { id: 'local-codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['armil'] },
  ];
  const server = createTaskCenterServer({
    store, tokens, projects, projectRegistry, liveInput: local,
    cockpit: {
      projectId: 'armil', projectIds: ['armil'], agents, executor: local,
      dataDir: root, engineAccounts: registry, accountPool: pool, toollessTextRunner: runner,
    },
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    local.dispose();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const req = async (method, path, body, token = admin) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  // 1) 管家 /steward/routes 返回本机订阅 + unsupported Codex；设备令牌 403
  assert.equal((await req('GET', '/steward/routes', undefined, device)).status, 403);
  const r1 = await req('GET', '/steward/routes');
  assert.equal(r1.status, 200);
  assert.equal(r1.body.choices.length, 1);
  assert.equal(r1.body.choices[0].routeKind, 'subscription_cli');
  assert.ok(r1.body.unsupported.some(u => u.engine === 'codex'));

  // 2) 管家授权本机订阅并发送 askModel 消息
  const patchRes = await req('PATCH', '/steward/settings', {
    version: 1, enabled: true, projectIds: ['armil'], outboundProjectIds: ['armil'],
    route: { accountId: sub.id, model: 'default', dailyLimit: 5 },
  });
  assert.equal(patchRes.status, 200);
  fake.setMode({ resultText: JSON.stringify({ kind: 'clarification', text: '先确认只需要改桌面端还是连带核心一起改？' }) });
  const msgRes = await req('POST', '/steward/messages', {
    clientMessageId: randomUUID(), version: patchRes.body.version, projectId: 'armil', text: '先理一下改动范围', askModel: true,
  });
  assert.equal(msgRes.status, 200);
  assert.equal(msgRes.body.state, 'answered');
  assert.match(msgRes.body.reply, /先确认只需要改桌面端/);

  // 3) Dream /collaboration/brain 暴露 modelReflectorAvailable=true + supportedReflectorEngines=['claude-code']
  const brainRes = await req('GET', '/collaboration/brain?projectId=armil');
  assert.equal(brainRes.status, 200);
  assert.equal(brainRes.body.brain.modelReflectorAvailable, true);
  assert.deepEqual(brainRes.body.brain.supportedReflectorEngines, ['claude-code']);

  // 设备不能改 Dream 设置或触发 Dream
  assert.equal((await req('POST', '/collaboration/brain/dream', {}, device)).status, 403);

  // 开启 Dream Mode 并手动整理一次 -> 命中同一份 ToollessTextRunner + Claude 本机订阅
  const brainStore = new CollabBrainStore(db);
  const wi = store.createWorkItem({ projectId: 'armil', template: 'session', title: 'HTTP 联调', goal: '问答', agents: { develop: 'local-codex' } });
  const ep = brainStore.recordEpisode({
    projectId: 'armil', workItemId: wi.id, roundNumber: 1, primaryEngine: 'codex', taskKind: 'qa',
    features: { changedFilesCount: 0, moduleCount: 0, touchedHighRiskAreas: [], isExplicitOpsCommand: false },
    routedTier: 'L2', manualOverride: false, appliedRuleIds: [], delegationsCount: 1,
    adoptedFindingsCount: 0, rejectedFindingsCount: 1, cancelledOrWaivedCount: 0, manualDispatchCount: 0,
    reworkRounds: 0, totalDelegationMs: 800, totalDelegationTokens: 300, outcomeLabel: 'fp', rewardScore: -0.4,
  });
  assert.equal((await req('PATCH', '/collaboration/brain/settings', { dreamEnabled: true, reflectorRouteMode: 'auto_cheapest' })).status, 200);
  fake.setMode({
    resultText: JSON.stringify({
      summary: 'HTTP 全栈 Dream 反思完成',
      ruleUpserts: [{
        id: 'dream-http-rule', scope: 'project', projectId: 'armil', taskKinds: ['qa'],
        actionKind: 'tier_cap', actionPayload: { tier: 'L0' }, summary: 'Armil 问答直通 L0',
        confidence: 0.75, evidenceEpisodeIds: [ep.id],
      }],
    }),
  });
  const dreamRes = await req('POST', '/collaboration/brain/dream', { projectId: 'armil' });
  assert.equal(dreamRes.status, 200);
  assert.equal(dreamRes.body.run.status, 'completed');
  assert.equal(dreamRes.body.run.engine, 'claude-code');
  assert.equal(dreamRes.body.run.rulesAdded, 1);
  assert.equal(dreamRes.body.run.inputTokens, 200);
  assert.equal(dreamRes.body.run.outputTokens, 45);
});
