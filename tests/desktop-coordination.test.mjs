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

test('coordination refresh preserves an in-progress new conversation form',async()=>{
 const ui=new CoordinationUi({coordinationIndex:async()=>({conversations:[],agents:[]})},()=>{},()=>{});
 const form={};ui.pane={querySelector:selector=>selector==='[data-coordination-create]'?form:null};
 let renders=0;ui.renderPane=()=>renders++;
 await ui.refresh();assert.equal(renders,0);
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
