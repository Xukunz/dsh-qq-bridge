import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import { mock as nodeMockTimers } from 'node:test';
import {test,eq,ok,rejects,waitFor,runAll} from '../harness.mjs';
import {createDeliveryJournal} from '../../src/pipeline/delivery-journal.js';
import {createQueryDelivery} from '../../src/pipeline/query-delivery.js';
import {createAgentApi} from '../../src/agent-api/server.js';
import {BridgeError} from '../../src/errors.js';
const key='group:20001',userId='30001';let sequence=0;
const response=(text='数据',images=['base64://AA','base64://BB'])=>({text,images,rejectedImages:[],empty:false});
// ── 测试内可控时钟/定时器（T3-JOURNAL-ENCODER-VERIFY-06 Phase A 整改）────────────
// 用 Node 22.23.4 内建 node:test mock.timers（已在本机验证 enable/tick/reset 可用）。
// 只替换 Date 与定时器；真实异步（journal worker 落盘）照常推进，但**不消耗**虚拟时间，
// 因此 callBudgetMs 的边界由测试显式跨过，而不是由落盘延迟随机决定。
// 仅用于语义断言，不是延迟基准测试；finally 中 reset() 恢复全部全局/定时器。
function useVirtualClock({now=1_700_000_000_000}={}){
  nodeMockTimers.timers.enable({apis:['Date','setTimeout','setInterval'],now});
  return {tick:ms=>nodeMockTimers.timers.tick(ms),now:()=>Date.now(),restore:()=>nodeMockTimers.timers.reset()};
}
const realYield=()=>new Promise(r=>setImmediate(()=>setImmediate(r)));
// 真实耗时用 process.hrtime 计量（mock.timers 只替换 Date/定时器，不替换 hrtime）。
const realElapsedMs=t0=>Number(process.hrtime.bigint()-t0)/1e6;
// 只让真实事件循环推进（不推进虚拟时间）：等待 journal worker 落盘等真实异步。
// 以**真实耗时**为界，而不是事件循环轮数——setImmediate 轮远快于 worker 往返。
async function pumpUntil(predicate,{maxRealMs=2000,maxTurns=2000000}={}){
  const t0=process.hrtime.bigint();
  for(let i=0;i<maxTurns;i++){
    if(predicate())return true;
    if(realElapsedMs(t0)>maxRealMs)break;
    await realYield();
  }
  return predicate();
}
async function pumpSettled(promise,{maxRealMs=2000}={}){
  let settled=false;promise.then(()=>{settled=true;},()=>{settled=true;});
  await pumpUntil(()=>settled,{maxRealMs});
  return promise;
}
// 推进虚拟时间直到 promise 落定；每次 tick 之间让真实异步先行。
async function drive(promise,clock,{maxVirtualMs=1000,stepMs=5,maxRealMs=2000}={}){
  let settled=false;promise.then(()=>{settled=true;},()=>{settled=true;});
  const t0=process.hrtime.bigint();
  for(let elapsed=0;elapsed<=maxVirtualMs&&!settled;elapsed+=stepMs){
    await realYield();if(settled||realElapsedMs(t0)>maxRealMs)break;clock.tick(stepMs);
  }
  return promise;
}
function harness({dir=fs.mkdtempSync(path.join(os.tmpdir(),'durable-query-')),journalOptions={},flowOptions={}}={}){
 const identities=new WeakMap(),active=new WeakSet(),sent=[];let executes=0;const journal=createDeliveryJournal({file:path.join(dir,'journal.json'),identity:r=>identities.get(r),botUserId:'10001',...journalOptions}),flow=createQueryDelivery({journal,sendTimeoutMs:1,callBudgetMs:250,...flowOptions});
 const fresh=(actionId='action-'+(++sequence),extra={})=>{const r={id:'request-'+(++sequence),key,message:{userId,groupId:'20001',messageId:'source-'+actionId,text:'ww帮助',...extra},token:'fixture-token-'+sequence};identities.set(r,{actionId,key:r.key,userId:r.message.userId,messageId:r.message.messageId,text:r.message.text});active.add(r);journal.bindFresh(r);return r;};
 const input=(request,extra={})=>({request,key:request.key,command:'ww帮助',assertActive:()=>{if(!active.has(request))throw new BridgeError('AGENT_TOKEN_INVALID','fixture ended');},execute:async()=>{executes++;return response();},send:async frame=>{const id='real-ack-'+(++sequence);sent.push({...frame,ackMessageId:id});frame.onDelivered?.({messageId:id});return {delivered:1};},...extra});
 const bindResume=(original,{command,all=false,includeComplete=true,replyTo=original.message.messageId}={})=>{const event={key,userId:original.message.userId,messageId:'resume-'+(++sequence),text:'继续交付',replyTo},selected=journal.select(event,{command,all,includeComplete});eq(selected.status,'selected');const request=fresh('resume-action-'+sequence,{messageId:event.messageId,text:event.text,replyTo});const commands=journal.bindResume(request,selected.selection);return {request,commands};};
 return {dir,journal,flow,sent,fresh,input,bindResume,get executes(){return executes;},end:r=>active.delete(r),close:async(remove=true)=>{try{await flow.close?.();}catch{}try{await journal.close?.();}catch{}if(remove)fs.rmSync(dir,{recursive:true,force:true});}};
}
const data=h=>h.sent.filter(f=>f.images?.length||f.text&&!/^(?:结果仅部分交付|后台仍在执行|补送原结果)/u.test(f.text));
const seed=(h,r,command,execution,frames,error)=>{const s=h.journal.scope(r);s.operations.set(command.replace(/\s+/g,'').toLowerCase(),{command,execution,frames,preview:'旧结果',lastNotice:null,retained:true,empty:false,unavailableImages:0,...(error?{executionError:error}:{})});h.journal.checkpoint(s);};
test('DURABLE-01 same logical action on new request retains confirmed frames without backend reexecution',async()=>{const h=harness({flowOptions:{maxFramesPerCall:1}}),a=h.fresh('same');await h.flow.run(h.input(a));h.end(a);const b=h.fresh('same');await h.flow.run(h.input(b));eq(h.executes,1);eq(data(h).filter(f=>f.text==='数据').length,1);await h.close();});
test('DURABLE-02 real engine creates durable execution and individual ACK facts',async()=>{const h=harness(),r=h.fresh();const result=await h.flow.run(h.input(r));eq(result.delivery.complete,true);ok(fs.existsSync(path.join(h.dir,'journal.json')));const saved=JSON.parse(fs.readFileSync(path.join(h.dir,'journal.json'),'utf8'));eq(saved.actions[0].operations[0].execution,'returned');eq(saved.actions[0].operations[0].frames.map(f=>f.state),['confirmed','confirmed','confirmed']);ok(!JSON.stringify(saved).includes(r.token));await h.close();});
test('DURABLE-03 host resume across controlled restart sends only original pending cache and never execute',async()=>{const first=harness({flowOptions:{maxFramesPerCall:1}}),a=first.fresh();await first.flow.run(first.input(a));first.end(a);const h=harness({dir:first.dir}),selection=h.bindResume(a);const result=await h.flow.resume({...h.input(selection.request),commands:selection.commands});eq(h.executes,0);eq(result.delivery.complete,true);eq(data(h).filter(f=>f.text==='数据').length,0);eq(data(h).filter(f=>f.images?.length).length,2);ok(result.note.includes('原结果'));await h.close();});
test('DURABLE-04 explicit failed frame is retried once after restart, confirmed prefix is not repeated',async()=>{const first=harness(),a=first.fresh();let attempt=0;const input=first.input(a),send=input.send;input.send=async frame=>{if(++attempt===2)throw new BridgeError('ONEBOT_ACTION_FAILED','fixture rejected',{retcode:100});return send(frame);};await rejects(()=>first.flow.run(input),'ONEBOT_ACTION_FAILED');const h=harness({dir:first.dir}),selected=h.bindResume(a);const result=await h.flow.resume({...h.input(selected.request),commands:selected.commands});eq(h.executes,0);eq(result.delivery.complete,true);eq(data(h).filter(f=>f.text==='数据').length,0);eq(data(h).filter(f=>f.images?.length).length,2);await h.close();});
test('DURABLE-05 unknown send frame is never retransmitted, but pending tail may recover',async()=>{const first=harness(),a=first.fresh();let attempt=0;const input=first.input(a),send=input.send;input.send=async frame=>{if(++attempt===2)throw new BridgeError('ONEBOT_NOT_CONNECTED','fixture timeout');return send(frame);};await rejects(()=>first.flow.run(input),'ONEBOT_NOT_CONNECTED');const h=harness({dir:first.dir}),selected=h.bindResume(a);const result=await h.flow.resume({...h.input(selected.request),commands:selected.commands});eq(result.verdict,'partial');eq(result.delivery.unknown,1);eq(data(h).filter(f=>f.images?.[0]==='base64://AA').length,0);eq(data(h).filter(f=>f.images?.[0]==='base64://BB').length,1);eq(h.executes,0);await h.close();});
test('DURABLE-06 backend in-flight at crash becomes unconfirmed and resume never starts it again',async()=>{const first=harness(),a=first.fresh();seed(first,a,'ww帮助','in-flight',[]);const h=harness({dir:first.dir}),selected=h.bindResume(a);const result=await h.flow.resume({...h.input(selected.request),commands:selected.commands});eq(h.executes,0);eq(result.delivery.execution,'unconfirmed');eq(result.verdict,'partial');ok(result.note.includes('未确认'));await h.close();});
test('DURABLE-07 resumed not-started operation remains not-started rather than executing new work',async()=>{const h=harness(),a=h.fresh();seed(h,a,'ww帮助','not-started',[]);const selected=h.bindResume(a);const result=await h.flow.resume({...h.input(selected.request),commands:selected.commands});eq(h.executes,0);eq(result.delivery.execution,'not-started');eq(result.verdict,'partial');await h.close();});
test('DURABLE-08 a host resume cannot invent an extra command outside selected original operations',async()=>{const h=harness(),a=h.fresh();seed(h,a,'ww帮助','returned',[{kind:'text',text:'旧数据',state:'pending',bytes:9}]);const selected=h.bindResume(a);await rejects(()=>h.flow.resume({...h.input(selected.request),commands:['ww排行']}),'PERMISSION_DENIED');eq(h.executes,0);eq(data(h).length,0);await h.close();});
test('DURABLE-09 durable candidate requires real ACK ID; a delivered count alone stays unknown',async()=>{const h=harness(),a=h.fresh();await rejects(()=>h.flow.run(h.input(a,{execute:async()=>response('一帧',[]),send:async()=>({delivered:1})})),'ONEBOT_ACTION_FAILED');eq(h.flow.snapshot(a)[0].confirmed,0);eq(h.flow.snapshot(a)[0].unknown,1);await h.close();});
test('DURABLE-10 checkpoint failure before execute makes zero backend and QQ calls',async()=>{const h=harness({journalOptions:{fsImpl:{...fs,renameSync(){throw Error('fixture readonly');}}}}),a=h.fresh();await rejects(()=>h.flow.run(h.input(a)),'CONFIG_INVALID');eq(h.executes,0);eq(data(h).length,0);await h.close();});
test('DURABLE-11 checkpoint failure before frame send does not send it or claim unknown network delivery',async()=>{const h=harness({journalOptions:{fsImpl:{...fs,renameSync(...args){if(JSON.parse(fs.readFileSync(args[0])).actions.some(a=>a.operations.some(op=>op.frames.some(f=>f.state==='in-flight'))))throw Error('fixture before send');return fs.renameSync(...args);}}}}),a=h.fresh();await rejects(()=>h.flow.run(h.input(a,{execute:async()=>response('一帧',[])})),'CONFIG_INVALID');eq(data(h).length,0);eq(h.flow.snapshot(a)[0].unknown,0);eq(h.flow.snapshot(a)[0].pending,1);await h.close();});
test('DURABLE-12 real ACK followed by persistence failure remains confirmed in memory and unknown on restart',async()=>{const first=harness({journalOptions:{fsImpl:{...fs,renameSync(...args){if(JSON.parse(fs.readFileSync(args[0])).actions.some(a=>a.operations.some(op=>op.frames.some(f=>f.state==='confirmed'))))throw Error('fixture after ACK');return fs.renameSync(...args);}}}}),a=first.fresh();await rejects(()=>first.flow.run(first.input(a,{execute:async()=>response('一帧',[])})),'CONFIG_INVALID');eq(first.flow.snapshot(a)[0].confirmed,1);await first.close(false);const h=harness({dir:first.dir}),selected=h.bindResume(a);const result=await h.flow.resume({...h.input(selected.request),commands:selected.commands});eq(result.delivery.unknown,1);eq(h.executes,0);eq(data(h).length,0);await h.close();});
test('DURABLE-13 stale external ACK callback cannot erase already durable confirmed data',async()=>{const h=harness(),a=h.fresh();await rejects(()=>h.flow.run(h.input(a,{execute:async()=>response('一帧',[]),onDelivered:()=>{throw new BridgeError('AGENT_TOKEN_INVALID','fixture ended after ACK');}})),'AGENT_TOKEN_INVALID');eq(h.flow.snapshot(a)[0].confirmed,1);const saved=JSON.parse(fs.readFileSync(path.join(h.dir,'journal.json'),'utf8'));eq(saved.actions[0].operations[0].frames[0].state,'confirmed');await h.close();});
test('DURABLE-14 same command concurrent pages coalesce while different actions remain independent',async()=>{const h=harness(),a=h.fresh(),input=h.input(a);await Promise.all([h.flow.run(input),h.flow.run({...input,command:' WW 帮助 '})]);eq(h.executes,1);await h.flow.run(h.input(h.fresh()));eq(h.executes,2);await h.close();});
test('DURABLE-15 multi-operation resume shares one data page ceiling and keeps original order',async()=>{const h=harness({flowOptions:{maxFramesPerCall:2}}),a=h.fresh();seed(h,a,'ww帮助','returned',[{kind:'text',text:'甲1',state:'pending',bytes:4}]);seed(h,a,'ww排行','returned',[{kind:'text',text:'乙1',state:'pending',bytes:4},{kind:'text',text:'乙2',state:'pending',bytes:4}]);const selected=h.bindResume(a,{all:true});const first=await h.flow.resume({...h.input(selected.request),commands:selected.commands});eq(data(h).map(f=>f.text),['甲1','乙1']);eq(first.verdict,'partial');eq(first.delivery.pending,1);const second=await h.flow.resume({...h.input(selected.request),commands:selected.commands});eq(second.delivery.complete,true);eq(data(h).map(f=>f.text),['甲1','乙1','乙2']);eq(h.executes,0);await h.close();});
test('DURABLE-16 live late execution return is persisted to original action without sending after request ends',async()=>{const h=harness(),a=h.fresh();let release,markStarted;const gate=new Promise(r=>release=r),started=new Promise(r=>markStarted=r);const pending=h.flow.run(h.input(a,{execute:async()=>{markStarted();await gate;return response('迟到',[]);}}));try{await Promise.race([started,pending.then(()=>{throw Error('execution ended before starting');})]);h.end(a);release();await rejects(()=>pending,'AGENT_TOKEN_INVALID');const saved=JSON.parse(fs.readFileSync(path.join(h.dir,'journal.json'),'utf8'));eq(saved.actions[0].operations[0].execution,'returned');eq(saved.actions[0].operations[0].frames[0].state,'pending');eq(data(h).length,0);}finally{release();await pending.catch(()=>{});await h.close();}});
test('DURABLE-17 cancelled original action can retain late result facts but never reopen for resume',async()=>{const h=harness(),a=h.fresh();let release,markStarted;const gate=new Promise(r=>release=r),started=new Promise(r=>markStarted=r);const pending=h.flow.run(h.input(a,{execute:async()=>{markStarted();await gate;return response('迟到',[]);}}));try{await Promise.race([started,pending.then(()=>{throw Error('execution ended before starting');})]);const e={key,userId,messageId:'cancel-scope',text:'取消查询',replyTo:a.message.messageId},selected=h.journal.select(e);h.journal.retire(selected.selection,'cancelled');h.end(a);release();await rejects(()=>pending);const second=harness({dir:h.dir});eq(second.journal.select({...e,messageId:'resume-new',text:'继续交付'}).status,'blocked');eq(data(h).length,0);}finally{release();await pending.catch(()=>{});await h.close();}});
test('DURABLE-18 ordinary Agent API backend route actually passes its journal into the execution engine',async()=>{const h=harness(),a=h.fresh(),catalog={items:[{command:'ww帮助',readonly:true}]};let executed=0;const api=createAgentApi({deliveryJournal:h.journal,requests:{assertActive(){}},validateRequest(){},catalog,context:{markQueried(){}},backend:{execute:async()=>{executed++;return response('实际API',[]);}},sender:{send:async frame=>{frame.onDelivered?.({messageId:'api-ack'});return {delivered:1};}},readonlyAllow:['ww'],deny:[]});await api.handlers['/agent/backend-query']({command:'ww帮助'},key,a);ok(fs.existsSync(path.join(h.dir,'journal.json')));eq(executed,1);eq(h.journal.snapshot(a).operations[0].confirmed,1);await h.close();});
test('DURABLE-19 mapped file bytes remain original after first page then restart and file deletion',async()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'durable-file-')),file=path.join(dir,'image.png'),bytes=Buffer.from('original-backend-image');fs.writeFileSync(file,bytes);const first=harness({dir,flowOptions:{maxFramesPerCall:1,media:{allowedRoots:[dir]}}}),a=first.fresh();await first.flow.run(first.input(a,{execute:async()=>response('数据',[{kind:'file',data:file}])}));fs.writeFileSync(file,'changed');fs.unlinkSync(file);await first.close(false);const h=harness({dir}),selected=h.bindResume(a);const result=await h.flow.resume({...h.input(selected.request),commands:selected.commands});eq(result.delivery.complete,true);const image=data(h).find(f=>f.images?.length).images[0];eq(Buffer.from(image.data.slice(9),'base64').toString('hex'),bytes.toString('hex'));eq(h.executes,0);await h.close();});
test('DURABLE-20 unverified URL is not downloaded or silently treated as an independent recoverable image',async()=>{const first=harness({flowOptions:{maxFramesPerCall:1}}),a=first.fresh();await first.flow.run(first.input(a,{execute:async()=>response('数据',['https://example.invalid/original.png'])}));const h=harness({dir:first.dir}),selected=h.bindResume(a);const result=await h.flow.resume({...h.input(selected.request),commands:selected.commands});eq(result.verdict,'partial');eq(result.delivery.unavailableImages,1);eq(data(h).filter(f=>f.images?.length).length,0);ok(result.note.includes('不可恢复'));eq(h.executes,0);await h.close();});
test('DURABLE-21 ordinary run of a restored unknown execution reports uncertainty and cannot execute again',async()=>{const first=harness(),a=first.fresh('unknown-run');seed(first,a,'ww帮助','in-flight',[]);const h=harness({dir:first.dir}),r=h.fresh('unknown-run');const error=await rejects(()=>h.flow.run(h.input(r)),'BACKEND_UNREACHABLE');ok(error.message.includes('未确认'));eq(h.executes,0);await h.close();});
test('DURABLE-22 fresh rebound can await old execution facts without inheriting retired callers page error',async()=>{const h=harness(),a=h.fresh('late-rebound');let release,markStarted,calls=0,next;const gate=new Promise(r=>release=r),started=new Promise(r=>markStarted=r);const old=h.flow.run(h.input(a,{execute:async()=>{calls++;markStarted();await gate;return response('数据',[]);}}));try{await Promise.race([started,old.then(()=>{throw Error('execution ended before starting');})]);h.end(a);const b=h.fresh('late-rebound');next=h.flow.run(h.input(b));release();await rejects(()=>old,'AGENT_TOKEN_INVALID');eq((await next).delivery.complete,true);eq(calls,1);eq(data(h).filter(f=>f.text==='数据').length,1);}finally{release();await old.catch(()=>{});if(next)await next.catch(()=>{});await h.close();}});
test('DURABLE-23 original target pacing covers later host resume headers and cached data',async()=>{const h=harness({flowOptions:{maxFramesPerCall:1,gapMs:20,callBudgetMs:500}}),a=h.fresh(),times=[];const input=h.input(a),send=input.send;input.send=async f=>{times.push(Date.now());return send(f);};await h.flow.run(input);h.end(a);const selected=h.bindResume(a),next=h.input(selected.request),sendNext=next.send;next.send=async f=>{times.push(Date.now());return sendNext(f);};await h.flow.resume({...next,commands:selected.commands});ok(times.length>=4);ok(times.slice(1).every((at,i)=>at-times[i]>=17));eq(h.executes,1);await h.close();});
test('DURABLE-24 nonpersistable secret payload still counts against global retained memory before data send',async()=>{const h=harness({journalOptions:{maxRetainedBytes:20,secrets:['fixture-auth-secret']}}),a=h.fresh();const result=await h.flow.run(h.input(a,{execute:async()=>response('fixture-auth-secret'.repeat(3),[])}));eq(result.verdict,'partial');eq(result.delivery.retained,false);eq(data(h).length,0);ok(!fs.readFileSync(path.join(h.dir,'journal.json'),'utf8').includes('fixture-auth-secret'));await h.close();});
test('DURABLE-25 retired caller cannot persist a fresh operation before active guard',async()=>{const h=harness(),a=h.fresh();h.end(a);await rejects(()=>h.flow.run(h.input(a)),'AGENT_TOKEN_INVALID');eq(fs.existsSync(path.join(h.dir,'journal.json')),false);eq(h.executes,0);await h.close();});
test('DURABLE-26 requestless legacy call remains legacy even if a journal service is available',async()=>{const h=harness(),r=h.fresh(),input=h.input(r);delete input.request;input.execute=async()=>response('旧接口',[{kind:'file',data:'/fixture/legacy.png'}]);const result=await h.flow.run(input);eq(result.delivery.complete,true);eq(data(h).filter(f=>f.images?.length).length,1);eq(fs.existsSync(path.join(h.dir,'journal.json')),false);await h.close();});
test('DURABLE-27 host-only API resume delivers selected cache with zero backend execution',async()=>{const h=harness(),a=h.fresh();seed(h,a,'ww帮助','returned',[{kind:'text',text:'原缓存',state:'pending',bytes:9}]);const selected=h.bindResume(a),input=h.input(selected.request);let calls=0;const api=createAgentApi({deliveryJournal:h.journal,requests:{assertActive(r){if(r!==selected.request)throw new BridgeError('AGENT_TOKEN_INVALID','wrong current');}},validateRequest(){},catalog:{items:[{command:'ww帮助',readonly:true}]},context:{},backend:{execute:async()=>{calls++;return response();}},sender:{send:input.send},readonlyAllow:['ww'],deny:[]});const result=await api.resumeDelivery(selected.request,selected.commands);eq(result.delivery.complete,true);eq(calls,0);eq(api.stats().backendQueries,0);eq(data(h).filter(f=>f.text==='原缓存').length,1);await h.close();});
test('DURABLE-28 host cached pages retain the original per-key query call limit',async()=>{const h=harness(),a=h.fresh();seed(h,a,'ww帮助','returned',[{kind:'text',text:'原缓存',state:'pending',bytes:9}]);const selected=h.bindResume(a),api=createAgentApi({deliveryJournal:h.journal,requests:{assertActive(){}},validateRequest(){},catalog:{items:[{command:'ww帮助',readonly:true}]},context:{},backend:{execute:async()=>{throw Error('must not execute');}},sender:{send:h.input(selected.request).send},readonlyAllow:['ww'],deny:[],limits:{perMinute:1}});await api.resumeDelivery(selected.request,selected.commands);const before=h.sent.length;await rejects(()=>api.resumeDelivery(selected.request,selected.commands),'RATE_LIMITED');eq(h.sent.length,before);await h.close();});
test('DURABLE-29 host recovery does not bypass backend switch key permissions or current readonly catalog',async()=>{const h=harness(),a=h.fresh();seed(h,a,'ww帮助','returned',[{kind:'text',text:'原缓存',state:'pending',bytes:9}]);const selected=h.bindResume(a);let enabled=false,allowed=true;const item={command:'ww帮助',readonly:true},api=createAgentApi({deliveryJournal:h.journal,requests:{assertActive(){}},validateRequest(){},isBackendEnabled:()=>enabled,isAllowedKey:()=>allowed,catalog:{items:[item]},context:{},backend:{},sender:{send:h.input(selected.request).send},readonlyAllow:['ww'],deny:[]});await rejects(()=>api.resumeDelivery(selected.request,selected.commands),'BACKEND_DISABLED');enabled=true;allowed=false;await rejects(()=>api.resumeDelivery(selected.request,selected.commands),'PERMISSION_DENIED');allowed=true;item.readonly=false;await rejects(()=>api.resumeDelivery(selected.request,selected.commands),e=>['PERMISSION_DENIED','COMMAND_NOT_ALLOWED'].includes(e.code));eq(h.sent.length,0);await h.close();});
test('DURABLE-30 host resume requires the private resume binding and cannot turn a fresh request into an execute shortcut',async()=>{const h=harness(),a=h.fresh();seed(h,a,'ww帮助','returned',[{kind:'text',text:'原缓存',state:'pending',bytes:9}]);const api=createAgentApi({deliveryJournal:h.journal,requests:{assertActive(){}},validateRequest(){},catalog:{items:[{command:'ww帮助',readonly:true}]},context:{},backend:{},sender:{send:h.input(a).send},readonlyAllow:['ww'],deny:[]});await rejects(()=>api.resumeDelivery(a,['ww帮助']),'CONFIG_INVALID');eq(data(h).length,0);await h.close();});
test('DURABLE-31 known permission loss after intent logging but before execute stays not-started',async()=>{let onLogged=()=>{};const h=harness({journalOptions:{fsImpl:{...fs,renameSync(...args){const result=fs.renameSync(...args);if(JSON.parse(fs.readFileSync(args[1])).actions.some(a=>a.operations.some(op=>op.execution==='in-flight')))onLogged();return result;}}}}),a=h.fresh();onLogged=()=>h.end(a);await rejects(()=>h.flow.run(h.input(a)),'AGENT_TOKEN_INVALID');eq(h.executes,0);const saved=JSON.parse(fs.readFileSync(path.join(h.dir,'journal.json'),'utf8'));eq(saved.actions[0].operations[0].execution,'not-started');await h.close();});
test('DURABLE-32 late original ACK remains confirmed on cancelled action and never counts as newer request delivery',async()=>{
 // 测试内可控时钟/定时器：30ms callBudgetMs 边界由本测试显式跨过，而不是由 journal 落盘延迟随机决定。
 const clock=useVirtualClock();
 const h=harness({flowOptions:{callBudgetMs:30,sendTimeoutMs:1}});
 let release=()=>{},first,next,sendEntered=false;
 try{
  const a=h.fresh();
  const gate=new Promise(r=>release=r),input=h.input(a),send=input.send;
  input.execute=async()=>response('迟到旧数据',[]);
  input.send=async f=>{sendEntered=true;if(f.text==='迟到旧数据')await gate;return send(f);};
  input.onDelivered=()=>{throw new BridgeError('AGENT_TOKEN_INVALID','old callback ended');};
  await h.journal.checkpointAsync(h.journal.scope(a));
  // 阶段门1：迟到帧**确实进入了 send** 并被 gate 挂起（不是 retain() 建立的未发送 pending）。
  const runA=h.flow.run(input);
  let runSettled=false;runA.then(()=>{runSettled=true;},()=>{runSettled=true;});
  await pumpUntil(()=>sendEntered||runSettled,{maxRealMs:2000});
  ok(sendEntered,'阶段门1：迟到帧必须真正进入 send 后才跨过 30ms 边界');
  clock.tick(60); // 显式跨过 callBudgetMs=30：send 仍被 gate 挂起 => 唯一帧记为 unknown
  first=await drive(runA,clock,{maxVirtualMs:500});
  eq(first.delivery.unknown,1);
  const control=h.journal.select({key,userId,messageId:'late-cancel',text:'取消查询',replyTo:a.message.messageId});
  h.journal.retire(control.selection,'cancelled');
  h.end(a);
  const b=h.fresh();
  next=h.flow.run(h.input(b,{execute:async()=>response('新请求数据',[])}));
  release();
  // 阶段门2：新请求在自己的 30ms 窗口内完成（虚拟时间不推进，窗口不会被落盘延迟吃掉）。
  await pumpSettled(next);
  await drive(waitFor(()=>h.journal.snapshot(a).operations[0].confirmed===1,{timeoutMs:200}),clock,{maxVirtualMs:400,stepMs:10});
  eq(h.flow.snapshot(b)[0].confirmed,1);
  eq(h.journal.snapshot(a).status,'cancelled');
  const restored=harness({dir:h.dir});
  eq(restored.journal.select({key,userId,messageId:'cannot-reopen',text:'继续交付',replyTo:a.message.messageId},{includeComplete:true}).status,'blocked');
 }finally{
  try{release();}catch{}
  if(next)await next.catch(()=>{});
  clock.restore(); // 恢复全部全局/定时器后再做夹具清理
  await h.close();
 }
});
test('DURABLE-32B crossing the 30ms call deadline before send sends nothing and records no false ACK',async()=>{
 const clock=useVirtualClock();
 const h=harness({flowOptions:{callBudgetMs:30,sendTimeoutMs:1}});
 try{
  const a=h.fresh();
  const input=h.input(a,{execute:async()=>response('超时前数据',[])});
  let sends=0;const base=input.send;input.send=async f=>{sends++;return base(f);};
  const runA=h.flow.run(input);
  // 阶段门：帧已由 retain() 建立（pending 事实），且一次 send 都还没发生。
  await pumpUntil(()=>(h.journal.snapshot(a).operations[0]?.total??0)>0,{maxRealMs:2000});
  eq(sends,0);
  clock.tick(60); // 在 send 之前显式跨过 callBudgetMs=30
  const first=await drive(runA,clock,{maxVirtualMs:500});
  eq(sends,0);                     // 没有发起过发送
  eq(h.sent.length,0);             // 一次都没有真正送出
  eq(first.delivery.confirmed,0);  // 不虚报 ACK
  eq(first.delivery.complete,false);
  eq(first.delivery.total,1);
  // 事实必须是“未送达”：pending（未发）或 in-flight（发出中被放弃），绝不能是 confirmed。
  ok(first.delivery.pending+first.delivery.unknown===1,'deadline-before-send must leave exactly one undelivered frame');
  ok(first.delivery.pending>=1||first.delivery.unknown>=1,'frame must remain undelivered');
  const snap=h.journal.snapshot(a);
  eq(snap.operations[0].confirmed,0);
  eq(snap.operations[0].total,1);
 }finally{clock.restore();await h.close();}
});
test('DURABLE-32C crossing the 30ms call deadline before execute records not-started and never queries backend',async()=>{
 const clock=useVirtualClock();
 const h=harness({flowOptions:{callBudgetMs:30,sendTimeoutMs:1}});
 try{
  const a=h.fresh();
  let executes=0,sends=0;
  const input=h.input(a,{execute:async()=>{executes++;return response('不该执行',[]);}});
  const base=input.send;input.send=async f=>{sends++;return base(f);};
  const runA=h.flow.run(input);
  clock.tick(60); // 在任何执行之前就跨过 callBudgetMs=30
  const result=await pumpSettled(runA);
  // not-started 事实由 startExecution 的窗口守卫写入；等它落定再断言。
  await pumpUntil(()=>h.journal.snapshot(a).operations[0]?.execution==='not-started',{maxRealMs:2000});
  eq(executes,0);                  // 后端从未被调用
  eq(sends,0);
  eq(h.sent.length,0);
  const snap=h.journal.snapshot(a);
  eq(snap.operations[0].execution,'not-started');
  eq(snap.operations[0].confirmed,0);
  ok(result.delivery,'early return must still carry delivery facts');
  eq(result.delivery.confirmed,0);
  eq(result.delivery.complete,false);
 }finally{clock.restore();await h.close();}
});
test('DURABLE-33 original run interface keeps a rejected Promise for a typed inactive caller',async()=>{const h=harness(),a=h.fresh();h.end(a);let result,synchronous=false;try{result=h.flow.run(h.input(a));}catch{synchronous=true;}eq(synchronous,false);eq(typeof result.then,'function');await rejects(()=>result,'AGENT_TOKEN_INVALID');await h.close();});

test('DURABLE-34 REVIEW-R3 repeated long-gap recovery pages eventually deliver data',async()=>{const h=harness({flowOptions:{gapMs:60,callBudgetMs:50,sendTimeoutMs:1}}),a=h.fresh();try{seed(h,a,'ww帮助','returned',[{kind:'text',state:'pending',text:'原待发数据',bytes:15}]);let result;for(let i=0;i<5;i++){const selected=h.bindResume(a);result=await h.flow.resume({...h.input(selected.request),commands:selected.commands});h.end(selected.request);if(result.delivery.complete)break;}eq(result.delivery.complete,true);eq(data(h).filter(f=>f.text==='原待发数据').length,1);eq(h.executes,0);ok(h.sent.some(f=>String(f.noticePrefix??f.text).includes('补送原结果')));}finally{await h.close();}});
test('DURABLE-35 REVIEW-R4 ACK claim survives restart and is scoped by target',async()=>{const first=harness(),a=first.fresh();await first.flow.run(first.input(a,{execute:async()=>response('旧帧',[]),send:async f=>{f.onDelivered({messageId:'shared-ack'});return {delivered:1};}}));const h=harness({dir:first.dir}),b=h.fresh();try{await rejects(()=>h.flow.run(h.input(b,{execute:async()=>response('新帧',[]),send:async f=>{f.onDelivered({messageId:'shared-ack'});return {delivered:1};}})),'ONEBOT_ACTION_FAILED');eq(h.flow.snapshot(b)[0].unknown,1);eq(h.flow.snapshot(b)[0].confirmed,0);const saved=JSON.parse(fs.readFileSync(path.join(h.dir,'journal.json')));eq(saved.actions[0].operations[0].frames[0].state,'confirmed');eq(saved.actions[1].operations[0].frames[0].text,'新帧');}finally{await h.close();}});
test('DURABLE-36 fresh execution commits its actual intent once before backend entry',async()=>{
 const committed=[];let atExecute,executionAtEntry;
 const h=harness({journalOptions:{fsImpl:{...fs,renameSync(...args){const result=fs.renameSync(...args);committed.push(JSON.parse(fs.readFileSync(args[1])));return result;}}}}),r=h.fresh();
 try{
  await h.flow.run(h.input(r,{execute:async()=>{atExecute=committed.length;executionAtEntry=JSON.parse(fs.readFileSync(path.join(h.dir,'journal.json'))).actions[0].operations[0].execution;return response('single',[]);}}));
  eq(executionAtEntry,'in-flight');eq(atExecute,1);eq(committed[0].actions[0].operations[0].execution,'in-flight');eq(h.flow.snapshot(r)[0].confirmed,1);
 }finally{await h.close();}
});
await runAll();
