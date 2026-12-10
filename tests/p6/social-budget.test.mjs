import { test, eq, ok, runAll } from '../harness.mjs';
import { createBehaviorState } from '../../src/pipeline/behavior.js';
import { createOrchestrator } from '../../src/pipeline/orchestrator.js';
import { createContextStore } from '../../src/router/context.js';
import { BridgeError } from '../../src/errors.js';
function harness({turn={text:'你好'},sendFailAt=0,maxPerHour=1,layer='L3'}={}) {
 let time=1000,calls=0,sendCalls=0;const sent=[];
 const behavior=createBehaviorState({now:()=>time,random:()=>0});behavior.update({participation:1,cooldownSec:0,maxPerHour,followCooldownSec:0,engagementWindowSec:60,maxFollowReplies:2});
 const orch=createOrchestrator({catalog:{},context:createContextStore(),sessions:{ensure:async()=> 'fixture-session'},router:{route:()=>({layer,hint:'fixture',candidates:[]})},behavior,
 turnRunner:async input=>{calls++;if(turn instanceof Error)throw turn;return typeof turn==='function'?turn(input):turn;},sender:{send:async input=>{sendCalls++;if(sendCalls===sendFailAt)throw new Error('fixture send failure');sent.push(input);return {messageId:`sent-${sendCalls}`};}}});
 return {behavior,sent,run:(mentioned=false)=>orch.handle({key:'group:20001',token:'fixture-token',message:{text:'聊聊',userId:'30001',groupId:'20001',mentioned}}),calls:()=>calls,advance:ms=>time+=ms};
}
test('SOCIALORCH-01 legal proactive silence is one model turn and consumes no delivered allowance',async()=>{
 const h=harness({turn:{text:'<SILENCE>'}});eq((await h.run()).action,'silent');eq(h.calls(),1);eq(h.sent.length,0);eq(h.behavior.shouldJoinChat('group:20001').ok,true);eq(h.behavior.engagementOf('group:20001'),null);
});
test('SOCIALORCH-02 empty turn and complete send failure consume no delivered allowance',async()=>{
 for(const options of [{turn:{text:''}},{sendFailAt:1}]){const h=harness(options);const out=await h.run();ok(['empty','reply-unsent'].includes(out.action));eq(h.sent.length,0);eq(h.behavior.shouldJoinChat('group:20001').ok,true);}
});
test('SOCIALORCH-03 partial send consumes one allowance after first confirmed piece',async()=>{
 const h=harness({turn:{text:'内容。'.repeat(200)},sendFailAt:2});eq((await h.run()).action,'reply-unsent');eq(h.sent.length,1);eq(h.behavior.shouldJoinChat('group:20001').reason,'hourly-cap');
});
test('SOCIALORCH-04 several reply pieces consume one allowance per round',async()=>{
 const h=harness({turn:{text:'内容。'.repeat(200)},maxPerHour:2});eq((await h.run()).action,'replied');ok(h.sent.length>1);eq(h.behavior.shouldJoinChat('group:20001').ok,true);eq((await h.run()).action,'replied');eq(h.behavior.shouldJoinChat('group:20001').reason,'hourly-cap');
});
test('SOCIALORCH-05 silence in follow-up does not consume follow count or hourly allowance',async()=>{
 const h=harness({turn:{text:'<SILENCE>'}});h.behavior.markEngaged('group:20001');const until=h.behavior.engagementOf('group:20001').until;eq((await h.run()).action,'silent');eq(h.behavior.engagementOf('group:20001').count,0);eq(h.behavior.engagementOf('group:20001').until,until);eq(h.behavior.shouldJoinChat('group:20001').ok,true);
});
test('SOCIALORCH-06 confirmed error voice and tool delivery each consume one proactive allowance',async()=>{
 for(const turn of [new BridgeError('BACKEND_TIMEOUT','fixture'),{toolSent:2}]){const h=harness({turn});const out=await h.run();ok(['error-voice','tool-sent'].includes(out.action));eq(h.behavior.shouldJoinChat('group:20001').reason,'hourly-cap');}
});
test('SOCIALORCH-07 queries and directly addressed messages bypass exhausted social allowance',async()=>{
 for(const layer of ['L1','L2','L3']){const h=harness({layer});h.behavior.markSpoke('group:20001');eq((await h.run(layer==='L3')).action,'replied');eq(h.sent.length,1);eq(h.calls(),1);}
});
test('SOCIALORCH-08 a long follow-up cannot create a fresh engagement window when it finishes late',async()=>{
 let h;h=harness({turn:()=>{h.advance(60000);return {text:'来晚了'};}});h.behavior.markEngaged('group:20001');eq((await h.run()).action,'replied');eq(h.behavior.engagementOf('group:20001'),null);
});
test('SOCIALORCH-09 returned tool error with failed error voice reports undelivered without charging quota',async()=>{
 const h=harness({turn:{error:new BridgeError('BACKEND_TIMEOUT','fixture')},sendFailAt:1});eq((await h.run()).action,'error-voice-unsent');eq(h.sent.length,0);eq(h.behavior.shouldJoinChat('group:20001').ok,true);
});
await runAll();
