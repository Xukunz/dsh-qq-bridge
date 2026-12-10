import { test, eq, ok, runAll } from '../harness.mjs';
import { createOrchestrator } from '../../src/pipeline/orchestrator.js';
import { createRequestRegistry } from '../../src/pipeline/requests.js';
import { createInteractionState } from '../../src/pipeline/interactions.js';
import { createContextStore } from '../../src/router/context.js';
import { BridgeError } from '../../src/errors.js';
function harness({layer='L3',restricted=false,turn,participation=1}={}) {
 const requests=createRequestRegistry(),interactions=createInteractionState(),sent=[];let calls=0;
 if(restricted)interactions.observe({key:'group:20001',userId:'30001',text:'以后别主动回我'});
 const orch=createOrchestrator({catalog:{},context:createContextStore(),sessions:{ensure:async()=> 'test-session'},router:{route:()=>({layer,hint:'fixture',candidates:[]})},interactions,
 behavior:{get:()=>({stickerChance:0}),shouldJoinChat:()=>({ok:participation>0,reason:'participation-0'}),markSpoke(){}},
 withRequest:async(input,next)=>{const request=requests.begin(input);try{return await next({...input,request,token:request.token,message:request.message});}finally{requests.end(request);}},
 turnRunner:async input=>{calls++;return turn?turn(input,interactions):{text:'收到'};},sender:{send:async payload=>{requests.assertActive(payload.request);interactions.assertAllowed(payload.request);sent.push(payload);return {messageId:'sent'};}}});
 return {orch,interactions,sent,calls:()=>calls,run:(extra={})=>orch.handle({key:'group:20001',message:{userId:'30001',groupId:'20001',text:'聊聊',mentioned:false,...extra}})};
}
test('INTERACTORCH-01 restricted member has no unsolicited generation, but restriction is retained',async()=>{
 const h=harness({restricted:true});eq((await h.run()).action,'interaction-silence');eq(h.calls(),0);eq(h.sent.length,0);eq(h.interactions.isRestricted('group:20001','30001'),true);
});
test('INTERACTORCH-02 explicit query, @ and one-message invitation bypass proactive restriction only for that request',async()=>{
 for(const [layer,extra] of [['L1',{}],['L2',{}],['L3',{mentioned:true}],['L3',{text:'这条你可以回'}]]){const h=harness({restricted:true,layer,participation:0});eq((await h.run(extra)).action,'replied');eq(h.calls(),1);eq(h.sent.length,1);eq(h.interactions.isRestricted('group:20001','30001'),true);}
});
test('INTERACTORCH-03 new restriction during generation stops old proactive send without claiming platform failure',async()=>{
 const h=harness({turn:(input,s)=>{s.observe({key:input.key,userId:input.message.userId,text:'以后别主动回我'});return {text:'过时的主动回复'};}});eq((await h.run()).action,'interaction-silence');eq(h.sent.length,0);eq(h.orch.stats().sendFailed,0);
});
test('INTERACTORCH-04 current no-reply has priority over @ and routed command',async()=>{
 const h=harness({layer:'L1'});eq((await h.run({text:'这条不用回',mentioned:true})).action,'interaction-silence');eq(h.calls(),0);eq(h.sent.length,0);eq(h.interactions.isRestricted('group:20001','30001'),false);
});
test('INTERACTORCH-05 late tool error cannot force error voice past a newly applied proactive boundary',async()=>{
 const h=harness({turn:(input,s)=>{s.observe({key:input.key,userId:input.message.userId,text:'以后别主动回我'});return {error:new BridgeError('BACKEND_TIMEOUT','fixture')};}});eq((await h.run()).action,'interaction-silence');eq(h.sent.length,0);eq(h.orch.stats().sendFailed,0);
});
await runAll();
