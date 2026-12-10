import { test, eq, ok, rejects, waitFor, runAll } from '../harness.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDshSessions } from '../../src/dsh/sessions.js';
import { createDshIntentJudge } from '../../src/dsh/intent.js';
const message={userId:'30001',text:'这个号怎么配',images:['fixture:image']};
function harness({delivery={ok:true,sessionId:'intent-session'},turn={text:'{"kind":"query"}',toolCalls:0,usages:[]},hold=false,maxRounds=20,existingSession=false,retireFails=false,ensureFails=false}={}){
 const order=[],delivered=[],retired=[],forgotten=[],usage=[];let resolveTurn;
 const state={sessions:existingSession?{'group:20001':'old-intent-session'}:{}};
 const sessions={snapshot:()=>structuredClone(state),ensure:async key=>{order.push('ensure');state.sessions[key]='intent-session';if(ensureFails)throw new Error('fixture selectModel failed after session persisted');return 'intent-session';},deliver:async(key,prompt,options)=>{order.push('deliver');delivered.push({key,prompt,options});if(!hold)queueMicrotask(()=>resolveTurn?.(turn));return delivery;},retire:async(key,options)=>{retired.push({key,options});if(retireFails)throw new Error('fixture cleanup failure');delete state.sessions[key];return {retired:true};}};
 const stream={awaitTurn:async(sid,{signal,timeoutMs})=>{order.push('wait');ok(timeoutMs>0);return new Promise(r=>{resolveTurn=r;signal.addEventListener('abort',()=>r({text:'',aborted:true,usages:[]}),{once:true});});},forget:sid=>forgotten.push(sid)};
 const judge=createDshIntentJudge({sessions,stream,timeoutMs:1000,maxRounds,resolveImages:async refs=>{eq(refs,['fixture:image']);return [{data:Buffer.from('fixture'),mime:'image/png'}];},onUsage:data=>usage.push(data)});
 return {judge,order,delivered,retired,forgotten,usage,run:()=>judge.judge({key:'group:20001',prompt:'{"trusted":"data"}',message})};
}
test('DSHINTENT-01 subscribes before delivering, never queues classification, preserves attached images',async()=>{
 const h=harness();try{eq(await h.run(),'{"kind":"query"}');eq(h.order,['ensure','wait','deliver']);eq(h.delivered[0].options.requeueOnFailure,false);ok(typeof h.delivered[0].options.requestId==='string');eq(h.delivered[0].options.images.length,1);eq(h.forgotten,['intent-session']);eq(h.retired.length,0);eq(h.usage.length,1);}finally{await h.judge.close();}
});
test('DSHINTENT-02 unsuccessful delivery aborts pending wait, retires session and cannot report success',async()=>{
 const h=harness({delivery:{ok:false,queued:true,code:'DSH_UNREACHABLE'}});try{await rejects(()=>h.run(),'DSH_UNREACHABLE');eq(h.retired.length,1);eq(h.forgotten,['intent-session']);eq(h.delivered[0].options.requeueOnFailure,false);}finally{await h.judge.close();}
});
test('DSHINTENT-03 timeout, aborted turn or any tool attempt is rejected and old session retired',async()=>{
 for(const extra of [{timedOut:true},{aborted:true},{toolCalls:1}]){const h=harness({turn:{text:'{"kind":"query"}',usages:[],...extra}});try{await rejects(()=>h.run(),e=>['DSH_UNREACHABLE','DSH_PROTOCOL_MISMATCH'].includes(e.code));eq(h.retired.length,1);eq(h.forgotten,['intent-session']);}finally{await h.judge.close();}}
});
test('DSHINTENT-04 close cancels active wait and refuses later classification work',async()=>{
 const h=harness({hold:true});const pending=h.run();pending.catch(()=>{});try{await waitFor(()=>h.order.includes('wait'),{timeoutMs:500});await h.judge.close();await rejects(()=>pending,'DSH_UNREACHABLE');await rejects(()=>h.run(),'DSH_UNREACHABLE');eq(h.retired.length,1);}finally{await h.judge.close();}
});
test('DSHINTENT-05 a replaced session cannot accidentally use the old stream result',async()=>{
 const h=harness({delivery:{ok:true,sessionId:'replacement-session'}});try{await rejects(()=>h.run(),'DSH_PROTOCOL_MISMATCH');eq(h.retired.length,1);}finally{await h.judge.close();}
});
test('DSHINTENT-06 pre-existing auxiliary session is retired before classification after restart',async()=>{
 const h=harness({existingSession:true});try{eq(await h.run(),'{"kind":"query"}');eq(h.retired.length,1);eq(h.delivered.length,1);}finally{await h.judge.close();}
});
test('DSHINTENT-07 bounded auxiliary rounds retire old history before the next prompt',async()=>{
 const h=harness({maxRounds:1});try{await h.run();await h.run();eq(h.retired.length,1);eq(h.delivered.length,2);}finally{await h.judge.close();}
});
test('DSHINTENT-08 failed cleanup prevents reuse of a potentially still-running classifier session',async()=>{
 const h=harness({turn:{text:'',timedOut:true,usages:[]},retireFails:true});try{await rejects(()=>h.run(),'DSH_UNREACHABLE');await rejects(()=>h.run(),'DSH_UNREACHABLE');eq(h.delivered.length,1,'must not send another prompt before cleanup succeeds');}finally{await h.judge.close();}
});
test('DSHINTENT-09 partial ensure failure still retires persisted auxiliary mapping and subscription',async()=>{
 const h=harness({ensureFails:true});try{await rejects(()=>h.run(),'DSH_UNREACHABLE');eq(h.delivered.length,0);eq(h.retired.length,1);eq(h.forgotten,['intent-session']);}finally{await h.judge.close();}
});
test('DSHINTENT-10 real session manager retains failed remote cleanup across retries and process reconstruction',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'intent-quarantine-')),key='group:20001',statePath=path.join(dir,'intent.json');
 const config={dsh:{sessionCwd:dir,agentPreset:'qq-intent'},send:{}};
 let created=0,failCleanup=true,turns=0;const calls=[];
 const rpc={call:async(method,args)=>{calls.push({method,args});
  if(method==='workspace/create')return {ok:true,value:{workspace:{workspaceId:'fixture'}}};
  if(method==='session/create')return {ok:true,value:{sessionId:`aux-${++created}`}};
  if(['session/cancel','workspace/archiveSession'].includes(method)&&failCleanup)return {ok:false,code:'unavailable'};
  return {ok:true,value:{}};
 }};
 const stream={follow(){},forget(){},awaitTurn:async()=>++turns===1?{timedOut:true,usages:[]}:{text:'{"kind":"query"}',usages:[]}};
 const makeSessions=()=>createDshSessions({rpc,stream,config,statePath});
 let sessions=makeSessions(),judge=createDshIntentJudge({sessions,stream,resolveImages:async()=>[]});
 const run=()=>judge.judge({key,prompt:'fixture',message:{images:[]}});
 try{
  await rejects(run,'DSH_UNREACHABLE');eq(judge.stats().quarantined,1);eq(sessions.snapshot().sessions[key],'aux-1');
  await rejects(run,'DSH_UNREACHABLE');eq(created,1);eq(turns,1);eq(judge.stats().quarantined,1);
  await judge.close();sessions=makeSessions();judge=createDshIntentJudge({sessions,stream,resolveImages:async()=>[]});
  await rejects(run,'DSH_UNREACHABLE');eq(created,1);eq(sessions.snapshot().sessions[key],'aux-1');
  failCleanup=false;eq(await run(),'{"kind":"query"}');eq(created,2);eq(judge.stats().quarantined,0);eq(sessions.snapshot().sessions[key],'aux-2');
  eq(calls.filter(c=>c.method==='session/cancel').map(c=>c.args.sessionId),['aux-1','aux-1','aux-1','aux-1']);
 }finally{await judge.close();fs.rmSync(dir,{recursive:true,force:true});}
});
await runAll();
