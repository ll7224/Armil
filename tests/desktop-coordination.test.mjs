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
