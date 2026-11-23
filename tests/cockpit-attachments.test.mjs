// 驾驶舱会话附件：上传存储、三个引擎的协议行、真实 relay 下开会话与发消息带附件、HTTP 接口。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { stageLogPath } from '../src/task-center/docker-executor.ts';
import { AttemptInbox, claudeUserLine } from '../src/task-center/live-input.ts';
import { agyPromptLine } from '../src/task-center/agy-live.ts';
import { codexSendText } from '../src/task-center/codex-live.ts';
import { AttachmentStore, MAX_IMAGE_BYTES, attachmentNote, sanitizeAttachmentName, sniffImageType } from '../src/task-center/attachments.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { UsageLedger } from '../src/task-center/usage-ledger.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { CockpitSchema, buildOpenApiDocument } from '../src/task-center/api-contract.ts';

/** 1×1 透明 PNG */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function until(fn) {
  const end = Date.now() + 8000;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error('Timed out waiting for cockpit state');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
function gitFixture(root) {
  const source = join(root, 'source'); mkdirSync(source);
  git(source, 'init'); git(source, 'config', 'user.email', 'probe@example.invalid'); git(source, 'config', 'user.name', 'Cockpit probe');
  writeFileSync(join(source, 'README.md'), 'original\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'fixture');
  return source;
}
function localConfig(root, source) {
  return parseTaskCenterConfig({ executor: 'local', dataDir: join(root, 'data'), projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 2 }],
    agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p'] }] }, root);
}

test('attachment store sniffs images by header, dedupes by content and keeps names safe', t => {
  const root = mkdtempSync(join(tmpdir(), 'attachments-store-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new AttachmentStore(root);
  // 声明成任意类型的 PNG 仍按文件头认成图片
  const image = store.save('', 'application/octet-stream', PNG);
  assert.equal(image.kind, 'image'); assert.equal(image.mediaType, 'image/png'); assert.equal(image.name, '附件.png');
  assert.equal(store.save('截图.png', 'image/png', PNG).id, image.id, 'same content keeps one id');
  assert.equal(store.get(image.id).name, '截图.png', 'the latest upload names the content');
  // 声明为图片却认不出文件头的不当图片送给模型
  const fake = store.save('fake.png', 'image/png', Buffer.from('not an image'));
  assert.equal(fake.kind, 'file'); assert.equal(fake.mediaType, 'application/octet-stream');
  const svg = store.save('icon.svg', 'image/svg+xml', Buffer.from('<svg/>'));
  assert.equal(svg.kind, 'file'); assert.equal(svg.mediaType, 'image/svg+xml');
  const pdf = store.save('../../etc/报告.pdf', 'application/pdf; charset=binary', Buffer.from('%PDF-1.4'));
  assert.equal(pdf.name, '报告.pdf'); assert.equal(pdf.mediaType, 'application/pdf');
  assert.equal(sanitizeAttachmentName('a\u0000b\\..\\.hidden', 'text/plain'), 'hidden');
  assert.equal(sniffImageType(Buffer.from('GIF89a......')), 'image/gif');
  assert.equal(sniffImageType(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.throws(() => store.save('empty', 'text/plain', Buffer.alloc(0)), /空的/);
  const big = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]);
  assert.throws(() => store.save('big.png', 'image/png', big), error => error.status === 413);
  assert.throws(() => store.resolve(['0'.repeat(64)]), error => error.status === 404);
  assert.equal(store.get('../meta'), undefined, 'ids are content hashes only');
  // 复制进工作项目录：内容 id 前缀避免同名覆盖，重复交付不重复复制
  const [delivered] = store.deliver('w1', [store.get(image.id)]);
  assert.equal(delivered.path, join(root, 'attachments', 'work-items', 'w1', `${image.id.slice(0, 8)}-截图.png`));
  assert.deepEqual(readFileSync(delivered.path), PNG);
  assert.deepEqual(store.deliver('w1', [store.get(image.id)])[0].path, delivered.path);
  assert.match(attachmentNote([delivered]), new RegExp(`截图\\.png（image/png，${PNG.length} B）：${delivered.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  // resolveAvailable：按优先顺序保留最多 10 个，跳过已清理的附件且保留原文件名
  const extra = Array.from({ length: 12 }, (_, index) => store.save(`doc-${index}.txt`, 'text/plain', Buffer.from(`body-${index}`)));
  const missing = { id: 'f'.repeat(64), name: 'gone.txt', mediaType: 'text/plain', size: 3, kind: 'file' };
  const picked = store.resolveAvailable([missing, { ...extra[0], name: 'round-name.txt' }, ...extra]);
  assert.equal(picked.length, 10);
  assert.equal(picked[0].name, 'round-name.txt');
  assert.ok(!picked.some(item => item.id === missing.id));
});

test('attachment store prunes unreferenced blobs after 30 days while keeping recently resolved blobs', t => {
  const root = mkdtempSync(join(tmpdir(), 'attachments-prune-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let clock = Date.parse('2026-10-01T00:00:00Z');
  const store = new AttachmentStore(root, () => clock);
  const old = store.save('old.txt', 'text/plain', Buffer.from('stale'));
  const kept = store.save('kept.txt', 'text/plain', Buffer.from('active'));
  const staleTime = new Date(clock);
  utimesSync(join(root, 'attachments', 'blobs', old.id), staleTime, staleTime);
  utimesSync(join(root, 'attachments', 'blobs', kept.id), staleTime, staleTime);

  clock += 29 * 24 * 60 * 60 * 1000;
  assert.equal(store.resolve([kept.id])[0].id, kept.id);
  clock += 2 * 24 * 60 * 60 * 1000;
  store.save('trigger.txt', 'text/plain', Buffer.from('trigger'));
  assert.equal(store.get(old.id), undefined, 'unreferenced 31-day blob is pruned on upload');
  assert.equal(store.get(kept.id)?.id, kept.id, 'blob refreshed by resolve() survives prune');
});

test('each engine receives images in its native shape with text first', () => {
  const claude = JSON.parse(claudeUserLine('看图', [{ mediaType: 'image/png', data: 'AAA' }]));
  assert.deepEqual(claude.message.content, [{ type: 'text', text: '看图' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } }]);
  assert.deepEqual(JSON.parse(claudeUserLine('只有字')).message.content, [{ type: 'text', text: '只有字' }], 'text-only messages are unchanged');
  const agy = JSON.parse(agyPromptLine(3, 's1', '看图', [{ mediaType: 'image/jpeg', data: 'BBB' }]));
  assert.deepEqual(agy.params.prompt, [{ type: 'text', text: '看图' }, { type: 'image', mimeType: 'image/jpeg', data: 'BBB' }]);
  const dir = mkdtempSync(join(tmpdir(), 'attachments-codex-'));
  try {
    const inbox = new AttemptInbox(dir);
    inbox.send('{}', { kind: 'protocol' });
    writeFileSync(join(dir, 'codex.json'), JSON.stringify({ threadId: 't1', turnId: 'turn-1', settledStartSeq: 0 }));
    const attachment = { id: 'a'.repeat(64), name: 'x.png', mediaType: 'image/png', size: 3, kind: 'image', path: '/tmp/x.png' };
    const file = { ...attachment, id: 'b'.repeat(64), name: 'x.pdf', mediaType: 'application/pdf', kind: 'file', path: '/tmp/x.pdf' };
    const seq = codexSendText(inbox, dir, '看图', 'admin', 'on-request', '看图', undefined, undefined, [attachment, file]);
    const entry = inbox.entries().find(candidate => candidate.seq === seq);
    // 文件只在正文的附件说明里给路径；图片以 localImage 交路径
    assert.deepEqual(JSON.parse(entry.line).params.input, [{ type: 'text', text: '看图' }, { type: 'localImage', path: '/tmp/x.png' }]);
    assert.deepEqual(entry.attachments.map(item => item.name), ['x.png', 'x.pdf']);
    assert.equal(entry.attachments[0].path, undefined, 'inbox metadata never carries local paths');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a Claude session delivers goal and message attachments through the real relay', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-attachments-'));
  const source = gitFixture(root);
  const config = localConfig(root, source);
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const argsFile = join(root, 'args.jsonl');
  const local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'), command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')], env: { COCKPIT_ARGS_FILE: argsFile, COCKPIT_FIXTURE_DELAY_MS: '20' } });
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'attach-core', agents: new AgentRegistry(config.agents, config.projects, [], {}, true), leaseMs: 1000, pollIntervalMs: 50, globalConcurrency: 2 });
  const attachments = new AttachmentStore(config.dataDir);
  const tokens = new AdminTokenStore(db); const token = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects: config.projects, ledger: new UsageLedger(db), controls: scheduler, liveInput: local, attachments,
    cockpit: { executor: local, projectId: 'p', agents: config.agents } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await scheduler.stop();
    for (const item of store.listWorkItems()) for (const stage of store.listStageTasks(item.id)) await local.ensureStopped(stage);
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const request = async (path, body) => {
    const response = await fetch(`${base}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const upload = async (name, type, bytes) => {
    const response = await fetch(`${base}/attachments`, { method: 'POST', body: bytes,
      headers: { authorization: `Bearer ${token}`, 'content-type': type, 'x-attachment-name': encodeURIComponent(name) } });
    return { status: response.status, body: await response.json() };
  };
  const image = await upload('报错截图.png', 'image/png', PNG);
  assert.equal(image.status, 201); assert.equal(image.body.kind, 'image');
  const log = await upload('build.log', 'text/plain', Buffer.from('error: boom\n'));
  assert.equal(log.body.kind, 'file');
  const preview = await fetch(`${base}/attachments/${image.body.id}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(preview.headers.get('content-type'), 'image/png'); assert.deepEqual(Buffer.from(await preview.arrayBuffer()), PNG);
  const download = await fetch(`${base}/attachments/${log.body.id}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(download.headers.get('content-type'), 'application/octet-stream', 'non-images are never served as renderable content');
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.equal((await fetch(`${base}/attachments`, { method: 'POST', body: PNG })).status, 401, 'upload requires the admin token');

  assert.equal((await request('/work-items', { projectId: 'p', title: '非会话', goal: 'x', attachments: [image.body.id] })).status, 400, 'attachments are cockpit-only');
  assert.equal((await request('/work-items', { projectId: 'p', template: 'session', title: 'x', goal: 'x', agents: { develop: 'claude' }, attachments: ['c'.repeat(64)] })).status, 404);
  const created = await request('/work-items', { projectId: 'p', template: 'session', title: '看截图', goal: '按截图修复', agents: { develop: 'claude' }, attachments: [image.body.id, log.body.id] });
  assert.equal(created.status, 201);
  assert.deepEqual(store.listWorkItems()[0].attachments.map(item => item.name), ['报错截图.png', 'build.log'], 'publish keeps the attachment metadata on the work item');
  const item = store.listWorkItems()[0]; const [stage] = store.listStageTasks(item.id);
  scheduler.start();
  await until(() => local.session(store.getStageTask(stage.id)).rounds[0]?.state === 'review');

  const workItemDir = join(config.dataDir, 'attachments', 'work-items', item.id);
  const args = readFileSync(argsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))[0];
  assert.equal(args[args.indexOf('--add-dir') + 1], workItemDir, 'Claude Code can read the work item attachments without approvals');
  assert.deepEqual(readdirSync(workItemDir).sort(), [`${image.body.id.slice(0, 8)}-报错截图.png`, `${log.body.id.slice(0, 8)}-build.log`].sort());
  const firstUser = readFileSync(stageLogPath(config.dataDir, stage.id, 1), 'utf8').split('\n').map(line => { try { return JSON.parse(line); } catch { return undefined; } })
    .find(event => event?.type === 'user' && Array.isArray(event.message?.content) && event.message.content[0]?.type === 'text');
  assert.deepEqual(firstUser.message.content.slice(1), [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } }]);
  assert.match(firstUser.message.content[0].text, /附件（已保存在本机/);
  assert.ok(firstUser.message.content[0].text.includes(join(workItemDir, `${log.body.id.slice(0, 8)}-build.log`)), 'files are handed over as absolute paths');

  // 只带附件、不写正文的消息
  assert.equal((await request(`/stages/${stage.id}/input`, { body: '' })).status, 400);
  const sent = await request(`/stages/${stage.id}/input`, { body: '', attachments: [log.body.id] });
  assert.equal(sent.status, 202);
  await until(() => local.session(store.getStageTask(stage.id)).rounds[1]?.state === 'review');
  const view = (await request('/cockpit')).body;
  CockpitSchema.parse(view);
  const rounds = view.items[0].session.rounds;
  assert.equal(rounds[0].inputs[0].text, '按截图修复', 'the replay shows what the person wrote, not the attachment note');
  assert.deepEqual(rounds[0].inputs[0].attachments.map(item => [item.name, item.kind]), [['报错截图.png', 'image'], ['build.log', 'file']]);
  assert.equal(rounds[1].inputs[0].text, '');
  assert.deepEqual(rounds[1].inputs[0].attachments.map(item => item.id), [log.body.id]);
  assert.ok(!JSON.stringify(view).includes(PNG.toString('base64')), 'session views never carry image payloads');
  // 假 CLI 会把收到的消息原样写进结论，所以只核对输入本身
  assert.ok(!JSON.stringify(rounds.map(round => round.inputs)).includes(workItemDir), 'replayed inputs never carry local attachment paths');
  const event = store.listEventsAfter(0, 1000).find(candidate => candidate.type === 'stage_task.input');
  assert.equal(event.payload.body, '（附件：build.log）');
  assert.ok(buildOpenApiDocument().paths['/api/v1/attachments']);
  assert.ok(existsSync(workItemDir));
});

test('a session work item keeps both its chosen model and its attachments (v51 model + v52 attachments)', t => {
  const root = mkdtempSync(join(tmpdir(), 'attachments-model-'));
  const { db } = openDatabase(join(root, 'core.db'));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const store = new TaskStore(db);
  const attachment = { id: 'e'.repeat(64), name: 'a.png', mediaType: 'image/png', size: 1, kind: 'image' };
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: 't', goal: 'g', requestedAgents: { develop: 'claude' },
    permissionMode: 'auto', model: 'claude-sonnet-4-6', attachments: [{ ...attachment, path: '/private/should-not-persist' }] });
  const saved = store.getWorkItem(item.id);
  assert.equal(saved.model, 'claude-sonnet-4-6');
  assert.equal(saved.permissionMode, 'auto');
  assert.deepEqual(saved.attachments, [attachment], 'only public metadata is stored');
  assert.equal(saved.status, 'pending');
});

test('Codex and agy sessions deliver goal and message attachments through the real relay', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-attachments-engines-'));
  const source = gitFixture(root);
  const config = parseTaskCenterConfig({ executor: 'local', dataDir: join(root, 'data'), projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 2 }],
    agents: [
      { id: 'codex', role: 'Codex', capabilities: ['develop'], engine: 'codex', provider: 'openai', model: 'default', projects: ['p'] },
      { id: 'agy', role: 'agy', capabilities: ['develop'], engine: 'agy', provider: 'google', model: 'default', projects: ['p'] },
    ] }, root);
  const { db } = openDatabase(join(root, 'core.db'));
  const store = new TaskStore(db);
  const local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'),
    codexCommand: [process.execPath, resolve('tests/fixtures/codex-app-server.cjs')],
    agyCommand: [process.execPath, resolve('tests/fixtures/agy-acp.cjs')],
    env: { HOME: join(root, 'home'), CODEX_HOME: join(root, 'home', '.codex'), GEMINI_API_KEY: 'fixture-key' } });
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'attach-engines', agents: new AgentRegistry(config.agents, config.projects, [], {}, true), leaseMs: 1000, pollIntervalMs: 50, globalConcurrency: 2 });
  const attachments = new AttachmentStore(config.dataDir);
  const tokens = new AdminTokenStore(db); const token = tokens.issue();
  const server = createTaskCenterServer({ store, tokens, projects: config.projects, ledger: new UsageLedger(db), controls: scheduler, liveInput: local, attachments,
    cockpit: { executor: local, projectId: 'p', agents: config.agents }, engineOf: id => config.agents.find(agent => agent.id === id)?.engine });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await scheduler.stop();
    for (const item of store.listWorkItems()) for (const stage of store.listStageTasks(item.id)) await local.ensureStopped(stage);
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const request = async (path, body) => {
    const response = await fetch(`${base}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const img = attachments.save('shot.png', 'image/png', PNG);
  const doc = attachments.save('spec.txt', 'text/plain', Buffer.from('spec\n'));
  const codexItem = (await request('/work-items', { projectId: 'p', template: 'session', title: 'Codex 附件', goal: '看图修 Codex', agents: { develop: 'codex' }, attachments: [img.id] })).body;
  const agyItem = (await request('/work-items', { projectId: 'p', template: 'session', title: 'agy 附件', goal: '看图修 agy', agents: { develop: 'agy' }, attachments: [img.id] })).body;
  const codexStage = store.listStageTasks(codexItem.id)[0];
  const agyStage = store.listStageTasks(agyItem.id)[0];
  scheduler.start();

  await until(() => local.session(store.getStageTask(codexStage.id)).rounds[0]?.state === 'review');
  await until(() => local.session(store.getStageTask(agyStage.id)).rounds[0]?.state === 'review');
  assert.equal((await request(`/stages/${codexStage.id}/input`, { body: '', attachments: [doc.id] })).status, 202);
  assert.equal((await request(`/stages/${agyStage.id}/input`, { body: '', attachments: [img.id, doc.id] })).status, 202);
  await until(() => local.session(store.getStageTask(codexStage.id)).rounds[1]?.state === 'review');
  await until(() => local.session(store.getStageTask(agyStage.id)).rounds[1]?.state === 'review');

  const codexInbox = new AttemptInbox(join(config.dataDir, 'control', `${codexStage.id}-a1`)).entries().filter(e => e.method === 'turn/start');
  assert.deepEqual(JSON.parse(codexInbox[0].line).params.input[1], { type: 'localImage', path: join(config.dataDir, 'attachments', 'work-items', codexItem.id, `${img.id.slice(0, 8)}-shot.png`) });
  assert.ok(JSON.parse(codexInbox[1].line).params.input[0].text.includes(`${doc.id.slice(0, 8)}-spec.txt`));

  const agyInbox = new AttemptInbox(join(config.dataDir, 'control', `${agyStage.id}-a1`)).entries().filter(e => e.method === 'session/prompt');
  assert.deepEqual(JSON.parse(agyInbox[0].line).params.prompt[1], { type: 'image', mimeType: 'image/png', data: PNG.toString('base64') });
  assert.deepEqual(JSON.parse(agyInbox[1].line).params.prompt[1], { type: 'image', mimeType: 'image/png', data: PNG.toString('base64') });
  assert.ok(JSON.parse(agyInbox[1].line).params.prompt[0].text.includes(`${doc.id.slice(0, 8)}-spec.txt`));

  const view = (await request('/cockpit')).body;
  CockpitSchema.parse(view);
  assert.ok(!JSON.stringify(view).includes(PNG.toString('base64')), 'cockpit views never carry base64 image payloads');
});
