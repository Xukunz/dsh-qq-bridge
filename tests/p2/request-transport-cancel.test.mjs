import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {test,eq,ok,rejects,waitFor,runAll} from '../harness.mjs';
import {createDshSessions,policyOf} from '../../src/dsh/sessions.js';
import {createDshIntentJudge} from '../../src/dsh/intent.js';
import {createDshRpc} from '../../src/dsh/rpc.js';
import {normalizeEvent} from '../../src/onebot/events.js';
const key='group:20001';
function harness(){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cancel-sessions-')),file=path.join(dir,'sessions.json');fs.writeFileSync(file,JSON.stringify({sessions:{[key]:'old-main'},sessionPolicies:{[key]:policyOf('qq-chat')}}));
 const calls=[];let failPrompt=false,abortAtPrompt=null,cleanupFailure=false,cleanupGate=null;const followed=[];
 const rpc={call:async(method,payload,options)=>{calls.push({method,payload,options});if(method==='session/prompt'){abortAtPrompt?.abort();if(failPrompt)throw Object.assign(new Error('fixture disconnected'),{code:'DSH_UNREACHABLE'});return {ok:true};}if(method==='session/projections'){await cleanupGate;if(cleanupFailure==='report')return {ok:false,code:'unreachable'};if(cleanupFailure)throw Object.assign(new Error('cleanup unavailable'),{code:'DSH_UNREACHABLE'});}if(method==='workspace/create')return {ok:true,value:{workspace:{workspaceId:'ws'}}};if(method==='session/create')return {ok:true,value:{sessionId:'new-main'}};if(method==='session/projections')return {ok:true,value:{inbox:{'next-turn':[],'next-step':[]}}};return {ok:true};}};
 const sessions=createDshSessions({rpc,stream:{follow(id){followed.push(id);},forget(){}},config:{dsh:{sessionCwd:dir,agentPreset:'qq-chat',model:'fixture',provider:'fixture'},send:{queueMax:10}},statePath:file});
 return {sessions,calls,followed,setCleanupFailure:value=>cleanupFailure=value,holdCleanup:value=>cleanupGate=value,recover:()=>failPrompt=false,fail:()=>failPrompt=true,setAbort:signal=>abortAtPrompt=signal,close:()=>fs.rmSync(dir,{recursive:true,force:true})};
}
test('TRANSCANCEL-01 pre-aborted delivery does not ensure, prompt or enqueue',async()=>{
 const h=harness(),c=new AbortController();c.abort();try{await rejects(()=>h.sessions.deliver(key,'old prompt',{signal:c.signal,requestId:'original-action'}),'AGENT_TOKEN_INVALID');eq(h.calls.length,0);eq(h.sessions.pendingCount(key),0);}finally{h.close();}
});
test('TRANSCANCEL-02 abort during failed prompt cannot queue cancelled work',async()=>{
 const h=harness(),c=new AbortController();try{h.fail();h.setAbort(c);await rejects(()=>h.sessions.deliver(key,'old prompt',{signal:c.signal,requestId:'original-action'}),'AGENT_TOKEN_INVALID');eq(h.sessions.pendingCount(key),0);eq(h.calls[0].options.signal,c.signal);}finally{h.close();}
});
test('TRANSCANCEL-03 cancellation removes only its action and strict retirement preserves another pending action',async()=>{
 const h=harness();try{h.fail();await h.sessions.deliver(key,'A prompt',{requestId:'action-a'});await h.sessions.deliver(key,'B prompt',{requestId:'action-b'});eq(h.sessions.pendingCount(key),2);eq(h.sessions.dropPending(key,'action-a'),1);eq(h.sessions.pendingCount(key),1);const retired=await h.sessions.retire(key,{requireRemoteCleanup:true,preservePending:true});eq(retired.retired,true);eq(h.sessions.pendingCount(key),1);eq(retired.preservedPending,1);eq(h.sessions.keyOf('old-main'),null);}finally{h.close();}
});
test('TRANSCANCEL-04 foreign notices are normalized away before they can become recall controls',()=>{
 for(const notice_type of ['group_recall','friend_recall'])eq(normalizeEvent({post_type:'notice',notice_type,self_id:'99999',user_id:'30001',group_id:'20001',message_id:'m1'},{selfId:'10001'}).reason,'foreign-self-id');
});
test('TRANSCANCEL-05 classifier external abort settles wait, retires its own auxiliary session and keeps usage accounting',async()=>{
 const controller=new AbortController(),retired=[],forgotten=[];let waiting=false,resolveTurn;const sessions={ensure:async()=> 'aux',deliver:async()=>({ok:true,sessionId:'aux'}),retire:async(k,opts)=>{retired.push({k,opts});return {retired:true};}};
 const stream={awaitTurn:async(sid,{signal})=>{waiting=true;return new Promise(r=>{resolveTurn=r;signal.addEventListener('abort',()=>r({aborted:true,text:'',usages:[]}),{once:true});});},forget:id=>forgotten.push(id)};
 const judge=createDshIntentJudge({sessions,stream,timeoutMs:1000,resolveImages:async()=>[]});const pending=judge.judge({key,prompt:'fixture',message:{images:[]},signal:controller.signal});
 try{await waitFor(()=>waiting);controller.abort();const done=await Promise.race([pending.then(()=>({ok:true}),err=>({error:err})),new Promise(r=>setTimeout(()=>r({timeout:true}),80))]);if(done.timeout)resolveTurn({aborted:true,text:'',usages:[]});ok(!done.timeout,'external abort did not settle native classifier');eq(retired.length,1);eq(retired[0].opts.requireRemoteCleanup,true);eq(forgotten,['aux']);}finally{resolveTurn?.({aborted:true,text:'',usages:[]});await pending.catch(()=>{});await judge.close();}
});
test('TRANSCANCEL-06 native RPC pre-abort does not authenticate/fetch and completed calls detach abort listeners',async()=>{
 let auth=0,fetches=0;const rpc=createDshRpc({baseUrl:'http://127.0.0.1:1',auth:{authenticate:async()=>{auth++;return 'fixture';}},fetchImpl:async(url,opts)=>{fetches++;return new Response(JSON.stringify({type:'server-response',rpcId:JSON.parse(opts.body).rpcId,result:{ok:true,value:{}}}));}});const stopped=new AbortController();stopped.abort();await rejects(()=>rpc.call('session/cancel',{sessionId:'old'},{signal:stopped.signal}),'DSH_UNREACHABLE');eq(auth,0);eq(fetches,0);
 const live=new AbortController();let adds=0,removes=0;const add=live.signal.addEventListener.bind(live.signal),remove=live.signal.removeEventListener.bind(live.signal);live.signal.addEventListener=(...args)=>{adds++;return add(...args);};live.signal.removeEventListener=(...args)=>{removes++;return remove(...args);};await rpc.call('session/cancel',{sessionId:'old'},{signal:live.signal});eq(adds,removes);
});
test('TRANSCANCEL-07 cancellation remains attached while the native RPC response body is pending',async()=>{
 const controller=new AbortController();let reading=false,release;const rpc=createDshRpc({baseUrl:'http://127.0.0.1:1',timeoutMs:1000,auth:{authenticate:async()=> 'fixture'},fetchImpl:async(url,opts)=>({status:200,ok:true,json:async()=>{reading=true;return new Promise((resolve,reject)=>{release=()=>reject(new DOMException('fixture release','AbortError'));opts.signal.addEventListener('abort',release,{once:true});});}})});const task=rpc.call('session/cancel',{sessionId:'old'},{signal:controller.signal});try{await waitFor(()=>reading);controller.abort();const done=await Promise.race([task.then(()=>({ok:true}),error=>({error})),new Promise(r=>setTimeout(()=>r({timeout:true}),80))]);if(done.timeout)release();ok(!done.timeout,'RPC dropped cancellation before reading the body');eq(done.error.code,'DSH_UNREACHABLE');}finally{release?.();await task.catch(()=>{});}
});
test('TRANSCANCEL-08 native RPC timeout includes response body and does not strand the serial chain',async()=>{
 let release;const rpc=createDshRpc({baseUrl:'http://127.0.0.1:1',timeoutMs:25,auth:{authenticate:async()=> 'fixture'},fetchImpl:async(url,opts)=>({status:200,ok:true,json:async()=>new Promise((resolve,reject)=>{release=()=>reject(new DOMException('fixture release','AbortError'));opts.signal.addEventListener('abort',release,{once:true});})})});const task=rpc.call('session/cancel',{sessionId:'old'});try{const done=await Promise.race([task.then(()=>({ok:true}),error=>({error})),new Promise(r=>setTimeout(()=>r({timeout:true}),80))]);if(done.timeout)release();ok(!done.timeout,'RPC timeout stopped after headers');eq(done.error.code,'DSH_UNREACHABLE');}finally{release?.();await task.catch(()=>{});}
});
test('TRANSCANCEL-09 failed strict cleanup blocks ensure/deliver/watchdog flush and keeps the other action',async()=>{
 const h=harness();try{h.fail();await h.sessions.deliver(key,'B prompt',{requestId:'action-b'});h.recover();h.setCleanupFailure(true);await rejects(()=>h.sessions.retire(key,{requireRemoteCleanup:true,preservePending:true}),'DSH_UNREACHABLE');const prompts=h.calls.filter(c=>c.method==='session/prompt').length,followed=h.followed.length;
 await rejects(()=>h.sessions.ensure(key),'DSH_UNREACHABLE');const direct=await h.sessions.deliver(key,'direct',{requeueOnFailure:false});eq(direct.ok,false);const flushed=await h.sessions.flush();eq(flushed[0].delivered,0);eq(flushed[0].remaining,1);eq(h.sessions.pendingCount(key),1);eq(h.calls.filter(c=>c.method==='session/prompt').length,prompts);eq(h.followed.length,followed);
 h.setCleanupFailure(false);const retired=await h.sessions.retire(key,{requireRemoteCleanup:true,preservePending:true});eq(retired.retired,true);eq((await h.sessions.flush())[0].delivered,1);const last=h.calls.filter(c=>c.method==='session/prompt').at(-1);eq(last.payload.sessionId,'new-main');eq(last.payload.requestId,'action-b');eq(h.sessions.pendingCount(key),0);
 }finally{h.close();}
});
test('TRANSCANCEL-10 quarantine starts before remote await and an ordinary retirement cannot weaken strict cleanup',async()=>{
 const h=harness();let release;const gate=new Promise(r=>release=r);try{h.fail();await h.sessions.deliver(key,'B prompt',{requestId:'action-b'});h.recover();h.holdCleanup(gate);h.setCleanupFailure(true);const retiring=h.sessions.retire(key,{requireRemoteCleanup:true,preservePending:true});retiring.catch(()=>{});await waitFor(()=>h.calls.some(c=>c.method==='session/projections'));await rejects(()=>h.sessions.ensure(key),'DSH_UNREACHABLE');eq((await h.sessions.flush())[0].delivered,0);const ordinary=h.sessions.retire(key);ordinary.catch(()=>{});release();await Promise.allSettled([retiring,ordinary]);eq(h.sessions.pendingCount(key),1);eq(h.sessions.snapshot().sessions[key],'old-main');await rejects(()=>h.sessions.ensure(key),'DSH_UNREACHABLE');}finally{release?.();h.close();}
});
test('TRANSCANCEL-11 cleanupPending reports also quarantine watchdog replay and preserve B across ordinary retry',async()=>{
 const h=harness();try{h.fail();await h.sessions.deliver(key,'B prompt',{requestId:'action-b'});h.recover();h.setCleanupFailure('report');const first=await h.sessions.retire(key,{requireRemoteCleanup:true,preservePending:true});eq(first.cleanupPending,true);eq(h.sessions.isQuarantined(key),true);const prompts=h.calls.filter(c=>c.method==='session/prompt').length;eq((await h.sessions.flush())[0].delivered,0);eq((await h.sessions.retire(key)).cleanupPending,true);eq(h.calls.filter(c=>c.method==='session/prompt').length,prompts);eq(h.sessions.pendingCount(key),1);h.setCleanupFailure(false);eq((await h.sessions.retire(key)).retired,true);eq(h.sessions.isQuarantined(key),false);eq((await h.sessions.flush())[0].delivered,1);eq(h.calls.filter(c=>c.method==='session/prompt').at(-1).payload.requestId,'action-b');}finally{h.close();}
});
await runAll();
