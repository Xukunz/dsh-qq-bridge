import {test,eq,ok,rejects,runAll} from '../harness.mjs';
import {createOfflineCoordinator} from '../../src/pipeline/offline-coordinator.js';
import {BridgeError} from '../../src/errors.js';
const latch=()=>{let release;const promise=new Promise(r=>release=r);return {promise,release};};
function fixture(){
 const lease=Object.freeze({}),work={id:'original',key:'group:20001',userId:'30001',messageId:'source',text:'原文'};
 const gate=latch();let retired=false,admissions=0,settlements=0;
 const view={actionId:work.id,...work,state:'ready',message:{text:work.text},attempts:[]};
 const stopped=()=>{const e=new BridgeError('PERMISSION_DENIED','retired');e.requestBoundary=true;throw e;};
 const store={admit(){admissions++;return lease;},interpret(){},startAttempt(){},dispatched(){},settle(){settlements++;},complete(){},defer(){},selectReady:()=>retired?[]:[lease],describe:()=>view,assert(){if(retired)stopped();},isWritable:()=>true};
 store.async={...store,admit(){const result=store.admit();return gate.promise.then(()=>result);},startAttempt:()=>gate.promise,settle:()=>{store.settle();return gate.promise;}};
 const co=createOfflineCoordinator({store,admitRecovered:()=>null,dispatch:async()=>{}});
 return {co,store,work,lease,gate,retire:()=>{retired=true;},admissions:()=>admissions,settlements:()=>settlements};
}
test('COASYNC01 repeated admission shares durable wait, with sync admission barred while pending',async()=>{
 const h=fixture(),p=h.co.async.admit(h.work,{}),p2=h.co.async.admit(h.work,{});
 ok(p===p2);eq(h.admissions(),1);let done=false;p.then(()=>done=true);
 await Promise.resolve();eq(done,false);await rejects(()=>h.co.admit(h.work,{}),'CONFIG_INVALID');
 h.gate.release();eq(await p,h.lease);eq(h.co.admit(h.work,{}),h.lease);h.co.stop();
});
test('COASYNC02 cancellation while admission waits cannot register live work',async()=>{
 const h=fixture(),p=h.co.async.admit(h.work,{});h.retire();h.gate.release();
 await rejects(()=>p,e=>e.requestBoundary===true);eq((await h.co.flush()).length,0);h.co.stop();
});
test('COASYNC03 preparing wait rechecks current source and coordinator stop',async()=>{
 for(const kind of ['retire','stop']){const h=fixture(),p=h.co.async.startAttempt(h.lease,{});
  if(kind==='retire')h.retire();else h.co.stop();h.gate.release();await rejects(()=>p,e=>kind==='retire'?e.requestBoundary===true:e.code==='AGENT_TOKEN_INVALID'&&e.reason==='shutdown');h.co.stop();}
});
test('COASYNC04 actual late acceptance is recorded after stop and cancellation',async()=>{
 const h=fixture();h.retire();h.co.stop();const p=h.co.async.settle(h.lease,{submission:'accepted'});
 eq(h.settlements(),1);h.gate.release();await p;eq(h.settlements(),1);
});
test('COASYNC05 fallback synchronous store still works through the explicit async adapter',async()=>{
 const h=fixture();delete h.store.async;eq(await h.co.async.admit(h.work,{}),h.lease);
 await h.co.async.startAttempt(h.lease,{});h.co.stop();
});
test('COASYNC06 optional metadata flush keeps legacy fallback semantics',async()=>{
 const h=fixture();delete h.store.async;eq(await h.co.async.flushInterpretation(h.lease),false);h.co.stop();
});
await runAll();
