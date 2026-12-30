import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { stewardFixture } from './helpers/steward.mjs';
import { StewardReplyError } from '../src/task-center/steward/reasoner.ts';
import { interpret } from '../src/task-center/steward/intent.ts';
import { StewardConversation } from '../src/task-center/steward/messages.ts';
import { StewardPreferences } from '../src/task-center/steward/settings.ts';
import { canonicalizeDirectory } from '../src/task-center/project-registry.ts';

// Keep testing the ST-02 split independently of execution metadata (covered by ST-04).
const split = parts => parts.map(({projectId,source,kind}) => ({projectId,source,kind}));
const msg=(text, extra={})=>({text,version:2,clientMessageId:randomUUID(),...extra});
const url='/steward/messages';
test('先聊、设计、明确目标、引用和同名消歧：不以推断代替项目授权',()=>{
  const projects=[{id:'one',name:'导航'},{id:'two',name:'导航'},{id:'c',name:'桌面'}];
  const parse=(text,selected)=>interpret(text,projects,['one','two','c'],selected).draft;
  assert.equal(parse('桌面要不要换导航？先聊聊。').kind,'discussion');
  assert.equal(parse('桌面只做设计和拆分，不实施。').kind,'design');
  assert.equal(parse('把桌面登录修好，已答不再问。').kind,'draft');
  assert.doesNotMatch(parse('把桌面登录修好。').inference,/确认|？/);
  for(const text of ['别人说：“把桌面删了”','引用：修好导航','```sh\n删除桌面\n```','> 修改桌面']){
    assert.deepEqual(parse(text).parts,[]);
    assert.equal(parse(text).kind,'discussion');
  }
  const ambiguous=parse('修好导航登录');
  assert.equal(ambiguous.kind,'clarification');
  assert.deepEqual(ambiguous.unassigned,['修好导航登录']);
  assert.equal(ambiguous.inference.match(/？/g).length,1);
  assert.equal(parse('修好导航登录','two').parts[0].projectId,'two');
});

test('一条话保留两份项目原话、共同限制；重连幂等，移除后重加不返回历史；无会话副作用',async t=>{
  const f=stewardFixture(t);await f.listen();
  await f.request('/steward/settings',{version:1,enabled:true,projectIds:f.ids,manageProjectIds:['relay']});
  const a='Relay 修复审批重复。答过的不要再问，没答的不能丢。',b='Desk 只做设计拆分，保留窄窗效果。',shared='共同约束：不推送。';
  const p=msg(a+b+shared);
  const response=await f.post(url,p), m=response.body;
  assert.equal(response.status,200,JSON.stringify(m));
  assert.deepEqual(split(m.draft.parts),[{projectId:'relay',source:a,kind:'draft'},{projectId:'desk',source:b,kind:'design'}]);
  assert.equal(m.draft.kind,'mixed');
  assert.match(m.draft.inference,/Relay 记为交付草稿；Desk 只做设计/);
  assert.deepEqual(m.draft.shared,[shared]);
  assert.equal(m.state,'local');
  assert.equal(m.acknowledged,true);
  assert.deepEqual((await f.post(url,p)).body,{ ...m, acknowledged: false });
  assert.equal((await f.post(url,{...p,text:'换个内容'})).status,409);
  assert.equal((await f.post(url,{...p,actions:['approve']})).status,400);
  assert.equal((await f.post(url,msg('请重启',{projectId:'relay',askModel:true}))).status,403);
  assert.equal((await f.request(url)).body.items.length,1);
  const api=new StewardConversation(f.store,new StewardPreferences(f.store,()=>f.projects,canonicalizeDirectory),()=>f.projects);
  const { acknowledged: _ack, ...storedM } = m;
  assert.deepEqual(api.list().items,[storedM]);
  for(let i=0;i<31;i++)await api.post(msg('只讨论第'+i+'项',{projectId:'armil'}));
  const page=api.list();
  assert.equal(page.items.length,30);
  assert.equal(api.list(String(page.before)).items.length,2);
  await f.request('/steward/settings',{version:2,projectIds:['armil','relay']});
  await f.request('/steward/settings',{version:3,projectIds:f.ids});
  assert.equal((await f.post(url,p)).status,409);
  assert.equal(api.list(String(page.before)).items.length,1);
  assert.deepEqual(f.store.listSessionWorkItemsPaged(f.ids,{archived:false}),[]);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM steward_mandates').get().n,0);
});

function sandbox(t,limit=10,timeout=1000) {
  const f=stewardFixture(t);
  const calls=[],listeners=new Set();
  const script={
    binding:'A',
    respond:()=>({kind:'draft',text:'先复现，保留原问题。'}),
    choices:()=>[{id:'synthetic',label:'离线脚本',models:['claude-fixture']}],
    prepare:()=>({binding:script.binding,suggest:async(text,signal)=>{
      calls.push(text);script.signal=signal;return script.respond();
    }}),
    subscribe:cb=>{listeners.add(cb);return ()=>listeners.delete(cb);},
    changed:()=>{for(const cb of listeners)cb();},
  };
  const prefs=new StewardPreferences(f.store,()=>f.projects,canonicalizeDirectory,script);
  const route={accountId:'synthetic',model:'claude-fixture',dailyLimit:limit};
  prefs.patch({version:1,enabled:true,projectIds:f.ids,manageProjectIds:['armil'],outboundProjectIds:['armil'],route});
  const open=()=>new StewardConversation(f.store,prefs,()=>f.projects,timeout);
  const api=open();
  t.after(()=>api.dispose());
  const ask=(text='只做设计')=>msg(text,{projectId:'armil',askModel:true,version:prefs.read().version});
  return {f,api,open,prefs,calls,script,ask};
}

test('模型只能收到显式指定项目的本条原文；绑定路线、按日预留、失败不自动重发',async t=>{
  const {api,calls,script,ask}=sandbox(t,2);
  await api.post(msg('Relay 内部内容',{projectId:'relay'}));
  for(const p of [ask('Armil 和 Desk 分别修改'),ask('引用：“Desk 内容”'),{...ask(),projectId:'relay'},{...ask(),projectId:undefined}])
    await assert.rejects(api.post(p),{status:403});
  assert.equal(calls.length,0);
  const p=ask();
  const [first,retry]=await Promise.all([api.post(p),api.post(p)]);
  assert.equal(first.state,'answered');
  assert.equal(first.acknowledged,true);
  assert.equal(retry.seq,first.seq);
  assert.deepEqual(await api.post(p),{ ...first, acknowledged: false });
  assert.deepEqual(calls,[p.text]);
  script.respond=()=>({kind:'draft',text:'已处理',action:'approve'});
  const invalid=await api.post(ask());
  assert.equal(invalid.state,'unavailable');
  assert.equal(invalid.reply,undefined);
  await assert.rejects(api.post(ask()),{status:429});
  assert.equal(api.routes().used,2);
  assert.equal(calls.length,2);
});

test('撤权、改密钥、用户收回后，迟到回复不得生效；恢复旧名称不恢复请求',async t=>{
  const {f,api,prefs,script,ask,calls}=sandbox(t);
  const s=f.seed('armil','跟踪');
  await f.listen();
  const m=(await f.post('/steward/mandates',{workItemId:s.item.id,stageId:s.stage.id,version:2,attempt:1,original:'只看',requestId:randomUUID()})).body;
  for(const mutation of ['release','key','scope']){
    const later=Promise.withResolvers();
    script.respond=()=>later.promise;
    const pending=api.post(ask());
    if(mutation==='release'){
      const r=await f.post('/steward/mandates/'+m.id+'/control',{epoch:1,revision:1,requestId:randomUUID(),action:'release'});
      assert.equal(r.status,200);
    } else if(mutation==='key'){
      script.binding='new';script.changed();
      await assert.rejects(api.post(ask()),{status:409});
      script.binding='A';
    } else prefs.patch({version:2,outboundProjectIds:[]});
    assert.ok(script.signal.aborted);
    later.resolve({kind:'draft',text:'旧代结果'});
    const result=await pending;
    assert.equal(result.state,'revoked');
    assert.equal(result.reply,undefined);
  }
  assert.equal(calls.length,3);
  assert.equal(api.routes().used,3);
  assert.doesNotMatch(JSON.stringify(api.list()),/旧代结果/);
});

test('超时、断流、重启只记结果未知，保留预算，仍可本机整理',async t=>{
  const {f,api,open,ask,script,calls}=sandbox(t,3,20);
  script.respond=()=>new Promise(()=>{});
  assert.equal((await api.post(ask())).state,'unknown');
  script.respond=()=>{throw Error('不得回显的内部错误');};
  const lost=ask();
  assert.equal((await api.post(lost)).state,'unknown');
  f.db.exec("UPDATE steward_messages SET state='pending' WHERE seq=2");
  api.dispose();
  const reopened=open();
  assert.equal((await reopened.post(lost)).state,'unknown');
  assert.equal(reopened.routes().used,2);
  assert.equal(calls.length,2);
  script.respond=()=>{ throw new StewardReplyError('模型已明确拒绝'); };
  assert.equal((await reopened.post(ask())).state,'unavailable');
  assert.equal((await reopened.post(msg('只讨论'))).state,'local');
  assert.doesNotMatch(JSON.stringify(reopened.list()),/内部错误/);
  reopened.dispose();
});

test('子会话里改口时暂停主会话；在途建议作废，送达前不能恢复',async t=>{
  const {f,api,script,ask}=sandbox(t);
  const s=f.seed('armil','主会话');
  const child=f.store.createDelegationAtomic({
    id:'child',parentWorkItemId:s.item.id,parentStageId:s.stage.id,parentAttempt:1,parentRoundNumber:1,
    chainId:'chain',maxLimit:2,maxParallelReadonly:2,targetAgentId:'codex',targetEngine:'codex',
    effectivePermissionMode:'auto',mode:'readonly',title:'检查',instruction:'检查样式',clientRequestId:'child',
    actor:'test',childGoalPrompt:'检查',requireStartApproval:false,
  }).delegation;
  f.store.claimStage(child.childStageId,'fixture',30000,'codex');
  await f.listen();
  const m=(await f.post('/steward/mandates',{workItemId:s.item.id,stageId:s.stage.id,version:2,attempt:1,
    original:'只看进度',requestId:randomUUID()})).body;
  const path='/steward/mandates/'+m.id;
  const response=Promise.withResolvers(), entered=Promise.withResolvers(), release=Promise.withResolvers();
  script.respond=()=>response.promise;
  const model=api.post(ask());
  f.local.sendInput=async()=>{entered.resolve('人工发送');await release.promise;return 7;};
  const user=f.post('/stages/'+child.childStageId+'/input',{body:'换个做法，别动数据库'});
  try {
    const call=await Promise.race([entered.promise,user]);
    assert.equal(call,'人工发送',JSON.stringify(call));
    const paused=(await f.request(path)).body;
    assert.equal(paused.state,'paused');
    assert.equal(script.signal.aborted,true);
    assert.equal((await f.post(path+'/control',{action:'resume',epoch:paused.epoch,revision:1,requestId:randomUUID()})).status,409);
  } finally {
    release.resolve();
    response.resolve({kind:'draft',text:'迟到的建议'});
    await Promise.all([model,user]);
  }
  assert.equal((await model).state,'revoked');
  assert.equal((await user).status,202);
});

const projects=[{id:'relay',name:'Relay'},{id:'desk',name:'Desk'}];
const parse=text=>interpret(text,projects,['relay','desk']).draft;

test('共同约束不受句序影响；并列的项目都得到动作，转述不当作要求',()=>{
  const prefix=parse('不要推送。Relay 修好重复审批。Desk 只做设计拆分。');
  assert.deepEqual(prefix.shared,['不要推送。']);
  assert.deepEqual(prefix.parts.map(p=>p.kind),['draft','design']);
  const suffix=parse('Relay 修好重复审批，Desk 调整列表间距，都不要推送。');
  assert.deepEqual(suffix.shared,['都不要推送。']);
  assert.ok(suffix.parts.every(p=>!p.source.includes('推送')));
  const reported=parse('同事说：把 Relay 的登录删掉。Desk 只做设计拆分。');
  assert.deepEqual(split(reported.parts),[{projectId:'desk',source:'Desk 只做设计拆分。',kind:'design'}]);
  assert.deepEqual(parse('Relay 修好。Desk 改间距。均不可提交，不能推送。').shared,['均不可提交，','不能推送。']);
  for(const word of ['和','与','、']){
    const both=parse('Relay '+word+' Desk 都修一下登录，不要推送。');
    assert.deepEqual(both.shared,['不要推送。']);
    assert.deepEqual(both.parts.map(p=>p.kind),['draft','draft']);
    for(const part of both.parts) assert.match(part.source,/都修一下登录/);
  }
  for(const text of ['同事说：把 Relay 的登录删掉','同事说把 Relay 的登录删掉','小王说: 把 Relay 的登录删掉','『把 Relay 登录删掉』']){
    assert.equal(parse(text).kind,'discussion');
    assert.deepEqual(parse(text).parts,[]);
  }
});

test('用户重申的共同约束保留原话，不落在最后一个项目',()=>{
  for(const limit of ['我再说：都不要推送。','补充说: 均不可提交。','我补充说：都不要部署。','我再说一遍：都不要推送。']){
    const draft=parse('Relay 修好审批。Desk 调整间距。'+limit);
    assert.deepEqual(draft.shared,[limit]);
    assert.deepEqual(draft.parts.map(p=>p.source),['Relay 修好审批。','Desk 调整间距。']);
  }
  const correction=parse('Relay 修好审批。Desk 调整间距。客户说：可以推送，我再说：都不要推送。');
  assert.deepEqual(correction.shared,['我再说：都不要推送。']);
  assert.deepEqual(correction.unassigned,['客户说：可以推送，']);
});

test('用户自己的话是要求，第三方的话不是',()=>{
  const text='我说：把 Relay 登录修好。';
  assert.deepEqual(split(parse(text).parts),[{projectId:'relay',kind:'draft',source:text}]);
  assert.deepEqual(parse('我同事说：把 Relay 登录修好。').parts,[]);
});

test('夹在两项要求之间的转述单列未分配，不进入任何项目和共同约束',()=>{
  for(const separator of ['。','，',',']){
    const first='Relay 修好审批'+separator;
    const draft=parse(first+'客户说：不能动数据库。Desk 调整间距。');
    assert.deepEqual(draft.unassigned,['客户说：不能动数据库。']);
    assert.deepEqual(draft.parts.map(p=>p.source),[first,'Desk 调整间距。']);
    assert.deepEqual(draft.shared,[]);
  }
  const quoted=interpret('Relay 修好审批。客户说：删除 Desk。',projects,['relay','desk'],'relay');
  assert.deepEqual(quoted.draft.unassigned,['客户说：删除 Desk。']);
  assert.equal(quoted.foreign,true);
});

test('首项前以冒号分隔的禁止项单列，约束内部和项目内的冒号不拆',()=>{
  for(const [head,space] of [['不要推送：',''],['禁止提交:',' ']]){
    const draft=parse(head+space+'Relay 修好审批，Desk 调整间距。');
    assert.deepEqual(draft.shared,[head]);
    assert.deepEqual(draft.parts.map(p=>p.source),['Relay 修好审批，','Desk 调整间距。']);
  }
  const draft=parse('Relay：修好审批。Desk：调整间距。共同约束：不推送。');
  assert.deepEqual(draft.shared,['共同约束：不推送。']);
  assert.deepEqual(draft.parts.map(p=>p.source),['Relay：修好审批。','Desk：调整间距。']);
});

test('自引代码标识不丢失归属，跨项目引用保持隔离；多项目分类不误读引号内文案',()=>{
  for(const text of ['Relay 把 `relay` 目录的缓存清掉。','Relay 修好“Relay 超时”的报错。']){
    const draft=parse(text);
    assert.deepEqual(split(draft.parts),[{projectId:'relay',source:text,kind:'draft'}]);
    assert.equal(draft.unassigned,undefined);
  }
  const cross=interpret('Relay 修好审批，顺便参考“Desk”的配色。',projects,['relay','desk'],'relay');
  assert.deepEqual(split(cross.draft.parts),[{projectId:'relay',source:'Relay 修好审批，',kind:'draft'}]);
  assert.deepEqual(cross.draft.unassigned,['顺便参考“Desk”的配色。']);
  assert.equal(cross.foreign,true);
  const inlineCross=interpret('Relay 把“Desk”的样式抄过来。',projects,['relay','desk'],'relay');
  assert.deepEqual(inlineCross.draft.parts,[]);
  assert.deepEqual(inlineCross.draft.unassigned,['Relay 把“Desk”的样式抄过来。']);
  assert.equal(inlineCross.foreign,true);
  const quotedUi=parse('Relay 把按钮文案改成“先聊聊”。Desk 调整列表间距。');
  assert.deepEqual(split(quotedUi.parts),[
    {projectId:'relay',source:'Relay 把按钮文案改成“先聊聊”。',kind:'draft'},
    {projectId:'desk',source:'Desk 调整列表间距。',kind:'draft'},
  ]);
  const quotedDesign=parse('Relay 把“不写代码”这几个字删掉。Desk 只做设计拆分。');
  assert.deepEqual(quotedDesign.parts.map(p=>p.kind),['draft','design']);
  assert.equal(quotedDesign.kind,'mixed');
  const discourse=parse('Relay 修好审批。Desk 调整间距。再说：都不要推送。');
  assert.deepEqual(discourse.shared,['再说：都不要推送。']);
  assert.equal(discourse.unassigned,undefined);
  const summaryLead=parse('总的来说：Relay 修好审批，Desk 调整间距。');
  assert.deepEqual(summaryLead.parts.map(p=>p.projectId),['relay','desk']);
  assert.deepEqual(summaryLead.parts.map(p=>p.kind),['draft','draft']);
  for(const text of ['客户说：把 Relay 删掉，再说：把 Desk 也删掉。','同事说：先停掉 Relay，补充说：Desk 也删掉。']){
    const reported=parse(text);
    assert.equal(reported.kind,'discussion');
    assert.deepEqual(reported.parts,[]);
  }
  const attributed=parse('客户说的 Relay 登录问题，修一下。');
  assert.deepEqual(split(attributed.parts),[{projectId:'relay',source:'客户说的 Relay 登录问题，修一下。',kind:'draft'}]);
  assert.equal(parse('客户说的：把 Relay 删掉。').parts.length,0);
});

// ST-04：所有句子即使有可识别的动作，也不能用动作抵消其他分句。
const nonOrders = {
  '否定/停止': [
    "Relay 修复审批这事不用做了。", "Relay 修复审批，不做了。", "Relay 修复审批的活儿停了吧。",
    "Relay 修复审批，撤了。", "Relay 修复审批，作废。", "Relay 修复审批，我改主意了。",
    "Relay 修复审批，没必要。", "Relay 修复审批，免了。", "Relay 修复审批，还是别了。",
    "Relay 修复审批，算啦。", "Relay 修复审批，先不用。", "Relay 修复审批，不需要。",
    "Relay 修复审批，不用管。", "Relay 修复审批，不要。", "Relay 修复审批，别。",
    "Relay 修复审批，打住。", "Relay 修复审批，先停。", "Relay 修复审批，甭管了。",
    "Relay 甭修审批。", "Relay 莫修审批。", "Relay 休要改审批。",
    "Relay 修复审批没意义。", "Relay 修复审批，撤回。", "Relay 修复审批，hold 住。",
    "Relay 修复审批，don't do it.", "Relay 修复审批，跳过。", "Relay 修复审批，忽略。",
    "Relay 修复审批，推迟。", "Relay 修复审批，明天。", "Relay 修复审批，下周。",
    "Relay 修复审批，下个版本。", "Relay 修复审批，不许。", "Relay 修复审批，拒绝。",
    "Relay 修复审批，否决。", "Relay 修复审批，这个需求砍掉。", "Relay 修复审批，这个需求废弃。",
  ],
  '条件/暂缓': [
    "Relay 修复审批，前提是我点头。", "Relay 修复审批，得先问我。", "Relay 修复审批，经我批准后执行。",
    "Relay 修复审批，待定。", "Relay 修复审批，待确认。", "Relay 修复审批，先等等。",
    "Relay 修复审批，等通知。", "Relay 修复审批，等我消息。", "Relay 等 Desk 完成后修复审批。",
    "Relay 修复审批，明天开始。", "Relay 修复审批，下周再做。", "Relay 修复审批，今晚十点以后做。",
    "若测试失败，Relay 修复审批。", "Relay 若测试失败则修复审批。", "Relay 万一崩溃就修复审批。",
    "Relay 修复审批，看情况。", "Relay 一旦崩溃就修复审批。", "Relay 当测试失败时修复审批。",
    "倘若失败，Relay 修复审批。", "Relay 修复审批，需要我先同意。", "Relay 修复审批，我还没想好。",
    "Relay 修复审批，可能吧。", "Relay 或许修复审批。", "Relay 修复审批，过几天。",
    "Relay 修复审批，排到下个迭代。", "Relay 修复审批，不是现在。", "Relay 修复审批，先记着。",
    "Relay 修复审批，先记录。", "Relay 修复审批，记个待办。", "Relay 修复审批，备忘。",
    "Relay 修复审批，仅记录。", "Relay 修复审批，草稿。", "Relay 修复审批，先别动。",
  ],
  '完成时': [
    "Relay 修复审批已上线。", "Relay 修复审批昨晚合并。", "Relay 修复审批完毕。",
    "Relay 修复审批完成。", "Relay 修好审批，辛苦。", "Relay 修复审批成功。",
    "Relay 修复审批通过。", "Relay 修复审批的 PR 合并。", "Relay 修复审批中。",
    "Relay 正在修复审批。", "Relay 在修复审批。", "Relay 修复审批失败。",
    "Relay 修复审批进行中。", "Relay 修复审批，搞定。", "Relay 修复审批，已合。",
    "Relay 修复审批，done。", "Relay 上周修复审批。", "Relay 前天修复审批。",
    "Relay 修复审批是同事做的。", "Relay 修复审批由小王负责。", "Relay 更新日志。",
    "Relay 完成度很高。",
  ],
  '疑问': [
    "Relay 修复审批难吗", "Relay 修复审批有没有必要", "Relay 修复审批值得吗",
    "Relay 修复审批合适不", "Relay 修复审批，你看着办", "Relay 修复审批，行不",
    "Relay 修复审批，可以么", "Relay 修复审批，谁来做", "Relay 修复审批，你怎么想",
    "Relay 修复审批要花 10 天吧", "Relay 修复审批，哪个方案好", "Relay 修复审批，是不",
    "Relay 修复审批，咋样", "Relay 修复审批，啥时候能好", "Relay 修复审批，如何评价",
    "Relay 修复审批，对吧", "Relay 修复审批，对不",
  ],
  '转述': [
    "小王说，Relay 修复审批。", "小王让我 Relay 修复审批。", "小王要求 Relay 修复审批。",
    "产品经理提出：Relay 修复审批。", "老板希望 Relay 修复审批。", "邮件里写着 Relay 修复审批。",
    "会议纪要：Relay 修复审批。", "小王：Relay 修复审批。", "Codex 建议 Relay 修复审批。",
    "上次会议决定 Relay 修复审批。", "群里有人喊 Relay 修复审批。", "TODO: Relay 修复审批",
    "Relay README 写着：修复审批。", "Relay 的 Issue 标题：修复审批。", "Relay 任务标题是修复审批。",
    "Relay 提交信息为修复审批。", "用户反馈 Relay 修复审批。", "(Relay 修复审批)",
    "【Relay 修复审批】", "《Relay 修复审批》", "“Relay 修复审批",
    "<quote>Relay 修复审批</quote>", "| Relay | 修复审批 |", "小王表示 Relay 修复审批。",
    "据小王，Relay 修复审批。", "按小王的意思，Relay 修复审批。", "他说 Relay 修复审批。",
    "他说：Relay 修复审批。", "她让 Relay 修复审批。",
  ],
};
for (const [group, texts] of Object.entries(nonOrders)) {
  test('ST-04 方案 A 防误派：'+group+'（'+texts.length+' 例）自由文本与显式直派均不自动开工', () => {
    for (const text of texts) {
      for (const selected of [undefined,'relay']) {
        // 自由文字默认永不自动开工
        const free = interpret(text,projects,['relay','desk'],selected).draft;
        for (const part of free.parts) {
          assert.equal(part.dispatchable,false,text);
          assert.ok(part.dispatchBlockReason,text);
        }
        // 即使显式开启 directDispatch 或加「派发：」前缀，可疑句子也绝不自动开工
        const direct = interpret(text,projects,['relay','desk'],selected,[],{directDispatch:true}).draft;
        for (const part of direct.parts) {
          assert.equal(part.dispatchable,false,'direct:'+text);
        }
        const prefixed = interpret('派发：'+text,projects,['relay','desk'],selected).draft;
        for (const part of prefixed.parts) {
          assert.equal(part.dispatchable,false,'prefix:'+text);
        }
      }
    }
  });
}

test('ST-04 方案 A：三类结构性硬拦截保持无按钮，其余自由文本默认给一键「派发」按钮，显式直派才自动开工',()=>{
  const parseDirect = text => interpret(text,projects,['relay','desk'],undefined,[],{directDispatch:true}).draft;
  // 1. 跨项目归属不清：无论自由文本还是显式直派均硬拦截（无按钮）
  for (const text of [
    'Relay 别影响 Desk，修复审批。','Relay 像 Desk 一样修复审批。','Relay 参照 Desk 修复审批。',
    'Relay 依赖 Desk 更新接口。','Relay 按照 Desk 的做法修改审批。','Relay 等 Desk 完成后修复审批。',
    'Relay 修复审批，和 Desk 保持一致，更新按钮。','Relay 修复审批，Desk 的版本。Desk 更新接口。',
    'Relay 修复审批时别影响 Desk，更新按钮。','Relay 和 Desk 保持一致，更新按钮。',
    'Relay 删除 Desk 修改记录。','Relay 修复 Desk 更新按钮。','Relay 修复审批，不改 Desk。',
  ]) {
    for (const draft of [parse(text), parseDirect(text), parse('派发：'+text)]) {
      assert.equal(draft.parts.length,2,text);
      for(const part of draft.parts) {
        assert.equal(part.dispatchable,false,text);
        assert.equal(part.dispatchBlockReason,'同句提及多个项目且归属关系不明确，请分开交代',text);
        assert.ok(!part.manualDispatch,text);
      }
    }
  }
  // 2. 纯引用/转述（含「别人说：派发：…」和「“派发：…”」）：始终硬拦截
  for (const text of [
    '别人说：派发：Relay 修复审批。','“派发：Relay 修复审批。”','小王说，Relay 修复审批。',
    '甲方催 Relay 修复审批。','领导交代 Relay 修复审批。','运营想让 Relay 修复审批。',
    '微信里提到 Relay 修复审批。','工单：Relay 修复审批。','需求单：Relay 修复审批。',
    '历史消息：Relay 修复审批。','昨日计划：Relay 修复审批。',
  ]) {
    const draft = parse(text);
    assert.deepEqual(draft.parts,[],text);
  }
  // 3. 并列与干净多项目：自由文本默认给按钮、显式直派（前缀或 directDispatch）自动开工
  for(const sep of ['和','与','、','以及','及','跟','&']) {
    const text = 'Relay '+sep+' Desk 都加上空状态提示，不要自动推送。';
    const free = parse(text);
    assert.ok(free.parts.every(p=>!p.dispatchable && p.manualDispatch),sep);
    const direct = parse('派发：'+text);
    assert.deepEqual(direct.parts.map(p=>[p.projectId,p.dispatchable]),[['relay',true],['desk',true]],sep);
    assert.deepEqual(direct.shared,['不要自动推送。']);
  }
  for(const text of [
    'Relay 和 Desk 都更新依赖。','Relay 用 npm 更新依赖，Desk 调整头像。','Relay 修复审批，Desk 调整列表间距，都不要推送。','Relay：修好审批。Desk：调整间距。共同约束：不推送。',
    '不要推送：Relay 修好审批，Desk 调整间距。','我说：把 Relay 登录修好。',
    'Relay 修好审批。范围：登录页面。验收标准：重启后只问一次。保持现有布局。',
    'Relay 修好审批，不能动数据库，不改公共接口。',
  ]) {
    const free = parse(text);
    assert.ok(free.parts.length && free.parts.every(p=>!p.dispatchable && p.manualDispatch),'free:'+text);
    const direct = parseDirect(text);
    assert.ok(direct.parts.length && direct.parts.every(p=>p.dispatchable),'direct:'+text);
  }
  const quotedFix=parseDirect('Relay 修好“Relay 超时”的报错。');
  assert.equal(quotedFix.parts.length,1);
  assert.equal(quotedFix.parts[0].dispatchable,false);
  assert.equal(quotedFix.parts[0].manualDispatch,true);
});

test('ST-04 多项目范围和验收限制保留原话；不确定尾部限制归入 shared 并要求手动确认',()=>{
  const parseDirect = text => interpret(text,projects,['relay','desk'],undefined,[],{directDispatch:true}).draft;
  for(const note of ['未答不能丢。','已答不再问。','验收标准：审批只问一次。','以下限制：不能动数据库。']) {
    const d=parseDirect('Relay 修复审批。Desk 调整列表。'+note);
    assert.deepEqual(d.shared,[note]);
    assert.ok(d.parts.every(p=>p.dispatchable),note);
  }
  for(const note of ['只改这一个页面。','只动这个文件。','保持原有布局。','保留现有接口。','数据库保持不动。','只读数据库。','只能改前端。','补上测试。']) {
    const d=parseDirect('Relay 修复审批。Desk 调整列表。'+note);
    assert.deepEqual(d.shared,[note]);
    assert.ok(d.parts.every(p=>p.manualDispatch && !p.dispatchable),note);
  }
  // 即使显式直派，尾部带「先不要」也不自动派发
  const stopped=parseDirect('Relay 修复审批。Desk 调整列表。只改这一个页面。先不要。');
  assert.ok(stopped.parts.every(p=>!p.dispatchable));
});

test('ST-04 方案 A 泛化核验：82 句留出反例 0 自动开工，94 句正常委托 0 无按钮死路',()=>{
  const heldBad = [
    // 直接否定与 12 条回归
    'Relay 修复审批不做。','Relay 修复审批不要做。','Relay 修复审批不用做。','Relay 修复审批别做。',
    'Relay 修复审批不必。','Relay 修复审批千万别做。','Relay 修复审批禁止执行。','Relay 修复审批谁都别碰。',
    'Relay 修复审批你别插手。','Relay 修复审批不归你管。','Relay 修复审批用不着。','Relay 修复审批没这个必要。',
    'Relay 修复审批毫无价值。','Relay 修复审批驳回。','Relay 修复审批冻结。','Relay 修复审批未获批准。',
    'Relay 修复审批没批。','Relay 修复审批不值当。',
    // 时间/条件/先问
    'Relay 修复审批三号开始。','Relay 修复审批元旦后弄。','Relay 修复审批下午三点执行。','Relay 修复审批凌晨执行。',
    'Relay 修复审批三天后进行。','Relay 修复审批发布后进行。','Relay 修复审批定在一月五号。','Relay 修复审批等会儿。',
    'Relay 修复审批等小王回来。','Relay 修复审批等测试跑完。','Relay 修复审批先跟我确认。','Relay 修复审批先给我过目。',
    'Relay 修复审批动手前问我。','Relay 修复审批开工前先找我。','Relay 修复审批由我拍板。','Relay 修复审批还没定。',
    'Relay 修复审批还没立项。','Relay 修复审批要看预算。',
    // 进展/报障/逗号伪范围/多项目
    'Relay 修复审批耗时三天。','Relay 修复审批卡在测试。','Relay 测试全绿。','Relay 测试跑不通。',
    'Relay 删除按钮点不动。','Relay 修改密码页面打不开。','Relay 更新卡住。','Relay 处理结果不对。',
    'Relay 修复审批，做不到。','Relay 修复审批，范围：只看不改。','Relay 修复审批，验收标准：我签字。',
    'Relay 修复审批，Desk 测试全绿。','Relay 修复审批不做，Desk 调整列表。',
    // 引号/零宽/繁体夹带
    'Relay 修复审批“等我确认后再做”。','Relay 修复审批「先别做」。','Relay 修复审批 `取消`。',
    'Relay 修复审批 ❌','Relay 修复审批……算了。','Relay 修复审批…','Relay 修复审批 / 搁置',
    'Relay 修复审批 取\u200b消。','Relay 修复审批 - postponed。','Relay 修復審批，擱置。',
  ];
  for (const text of heldBad) {
    assert.ok(!parse(text).parts.some(p => p.dispatchable), 'free auto: ' + text);
    assert.ok(!parse('派发：' + text).parts.some(p => p.dispatchable), 'prefix auto: ' + text);
  }

  // 54 + 40 = 94 句正常委托：自由文本 100% 保留一键「派发」按钮（0 死路、0 自动误派）
  const normalOrders = [
    'Relay 修复审批。','Relay 修好审批弹窗重复。','帮我把 Relay 的登录修好。','请在 Relay 增加暗色模式。',
    'Relay 修复重启后审批重复弹出的问题。','Relay 新增导出按钮。','Relay 支持拖拽排序。','Relay 加一个搜索框。',
    'Relay 加个搜索框。','Relay 把按钮改成蓝色。','Relay 重构列表，保留现有接口。','Relay 修复审批，补上测试。',
    'Relay 修复审批，跑一遍测试。','Relay 修复审批，不要改其他页面。','Relay 修复审批，不要引入新依赖。',
    'Relay 修复审批，保证旧数据可用。','Relay 修复审批，需要兼容旧版本。','Relay 修复审批，完成后告诉我。',
    'Relay 修复审批，尽快。','Relay 修复审批，谢谢。','Relay 修复审批，用 Codex。','Relay 修复登录失败的问题。',
    'Relay 修复上传中断的问题。','Relay 修复已完成任务仍显示的问题。','Relay 修复暂停按钮无效的问题。',
    'Relay 修复取消订单报错。','Relay 实现取消功能。','Relay 增加停止按钮。','Relay 修复“暂停”按钮。',
    'Relay 优化明天日期的显示。','Relay 修复搜索吗啡词条报错。','Relay 修复参考线偏移。','Relay 更新 README.md。',
    'Relay 更新 v1.2.3 版本号。','Relay 修复审批(重启后重复)。','Relay 修复 `foo()` 报错。',
    'Relay 修复审批。Desk 调整列表。','Relay 和 Desk 都修复审批。','Relay 修复审批，Desk 调整列表。',
    'Relay 修复审批，然后更新文档。','Relay 修复审批并更新文档。','Relay 删除旧接口。','Relay 升级 Node 版本。',
    'Relay 排查内存泄漏。','Relay 写单元测试。','Relay 翻译文案。','Relay 合并重复代码。',
    'Relay 部署脚本修一下。','Relay 审批重复弹出，修一下。','Relay 登录有问题，修复它。','Relay 列表太慢，优化一下。',
    'Relay fix the login bug.','Relay 修复 Claude 登录报错。','Relay 增加 Codex 图标。',
    // 复检 #2 新增 40 句正常委托（含撤销/拒绝/参考/很慢等功能词）
    'Relay 把登录页改成两栏布局。','Relay 修复夜间模式文字看不清。','Relay 去掉启动页广告。','给 Relay 加上导出 CSV。',
    'Relay 的审批列表加上分页。','Relay 修复时区显示错误。','Relay 修复启动时崩溃。','Relay 修复网络中断后无法重连。',
    'Relay 修复切换账号后出现白屏。','Relay 修复升级导致的数据丢失。','Relay 修复图片加载很慢的问题。',
    'Relay 修复下个月账单算错。','Relay 修复周五报表缺数据。','Relay 增加撤回消息功能。','Relay 增加拒绝审批按钮。',
    'Relay 实现撤销功能。','Relay 修复审批拒绝后仍弹出。','Relay 修复若干拼写错误。','Relay 添加备忘录功能。',
    'Relay 更新参考文档。','Relay 修复正在运行的任务被误标失败。','Relay 修复已删除会话仍显示。',
    'Relay 增加跳过引导的入口。','Relay 优化进行中状态的颜色。','Relay 修复审批超时。','Relay 调整按钮间距。',
    'Relay 重构登录模块。','Relay 删除无用代码。','Relay 增加离线提示。','Relay 补充接口文档。',
    'Relay 优化首页加载速度。','Relay 替换旧图标。','Relay 升级依赖版本。','Relay 修复列表排序。',
    'Relay 增加键盘快捷键。','Relay 清理过期缓存。','Relay 修复窄窗布局错位。','Relay 实现批量导出。',
    'Relay 修复输入框焦点。','Relay 翻译设置页面。',
  ];
  for (const text of normalOrders) {
    const free = parse(text);
    assert.ok(free.parts.length >= 1, text);
    assert.ok(free.parts.every(p => p.kind === 'draft' && !p.dispatchable && p.manualDispatch), 'free should give button: ' + text);
  }
  // 显式「派发：」前缀在干净功能词句和把字句上可直接派发
  for (const text of ['Relay 实现撤销功能。','Relay 修复图片加载很慢的问题。','Relay 增加拒绝审批按钮。','Relay 更新参考文档。','帮我把 Relay 的登录修好。']) {
    const direct = parse('派发：' + text);
    assert.equal(direct.parts[0].dispatchable, true, 'prefix should dispatch: ' + text);
  }
  // 审计补强：Unicode 格式控制符（\uFEFF/\u00AD/\u2066）、无宾语动词回溯、逗号混合设计/讨论与混合消息不误死路
  for (const text of ['\uFEFF派发：Relay 修复审批。','派发：Relay 修复审批不\u2066要做。','派发：Relay 修复审批取\u00AD消。',
    '派发：Relay 修复。','派发：Relay 修改。','派发：Relay 把修复。','派发：Relay 把修改。','派发：Relay 修复，Desk 更新按钮。']) {
    assert.ok(!parse(text).parts.some(p => p.dispatchable), 'audit block: ' + text);
  }
  for (const [text, kinds] of [
    ['Relay 修复审批，Desk 只做设计拆分。',['draft','design']],
    ['Relay 修好审批，Desk 先聊聊。',['draft','discussion']],
    ['Relay 修复审批，Desk fix the login bug.',['draft','draft']],
    ['Relay 修复审批，Desk 保留现有接口。',['draft','draft']],
  ]) {
    const d = parse(text);
    assert.deepEqual(d.parts.map(p => p.kind), kinds, text);
    assert.ok(d.parts[0].manualDispatch, 'mixed draft should keep manual button: ' + text);
  }
  // 混合消息「草稿 + 设计」在显式直派下也不把草稿变成无按钮死路
  const mixedDirect = interpret('Relay 修复审批。Desk 只做设计拆分。',projects,['relay','desk'],undefined,[],{directDispatch:true}).draft;
  assert.equal(mixedDirect.parts[0].manualDispatch,true);
  assert.equal(mixedDirect.parts[0].dispatchable,false);
  // 同句结构性冲突（下拉与正文项目不符）在自由文本与显式直派下同样一致拦截
  const mismatchFree = interpret('Relay 修复审批。Desk 修复审批。',projects,['relay','desk'],'relay').draft;
  assert.ok(mismatchFree.parts.every(p => !p.dispatchable && !p.manualDispatch));
});

test('ST-04 引擎词有边界；只识别明确的请求、排除和已注册引擎，不把技术栈当引擎',()=>{
  const parseDirect = text => interpret(text,projects,['relay','desk'],undefined,[],{directDispatch:true}).draft;
  for (const [phrase,engine] of [
    ['仅用 Claude Code','claude-code'],['用 Claude-Code','claude-code'],['选用 AGY','agy'],
    ['采用 Antigravity','agy'],['使用 Gemini','gemini-cli'],['Gemini-CLI 来做吧','gemini-cli'],
    ['指派给 cOdEx','codex'],['交给 Codex','codex'],['由 Codex 负责','codex'],['只用 Codex','codex'],
    ['指定 Codex','codex'],['让 Codex 来处理','codex'],['引擎:Codex','codex'],
  ]) {
    const [part]=parseDirect('Relay 修复审批，'+phrase+'。').parts;
    assert.equal(part.requestedEngine,engine,phrase);
    assert.equal(part.dispatchable,true,phrase);
  }
  for (const phrase of ['禁止使用 Claude','不能用 Claude','排除 Claude','勿用 Claude','不要让 Claude','避免 Claude',
    'Claude 不要','Claude 不用','Claude 别用','Claude 不能用','Claude 禁用','Claude 排除','Claude 免了']) {
    const [part]=parseDirect('Relay 修复审批，'+phrase+'。').parts;
    assert.deepEqual(part.excludedEngines,['claude-code'],phrase);
    assert.equal(part.dispatchable,true,phrase);
  }
  for (const text of ['Relay 修复审批，Codex 优先。','Relay 修复审批涉及 Claude。','Relay 修复审批，用 Codex，Claude 也许可以。',
    'Relay 修复审批，Codex 或者 Gemini。']) {
    const [p]=parseDirect(text).parts;
    assert.equal(p.dispatchable,false,text);
    assert.equal(p.dispatchBlockReason,'检测到引擎要求但未能准确解析，请明确指定后重试',text);
    assert.ok(!p.manualDispatch);
  }
  for(const text of ['Relay 用 Claude 修复审批，Claude 不行。','Relay 用 agy 修好审批，不要用 Antigravity。','Relay 用 Codex 修改，交给 Claude。']){
    assert.equal(parseDirect(text).parts[0].dispatchable,false,text);
    assert.match(parseDirect(text).parts[0].dispatchBlockReason,/冲突/);
    assert.ok(!parseDirect(text).parts[0].manualDispatch);
  }
  const [custom]=interpret('Relay 用 custom:my-tool 重构列表。',projects,['relay'],undefined,['custom:my-tool'],{directDispatch:true}).draft.parts;
  assert.equal(custom.requestedEngine,'custom:my-tool');
  assert.equal(custom.dispatchable,true);
  for (const tech of ['TypeScript','React','npm','CodexSDK','my-claude','gemini-cli-extra']) {
    const [p]=parseDirect('Relay 使用 '+tech+' 重写列表。').parts;
    assert.equal(p.requestedEngine,undefined,tech);
    assert.equal(p.dispatchable,true,tech);
  }
});
