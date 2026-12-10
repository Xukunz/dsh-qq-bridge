import {test,eq,ok,rejects,runAll} from '../harness.mjs';
import {BridgeError} from '../../src/errors.js';
import {createQueryDelivery} from '../../src/pipeline/query-delivery.js';
const latch=()=>{let release;const promise=new Promise(resolve=>release=resolve);return {promise,release};};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture({budget=250,checkpoint=async()=>{}}={}){
 const scope={operations:new Map()},request={key:'group:20001',message:{userId:'30001'}},calls={execute:0,send:0,accepted:0,delivered:0,sync:0,async:0};let allowed=true;
 const stage=()=>{const op=[...scope.operations.values()][0];return !op?'empty':op.execution==='in-flight'?'backend-intent':!op.frames.length?'empty-result':op.frames[0].state;};
 const journal={scope:()=>scope,assertOperation:()=>({resumeOnly:false}),checkpoint(){calls.sync++;},async checkpointAsync(){calls.async++;await checkpoint(stage(),scope);},protectRuntimeOperation(){},assertAcknowledgement:()=>true};
 const flow=createQueryDelivery({journal,sendTimeoutMs:1,callBudgetMs:budget});
 const input={request,key:request.key,command:'ww帮助',assertActive(){if(!allowed)throw new BridgeError('PERMISSION_DENIED','revoked');},execute:async()=>{calls.execute++;return {text:'数据',images:[]};},send:async packet=>{calls.send++;const ack={messageId:'ack-'+calls.send};await packet.onAcknowledged?.(ack,{onAccepted:()=>calls.accepted++});await packet.onDelivered?.(ack);return {delivered:1,...ack};},onDelivered:()=>calls.delivered++};
 return {flow,input,scope,calls,deny:()=>{allowed=false;},op:()=>[...scope.operations.values()][0]};
}
async function enteredBeforeFinish(entered,task){await Promise.race([entered.promise,task.then(()=>{throw Error('operation finished before the required async barrier');})]);}

test('QASYNC01 durable backend intent gates execute and authorization is checked after await',async()=>{
 const gate=latch(),entered=latch(),h=fixture({checkpoint:async stage=>{if(stage==='backend-intent'){entered.release();await gate.promise;}}});let task;
 try{task=h.flow.run(h.input);await enteredBeforeFinish(entered,task);eq(h.calls.execute,0);h.deny();gate.release();await rejects(()=>task,'PERMISSION_DENIED');eq(h.calls.execute,0);eq(h.calls.send,0);}
 finally{gate.release();await task?.catch(()=>{});await h.flow.close?.();}
});
test('QASYNC02 actual backend result is retained before authorization prevents sending',async()=>{
 const gate=latch(),entered=latch(),h=fixture({checkpoint:async stage=>{if(stage==='pending'){entered.release();await gate.promise;}}});let task;
 try{task=h.flow.run(h.input);await enteredBeforeFinish(entered,task);eq(h.calls.execute,1);eq(h.calls.send,0);h.deny();gate.release();await rejects(()=>task,'PERMISSION_DENIED');eq(h.op().execution,'returned');eq(h.op().frames[0].text,'数据');eq(h.calls.send,0);}
 finally{gate.release();await task?.catch(()=>{});await h.flow.close?.();}
});
test('QASYNC03 source revoked while frame intent persists restores definitely unsent frame',async()=>{
 const gate=latch(),entered=latch(),h=fixture({checkpoint:async stage=>{if(stage==='in-flight'){entered.release();await gate.promise;}}});let task;
 try{task=h.flow.run(h.input);await enteredBeforeFinish(entered,task);eq(h.calls.send,0);h.deny();gate.release();await rejects(()=>task,'PERMISSION_DENIED');eq(h.calls.send,0);eq(h.op().frames[0].state,'pending');}
 finally{gate.release();await task?.catch(()=>{});await h.flow.close?.();}
});
test('QASYNC04 page expiry during frame intent rolls back without a platform attempt',async()=>{
 const nativeNow=Date.now;let clock=nativeNow();Date.now=()=>clock;
 const gate=latch(),entered=latch(),h=fixture({budget:100,checkpoint:async stage=>{if(stage==='in-flight'){entered.release();await gate.promise;}}});let task;
 try{task=h.flow.run(h.input);await enteredBeforeFinish(entered,task);clock+=1000;gate.release();const result=await task;eq(h.calls.send,0);eq(h.op().frames[0].state,'pending');eq(result.delivery.complete,false);eq(result.delivery.unknown,0);}
 finally{gate.release();await task?.catch(()=>{});await h.flow.close?.();Date.now=nativeNow;}
});
test('QASYNC05 ACK pending after page timeout cannot report complete and close drains it',async()=>{
 const gate=latch(),entered=latch(),h=fixture({budget:30,checkpoint:async stage=>{if(stage==='confirmed'){entered.release();await gate.promise;}}});let task,closing;
 try{
  task=h.flow.run(h.input);await enteredBeforeFinish(entered,task);const result=await task;
  eq(result.delivery.complete,false);eq(result.delivery.confirmed,0);eq(result.delivery.unknown,1);eq(h.calls.accepted,1);
  ok(typeof h.flow.close==='function');let closed=false;closing=h.flow.close().then(()=>closed=true);await tick();eq(closed,false);
  gate.release();await closing;eq(h.calls.execute,1);eq(h.calls.send,1);
 }finally{gate.release();await task?.catch(()=>{});await closing?.catch(()=>{});await h.flow.close?.();}
});
test('QASYNC06 ACK persistence failure preserves actual count and forbids a repeat',async()=>{
 const h=fixture({checkpoint:async stage=>{if(stage==='confirmed')throw new BridgeError('CONFIG_INVALID','fixture commit failed');}});
 try{await rejects(()=>h.flow.run(h.input),'CONFIG_INVALID');eq(h.calls.accepted,1);eq(h.calls.send,1);await rejects(()=>h.flow.run(h.input),'CONFIG_INVALID');eq(h.calls.execute,1);eq(h.calls.send,1);}
 finally{await h.flow.close?.();}
});
test('QASYNC07 common pacer awaits preparation and invokes known-not-sent rollback',async()=>{
 const gate=latch(),entered=latch(),h=fixture();let task,rolledBack=0;
 try{
  task=h.flow.pace({},h.input,{text:'数据'},Date.now()+250,async()=>{entered.release();await gate.promise;},async()=>{rolledBack++;});
  await enteredBeforeFinish(entered,task);eq(h.calls.send,0);h.deny();gate.release();await rejects(()=>task,'PERMISSION_DENIED');eq(rolledBack,1);eq(h.calls.send,0);
 }finally{gate.release();await task?.catch(()=>{});await h.flow.close?.();}
});
test('QASYNC08 new page waits an earlier result commit without reexecuting backend',async()=>{
 const gate=latch(),entered=latch(),h=fixture({budget:30,checkpoint:async stage=>{if(stage==='pending'){entered.release();await gate.promise;}}});let task;
 try{
  task=h.flow.run(h.input);await enteredBeforeFinish(entered,task);const first=await task;eq(first.delivery.complete,false);eq(h.calls.send,0);
  gate.release();const second=await h.flow.run(h.input);eq(second.delivery.complete,true);eq(h.calls.execute,1);eq(h.calls.send,1);
 }finally{gate.release();await task?.catch(()=>{});await h.flow.close?.();}
});
test('QASYNC09 close is idempotent and rejects new run/pace admission',async()=>{
 const h=fixture();ok(typeof h.flow.close==='function');const first=h.flow.close(),second=h.flow.close();ok(first===second);await first;
 await rejects(()=>h.flow.run(h.input),'CONFIG_INVALID');await rejects(()=>h.flow.pace({},h.input,{text:'x'},Date.now()+250),'CONFIG_INVALID');
});
test('QASYNC10 expired backend intent never begins an external query',async()=>{
 const nativeNow=Date.now;let clock=nativeNow();Date.now=()=>clock;
 const gate=latch(),entered=latch(),h=fixture({budget:100,checkpoint:async stage=>{if(stage==='backend-intent'){entered.release();await gate.promise;}}});let task;
 try{task=h.flow.run(h.input);await enteredBeforeFinish(entered,task);clock+=1000;gate.release();await rejects(()=>task,'RATE_LIMITED');eq(h.calls.execute,0);eq(h.op().execution,'not-started');}
 finally{gate.release();await task?.catch(()=>{});await h.flow.close?.();Date.now=nativeNow;}
});
test('QASYNC11 resume metadata persistence respects the page deadline and is drained later',async()=>{
 const gate=latch(),entered=latch(),h=fixture({budget:30,checkpoint:async stage=>{if(stage==='unavailable'){entered.release();await gate.promise;}}});let task,timer;
 h.scope.operations.set('ww帮助',{command:'ww帮助',execution:'returned',frames:[{kind:'image',image:'https://example.invalid/image.png',state:'pending',bytes:100}],preview:'',lastNotice:null,retained:true,empty:false,unavailableImages:0});
 try{
  task=h.flow.run({...h.input,resumeOnly:true});await enteredBeforeFinish(entered,task);
  const outcome=await Promise.race([task.then(value=>({value})),new Promise(resolve=>{timer=setTimeout(()=>resolve({timeout:true}),1000);})]);
  ok(!outcome.timeout,'page must finish while its durable metadata commit remains pending');eq(outcome.value.delivery.complete,false);eq(h.calls.send,0);eq(h.calls.execute,0);
 }finally{clearTimeout(timer);gate.release();await task?.catch(()=>{});await h.flow.close?.();}
});
await runAll();
