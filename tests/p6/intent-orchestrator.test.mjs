import { test, eq, ok, waitFor, runAll } from '../harness.mjs';
import { createOrchestrator } from '../../src/pipeline/orchestrator.js';
import { createRequestRegistry } from '../../src/pipeline/requests.js';
import { createIntentResolver } from '../../src/pipeline/intent.js';
import { createInteractionState } from '../../src/pipeline/interactions.js';
import { createContextStore } from '../../src/router/context.js';
const input=(extra={})=>({key:'group:20001',message:{userId:'30001',groupId:'20001',text:'帮我看下这个号',mentioned:false,images:[],atList:[],...extra}});
function harness({kind='query',layer='L3',mode='normal',restricted=false,judge,turn}={}){
 let currentMode=mode,joins=0;const requests=createRequestRegistry(),interactions=createInteractionState(),context=createContextStore(),seen=[],sent=[],judged=[];
 if(restricted)interactions.observe({key:'group:20001',userId:'30001',text:'以后别主动回我'});
 const resolver=createIntentResolver({context,mode:()=>currentMode,isExplicitCommand:()=>false,judge:async value=>{judged.push(value);eq(requests.current(value.key),null,'classifier cannot run under an active action token');return judge?judge(value):JSON.stringify({kind});}});
 const orch=createOrchestrator({catalog:{},context,interactions,runtime:{mode:()=>currentMode},sessions:{ensure:async()=> 'fixture-session'},router:{route:()=>({layer,hint:'没有匹配的后台命令；正常聊天即可',candidates:[]})},
 resolveIntent:value=>resolver.resolve(value),withRequest:async(value,next)=>{const request=requests.begin(value);if(value.intent)resolver.bind(request,value.intent);try{return await next({...value,request,token:request.token,message:request.message});}finally{requests.end(request);}},
 behavior:{get:()=>({stickerChance:0}),shouldFollowUp:()=>false,shouldJoinChat:()=>{joins++;return {ok:false,reason:'hourly-cap'};},markSpoke(){}},
 turnRunner:async value=>{seen.push(value);return turn?turn(value,()=>currentMode='mute'):{text:'必要回复'};},sender:{send:async payload=>{requests.assertActive(payload.request);interactions.assertAllowed(payload.request);resolver.assertAllowed(payload.request);sent.push(payload);return {messageId:'sent'};}}});
 return {orch,resolver,requests,seen,sent,judged,joins:()=>joins,run:(extra={})=>orch.handle(input(extra))};
}
test('INTENTORCH-01 L3 query bypasses social cap and member proactive opt-out after token-free classification',async()=>{
 const h=harness({restricted:true});eq((await h.run()).action,'replied');eq(h.judged.length,1);eq(h.joins(),0);eq(h.seen[0].intent.kind,'query');eq(h.sent.length,1);eq(h.requests.current('group:20001'),null);
});
test('INTENTORCH-02 L3 necessary clarification is eligible in queries-only',async()=>{
 const h=harness({kind:'clarify',mode:'queries-only'});eq((await h.run()).action,'replied');eq(h.seen[0].intent.kind,'clarify');ok(h.seen[0].prompt.includes('【本轮意图】clarify'));eq(h.joins(),0);
});
test('INTENTORCH-03 query-like routing cannot exempt classified chat from budget or queries-only mode',async()=>{
 for(const mode of ['normal','queries-only']){const h=harness({kind:'chat',layer:'L2',mode});eq((await h.run()).action,mode==='normal'?'ignored-chat':'muted-chat');eq(h.seen.length,0);eq(h.sent.length,0);eq(h.judged.length,1);}
});
test('INTENTORCH-04 external, unresolved and unavailable classifications have distinct outcomes and no action turn',async()=>{
 for(const kind of ['external','unknown','unavailable']){const h=harness({kind,judge:kind==='unavailable'?()=>{throw new Error('fixture failure');}:undefined});eq((await h.run()).action,`intent-${kind}`);eq(h.seen.length,0);eq(h.sent.length,0);eq(h.requests.current('group:20001'),null);if(kind==='unavailable')eq(h.orch.stats().errored,1);}
});
test('INTENTORCH-05 same-group classification is serialized before request creation, without actor overwrite',async()=>{
 let release;const wait=new Promise(r=>release=r);const h=harness({judge:async value=>{if(value.message.userId==='30001')await wait;return '{"kind":"query"}';}});const a=h.run();a.catch(()=>{});const b=h.run({userId:'30002'});b.catch(()=>{});
 try{await waitFor(()=>h.judged.length===1,{timeoutMs:500});eq(h.requests.current('group:20001'),null);release();eq((await Promise.all([a,b])).map(x=>x.action),['replied','replied']);eq(h.seen.map(x=>x.message.userId),['30001','30002']);}finally{release();await Promise.allSettled([a,b]);}
});
test('INTENTORCH-06 runtime mute during generation suppresses delivery as mode choice, not platform failure',async()=>{
 const h=harness({turn:async(value,mute)=>{mute();return {text:'旧回复'};}});eq((await h.run()).action,'muted');eq(h.sent.length,0);eq(h.orch.stats().sendFailed,0);
});
test('INTENTORCH-07 accepted message identity and image snapshot are fixed before classification awaits',async()=>{
 let release;const wait=new Promise(r=>release=r);const h=harness({judge:async()=>{await wait;return '{"kind":"query"}';}});const raw=input({images:['fixture:A']});const pending=h.orch.handle(raw);pending.catch(()=>{});raw.message.userId='30002';raw.message.images.push('fixture:B');release();eq((await pending).action,'replied');eq(h.seen[0].message.userId,'30001');eq(h.seen[0].message.images,['fixture:A']);
});
test('LINEMSG-01 codex text reply: one line = one message, capped by maxReplyMessages; other replies keep single-message rendering',async()=>{
 const multi=harness({turn:()=>({text:'草\n\n勇士\n完了 已经点了\n第四条不该发',lineMessages:true})});eq((await multi.run()).action,'replied');eq(multi.sent.map(p=>p.text),['草','勇士','完了 已经点了']);
 const single=harness({turn:()=>({text:'第一行\n第二行'})});await single.run();eq(single.sent.length,1);
 const silent=harness({turn:()=>({text:'<SILENCE>',lineMessages:true})});await silent.run();eq(silent.sent.length,0);
});
await runAll();
