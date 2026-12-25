import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttemptInbox, claudeApprovalRequest } from '../src/task-center/live-input.ts';
import { codexServerRequest } from '../src/task-center/codex-live.ts';
import { agyPermissionRequest } from '../src/task-center/agy-live.ts';
import { piPermissionRequest } from '../src/task-center/engines/drivers/pi-rpc-driver.ts';
import { receiveApproval, resolvePendingApprovals } from '../src/task-center/delegation-approvals.ts';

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
  assert.equal(receiveApproval(inbox, claude('d', 'Edit', { file_path: '../outside.ts' }), ctx), true);
  ctx.child.mode = 'readonly';
  assert.equal(receiveApproval(inbox, claude('e', 'Write', { file_path: 'index.ts' }), ctx), true);
  assert.ok(inbox.approvals().every(a => a.safetyHits?.length));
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
      ['touch src/validator.ts'], ['printf ok>>"validator.ts"', 'src']]) {
      assert.equal(receiveApproval(inbox, request(String(++id), { command, cwd }), ctx), false, engine + ': ' + command);
    }
    assert.deepEqual(inbox.entries().map(e => e.allow), [true, true, true, true]);
    for (const [command, cwd] of [['echo no > src/other.ts'], ['echo no>src/other.ts'], ['touch src/other.ts'],
      ['tee src/validator.ts src/other.ts'], ['touch validator.ts', 'other'], ['cp src/validator.ts other.ts'],
      ['git diff --output=other.ts'], ['touch "src/validator.ts>src/validator.ts"'], ['echo no > "$file"'], ['node script.js'], ['cd src && touch other.ts']]) {
      assert.equal(receiveApproval(inbox, request(String(++id), { command, cwd }), ctx), true, engine + ': ' + command);
    }
    assert.ok(inbox.approvals().every(a => a.safetyHits?.some(hit => hit.label === '方案写入范围')));
    inbox.recordRequest(request(String(++id), { command: 'touch src/other.ts' }));
    assert.equal(resolvePendingApprovals(inbox, ctx, 'core'), false);
    assert.equal(inbox.entries().length, 4);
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
