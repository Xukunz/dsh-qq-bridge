import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {test,eq,ok,rejects,runAll} from '../harness.mjs';
import {createOfflineWork} from '../../src/pipeline/offline-work.js';
const key='group:20001',userId='30001',botUserId='10001';let sequence=0;
function harness({limits={},fsImpl=fs,secrets=[],verifyRemoval}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'offline-async-')),file=path.join(dir,'work.json'),identities=new WeakMap(),stores=[];const time=1000000;
 const make=()=>{const s=createOfflineWork({file,identity:work=>identities.get(work),botUserId,now:()=>time,fsImpl,secrets,limits,verifyRemoval});stores.push(s);return s;};
 const work=(text='ww今汐面板',extra={})=>{const w=Object.freeze({id:'action-'+(++sequence),key,userId,messageId:'source-'+sequence,text,...extra});identities.set(w,{actionId:w.id,key:w.key,userId:w.userId,messageId:w.messageId,text:w.text,admittedAt:time,seq:sequence});return w;};
 const input=(w,extra={})=>({message:{text:w.text,userId:w.userId,groupId:w.key.startsWith('group:')?w.key.slice(6):undefined,messageId:w.messageId,nickname:'同名',mentioned:true,replyTo:null,atList:[]},images:[],background:[],dependencies:[],unavailableImages:[],...extra});
 const store=make(),admit=(text='ww今汐面板',extra={},options={})=>{const w=work(text,extra);return {w,lease:store.admit(w,input(w,options))};};
 return {dir,file,store,make,work,input,admit,closeAll:async()=>{for(const s of stores){try{await s?.close?.();}catch{}}fs.rmSync(dir,{recursive:true,force:true});}};
}
test('OFFASYNC-01 await async.admit rebuilds original UTF8 input and 0600 file',async()=>{const h=harness();try{
 const text='中文🌊'+String.fromCharCode(10,34,92,0,0xd800),w=h.work(text),background=[{userId:'30002',text:'别人的背景',messageId:'bg-1'}];
 await h.store.async.admit(w,h.input(w,{background}));
 eq(fs.statSync(h.file).mode&0o777,0o600);
 const rebuilt=h.make(),ready=rebuilt.selectReady();eq(ready.length,1);const d=rebuilt.describe(ready[0]);
 eq(d.message.text,text);eq(d.actionId,w.id);eq(d.userId,userId);eq(d.messageId,w.messageId);eq(d.message.nickname,'同名');eq(d.background,background);
}finally{await h.closeAll();}});
test('OFFASYNC-02 async attempt, sync dispatch, async settle/complete rebuild completed',async()=>{const h=harness();try{
 const w=h.work(),lease=await h.store.async.admit(w,h.input(w));
 await h.store.async.startAttempt(lease,{sessionId:'session-a',requestId:'attempt-a'});
 h.store.dispatched(lease,{endpoint:'session/prompt',rpcId:'rpc-a',requestId:'attempt-a'});
 await h.store.async.settle(lease,{submission:'accepted',requestId:'attempt-a'});
 await h.store.async.complete(lease,{action:'tool-sent'});
 const saved=JSON.parse(fs.readFileSync(h.file,'utf8'));eq(saved.jobs[0].state,'completed');eq(saved.jobs[0].attempts[0].state,'accepted');eq(saved.jobs[0].resultAction,'tool-sent');
 eq(h.make().snapshot()[0].state,'completed');
}finally{await h.closeAll();}});
test('OFFASYNC-03 sync cancel fence right after async.admit stays cancelled after await',async()=>{const h=harness();try{
 const w=h.work(),pending=h.store.async.admit(w,h.input(w));
 eq(h.store.cancelSource({key,userId,messageId:w.messageId}).actions,1);
 const lease=await pending;
 eq(h.make().snapshot()[0].state,'cancelled');
 await rejects(()=>h.store.assert(lease),'PERMISSION_DENIED');
}finally{await h.closeAll();}});
test('OFFASYNC-04 duplicate async.admit writes nothing yet waits the earlier commit',async()=>{const h=harness();try{
 const w=h.work(),raw=h.input(w),first=h.store.async.admit(w,raw),second=h.store.async.admit(w,raw);
 const lease=await second;
 ok(fs.existsSync(h.file));const saved=JSON.parse(fs.readFileSync(h.file,'utf8'));
 eq(saved.jobs.length,1);eq(saved.jobs[0].actionId,w.id);eq(saved.jobs[0].message.text,w.text);
 eq(h.store.describe(lease).actionId,w.id);await first;eq(h.make().snapshot().length,1);
}finally{await h.closeAll();}});
test('OFFASYNC-05 older async commit never clears a later staged marker',async()=>{const h=harness();try{
 const a=h.admit('A'),b=h.admit('B');
 h.store.stageInterpret(a.lease,{kind:'query'});
 const pending=h.store.async.startAttempt(a.lease,{sessionId:'session-a',requestId:'attempt-a'});
 h.store.stageInterpret(b.lease,{kind:'chat'});
 await pending;
 eq(h.store.flushInterpretation(b.lease),true);
 eq(JSON.parse(fs.readFileSync(h.file)).jobs[0].state,'preparing');
 eq(h.make().snapshot().map(x=>[x.actionId,x.state,x.kind]),[[a.w.id,'ready','query'],[b.w.id,'ready','chat']]);
}finally{await h.closeAll();}});
test('OFFASYNC-06 async capacity failure does not poison and later legal admit persists',async()=>{const h=harness({limits:{maxTextChars:1024,maxStateBytes:900}});try{
 const big=h.work('x'.repeat(900));
 await rejects(()=>h.store.async.admit(big,h.input(big)),'RATE_LIMITED');
 eq(h.store.isWritable(),true);
 const w=h.work('合法'),lease=await h.store.async.admit(w,h.input(w));
 eq(h.store.describe(lease).actionId,w.id);
 eq(h.make().snapshot().map(x=>x.actionId),[w.id]);
}finally{await h.closeAll();}});
test('OFFASYNC-07 symlinked target fails the write, later writes reject, victim untouched',async()=>{const h=harness();try{
 const {w,lease}=h.admit('原任务'),victim=path.join(h.dir,'victim.json');fs.writeFileSync(victim,'victim-payload');
 fs.renameSync(h.file,h.file+'.bak');fs.symlinkSync(victim,h.file);
 await rejects(()=>h.store.async.startAttempt(lease,{sessionId:'session-a',requestId:'attempt-a'}),'CONFIG_INVALID');
 const other=h.work('之后的异步');
 await rejects(()=>h.store.async.admit(other,h.input(other)),'CONFIG_INVALID');
 const third=h.work('之后的同步');
 await rejects(()=>h.store.admit(third,h.input(third)),'CONFIG_INVALID');
 eq(fs.readFileSync(victim,'utf8'),'victim-payload');
}finally{await h.closeAll();}});
test('OFFASYNC-08 close waits admitted writes, repeats one promise, then rejects mutations',async()=>{const h=harness();try{
 const w=h.work(),pending=h.store.async.admit(w,h.input(w));
 const c1=h.store.close(),c2=h.store.close();ok(c1===c2);
 await c1;
 const saved=JSON.parse(fs.readFileSync(h.file,'utf8'));eq(saved.jobs.length,1);eq(saved.jobs[0].actionId,w.id);
 await pending;eq(h.make().snapshot().length,1);
 const other=h.work('之后的异步');
 await rejects(()=>h.store.async.admit(other,h.input(other)),'CONFIG_INVALID');
 const third=h.work('之后的同步');
 await rejects(()=>h.store.admit(third,h.input(third)),'CONFIG_INVALID');
}finally{await h.closeAll();}});
test('OFFASYNC-09 legacy sync actual-wire commit works and async facade is frozen 8 methods',async()=>{const h=harness();try{
 const {lease}=h.admit('同步实际提交');h.store.startAttempt(lease,{sessionId:null,requestId:'original'});
 const hook=h.store.prepareDispatch(lease,{sessionId:'actual-session',requestId:'original'});ok(!(hook&&typeof hook.then==='function'));
 hook({endpoint:'session/prompt',rpcId:'actual-rpc',requestId:'original',sessionId:'actual-session'});
 h.store.settle(lease,{submission:'accepted',requestId:'original'});h.store.complete(lease,{action:'silent'});
 const saved=JSON.parse(fs.readFileSync(h.file,'utf8'));eq(saved.jobs[0].state,'completed');eq(saved.jobs[0].attempts[0].rpcId,'actual-rpc');
 eq(h.make().snapshot()[0].state,'completed');
 ok(h.store.async!==undefined&&Object.isFrozen(h.store.async));
 eq(Object.keys(h.store.async??{}).sort(),['admit','complete','confirmRemoved','defer','flushInterpretation','interpret','settle','startAttempt']);
}finally{await h.closeAll();}});
test('OFFASYNC-10 async.admit never fsyncs on the main thread',async()=>{const h=harness();const fsyncSync=fs.fsyncSync;let calls=0;try{
 const w=h.work('主线程不做fsync');
 fs.fsyncSync=(...args)=>{calls++;return fsyncSync.apply(fs,args);};
 try{await h.store.async.admit(w,h.input(w));}finally{fs.fsyncSync=fsyncSync;}
 eq(calls,0);
 const saved=JSON.parse(fs.readFileSync(h.file,'utf8'));eq(saved.jobs[0].actionId,w.id);eq(saved.jobs[0].message.text,w.text);
}finally{fs.fsyncSync=fsyncSync;await h.closeAll();}});
test('OFFASYNC-11 conflicting admission durably retires the original before rejection',async()=>{const h=harness();try{
 const a=h.admit('原始请求'),other=h.work('冲突请求',{messageId:a.w.messageId});
 await rejects(()=>h.store.async.admit(other,h.input(other)),'PERMISSION_DENIED');
 const saved=JSON.parse(fs.readFileSync(h.file)).jobs;eq(saved.length,1);eq(saved[0].state,'cancelled');
 eq(h.make().snapshot()[0].state,'cancelled');
}finally{await h.closeAll();}});
test('OFFASYNC-12 legal target replacement keeps async and sync startAttempt durable while the main thread sees the stale replaced inode',async()=>{
 for(const mode of ['async','sync']){const h=harness();const realLstat=fs.lstatSync;let oldFD,patched=false;try{
  const w=h.work(),lease=await h.store.async.admit(w,h.input(w));
  oldFD=fs.openSync(h.file,'r');
  const replacement=path.join(h.dir,`replacement-${mode}.json`);
  fs.copyFileSync(h.file,replacement);fs.renameSync(replacement,h.file);
  eq(fs.fstatSync(oldFD).nlink,0,'replaced old inode must be nlink 0');
  const live=realLstat(h.file);eq(live.nlink,1);ok(live.isFile());
  const staleStat=fs.fstatSync(oldFD);
  fs.lstatSync=(target,...rest)=>String(target)===h.file?staleStat:realLstat.call(fs,target,...rest);patched=true;
  const sessionId='session-fixed',requestId=`request-${mode}-only`;
  if(mode==='async')await h.store.async.startAttempt(lease,{sessionId,requestId});else h.store.startAttempt(lease,{sessionId,requestId});
  const saved=JSON.parse(fs.readFileSync(h.file,'utf8'));
  eq(saved.jobs[0].state,'preparing');
  eq(saved.jobs[0].attempts[0].state,'preparing');
  eq(saved.jobs[0].attempts[0].requestId,requestId);
  eq(saved.jobs[0].attempts[0].sessionId,sessionId);
  eq(h.store.isWritable(),true);
 }finally{if(patched)fs.lstatSync=realLstat;if(oldFD!==undefined)fs.closeSync(oldFD);await h.closeAll();}}});
await runAll();
