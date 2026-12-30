import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { MIGRATIONS, openDatabase } from '../src/task-center/db.ts';
import { TaskStore } from '../src/task-center/store.ts';
import { AdminTokenStore } from '../src/task-center/auth.ts';
import { createTaskCenterServer } from '../src/task-center/http.ts';
import { EngineAccountRegistry } from '../src/task-center/engine-account-registry.ts';
import { AccountPoolSelector } from '../src/task-center/account-pool.ts';
import { managedAccountDir } from '../src/task-center/account-isolation.ts';
import { agyOAuthTokenPath, parseStoredTokenIdentity } from '../src/task-center/agy-auth.ts';
import { claudeLoginIdentity, codexLoginIdentity } from '../src/task-center/account-auth.ts';
import { LocalStageExecutor } from '../src/task-center/local-executor.ts';
import { CollabBrainStore } from '../src/task-center/collab-brain-store.ts';
import { CollabDreamRunner } from '../src/task-center/collab-dream-runner.ts';
import { DreamSubscriptions } from '../src/task-center/collab-dream-subscriptions.ts';

function setup(t, engine = 'codex', getIdleStatus = () => ({ idle: true, idleMs: 3600_000 }), now = Date.now) {
  const dataDir = mkdtempSync(join(tmpdir(), 'armil-subscription-'));
  const home = join(dataDir, 'home');
  mkdirSync(home);
  const hostEnv = { HOME: home, PATH: process.env.PATH, OPENAI_API_KEY: 'not-for-dream', ANTHROPIC_BASE_URL: 'https://example.invalid', GEMINI_API_KEY: 'not-for-dream' };
  const { db } = openDatabase(join(dataDir, 'test.db'));
  const log = join(dataDir, 'calls');
  const bin = join(dataDir, 'fake-cli');
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2), env = process.env;
const engine = ${JSON.stringify(engine)}, log = ${JSON.stringify(log)};
const mode = fs.existsSync(log+'.mode') ? fs.readFileSync(log+'.mode','utf8') : 'normal';
const auth = args.includes('status');
const stdin = fs.readFileSync(0,'utf8');
fs.appendFileSync(log, JSON.stringify({auth,args,stdin,cwd:process.cwd(),home:env.HOME,code:env.CODEX_HOME,claude:env.CLAUDE_CONFIG_DIR,keys:Object.keys(env)})+'\\n');
const emit = obj => console.log(JSON.stringify(obj));
const usage={input_tokens:121,output_tokens:56};
const reply=mode==='bad-json' ? 'not a plan' : JSON.stringify({summary:'已复盘'});
if (auth) {
  if (engine==='codex') console.error(mode==='wrong-auth' ? 'Logged in using an API key' : 'Logged in using ChatGPT');
  else emit({loggedIn:true,authMethod:mode==='wrong-auth'?'apiKey':'claude.ai',subscriptionType:'max',accountUuid:'person'});
} else if(mode==='fail') {
  console.error('credential fixture should never be returned'); process.exitCode=1;
} else if(engine==='codex') {
  emit({type:'item.completed',item:{type:'agent_message',text:reply}});
  emit({type:'turn.completed',usage});
} else if(engine==='agy') emit({event:'result',result:{status:'SUCCESS',response:reply,usage}});
else emit({type:'result',result:reply,is_error:false,usage:{...usage,cache_read_input_tokens:18}});
`, { mode: 0o700 });
  const commands = { codex: [bin,'app-server'], 'claude-code':[bin], agy:[bin,'acp'] };
  const registry = new EngineAccountRegistry({db, dataDir, localCommands: { [engine]: commands[engine] }});
  const quotas = new Map();
  const pool = new AccountPoolSelector({registry, getQuota: (_,id) => quotas.get(id)});
  const subscriptions = new DreamSubscriptions({registry, pool, dataDir, hostEnv});
  const store = new TaskStore(db), brain = new CollabBrainStore(db, now);
  const agents = [{id:'worker', role:'测试', engine, model:'mini', models:['mini','max'], capabilities:['develop']}];
  const executor = new LocalStageExecutor({dataDir,worktreeDir:dataDir,engineAccounts:registry,accountPool:pool,env:hostEnv});
  const runner = new CollabDreamRunner({brainStore:brain, subscriptions,
    listAvailableRoutes: pid => executor.collaborationRoutesForAgents(agents, pid),
    getIdleStatus });
  const account = label => {
    const spec = { engine, kind: 'oauth', label, id: 'oauth-' + registry.listAccounts().length };
    const dir = managedAccountDir(dataDir, spec);
    mkdirSync(dir, { recursive: true });
    const agyLogin = JSON.stringify({ access_token: 'fixture', email: 'test@example.invalid' });
    if (engine === 'codex') writeFileSync(join(dir, 'auth.json'), JSON.stringify({ account_id: spec.id }), { mode: 0o600 });
    if (engine === 'agy') {
      const file = agyOAuthTokenPath(dir);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, agyLogin, { mode: 0o600 });
    }
    const identity = engine === 'codex' ? codexLoginIdentity(dir) : engine === 'agy'
      ? parseStoredTokenIdentity(agyLogin) : claudeLoginIdentity({ accountUuid: 'person' });
    return registry.createAccount({ ...spec, accountKey: identity.accountKey, status: 'ready' });
  };
  const episode = (projectId='p1') => {
    const wi = store.createWorkItem({projectId,title:'session',goal:'review',template:'session'},'admin');
    const ep = brain.recordEpisode({projectId,workItemId:wi.id,roundNumber:1,primaryEngine:engine,taskKind:'feature',
      routedTier:'L1',features:{changedFilesCount:2,moduleCount:1,touchedHighRiskAreas:[]}});
    return brain.updateEpisode(ep.id,{outcomeLabel:'fn',manualDispatchCount:1,correctionExcerpt:'请复查 /Users/test/private.file user@example.org'});
  };
  const calls = () => existsSync(log) ? readFileSync(log,'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  t.after(() => {runner.stop();db.close();rmSync(dataDir,{recursive:true,force:true});});
  return { db, dataDir, home, registry, account, pool, quotas, subscriptions, executor, agents, store, brain, runner, episode, calls,
    mode: m => writeFileSync(log+'.mode',m) };
}

test('v77 升级保留决策链路、已开启的本地整理和原预算，不自动花费订阅', t => {
  const dir = mkdtempSync(join(tmpdir(), 'armil-dream-upgrade-'));
  const path = join(dir, 'test.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seed = new DatabaseSync(path);
  try {
    for (const migration of MIGRATIONS.filter(m => m.version <= 77)) seed.exec(migration.sql);
    seed.exec('PRAGMA user_version = 77');
    const item = new TaskStore(seed).createWorkItem({ projectId: 'p1', title: 'session', goal: 'review', template: 'session' }, 'admin');
    seed.prepare(`INSERT INTO session_collaboration_decisions (id, chain_id, parent_work_item_id, seq, stage, decision, rationale, created_at)
      VALUES ('d1', 'chain', ?, 1, 'plan', 'review', 'database migration', 't')`).run(item.id);
    seed.exec("INSERT INTO collab_brain_settings(id,dream_enabled,daily_max_runs,updated_at) VALUES(1,1,6,'t')");
  } finally { seed.close(); }
  const { db, backupPath } = openDatabase(path);
  try {
    assert.ok(existsSync(backupPath));
    assert.equal(db.prepare("SELECT decision FROM session_collaboration_decisions WHERE id = 'd1'").get().decision, 'review');
    const settings = new CollabBrainStore(db).getSettings();
    assert.equal(settings.dreamUseSubscriptions, false);
    assert.equal(settings.dreamEnabled, true);
    assert.equal(settings.dailyMaxRuns, 6);
  } finally { db.close(); }
});

test('真实 HTTP → 项目授权路由 → 指定订阅 CLI → 运行账本，远端没有账号数据', async t => {
  const {db,store,brain,registry,account,pool,agents,executor,subscriptions,dataDir,episode,calls} = setup(t);
  const a = account('主力'), b = account('备用');
  registry.createAccount({engine:'codex',kind:'api_key',label:'API Key'});
  registry.createAccount({engine:'codex',kind:'relay',baseUrl:'https://example.invalid',label:'中转'});
  registry.ensureHostDefaultAccount('codex',{routeKind:'unknown',status:'ready'});
  const tokens = new AdminTokenStore(db), token = tokens.issue();
  const server = createTaskCenterServer({store,tokens,projects:[],
    cockpit:{dataDir,projectId:'p1',projectIds:['p1','p2'],agents,executor,engineAccounts:registry,accountPool:pool,dreamSubscriptions:subscriptions}});
  await new Promise(r => server.listen(0,'127.0.0.1',r));
  try {
    const req = async (path, method='GET', body) => {
      const res = await fetch('http://127.0.0.1:'+server.address().port+'/api/v1/collaboration/brain'+path,
        {method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
      const json = await res.json();
      assert.equal(res.status,200,JSON.stringify(json.error));
      return json;
    };
    const ep = episode(), other = episode('p2');
    brain.upsertRule({id:'private',source:'user',scope:'global',status:'pinned',taskKinds:['*'],actionKind:'prefer_route',
      actionPayload:{accountId:b.id,routeId:'private-route'},summary:'user@example.org',confidence:0.9});
    const {brain:overview} = await req('?projectId=p1');
    assert.equal(overview.pendingEpisodesCount,1);
    assert.equal(overview.modelReflectorAvailable,true);
    assert.deepEqual([...new Set(overview.subscriptionRoutes.map(r=>r.accountId))],[a.id,b.id]);
    assert.equal(calls().length,0);
    const patch = {dreamEnabled:true,reflectorRouteMode:'pinned',reflectorAgentId:'worker',reflectorModel:'mini',reflectorAccountId:b.id};
    assert.equal((await req('/settings','PATCH',patch)).settings.reflectorAccountId,b.id);
    const {run} = await req('/dream','POST',{projectId:'p1'});
    assert.equal(run.status,'completed',run.error);
    assert.equal(run.summary,'已复盘');
    assert.equal(run.accountId,b.id);
    assert.equal(registry.getActiveAccount('codex').id,a.id);
    assert.deepEqual(brain.getTodayDreamUsage(),{runsToday:1,tokensToday:177});
    const [auth, sent] = calls();
    assert.ok(auth.auth);
    assert.equal(sent.code,managedAccountDir(dataDir,b));
    assert.ok(sent.args.includes('read-only') && sent.args.includes('--ephemeral') && sent.args.includes('--ignore-user-config'));
    assert.equal(sent.args[sent.args.indexOf('--model')+1],'mini');
    assert.ok(!sent.keys.includes('OPENAI_API_KEY') && !sent.keys.includes('GEMINI_API_KEY'));
    assert.ok(sent.stdin.includes(ep.id) && !sent.args.join(' ').includes(ep.id));
    assert.ok(!sent.stdin.includes(other.id) && !sent.stdin.includes(b.id));
    assert.doesNotMatch(sent.stdin,/private-route|user@example.org|private.file/);
    assert.equal(existsSync(sent.cwd),false);
    assert.equal(brain.countPendingDreamEpisodes('p2').total,1);
    assert.ok(!JSON.stringify(brain.buildOverview('p1',{forDevice:true})).includes(b.id));
    assert.ok(!JSON.stringify(brain.exportBrainSnapshot()).includes(b.id));
    registry.setProjectPolicy('p1','codex',{mode:'pin',allowedAccountIds:[a.id]});
    episode();
    const local = await req('/dream','POST',{projectId:'p1'});
    assert.equal(local.run.engine,undefined);
    assert.match(local.run.summary,/本地规则蒸馏/);
    assert.equal(calls().length,2);
  } finally {await new Promise(r=>server.close(r));}
});

test('按项目选可用订阅，自动跳过冷却、额度用尽和不允许轮换的账号；关闭或锁定丢失时不调用', async t => {
  let now = Date.now();
  const {brain,runner,registry,account,quotas,episode,calls} = setup(t, 'codex', undefined, () => now);
  const a = account('A'), b = account('B');
  const quota = usedPercent => ({windows:[{label:'5h',usedPercent}]});
  quotas.set(a.id,quota(74)); quotas.set(b.id,quota(5));
  assert.equal(runner.subscriptionOptions('p1').selected.accountId,a.id);
  registry.updateEngine('codex',{rotationEnabled:true,acknowledgeTos:true});
  assert.equal(runner.subscriptionOptions('p1').selected.accountId,b.id);
  brain.updateSettings({reflectorRouteMode:'pinned',reflectorAgentId:'worker',reflectorModel:'mini'});
  assert.equal(runner.subscriptionOptions('p1').selected,undefined,'旧模式仅指定模型不代表用户已选择订阅账号');
  brain.updateSettings({reflectorRouteMode:'auto_cheapest'});
  quotas.set(b.id,quota(100));
  assert.equal(runner.subscriptionOptions('p1').selected.accountId,a.id);
  registry.markAccountCooling(a.id,new Date(Date.now()+3600000).toISOString(),'test');
  assert.equal(runner.subscriptionOptions('p1').selected,undefined);
  quotas.set(b.id,quota(5));
  episode();
  await runner.runDreamNow({projectId:'p1'});
  brain.updateSettings({dreamEnabled:true,dreamUseSubscriptions:false});
  episode();
  await runner.runDreamNow({projectId:'p1'});
  brain.updateSettings({dreamUseSubscriptions:true,reflectorRouteMode:'pinned',reflectorAgentId:'worker',reflectorAccountId:a.id});
  episode();
  await runner.runDreamNow({projectId:'p1'});
  assert.equal(calls().length,0);
  brain.updateSettings({reflectorRouteMode:'auto_cheapest',dailyMaxRuns:8});
  // 自动复盘按 created_at 取最早项目；同毫秒写入时 SQLite 不保证按插入顺序返回。
  episode('p2');
  now++;
  episode('p3');
  const run = await runner.maybeRunAutomaticDream();
  assert.equal(run.accountId,b.id);
  assert.equal(run.episodesAnalyzed,1);
  assert.equal(brain.countPendingDreamEpisodes('p3').total,1);
});

test('预检期间切换为其他身份不发送提示，空闲时长重新计时则保留待复盘样本', async t => {
  let checks = 0;
  const { dataDir, brain, runner, account, calls, episode } = setup(t, 'codex',
    () => ({ idle: true, idleMs: checks++ === 0 ? 3600_000 : 1000 }));
  const a = account('主力');
  brain.updateSettings({ dreamEnabled: true });
  episode();
  const skipped = await runner.maybeRunAutomaticDream();
  assert.equal(skipped.status, 'skipped');
  assert.equal(brain.countPendingDreamEpisodes().total, 1);
  assert.equal(brain.getTodayDreamUsage().runsToday, 0);
  writeFileSync(join(managedAccountDir(dataDir, a), 'auth.json'), JSON.stringify({ account_id: 'other' }));
  const local = await runner.runDreamNow();
  assert.equal(local.engine, undefined);
  assert.match(local.summary, /订阅不可用/);
  assert.ok(calls().every(call => call.auth && !call.stdin));
});

test('本机默认账号需通过 CLI 确认；拒绝 API 登录，失败与无效计划计入预算且保留样本', async t => {
  const {registry,brain,runner,mode,calls,episode} = setup(t);
  registry.ensureHostDefaultAccount('codex',{routeKind:'official',status:'ready'});
  brain.updateSettings({dreamEnabled:true});
  mode('wrong-auth'); episode();
  assert.match((await runner.runDreamNow()).summary,/订阅不可用/);
  assert.equal(calls().length,1);
  mode('fail'); episode();
  const fail = await runner.runDreamNow();
  assert.equal(fail.status,'failed');
  assert.doesNotMatch(fail.error,/credential fixture/);
  mode('bad-json');
  assert.equal((await runner.runDreamNow()).status,'failed');
  assert.equal(brain.countPendingDreamEpisodes().total,1);
  assert.equal(brain.getTodayDreamUsage().tokensToday,177);
  await assert.rejects(runner.runDreamNow(),/次数上限/);
});

for (const engine of ['claude-code','agy']) {
  test(engine+' 原生登录隔离、无工具参数、用量回传', async t => {
    const {dataDir,account,brain,runner,episode,calls} = setup(t,engine);
    const a=account('账号');
    brain.updateSettings({dreamEnabled:true});
    episode();
    const run=await runner.runDreamNow();
    assert.equal(run.accountId,a.id,run.summary||run.error);
    assert.equal(run.summary,'已复盘');
    const sent=calls().at(-1);
    assert.ok(!sent.keys.includes('ANTHROPIC_BASE_URL') && !sent.keys.includes('GEMINI_API_KEY'));
    if(engine==='agy') {
      assert.equal(JSON.parse(sent.stdin).event,'user');
      assert.ok(sent.args.includes('--no-server'));
      assert.ok(JSON.parse(sent.args[sent.args.indexOf('--settings')+1]).permissions.deny.includes('command(*)'));
      assert.equal(existsSync(sent.home),false);
    } else {
      assert.equal(sent.claude,managedAccountDir(dataDir,a));
      assert.ok(sent.args.includes('--strict-mcp-config'));
      assert.equal(sent.args[sent.args.indexOf('--tools')+1],'');
      assert.equal(run.inputTokens,139);
    }
  });
}
