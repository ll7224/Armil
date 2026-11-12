import test from 'node:test';
import assert from 'node:assert/strict';
import {CoordinationUi} from '../desktop/src/ui/coordination.ts';
const message=(seq,status='replied')=>({id:String(seq),seq,status,body:'消息',role:'admin'});
const snapshot=(messages,nextBefore)=>({conversation:{id:'c'},messages,nextBefore,seq:200,actions:[],workItems:[]});

test('coordination reconnect reloads the entire viewed range and updates old pending status',async()=>{
 const calls=[];
 const pages=new Map([[undefined,snapshot(Array.from({length:50},(_,i)=>message(i+101)),101)],
 [101,snapshot(Array.from({length:50},(_,i)=>message(i+51)),51)],
 [51,snapshot(Array.from({length:50},(_,i)=>message(i+1)),null)]]);
 const ui=new CoordinationUi({coordinationIndex:async()=>({conversations:[],agents:[]}),coordinationHistory:async(id,before)=>{calls.push(before);return pages.get(before);}},()=>{},()=>{});
 ui.id='c';ui.data=snapshot([message(1,'processing')],null);
 await ui.refresh();assert.deepEqual(calls,[undefined,101,51]);assert.equal(ui.data.messages.length,150);assert.equal(ui.data.messages[0].status,'replied');assert.equal(ui.data.nextBefore,null);
});

test('总管 cards follow the reply they belong to and only open cards offer 建吧 / 先不', async () => {
 const {conversationLog,proposalCard}=await import('../desktop/src/ui/coordination.ts');
 const card=(id,messageId,status,extra={})=>({id,conversationId:'c',messageId,kind:'publish',summary:`在 项目a 发布任务「${id}」`,status,createdAt:'2026-11-13T00:00:00.000Z',...extra});
 const msg=(id,role,body,extra={})=>({id,seq:Number(id.slice(1)),conversationId:'c',role,body,status:'replied',createdAt:'2026-11-13T01:00:00.000Z',...extra});
 const data={conversation:{id:'c',projectIds:['a']},nextBefore:null,seq:1,actions:[],workItems:[],
  messages:[msg('m1','admin','建一个',{scope:'a'}),msg('m2','agent','我提议…',{clientKey:'reply:m1'}),msg('m3','admin','再建一个',{status:'processing'})],
  proposals:[card('p1','m1','proposed'),card('p2','m3','proposed')]};
 const html=conversationLog(data,[],{projectName:id=>`项目${id}`});
 assert.ok(html.indexOf('data-proposal="p1"')>html.indexOf('我提议'),'a card sits after the reply that proposed it');
 assert.ok(html.indexOf('data-proposal="p2"')>html.indexOf('再建一个'),'without a reply yet it sits after the message');
 assert.match(html,/coordination-scope-tag">项目a</);
 assert.match(proposalCard(card('p','m','proposed')),/data-proposal-decision="confirm"[^>]*>建吧<\/button><button[^>]*data-proposal-decision="decline"[^>]*>先不/);
 assert.match(proposalCard(card('p','m','proposed'),'p'),/data-proposal-decision="confirm" disabled/,'a card being decided is locked');
 assert.match(proposalCard(card('p','m','confirmed',{result:{workItemId:'abcdef123'}})),/已执行.*data-coordination-task="abcdef123">ABCDEF/);
 assert.match(proposalCard(card('p','m','failed',{error:'控制版本已变化'})),/没有执行：控制版本已变化/);
 assert.doesNotMatch(proposalCard(card('p','m','declined')),/data-proposal-decision/);
 const readonly=conversationLog({...data,messages:[msg('m9','admin','失败的',{status:'failed',error:'超时'})]},[],{readonly:true});
 assert.doesNotMatch(readonly,/data-coordination-retry|data-coordination-label/,'history is read-only');
});

test('交给总管 switches the scope to the task\'s project and prefills its callsign without losing the draft', async () => {
 const {CoordinationUi}=await import('../desktop/src/ui/coordination.ts');
 const ui=new CoordinationUi({},()=>{},()=>{});
 ui.id='c';ui.data={conversation:{id:'c',projectIds:['a','b']},messages:[],workItems:[],nextBefore:null};
 ui.draft={body:'顺便看看测试',key:'k'};
 ui.handOff('b','abcdef12-0000');
 assert.equal(ui.scope,'b');
 assert.equal(ui.draft.body,'关于 ABCDEF：顺便看看测试');
 assert.equal(ui.draft.key,undefined,'an edited draft gets a new send key');
 ui.handOff('b','abcdef12-0000');
 assert.equal(ui.draft.body,'关于 ABCDEF：顺便看看测试','not prefixed twice');
 ui.handOff('z','abcdef12-0000');
 assert.equal(ui.scope,'','a project outside the conversation falls back to all projects');
});

test('总管 shows why it is unavailable instead of an endless loading state', async () => {
 const {CoordinationUi}=await import('../desktop/src/ui/coordination.ts');
 const list={innerHTML:''},pane={innerHTML:'',querySelector:()=>null};
 const ui=new CoordinationUi({coordinationMain:async()=>{throw new Error('请在「设置 → Agent」中添加协调 Agent')}},()=>{},()=>{});
 ui.list=list;ui.pane=pane;
 await ui.refresh();
 assert.match(list.innerHTML,/请在「设置 → Agent」中添加协调 Agent/);
 assert.match(pane.innerHTML,/总管暂时不可用；任务中心与「等你处理」照常工作/);
});

test('linked plans show their actual result instead of always asking for review (#150)',async()=>{
 const {linkedPlansHtml}=await import('../desktop/src/ui/coordination.ts');
 const actions=[{messageId:'m',kind:'plan',status:'done',input:{projectId:'a'},result:{planId:'p1'}}];
 assert.match(linkedPlansHtml({actions}),/请到「等你处理」审核/,'an older core without plans keeps the old hint');
 const plan=(status,extra={})=>({id:status,projectId:'a',version:1,status,...extra});
 const html=linkedPlansHtml({actions,plans:[
  plan('pending'),plan('approved',{workItems:[{id:'w',title:'登录'}]}),plan('changes_requested',{decisionNote:'只做网页端 <b>'}),
  plan('rejected',{decisionNote:'太大'}),plan('superseded',{supersededBy:2})]});
 assert.match(html,/tone-pending">项目 a 的方案第 1 版等你审核/);
 assert.match(html,/已批准，创建了 1 个任务/);
 assert.match(html,/被要求修改：只做网页端 &lt;b&gt;。协调 Agent 会先和你讨论/);
 assert.match(html,/tone-muted">项目 a 的方案第 1 版已拒绝：太大/);
 assert.match(html,/已被第 2 版取代，不再审核/);
 assert.equal((html.match(/请到「等你处理」/g)??[]).length,1,'only the pending plan points to the inbox');
});

test('a reply to an earlier message names it, and retrying an earlier failure explains what happens (#151)',async()=>{
 const {replyToHtml,retryHintHtml}=await import('../desktop/src/ui/coordination.ts');
 assert.equal(replyToHtml({}),'');
 const html=replyToHtml({replyTo:{messageId:'m1',createdAt:'2026-11-11T02:00:00.000Z',excerpt:'修复 <登录>'}});
 assert.match(html,/↳ 回复你 \d{2}:\d{2} 的消息「修复 &lt;登录&gt;」/);
 assert.equal(retryHintHtml({seq:3},[{seq:1},{seq:3}]),'','nothing after it: no hint, same as before');
 assert.match(retryHintHtml({seq:1},[{seq:1},{seq:2}]),/以后来的决定为准/);
});
