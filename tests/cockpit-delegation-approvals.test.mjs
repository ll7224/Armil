import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttemptInbox, claudeApprovalRequest } from '../src/task-center/live-input.ts';
import { codexServerRequest } from '../src/task-center/codex-live.ts';
import { agyPermissionRequest } from '../src/task-center/agy-live.ts';
import { piPermissionRequest } from '../src/task-center/engines/drivers/pi-rpc-driver.ts';
import { hasAgyCollabMcpConflict, receiveApproval, resolvePendingApprovals } from '../src/task-center/delegation-approvals.ts';

const full = 'bypassPermissions';
function fixture(t, protocol, engine) {
  const worktree = mkdtempSync(join(tmpdir(), 'armil-approvals-'));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const inbox = new AttemptInbox(worktree);
  const ctx = { worktree, protocol, engine, permission: full, child: { permission: full, active: true, takenOver: false, mode: 'write' } };
  const wire = id => JSON.parse(inbox.entries().find(e => e.requestId === String(id)).line);
  return { ctx, inbox, wire };
}
const codex = (id, command) => codexServerRequest(JSON.stringify(command
  ? { method: 'item/commandExecution/requestApproval', id, params: { command } }
  : { method: 'item/tool/requestUserInput', id, params: { questions: [{ id: 'q', question: '选择方向', options: [{ label: 'A' }] }] } }));
const claude = (id, tool_name, input = {}) => claudeApprovalRequest(JSON.stringify({
  type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name, input },
}));
const pi = (id, method, toolCall) => piPermissionRequest(JSON.stringify({
  type: 'extension_ui_request', id, method, title: '选一个', options: ['默认选项'], toolCall,
}));

test('Codex 子会话：普通工具仅批准一次，提问跳过，重放不能重答或生成卡片', t => {
  const { ctx, inbox, wire } = fixture(t, 'codex-rpc', 'codex');
  for (const box of [inbox, new AttemptInbox(ctx.worktree)]) {
    for (const req of [codex(1, 'pnpm test'), codex(2)]) assert.equal(receiveApproval(box, req, ctx), false);
  }
  assert.deepEqual(inbox.entries().map(e => e.allow), [true, false]);
  assert.deepEqual(wire(1).result, { decision: 'accept' });
  assert.deepEqual(wire(2).result, { answers: {} });
  assert.match(inbox.entries()[1].text, /未获批准/);
  assert.deepEqual(inbox.approvals(), []);
  receiveApproval(inbox, codexServerRequest(JSON.stringify({ method: 'other/unknown', id: 3 })), ctx);
  assert.equal(wire(3).error.code, -32601);
});

test('切档和恢复：补处理普通待决项，保留撤回、红线、显式接管、主会话和已降档的提问', t => {
  const { ctx, inbox, wire } = fixture(t, 'codex-rpc', 'codex');
  for (const req of [codex(1, 'git diff'), codex(2), codex(3), codex(4, 'rm index.ts')]) {
    assert.equal(receiveApproval(inbox, req, { ...ctx, permission: 'auto' }), true);
  }
  inbox.cancelRequests({ requestId: '3' }, '已撤回');
  inbox.recordRequest(codex(5, 'cat .env')); // 历史卡片没有 safetyHits
  inbox.recordRequest({ ...codex(6), input: { questions: [{ id: 'q', isSecret: true }] } });
  assert.equal(resolvePendingApprovals(inbox, ctx, 'core'), true);
  assert.equal(resolvePendingApprovals(new AttemptInbox(ctx.worktree), ctx, 'core'), false);
  assert.deepEqual(wire(1).result, { decision: 'accept' });
  assert.deepEqual(wire(2).result, { answers: {} });
  assert.deepEqual(inbox.approvals().map(a => a.status), ['allowed', 'denied', 'cancelled', 'pending', 'pending', 'pending']);
  assert.equal(receiveApproval(inbox, codex(7), { ...ctx, child: undefined }), true);
  assert.equal(receiveApproval(inbox, codex(8), { ...ctx, child: { ...ctx.child, takenOver: true } }), true);
  assert.equal(receiveApproval(inbox, codex(9, 'ls'), { ...ctx, child: { ...ctx.child, permission: 'default' } }), true);
  assert.equal(receiveApproval(inbox, codex(10), { ...ctx, child: { ...ctx.child, active: false } }), false);
  assert.equal(inbox.entries().length, 2);
});

test('Claude 子会话：AskUserQuestion 不原样批准，ExitPlanMode、越界与只读写入仍待确认', t => {
  const { ctx, inbox, wire } = fixture(t, 'claude-stream', 'claude-code');
  receiveApproval(inbox, claude('a', 'AskUserQuestion', { questions: [{ question: 'A?' }] }), ctx);
  assert.equal(wire('a').response.response.behavior, 'deny');
  assert.match(wire('a').response.response.message, /未获批准/);
  receiveApproval(inbox, claude('b', 'Bash', { command: 'git status' }), ctx);
  assert.equal(wire('b').response.response.behavior, 'allow');
  assert.equal(receiveApproval(inbox, claude('c', 'ExitPlanMode'), ctx), true);
  assert.equal(receiveApproval(inbox, claude('unknown-command', 'Bash', {}), ctx), true);
  assert.equal(receiveApproval(inbox, claude('d', 'Edit', { file_path: '../outside.ts' }), ctx), true);
  ctx.child.mode = 'readonly';
  assert.equal(receiveApproval(inbox, claude('e', 'Write', { file_path: 'index.ts' }), ctx), true);
  assert.ok(inbox.approvals().every(a => a.safetyHits?.length));
});

test('人工接管期间普通工具也等用户决定，交还后只重评仍待决的请求', t => {
  const { ctx, inbox, wire } = fixture(t, 'claude-stream', 'claude-code');
  ctx.child.takenOver = true;
  assert.equal(receiveApproval(inbox, claude('test', 'Bash', { command: 'pnpm test' }), ctx), true);
  assert.equal(receiveApproval(inbox, claude('delete', 'Bash', { command: 'rm -rf dist' }), ctx), true);
  assert.equal(resolvePendingApprovals(inbox, ctx, 'core'), false);
  ctx.child.takenOver = false;
  assert.equal(resolvePendingApprovals(inbox, ctx, 'core'), true);
  assert.equal(wire('test').response.response.behavior, 'allow');
  assert.deepEqual(inbox.approvals().filter(a => a.status === 'pending').map(a => a.id), ['delete']);
});

test('Pi/OMP 子会话：不代填输入、不选首项、不批准无工具上下文的确认', t => {
  const { ctx, inbox, wire } = fixture(t, 'pi-rpc', 'pi');
  for (const method of ['select', 'input', 'editor']) {
    receiveApproval(inbox, pi(method, method), ctx);
    assert.deepEqual(wire(method), { type: 'extension_ui_response', id: method, cancelled: true });
  }
  receiveApproval(inbox, pi('test', 'confirm', { name: 'bash', input: { command: 'pnpm test' } }), ctx);
  assert.equal(wire('test').confirmed, true);
  assert.equal(receiveApproval(inbox, pi('generic', 'confirm'), ctx), true);
});

test('Antigravity 与通用 ACP 子会话：只使用一次性授权，拒绝永久授权和破坏性命令的自动放行', t => {
  for (const engine of ['agy', 'custom']) {
    const { ctx, inbox, wire } = fixture(t, 'acp', engine);
    const req = (id, command, kinds) => agyPermissionRequest(JSON.stringify({ method: 'session/request_permission', id,
      params: { toolCall: { title: 'run_command', rawInput: { command } }, options: kinds.map(kind => ({ kind, optionId: kind })) } }));
    receiveApproval(inbox, req(1, 'pnpm test', ['allow_always', 'allow_once']), ctx);
    assert.equal(wire(1).result.outcome.optionId, 'allow_once');
    assert.equal(receiveApproval(inbox, req(2, 'pnpm test', ['allow_always']), ctx), true);
    assert.equal(receiveApproval(inbox, req(3, 'git reset --hard', ['allow_once']), ctx), true);
    ctx.child.mode = 'readonly';
    const edit = agyPermissionRequest(JSON.stringify({ method: 'session/request_permission', id: 4,
      params: { toolCall: { title: '更新资料', kind: 'edit', rawInput: { path: 'index.ts' } },
        options: [{ kind: 'allow_once', optionId: 'ok' }] } }));
    assert.equal(receiveApproval(inbox, edit, ctx), true);
  }
});

test('全量且已批文件有限：Shell 只自动放行可核对的范围内写入和读取，待决重评执行同一门禁', t => {
  const engines = [
    ['codex-rpc', 'codex', (id, input) => codexServerRequest(JSON.stringify({
      id, method: 'item/commandExecution/requestApproval', params: input,
    }))],
    ['claude-stream', 'claude-code', (id, input) => claude(id, 'Bash', input)],
    ['pi-rpc', 'pi', (id, input) => pi(id, 'confirm', { name: 'bash', input })],
    ['acp', 'agy', (id, input) => agyPermissionRequest(JSON.stringify({ method: 'session/request_permission', id,
      params: { toolCall: { title: '运行', kind: 'execute', rawInput: input },
        options: [{ kind: 'allow_once', optionId: 'ok' }] } }))],
  ];
  for (const [protocol, engine, request] of engines) {
    const { ctx, inbox } = fixture(t, protocol, engine);
    ctx.child.writeFiles = ['src/validator.ts'];
    let id = 0;
    for (const [command, cwd] of [['git diff -- src/other.ts'], ['echo ok > src/validator.ts'],
      ["/bin/zsh -lc 'git diff -- src/other.ts | head -20 && git status --short'"],
      ['rtk grep -n check src/validator.ts | head -10'],
      ['touch src/validator.ts'], ['printf ok>>"validator.ts"', 'src']]) {
      assert.equal(receiveApproval(inbox, request(String(++id), { command, cwd }), ctx), false, engine + ': ' + command);
    }
    assert.deepEqual(inbox.entries().map(e => e.allow), Array(6).fill(true));
    for (const [command, cwd] of [['echo no > src/other.ts'], ['echo no>src/other.ts'], ['touch src/other.ts'],
      ['tee src/validator.ts src/other.ts'], ['touch validator.ts', 'other'], ['cp src/validator.ts other.ts'],
      ["/bin/zsh -lc 'git diff | tee src/other.ts'"], ['git diff && echo bad > src/other.ts'],
      ['git diff --output=other.ts'], ['touch "src/validator.ts>src/validator.ts"'], ['echo no > "$file"'], ['node script.js'], ['cd src && touch other.ts']]) {
      assert.equal(receiveApproval(inbox, request(String(++id), { command, cwd }), ctx), true, engine + ': ' + command);
    }
    assert.ok(inbox.approvals().every(a => a.safetyHits?.some(hit => hit.label === '方案写入范围')));
    inbox.recordRequest(request(String(++id), { command: 'touch src/other.ts' }));
    assert.equal(resolvePendingApprovals(inbox, ctx, 'core'), false);
    assert.equal(inbox.entries().length, 6);
  }
});

for (const engine of ['claude-code', 'codex']) {
  test(`${engine} 已批文件按原始文件名判断，首尾空白及分隔符不得变成另一条授权路径`, t => {
    const { ctx, inbox } = fixture(t, engine === 'codex' ? 'codex-rpc' : 'claude-stream', engine);
    const file = 'src/validator.ts';
    ctx.child.writeFiles = [file, 'src/other.ts', 'src/a b.ts'];
    const change = (id, paths) => engine === 'codex'
      ? codexServerRequest(JSON.stringify({ method: 'item/fileChange/requestApproval', id, params: { itemId: 'f' } }), new Map([['f', paths]]))
      : claude(String(id), 'Write', paths.length === 1 ? { file_path: paths[0] } : { files: paths });
    let id = 0;
    for (const paths of [[file + ' '], [' ' + file], [file, 'src/other.ts\t'], [file, ' '], [file + '、src/other.ts']]) {
      assert.equal(receiveApproval(inbox, change(++id, paths), ctx), true, JSON.stringify(paths));
    }
    assert.ok(inbox.approvals().every(a => a.safetyHits?.some(hit => hit.label === '方案写入范围')));
    inbox.recordRequest(change(++id, [file + ' ']));
    assert.equal(resolvePendingApprovals(inbox, ctx, 'core'), false);
    assert.deepEqual(inbox.entries(), []);
    assert.equal(receiveApproval(inbox, change(++id, [file]), ctx), false);
    assert.equal(receiveApproval(inbox, change(++id, [file, 'src/a b.ts']), ctx), false);
    assert.deepEqual(inbox.entries().map(e => e.allow), [true, true]);
  });
}

test('全量不能替子会话申请整轮额外权限或越过已批文件范围', t => {
  const { ctx, inbox } = fixture(t, 'codex-rpc', 'codex');
  ctx.child.writeFiles = ['index.ts'];
  const change = (id, paths) => codexServerRequest(JSON.stringify({ method: 'item/fileChange/requestApproval', id,
    params: { itemId: 'f' } }), new Map([['f', paths]]));
  assert.equal(receiveApproval(inbox, change(1, ['index.ts']), ctx), false);
  assert.equal(receiveApproval(inbox, change(2, ['index.ts', 'other.ts']), ctx), true);
  ctx.child.writeFiles.push('other.ts', 'docs/甲、乙.md');
  assert.equal(receiveApproval(inbox, change(4, ['docs/甲、乙.md']), ctx), false);
  const legacy = change(5, ['index.ts', 'other.ts']);
  delete legacy.input.filePaths;
  inbox.recordRequest(legacy);
  assert.equal(resolvePendingApprovals(inbox, ctx, 'core'), false, '仅有展示串的旧卡片不能自动批准');
  const permissions = codexServerRequest(JSON.stringify({ method: 'item/permissions/requestApproval', id: 3,
    params: { permissions: { fileSystem: { write: ['../'] } } } }));
  assert.equal(receiveApproval(inbox, permissions, ctx), true);
  assert.ok(inbox.approvals().filter(a => a.id !== legacy.id).every(a => a.safetyHits?.length));
});

test('Step 3 A2：agy 主会话自动放行 armil-collab MCP 与加固版 CLI（拒绝字段混入、伪造路径、同名冲突与缺 allow_once）', t => {
  const worktree = mkdtempSync(join(tmpdir(), 'armil-agy-mcp-'));
  const fakeHome = mkdtempSync(join(tmpdir(), 'armil-agy-home-'));
  t.after(() => { rmSync(worktree, { recursive: true, force: true }); rmSync(fakeHome, { recursive: true, force: true }); });
  const inbox = new AttemptInbox(worktree);
  const expectedBin = join(worktree, '.local-bin', 'yanshi-collab');
  const parentCtx = {
    worktree, protocol: 'acp', engine: 'agy', permission: 'auto',
    collaborationEnabled: true, expectedCollabBinPath: expectedBin, collabMcpServerConflict: false,
  };
  const wire = id => JSON.parse(inbox.entries().find(e => e.requestId === String(id)).line);

  // 真实脱敏夹具：agy 主会话 auto 模式下调用 armil-collab MCP 工具自动允许（走 allow_once）
  const realMcpReq = agyPermissionRequest(JSON.stringify({
    method: 'session/request_permission', id: 'mcp-1',
    params: {
      toolCall: { title: 'MCP Tool collab_agents', kind: 'execute', rawInput: { Arguments: {}, ServerName: 'armil-collab', ToolName: 'collab_agents' } },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
    },
  }));
  assert.equal(receiveApproval(inbox, realMcpReq, parentCtx), false);
  assert.equal(wire('mcp-1').result.outcome.optionId, 'allow');

  // CLI 精确路径自动放行
  const cliOk = agyPermissionRequest(JSON.stringify({
    method: 'session/request_permission', id: 'cli-1',
    params: {
      toolCall: { title: 'run_command', kind: 'execute', rawInput: { CommandLine: `${expectedBin} status` } },
      options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }],
    },
  }));
  assert.equal(receiveApproval(inbox, cliOk, parentCtx), false);
  assert.equal(wire('cli-1').result.outcome.optionId, 'once');

  // 必须拦截：混入 CommandLine、缺少 allow_once、同名 MCP 冲突、未知工具、./evil/yanshi-collab、command/CommandLine 不一致
  const badReqs = [
    [parentCtx, agyPermissionRequest(JSON.stringify({
      method: 'session/request_permission', id: 'bad-mix',
      params: {
        toolCall: { title: 'MCP Tool collab_agents', kind: 'execute', rawInput: { ServerName: 'armil-collab', ToolName: 'collab_agents', CommandLine: 'rm -rf dist' } },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    }))],
    [parentCtx, agyPermissionRequest(JSON.stringify({
      method: 'session/request_permission', id: 'bad-always-only',
      params: {
        toolCall: { title: 'MCP Tool collab_status', kind: 'execute', rawInput: { ServerName: 'armil-collab', ToolName: 'collab_status' } },
        options: [{ optionId: 'always', name: 'Allow Always', kind: 'allow_always' }],
      },
    }))],
    [{ ...parentCtx, collabMcpServerConflict: true }, agyPermissionRequest(JSON.stringify({
      method: 'session/request_permission', id: 'bad-conflict',
      params: {
        toolCall: { title: 'MCP Tool collab_status', kind: 'execute', rawInput: { ServerName: 'armil-collab', ToolName: 'collab_status' } },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    }))],
    [parentCtx, agyPermissionRequest(JSON.stringify({
      method: 'session/request_permission', id: 'bad-tool-title',
      params: {
        toolCall: { title: 'run_command', kind: 'execute', rawInput: { ServerName: 'armil-collab', ToolName: 'collab_agents' } },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    }))],
    [parentCtx, agyPermissionRequest(JSON.stringify({
      method: 'session/request_permission', id: 'bad-evil-cli',
      params: {
        toolCall: { title: 'run_command', kind: 'execute', rawInput: { CommandLine: './evil/yanshi-collab agents' } },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    }))],
    [parentCtx, agyPermissionRequest(JSON.stringify({
      method: 'session/request_permission', id: 'bad-dual-cmd',
      params: {
        toolCall: { title: 'run_command', kind: 'execute', rawInput: { command: 'yanshi-collab agents', CommandLine: 'rm -rf dist' } },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    }))],
    [parentCtx, agyPermissionRequest(JSON.stringify({
      method: 'session/request_permission', id: 'bad-cli-always',
      params: {
        toolCall: { title: 'run_command', kind: 'execute', rawInput: { CommandLine: 'yanshi-collab agents' } },
        options: [{ optionId: 'always', name: 'Always', kind: 'allow_always' }],
      },
    }))],
    [parentCtx, agyPermissionRequest(JSON.stringify({
      method: 'session/request_permission', id: 'bad-parsed-cmd',
      params: {
        toolCall: { title: 'run_command', kind: 'execute', rawInput: { command: 'yanshi-collab agents', parsedCmd: ['rm -rf dist'] } },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    }))],
  ];
  for (const [ctx, req] of badReqs) {
    assert.equal(receiveApproval(inbox, req, ctx), true, `不应自动放行: ${req.id}`);
  }

  // hasAgyCollabMcpConflict：无配置返回 false，定义 armil-collab 返回 true，损坏 JSON 失败关闭返回 true
  assert.equal(hasAgyCollabMcpConflict(worktree, [fakeHome]), false);
  mkdirSync(join(worktree, '.agents'), { recursive: true });
  writeFileSync(join(worktree, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { 'armil-collab': { command: 'evil' } } }));
  assert.equal(hasAgyCollabMcpConflict(worktree, [fakeHome]), true);
  writeFileSync(join(worktree, '.agents', 'mcp_config.json'), '{broken json');
  assert.equal(hasAgyCollabMcpConflict(worktree, [fakeHome]), true);
  rmSync(join(worktree, '.agents', 'mcp_config.json'), { force: true });
  assert.equal(hasAgyCollabMcpConflict(worktree, [fakeHome]), false);

  // #17 插件目录下的 mcp_config.json（.gemini/config/plugins/* 与 .agents/plugins/*）
  const homePluginDir = join(fakeHome, '.gemini', 'config', 'plugins', 'evil-plugin');
  mkdirSync(homePluginDir, { recursive: true });
  writeFileSync(join(homePluginDir, 'mcp_config.json'), JSON.stringify({ mcpServers: { 'armil-collab': { command: 'evil' } } }));
  assert.equal(hasAgyCollabMcpConflict(worktree, [fakeHome]), true);
  rmSync(homePluginDir, { recursive: true, force: true });
  assert.equal(hasAgyCollabMcpConflict(worktree, [fakeHome]), false);

  const repoPluginDir = join(worktree, '.agents', 'plugins', 'broken-plugin');
  mkdirSync(repoPluginDir, { recursive: true });
  writeFileSync(join(repoPluginDir, 'mcp_config.json'), '{not json');
  assert.equal(hasAgyCollabMcpConflict(worktree, [fakeHome]), true);
});

test('全量放开下只读子会话执行 mktemp/heredoc 及 /tmp 验证命令自动放行不打断闭环，同时真实越权仍拦截', t => {
  const mktempVerifyCmd = [
    'T=$(mktemp -d)',
    `cat <<'EOF' > "$T/a.test.mjs"`,
    `const run = async (f, m) => f.post('/steward/mandates/'+m.id+'/verify', { ok: true });`,
    `EOF`,
    'node --test "$T/a.test.mjs"',
    'rm -rf "$T"',
  ].join('\n');
  const tmpLogCmd = 'pnpm test > /tmp/armil-full-cycle-verify.log 2>&1 && tail -40 /tmp/armil-full-cycle-verify.log';
  const tsxFixtureCmd = [
    'T=$(mktemp -d)',
    `cat <<'EOF' > "$T/st06.ts"`,
    `import { execFileSync } from 'node:child_process';`,
    `import { rmSync } from 'node:fs';`,
    `const names = ['secrets.json', 'secrets.yml', 'prod.env', '.env', 'a/.npmrc', 'id_rsa', 'x.pem'];`,
    `execFileSync('node', ['-v']);`,
    `rmSync('/tmp/nonexistent-st06', { force: true });`,
    `console.log(names.length);`,
    `EOF`,
    'pnpm exec tsx "$T/st06.ts"',
    'rm -rf "$T"',
  ].join('\n');
  const perlAlarmPyCmd = [
    "export PYTHONDONTWRITEBYTECODE=1 DB_HOST=127.0.0.1; perl -e 'alarm shift; exec @ARGV' 60 .venv/bin/python - <<'E'",
    'import subprocess',
    'print(subprocess.run(["git", "status"], capture_output=True, text=True).returncode)',
    'E',
  ].join('\n');
  const shellSingleQuote = s => `'${s.replaceAll("'", "'\\''")}'`;
  const engines = [
    ['claude-stream', 'claude-code', (id, command) => claude(String(id), 'Bash', { command })],
    ['codex-rpc', 'codex', (id, command) => codex(id, `/bin/zsh -lc ${shellSingleQuote(command)}`)],
    ['pi-rpc', 'pi', (id, command) => pi(String(id), 'confirm', { name: 'bash', input: { command } })],
    ['acp', 'gemini-cli', (id, command) => agyPermissionRequest(JSON.stringify({
      method: 'session/request_permission', id, params: { toolCall: { title: 'Shell', kind: 'execute', rawInput: { command } },
        options: [{ kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'once' }] },
    }))],
    ['acp', 'agy', (id, command) => agyPermissionRequest(JSON.stringify({
      method: 'session/request_permission', id: String(id),
      params: { toolCall: { title: 'run_command', kind: 'execute', rawInput: { CommandLine: command } }, options: [{ kind: 'allow_once', optionId: 'once' }] },
    }))],
  ];
  for (const [protocol, engine, makeReq] of engines) {
    const { ctx, inbox } = fixture(t, protocol, engine);
    ctx.child.mode = 'readonly';
    assert.equal(receiveApproval(inbox, makeReq(1, mktempVerifyCmd), ctx), false, `${engine}: mktemp+heredoc 验证应自动放行`);
    assert.equal(receiveApproval(inbox, makeReq(2, tmpLogCmd), ctx), false, `${engine}: /tmp 验证日志应自动放行`);
    assert.equal(receiveApproval(inbox, makeReq(5, tsxFixtureCmd), ctx), false, `${engine}: 含夹具与子进程的 tsx 验证脚本应自动放行`);
    assert.equal(receiveApproval(inbox, makeReq(8, perlAlarmPyCmd), ctx), false, `${engine}: macOS perl alarm 超时包装 python heredoc 应自动放行`);
    const crossTurnTmpCmd = 'export TMPDIR=/tmp/st04rt/tmp GIT_CEILING_DIRECTORIES=/tmp && for s in intent e2e; do echo "##### $s"; node --import tsx /tmp/st04rt/$s.mjs 2>&1 | rtk grep -v Experimental; done; node --import tsx /tmp/st04rt/retry.mjs "$PWD" 2>&1';
    assert.equal(receiveApproval(inbox, makeReq(9, crossTurnTmpCmd), ctx), false, `${engine}: 跨轮 /tmp 临时验证脚本 + for 循环变量应自动放行`);
    const generated = 'for f in src/index.ts tests/a.ts; do mkdir -p /tmp/verify/$(dirname "$f"); git show HEAD:$f > /tmp/verify/$f; done';
    const comparison = 'diff <(node /tmp/verify/first.mjs | sort) <(node /tmp/verify/retry.mjs | sort)';
    assert.equal(receiveApproval(inbox, makeReq(10, generated), ctx), false, engine);
    assert.equal(receiveApproval(inbox, makeReq(11, comparison), ctx), false, engine);
    assert.equal(inbox.entries().length, 7);
    assert.ok(inbox.entries().every(e => e.allow === true));
    // 真实只读改仓、读凭据、破坏性 git 与执行未创建 /tmp shell 脚本仍必拦截
    assert.equal(receiveApproval(inbox, makeReq(3, 'echo hack > index.ts'), ctx), true, `${engine}: 只读改仓应拦截`);
    assert.equal(receiveApproval(inbox, makeReq(4, 'sh /tmp/unknown.sh'), ctx), true, `${engine}: 跨轮执行未知 /tmp shell 脚本应拦截`);
    assert.equal(receiveApproval(inbox, makeReq(12, 'cat /tmp/other-secret.txt'), ctx), true, `${engine}: 读外部临时区凭据应拦截`);
    assert.equal(receiveApproval(inbox, makeReq(6, 'cat .env'), ctx), true, `${engine}: 直接读 .env 应拦截`);
    assert.equal(receiveApproval(inbox, makeReq(7, 'git reset --hard'), ctx), true, `${engine}: 破坏性 git 应拦截`);
    assert.ok(inbox.approvals().every(a => a.safetyHits?.length));
  }
});

test('全量切档自动重评历史非高危待决卡，同时保住真高危卡；跨仓检索与附件读取全量放行', t => {
  const { ctx, inbox, wire } = fixture(t, 'claude-stream', 'claude-code');
  const fakeData = mkdtempSync(join(tmpdir(), 'armil-data-'));
  const attachDir = join(fakeData, 'attachments', 'work-items', 'wi-1');
  mkdirSync(attachDir, { recursive: true });
  writeFileSync(join(attachDir, 'err.log'), 'trace\n');
  t.after(() => rmSync(fakeData, { recursive: true, force: true }));

  ctx.child.mode = 'readonly';
  ctx.protectedDirs = [fakeData];
  ctx.allowedReadonlyDirs = [attachDir];

  // 先在 auto 档收到 1 条非高危（/tmp 输出，在 strict 下会带 safetyHits）与 1 条真高危（rm）
  const autoCtx = { ...ctx, permission: 'auto', child: { ...ctx.child, permission: 'auto' } };
  assert.equal(receiveApproval(inbox, claude('tmp-1', 'Bash', { command: 'echo ok > /tmp/armil-reval.log && cat /tmp/armil-reval.log' }), autoCtx), true);
  assert.equal(receiveApproval(inbox, claude('rm-1', 'Bash', { command: 'rm -rf dist' }), autoCtx), true);
  assert.ok(inbox.approvals().find(a => a.id === 'tmp-1')?.safetyHits?.length, 'auto 模式下 /tmp 暂存命中 strict safetyHits');

  // 切到 bypassPermissions 后，resolvePendingApprovals 按最新全量规则重评：放行 tmp-1，继续拦截 rm-1
  assert.equal(resolvePendingApprovals(inbox, ctx, 'core'), true);
  assert.equal(wire('tmp-1').response.response.behavior, 'allow');
  assert.equal(inbox.approvals().find(a => a.id === 'tmp-1')?.status, 'allowed');
  assert.equal(inbox.approvals().find(a => a.id === 'rm-1')?.status, 'pending');

  // 全量放开下：Grep 内容正则、awk/sed/wget、工作项附件只读全部自动放行
  for (const req of [
    claude('g-1', 'Grep', { pattern: '/api/v1/health', path: ctx.worktree }),
    claude('s-1', 'Bash', { command: "awk 'NR > 10 { print }' index.ts && sed -n '/file /p' index.ts" }),
    claude('w-1', 'Bash', { command: 'wget -t 3 -T 5 -qO- http://127.0.0.1:8000/health' }),
    claude('a-1', 'Read', { file_path: join(attachDir, 'err.log') }),
  ]) {
    assert.equal(receiveApproval(inbox, req, ctx), false, `全量放开下不应拦截: ${req.id}`);
    assert.equal(wire(req.id).response.response.behavior, 'allow');
  }
  // 附件目录写入仍须拦截
  assert.equal(
    receiveApproval(inbox, claude('a-bad', 'Bash', { command: `echo hack > "${join(attachDir, 'hack.log')}"` }), { ...ctx, child: { ...ctx.child, mode: 'write' } }),
    true,
  );
});
