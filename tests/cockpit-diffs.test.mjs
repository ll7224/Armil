import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseTaskCenterConfig } from '../src/task-center/config.ts';
import { openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AgentRegistry } from '../src/task-center/agents.ts';
import { TaskScheduler } from '../src/task-center/scheduler.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { AttemptInbox } from '../src/task-center/live-input.ts';
import { createRequire } from 'node:module';
import { processAlive } from '../src/task-center/process-identity.ts';
const snapshotRuntime = createRequire(import.meta.url)('../scripts/cockpit/local-snapshots.cjs');

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function until(check) {
  const end = Date.now() + 20_000;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error('Timed out waiting for round snapshot'); await new Promise(resolve => setTimeout(resolve, 20)); }
}
function repository(root) {
  const source = join(root, 'source'); mkdirSync(source);
  git(source, 'init'); git(source, 'config', 'user.email', 'probe@example.invalid'); git(source, 'config', 'user.name', 'Snapshot probe');
  writeFileSync(join(source, 'README.md'), 'original\n'); git(source, 'add', '.'); git(source, 'commit', '-m', 'fixture');
  return source;
}
function harness(t) {
  const root = mkdtempSync(join(tmpdir(), 'cockpit-diffs-')); const source = repository(root);
  const config = parseTaskCenterConfig({ executor: 'local', dataDir: join(root, 'data'), projects: [{ id: 'p', name: 'P', workspaceDir: source, maxConcurrency: 1 }],
    agents: [{ id: 'claude', role: 'Claude', capabilities: ['develop'], engine: 'claude-code', provider: 'anthropic', model: 'default', projects: ['p'] }] }, root);
  const { db } = openDatabase(join(root, 'core.db')); const store = new TaskStore(db);
  const agents = new AgentRegistry(config.agents, config.projects, [], {}, true);
  const local = new LocalStageExecutor({ dataDir: config.dataDir, worktreeDir: join(root, 'worktrees'),
    command: [process.execPath, resolve('tests/fixtures/cockpit-cli.cjs')], env: { CLAUDE_CONFIG_DIR: join(root, 'claude-home'), COCKPIT_FIXTURE_DELAY_MS: '20' } });
  const item = store.createWorkItem({ projectId: 'p', template: 'session', title: 'Snapshots', goal: '先读完，分轮记录改动', requestedAgents: { develop: 'claude' } });
  const stageId = store.listStageTasks(item.id)[0].id;
  const scheduler = new TaskScheduler(store, local, config.projects, { owner: 'snapshot-core', agents, leaseMs: 30_000, pollIntervalMs: 20, globalConcurrency: 1 });
  t.after(async () => { await scheduler.stop(); const stage = store.getStageTask(stageId); if (stage) await local.ensureStopped(stage).catch(() => {}); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return { root, source, config, local, store, scheduler, stageId, stage: () => store.getStageTask(stageId), session: () => local.session(store.getStageTask(stageId)) };
}

test('per-round diffs are incremental while total diff and saved trees include staged, dirty and untracked contents', async t => {
  const h = harness(t); h.scheduler.start(); await until(() => h.session().canAccept);
  const worktree = h.session().worktree;
  writeFileSync(join(worktree, 'first.txt'), 'first round\n');
  await h.local.sendInput(h.stage(), '完成第一项', 'admin');
  await until(() => h.session().rounds.length === 2 && h.session().canAccept);
  const first = h.local.diff(h.stage(), 2).current;
  assert.deepEqual(first.files.map(file => file.path), ['first.txt']);
  git(worktree, 'add', 'first.txt'); git(worktree, 'commit', '-m', 'agent commit');
  writeFileSync(join(worktree, 'README.md'), 'staged version\n'); git(worktree, 'add', 'README.md');
  writeFileSync(join(worktree, 'README.md'), 'working version\n');
  const unusualPath = 'second\tfile\n名字.txt'; writeFileSync(join(worktree, unusualPath), 'second round\n');
  const before = git(worktree, 'status', '--porcelain=v1');
  const stagedBefore = git(worktree, 'show', ':README.md');
  const headBefore = git(worktree, 'rev-parse', 'HEAD');
  await h.local.sendInput(h.stage(), '完成第二项', 'admin');
  await until(() => h.session().rounds.length === 3 && h.session().canAccept);
  const second = h.local.diff(h.stage(), 3).current;
  assert.deepEqual(second.files.map(file => file.path), ['README.md', unusualPath]);
  assert.equal(git(worktree, 'show', `${second.tree}:first.txt`), 'first round');
  assert.equal(git(worktree, 'show', `${second.tree}:README.md`), 'working version');
  assert.equal(git(worktree, 'show', `${second.tree}:${unusualPath}`), 'second round');
  const total = h.local.diff(h.stage()).current;
  assert.deepEqual(total.files.map(file => file.path), ['README.md', 'first.txt', unusualPath]);
  assert.equal(git(worktree, 'status', '--porcelain=v1'), before);
  assert.equal(git(worktree, 'show', ':README.md'), stagedBefore);
  assert.equal(git(worktree, 'rev-parse', 'HEAD'), headBefore);
  assert.equal(git(worktree, 'branch', '--show-current'), h.session().branch ?? '');
  assert.equal(readdirSync(join(h.config.dataDir, 'control', `${h.stageId}-a1`)).some(name => name.startsWith('snapshot-index-')), false);
  assert.equal(h.session().rounds[2].diff.files, 2);
  assert.deepEqual(h.session().rounds[2].diff.fileList.map(file => file.path), ['README.md', unusualPath]);
  git(worktree, 'gc', '--prune=now');
  assert.equal(git(worktree, 'show', `${first.tree}:first.txt`), 'first round', 'historical trees remain reachable through snapshot refs');
  const selected = h.local.diff(h.stage(), 3, unusualPath).current;
  assert.match(selected.patch, /second round/);
  assert.equal(selected.selectedFile, unusualPath);
  assert.throws(() => h.local.diff(h.stage(), 3, '../not-in-diff'), /不在这次改动/);
});

test('a force-staged ignored new binary is included with its working contents while ignored untracked files remain excluded', t => {
  const root = mkdtempSync(join(tmpdir(), 'snapshot-ignored-')); const worktree = repository(root);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(worktree, '.gitignore'), 'artifact.bin\nuntracked.bin\n'); git(worktree, 'add', '.gitignore'); git(worktree, 'commit', '-m', 'ignore fixture');
  writeFileSync(join(worktree, 'artifact.bin'), Buffer.from([0, 1, 2])); git(worktree, 'add', '-f', 'artifact.bin');
  writeFileSync(join(worktree, 'artifact.bin'), Buffer.from([0, 1, 3]));
  writeFileSync(join(worktree, 'untracked.bin'), Buffer.from([0, 1, 4]));
  const before = git(worktree, 'status', '--porcelain=v1');
  const snapshot = snapshotRuntime.captureTree(worktree, root);
  assert.deepEqual(execFileSync('git', ['-C', worktree, 'show', `${snapshot.tree}:artifact.bin`]), Buffer.from([0, 1, 3]));
  assert.deepEqual(execFileSync('git', ['-C', worktree, 'show', ':artifact.bin']), Buffer.from([0, 1, 2]));
  const files = snapshotRuntime.diffFiles(worktree, 'HEAD', snapshot.tree);
  assert.deepEqual(files.map(file => [file.path, file.binary]), [['artifact.bin', true]]);
  assert.equal(git(worktree, 'status', '--porcelain=v1'), before);
});

test('a huge per-file patch is explicitly truncated without adding a historical round', async t => {
  const h = harness(t); h.scheduler.start(); await until(() => h.session().canAccept);
  writeFileSync(join(h.session().worktree, 'large.txt'), 'line of code\n'.repeat(180_000));
  const view = h.local.diff(h.stage(), undefined, 'large.txt');
  assert.equal(view.current.truncated, true);
  assert.equal(view.current.patch.length, 2_000_000);
  assert.equal(view.rounds.length, 1);
  assert.equal(h.session().rounds.length, 1);
});

test('ledger write failure terminates the owned CLI before the relay exits and publishes an error receipt', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-ledger-failure-')); const worktree = repository(root);
  const dir = join(root, 'control', 'failure-a1'); mkdirSync(join(dir, 'receipts'), { recursive: true });
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'agy', worktree, base: git(worktree, 'rev-parse', 'HEAD') }));
  copyFileSync(resolve('scripts/cockpit/agent-os-relay'), join(dir, 'relay.cjs'));
  copyFileSync(resolve('scripts/cockpit/local-snapshots.cjs'), join(dir, 'local-snapshots.cjs'));
  const script = `require('readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);process.stdout.write(JSON.stringify({id:m.id,result:{stopReason:'end_turn'}})+'\\n');});`;
  const relay = spawn(process.execPath, [join(dir, 'relay.cjs'), dir, '--local', '--', process.execPath, '-e', script], { cwd: worktree, env: { ...process.env, AGENT_OS_RELAY_POLL_MS: '5' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => relay.once('exit', resolve));
  let stderr = ''; relay.stderr.on('data', bytes => { stderr += bytes; });
  t.after(async () => { if (relay.exitCode === null) relay.kill('SIGTERM'); await exited; rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const receiptPath = join(dir, 'receipts', 'state.json');
  await until(() => existsSync(receiptPath));
  const pid = JSON.parse(readFileSync(receiptPath, 'utf8')).pid;
  mkdirSync(join(dir, `round-snapshots.json.${relay.pid}.tmp`));
  const inbox = new AttemptInbox(dir);
  inbox.send(seq => JSON.stringify({ id: seq, method: 'session/prompt', params: {} }));
  await exited;
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  assert.equal(receipt.exitCode, 1);
  assert.ok(receipt.exitedAt);
  assert.match(receipt.error, /EISDIR/);
  assert.match(stderr, /无法继续保存会话/);
  assert.equal(processAlive(pid), false, 'the detached CLI cannot survive a snapshot-ledger failure');
});

test('reading current changes does not create a historical round', async t => {
  const h = harness(t); h.scheduler.start(); await until(() => h.session().canAccept);
  const worktree = h.session().worktree;
  const before = h.local.diff(h.stage()).rounds;
  writeFileSync(join(worktree, 'after-turn.txt'), 'not a completed round\n');
  const current = h.local.diff(h.stage()).current;
  assert.ok(current.files.some(file => file.path === 'after-turn.txt'), 'total reflects the current worktree, not the last completed round');
  assert.deepEqual(h.local.diff(h.stage()).rounds, before);
  assert.equal(h.session().rounds.length, 1);
  const ledger = join(h.config.dataDir, 'control', `${h.stageId}-a1`, 'round-snapshots.json');
  rmSync(ledger); // Older sessions have no boundary ledger; do not fabricate one on read.
  const missing = h.local.diff(h.stage(), 1);
  assert.equal(missing.current, undefined);
  assert.match(missing.reason, /没有保存完整快照/);
  assert.ok(h.local.diff(h.stage()).current.files.some(file => file.path === 'after-turn.txt'));
  assert.equal(existsSync(ledger), false);
});

test('the independent relay snapshots queued ACP rounds while core is down, without blocking cancel controls', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-snapshots-')); const worktree = repository(root);
  const dir = join(root, 'control', 'snapshot-a1'); mkdirSync(join(dir, 'receipts'), { recursive: true });
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'agy', worktree, base: git(worktree, 'rev-parse', 'HEAD') }));
  copyFileSync(resolve('scripts/cockpit/agent-os-relay'), join(dir, 'relay.cjs'));
  // New relays get the same standalone snapshot runtime as LocalStageExecutor.
  if (existsSync(resolve('scripts/cockpit/local-snapshots.cjs'))) copyFileSync(resolve('scripts/cockpit/local-snapshots.cjs'), join(dir, 'local-snapshots.cjs'));
  const script = `const fs=require('fs'); let active; require('readline').createInterface({input:process.stdin}).on('line',line=>{
    const m=JSON.parse(line); if(m.method==='session/prompt') {
      active={id:m.id,text:m.params.text}; if(m.params.text==='long') return;
      fs.writeFileSync('step.txt',m.params.text); process.stdout.write(JSON.stringify({id:m.id,result:{stopReason:'end_turn'}})+'\\n');
    } else if(m.method==='session/cancel' && active) { process.stdout.write(JSON.stringify({id:active.id,result:{stopReason:'cancelled'}})+'\\n'); active=undefined; }
  }).on('close',()=>process.exit(0));`;
  const relay = spawn(process.execPath, [join(dir, 'relay.cjs'), dir, '--local', '--', process.execPath, '-e', script], { cwd: worktree, env: { ...process.env, AGENT_OS_RELAY_POLL_MS: '5' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => relay.once('exit', resolve));
  t.after(async () => { if (relay.exitCode === null) relay.kill('SIGTERM'); await exited; rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const inbox = new AttemptInbox(dir);
  inbox.send(seq => JSON.stringify({ id: seq, method: 'session/prompt', params: { text: 'long' } }));
  inbox.send(seq => JSON.stringify({ id: seq, method: 'session/prompt', params: { text: 'first' } }));
  inbox.send(JSON.stringify({ method: 'session/cancel', params: {} }));
  inbox.send(seq => JSON.stringify({ id: seq, method: 'session/prompt', params: { text: 'second' } }));
  let output = ''; relay.stdout.on('data', bytes => { output += bytes; });
  await until(() => output.trim().split('\n').length === 3);
  const ledgerPath = join(dir, 'round-snapshots.json');
  assert.ok(existsSync(ledgerPath), 'rounds are saved by relay even without a core follower');
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.equal(ledger.rounds.length, 3);
  assert.equal(git(worktree, 'show', `${ledger.rounds[1].tree}:step.txt`), 'first');
  assert.equal(git(worktree, 'show', `${ledger.rounds[2].tree}:step.txt`), 'second');
  await until(() => inbox.acked() === 4);
  inbox.close(); await exited;
});

test('Claude prompt callbacks preserve separate trees when a result and the next callback share a stdout chunk', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-claude-boundaries-')); const worktree = repository(root);
  const dir = join(root, 'control', 'claude-a1'); mkdirSync(join(dir, 'receipts'), { recursive: true });
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'claude-code', worktree, base: git(worktree, 'rev-parse', 'HEAD') }));
  copyFileSync(resolve('scripts/cockpit/agent-os-relay'), join(dir, 'relay.cjs'));
  copyFileSync(resolve('scripts/cockpit/local-snapshots.cjs'), join(dir, 'local-snapshots.cjs'));
  const script = `const fs=require('fs');let hookId,waiting,number=0;const queue=[];
    const hook=()=>({type:'control_request',request_id:'hook-'+(++number),request:{subtype:'hook_callback',callback_id:hookId,input:{hook_event_name:'UserPromptSubmit'}}});
    const emit=rows=>process.stdout.write(rows.map(row=>JSON.stringify(row)).join('\\n')+'\\n');
    require('readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
      if(m.type==='control_request'){hookId=m.request.hooks.UserPromptSubmit[0].hookCallbackIds[0];emit([{type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{}}}]);}
      else if(m.type==='user'){queue.push(m.text);if(!waiting)waiting=queue.shift();if(number===0&&queue.length)emit([hook()]);}
      else if(m.type==='control_response'){fs.writeFileSync('phase.txt',waiting);const rows=[{type:'result',result:waiting,is_error:false}];waiting=queue.shift();if(waiting)rows.push(hook());emit(rows);}
    }).on('close',()=>process.exit(0));`;
  const relay = spawn(process.execPath, [join(dir, 'relay.cjs'), dir, '--local', '--', process.execPath, '-e', script], { cwd: worktree, env: { ...process.env, AGENT_OS_RELAY_POLL_MS: '5' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => relay.once('exit', resolve));
  let output = ''; relay.stdout.on('data', bytes => { output += bytes; });
  t.after(async () => { if (relay.exitCode === null) relay.kill('SIGTERM'); await exited; rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const inbox = new AttemptInbox(dir);
  inbox.send(JSON.stringify({ type: 'user', text: 'FIRST' }));
  inbox.send(JSON.stringify({ type: 'user', text: 'SECOND' }));
  await until(() => output.split('\n').filter(line => { try { return JSON.parse(line).type === 'result'; } catch { return false; } }).length === 2);
  const ledger = JSON.parse(readFileSync(join(dir, 'round-snapshots.json'), 'utf8'));
  assert.equal(ledger.rounds.length, 2);
  assert.equal(git(worktree, 'show', `${ledger.rounds[0].tree}:phase.txt`), 'FIRST');
  assert.equal(git(worktree, 'show', `${ledger.rounds[1].tree}:phase.txt`), 'SECOND');
  inbox.close(); await exited;
});

/** 起一个独立 relay + 内联假 Claude，返回控制目录、输出与退出码 */
function claudeRelay(t, script) {
  const root = mkdtempSync(join(tmpdir(), 'relay-claude-local-command-')); const worktree = repository(root);
  const dir = join(root, 'control', 'claude-a1'); mkdirSync(join(dir, 'receipts'), { recursive: true });
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ engine: 'claude-code', worktree, base: git(worktree, 'rev-parse', 'HEAD') }));
  copyFileSync(resolve('scripts/cockpit/agent-os-relay'), join(dir, 'relay.cjs'));
  copyFileSync(resolve('scripts/cockpit/local-snapshots.cjs'), join(dir, 'local-snapshots.cjs'));
  const relay = spawn(process.execPath, [join(dir, 'relay.cjs'), dir, '--local', '--', process.execPath, '-e', script], { cwd: worktree, env: { ...process.env, AGENT_OS_RELAY_POLL_MS: '5' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => relay.once('exit', resolve));
  const io = { out: '', err: '' };
  relay.stdout.on('data', bytes => { io.out += bytes; }); relay.stderr.on('data', bytes => { io.err += bytes; });
  t.after(async () => { if (relay.exitCode === null) relay.kill('SIGTERM'); await exited; rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const results = () => io.out.split('\n').filter(line => { try { return JSON.parse(line).type === 'result'; } catch { return false; } });
  return { dir, worktree, io, exited, results, inbox: new AttemptInbox(dir) };
}

test('Claude local commands such as /compact pass without a prompt callback and add no snapshot round', async t => {
  // 真实 Claude 的本地命令（/compact、/clear、/context、/cost）不触发 UserPromptSubmit，只有 <synthetic> 的 assistant 输出；
  // 核心回放不把命令算作轮次，所以 relay 也不能为它记快照，否则之后每轮的改动都会错位。
  const script = `const fs=require('fs');let hookId,waiting,number=0;
    const emit=rows=>process.stdout.write(rows.map(row=>JSON.stringify(row)).join('\\n')+'\\n');
    require('readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
      if(m.type==='control_request'){hookId=m.request.hooks.UserPromptSubmit[0].hookCallbackIds[0];emit([{type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{}}}]);}
      else if(m.type==='user'&&m.text==='/context'){emit([{type:'system',subtype:'init',session_id:'s'},
        {type:'assistant',message:{model:'<synthetic>',role:'assistant',content:[{type:'text',text:'## Context Usage'}]},parent_tool_use_id:null,local_command_source:'<local-command-stdout>## Context Usage</local-command-stdout>'},
        {type:'result',subtype:'success',result:'',is_error:false}]);}
      else if(m.type==='user'&&m.text.startsWith('/')){emit([{type:'system',subtype:'status',status:'compacting'},{type:'system',subtype:'compact_boundary',compact_metadata:{trigger:'manual',pre_tokens:9,post_tokens:1}},
        {type:'user',message:{role:'user',content:'summary'},isSynthetic:true},{type:'system',subtype:'init',session_id:'s'},
        {type:'user',message:{role:'user',content:'<local-command-stdout>Compacted </local-command-stdout>'},isReplay:true},{type:'result',subtype:'success',result:'',is_error:false}]);}
      else if(m.type==='user'){waiting=m.text;emit([{type:'control_request',request_id:'hook-'+(++number),request:{subtype:'hook_callback',callback_id:hookId,input:{hook_event_name:'UserPromptSubmit'}}}]);}
      else if(m.type==='control_response'){fs.writeFileSync('phase.txt',waiting);emit([{type:'assistant',message:{content:[{type:'text',text:waiting}]}},{type:'result',result:waiting,is_error:false}]);}
    }).on('close',()=>process.exit(0));`;
  const h = claudeRelay(t, script);
  h.inbox.send(JSON.stringify({ type: 'user', text: 'FIRST' }));
  await until(() => h.results().length === 1);
  h.inbox.send(JSON.stringify({ type: 'user', text: '/context' }));
  await until(() => h.results().length === 2);
  h.inbox.send(JSON.stringify({ type: 'user', text: '/compact' }));
  await until(() => h.results().length === 3);
  h.inbox.send(JSON.stringify({ type: 'user', text: 'SECOND' }));
  await until(() => h.results().length === 4);
  const ledger = JSON.parse(readFileSync(join(h.dir, 'round-snapshots.json'), 'utf8'));
  assert.deepEqual(ledger.rounds.map(round => round.key), ['claude:1', 'claude:2']);
  assert.equal(git(h.worktree, 'show', `${ledger.rounds[0].tree}:phase.txt`), 'FIRST');
  assert.equal(git(h.worktree, 'show', `${ledger.rounds[1].tree}:phase.txt`), 'SECOND');
  h.inbox.close();
  assert.equal(await h.exited, 0, h.io.err);
});

test('a Claude round with model output but no prompt callback still stops the relay', async t => {
  const script = `const emit=rows=>process.stdout.write(rows.map(row=>JSON.stringify(row)).join('\\n')+'\\n');
    require('readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
      if(m.type==='control_request')emit([{type:'control_response',response:{subtype:'success',request_id:m.request_id,response:{}}}]);
      else if(m.type==='user')emit([{type:'assistant',message:{content:[{type:'text',text:m.text}]}},{type:'result',result:m.text,is_error:false}]);
    });`;
  const h = claudeRelay(t, script);
  h.inbox.send(JSON.stringify({ type: 'user', text: 'FIRST' }));
  assert.equal(await h.exited, 1);
  assert.match(readFileSync(join(h.dir, 'receipts', 'state.json'), 'utf8'), /没有触发 UserPromptSubmit/);
});
