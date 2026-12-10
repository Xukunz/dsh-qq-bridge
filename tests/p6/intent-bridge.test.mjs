import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, waitFor, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';
import { startMockDsh } from '../mock/dsh-mock.js';
const ROOT=path.resolve(import.meta.dirname,'../..');
const queryText='这套能不能帮我理一理';
async function harness({kind='query',mode='normal',commandsWithoutMention=true,backendEnabled=true,native=false,autoCollect=false,defaultTurn=false,turn}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'intent-bridge-')),state=path.join(dir,'state');fs.mkdirSync(state);
 fs.writeFileSync(path.join(state,'behavior.json'),JSON.stringify({participation:0,cooldownSec:0,maxPerHour:0}));
 fs.writeFileSync(path.join(state,'runtime.json'),JSON.stringify({mode,backendEnabled}));
 const mock=native?await startMockDsh():null,configPath=path.join(dir,'config.json');
 fs.writeFileSync(configPath,JSON.stringify({dsh:{sessionCwd:state,baseUrl:mock?.baseUrl??'http://127.0.0.1:1',authToken:'test-dsh-token'},onebot:{selfId:'10001',accessToken:'test-qq-token',inboundToken:'test-inbound-token',httpUrl:'http://127.0.0.1:1'},backend:{enabled:true,wsToken:'test-backend-token',baseUrl:'http://127.0.0.1:1'},voice:{personaFile:path.join(ROOT,'persona/鲸鱼娘/persona.md')},allow:{groups:['20001'],private:['30001'],commandsWithoutMention,denyUsers:['30009'],allowAllWhenEmpty:false},stickers:{enabled:true,autoCollect,dir:path.join(dir,'stickers')},log:{level:'error',auditPath:path.join(dir,'audit.log')}}));
 const judged=[],inputs=[],queries=[],sent=[];let h;
 const bridge=await createBridge({configPath,env:{},deps:{...(!native?{intentJudge:async data=>{judged.push(data);eq(h.bridge.requests.current(data.key),null);if(kind==='bad')return '{"kind":"query","userId":"30002"}';return JSON.stringify({kind});}}:{}),...(!defaultTurn?{turnRunner:async input=>{inputs.push(input);return turn?turn(input,h):{text:'必要澄清'};}}:{})}});
 if(!native)bridge.sessions.ensure=async()=> 'chat-fixture';else{bridge.auth.authenticate=async()=> 'test-cookie=fixture';await bridge.stream.connect();}
 bridge.backend.execute=async data=>{queries.push(data);return {empty:false,text:'后台结果',images:[],rejectedImages:[]};};bridge.onebotApi.sendGroupMsg=async(groupId,message)=>{sent.push({groupId,message});return {message_id:sent.length};};bridge.onebotApi.sendPrivateMsg=async(userId,message)=>{sent.push({userId,message});return {message_id:sent.length};};
 await new Promise(r=>bridge.agentApiServer.listen(0,'127.0.0.1',r));let sequence=0;
 h={dir,state,bridge,mock,judged,inputs,queries,sent,run:(text=queryText,extra={})=>bridge.onEvent({kind:'group',key:'group:20001',groupId:'20001',userId:'30001',messageId:`m-${++sequence}`,text,nickname:'甲',mentionedSelf:false,mentionedOthers:false,atList:[],imageFiles:[],...extra}),call:async(input,route='/agent/backend-query',body=null)=>{const token=input.prompt.match(/token=(\S+)/)[1];body??={command:/^ww.+面板$/.test(input.message?.text??'')?input.message.text:input.message?.text?.includes('今汐')?'ww今汐面板':'ww帮助'};const r=await fetch(`http://127.0.0.1:${bridge.agentApiServer.address().port}${route}`,{method:'POST',headers:{'content-type':'application/json','x-agent-call':'1','x-agent-token':token},body:JSON.stringify({key:input.key,...body})});return {status:r.status,body:await r.json()};},close:async()=>{if(h.closed)return;h.closed=true;bridge.agentApiServer.closeAllConnections();await bridge.stop();await mock?.close();fs.rmSync(dir,{recursive:true,force:true});}};
 return h;
}
const queryTurn=async(input,h)=>{const result=await h.call(input);eq(result.status,200);return {toolSent:1};};
test('INTENTBRIDGE-02 necessary clarification runs in queries-only without executing a guessed query',async()=>{
 const h=await harness({kind:'clarify',mode:'queries-only',turn:async(input,h)=>{const r=await h.call(input);eq(r.body.error.code,'CONFIG_INVALID');return {text:'你要看哪个角色？'};}});try{eq((await h.run()).action,'replied');eq(h.judged.length,1);eq(h.inputs[0].intent.kind,'clarify');eq(h.queries.length,0);eq(h.sent.length,1);}finally{await h.close();}
});
test('INTENTBRIDGE-03 ordinary chat, external discussion, unknown and invalid kind do not become tool requests',async()=>{
 for(const kind of ['chat','external','unknown','bad']){const h=await harness({kind});try{const out=await h.run('我今天玩游戏玩累了');eq(out.action,{chat:'ignored-chat',external:'intent-external',unknown:'intent-unknown',bad:'intent-unavailable'}[kind]);eq(h.inputs.length,0);eq(h.queries.length,0);eq(h.sent.length,0);eq(h.judged.length,1);}finally{await h.close();}}
});
test('INTENTBRIDGE-07 attempted classifier tool call invalidates result and retires only auxiliary session',async()=>{
 const h=await harness({native:true});let pending;
 try{pending=h.run();pending.catch(()=>{});await waitFor(()=>h.mock.callsTo('session/prompt').length===1,{timeoutMs:1000});const {sessionId}=h.mock.callsTo('session/prompt')[0].message.payload.args.request;await waitFor(()=>h.mock.followed.has(sessionId));h.mock.emit(sessionId,{type:'tool/call',data:{name:'mcp__web-safe__web_search',arguments:'{}'}});h.mock.emit(sessionId,{type:'assistant/message',data:{message:{content:[{type:'text',text:'{"kind":"query"}'}]}}});h.mock.emit(sessionId,{type:'turn/end',data:{}});eq((await pending).action,'intent-unavailable');eq(h.inputs.length,0);eq(h.queries.length,0);eq(h.sent.length,0);eq(h.mock.callsTo('session/cancel').length,1);eq(h.bridge.sessions.size(),0);}finally{await h.close();if(pending)await Promise.allSettled([pending]);}
});
test('INTENTBRIDGE-08 newly admitted classifier-only background images do not expand automatic collection',async()=>{
 const h=await harness({kind:'chat',autoCollect:true});try{eq((await h.run('今天就这样吧',{imageFiles:['base64://iVBORw0KGgoBAgM=']})).action,'ignored-chat');const dir=path.join(h.dir,'stickers');eq(fs.existsSync(dir)?fs.readdirSync(dir).filter(f=>f.endsWith('.png')).length:0,0);eq(h.inputs.length,0);}finally{await h.close();}
});
test('INTENTBRIDGE-09 stopping during default classifier wait leaves no action token or later chat delivery',async()=>{
 const h=await harness({native:true});let pending;try{pending=h.run();pending.catch(()=>{});await waitFor(()=>h.mock.callsTo('session/prompt').length===1,{timeoutMs:1000});await h.close();const [result]=await Promise.allSettled([pending]);eq(result.status,'rejected');eq(result.reason.code,'AGENT_TOKEN_INVALID');eq(h.inputs.length,0);eq(h.sent.length,0);eq(h.queries.length,0);eq(h.bridge.dshIntentJudge.stats().active,0);eq(h.bridge.requests.current('group:20001'),null);}finally{await h.close();if(pending)await Promise.allSettled([pending]);}
});
test('INTENTBRIDGE-10 revoking current group/private or actor permission stops final delivery without a forbidden error reply',async()=>{
 for(const policy of ['remove-group','deny-group','deny-user','remove-private','deny-private']){
  const h=await harness({turn:async(input,h)=>{
   const a=h.bridge.config.allow;
   if(policy==='remove-group')a.groups=[];
   if(policy==='deny-group')a.denyGroups=['20001'];
   if(policy==='deny-user')a.denyUsers=['30001'];
   if(policy==='remove-private')a.private=[];
   if(policy==='deny-private')a.denyPrivate=['30001'];
   return {text:'不应送出的旧回合'};
  }});
  try{const extra=policy.includes('private')?{kind:'private',key:'private:30001',groupId:null}:{};
   const out=await h.run('ww今汐面板',extra);eq(out.action,'permission-denied');eq(out.code,'PERMISSION_DENIED');eq(h.sent.length,0);eq(h.bridge.orchestrator.stats().sendFailed,0);
  }finally{await h.close();}
 }
});
test('INTENTBRIDGE-11 blacklisted active actor cannot call any protected route even with a spoofed body owner',async()=>{
 const h=await harness({turn:async(input,h)=>{
  h.bridge.config.allow.denyUsers=['30001'];
  for(const [route,body] of [['/agent/backend-query',{command:'ww今汐面板'}],['/agent/send',{messages:['不能发送']}],['/agent/sticker-collect',{tags:['fixture']}],['/agent/catalog',{}]]){
   const r=await h.call(input,route,{...body,userId:'30002'});eq(r.status,403);eq(r.body.error.code,'PERMISSION_DENIED');
  }
  return {text:'也不能补发错误解释'};
 }});try{eq((await h.run('ww今汐面板')).action,'permission-denied');eq(h.queries.length,0);eq(h.sent.length,0);}finally{await h.close();}
});
test('INTENTBRIDGE-13 revocation after the first confirmed frame stops remaining frames and preserves actual delivery count',async()=>{
 const h=await harness({turn:async(input,h)=>{
  const r=await h.call(input,'/agent/send',{messages:['第一条'],images:['base64://AA==','base64://AQ==']});eq(r.status,403);eq(h.bridge.requests.delivered(input.request),1);return {text:'不再补发'};
 }});
 try{const send=h.bridge.onebotApi.sendGroupMsg;h.bridge.onebotApi.sendGroupMsg=async(...args)=>{const ack=await send(...args);h.bridge.config.allow.groups=[];return ack;};
  eq((await h.run('ww今汐面板')).action,'permission-denied');eq(h.sent.length,1);
 }finally{await h.close();}
});
test('INTENTBRIDGE-14 broad role aliases and quoted commands cannot bypass classification or zero social budget',async()=>{
 for(const text of ['我的面板不是你的面板','今汐面板不是你的面板','ww未知新角色面板','“ww今汐面板”','今汐']){
  const h=await harness({kind:'chat'});try{await h.run('以后别主动回我');eq((await h.run(text)).action,'interaction-silence');eq(h.judged.length,1);eq(h.inputs.length,0);eq(h.sent.length,0);}finally{await h.close();}
 }
});
test('INTENTBRIDGE-16 revocation during classification stops before creating the action session',async()=>{
 const h=await harness();try{h.bridge.intentResolver.resolve=async()=>{h.bridge.config.allow.denyUsers=['30001'];return {kind:'query',source:'fixture'};};eq((await h.run()).action,'permission-denied');eq(h.inputs.length,0);eq(h.bridge.sessions.size(),0);eq(h.sent.length,0);}finally{await h.close();}
});
test('INTENTBRIDGE-17 default action transport aborts its event wait when delivery fails or returns queued',async()=>{
 for(const result of [{ok:false,queued:true,code:'DSH_UNREACHABLE'},{ok:false,code:'DSH_PROTOCOL_MISMATCH'}]){
  const h=await harness({defaultTurn:true});let signal;
  try{h.bridge.stream.awaitTurn=async(sid,opts)=>{signal=opts.signal;return new Promise(r=>signal?.addEventListener('abort',()=>r({text:'',aborted:true,usages:[]}),{once:true}));};
   h.bridge.sessions.deliver=async()=>result;
   const out=await h.run('ww今汐面板');eq(out.action,result.queued?'queued':'error-voice');ok(signal?.aborted,'pending wait must be detached on every early return');
  }finally{await h.close();}
 }
});