import { test, eq, ok, runAll } from '../harness.mjs';
import { createOrchestrator } from '../../src/pipeline/orchestrator.js';
import { createRequestRegistry } from '../../src/pipeline/requests.js';
import { createContextStore } from '../../src/router/context.js';
import { BridgeError } from '../../src/errors.js';
const evt=(userId='30001',groupId='20001',extra={})=>({key:`group:${groupId}`,token:'unscoped-old-token',message:{userId,groupId,text:'聊聊',messageId:`m-${userId}`,...extra}});
function harness({turn=async()=>({text:'接住了'}),mode='normal'}={}) {
 const requests=createRequestRegistry(),sent=[],seen=[];
 const orch=createOrchestrator({catalog:{},context:createContextStore(),sessions:{ensure:async()=> 'test-session'},router:{route:()=>({layer:'L3',hint:'闲聊',candidates:[]})},runtime:{mode:()=>mode},
  withRequest:async(input,next)=>{const request=requests.begin(input);seen.push(request);try{return await next({...input,token:request.token,message:request.message,request});}finally{requests.end(request);}},
  turnRunner:turn,sender:{send:async payload=>{requests.assertActive(payload.request);sent.push(payload);requests.markDelivered(payload.request);return {messageId:'sent'};}}});
 return {orch,requests,sent,seen};
}
test('REQORCH-01 request scope supplies active token and sender metadata then retires',async()=>{
 let input;const h=harness({turn:async x=>{input=x;return {text:'接住了'};}});const out=await h.orch.handle(evt());
 eq(out.action,'replied');ok(input.request,'runner needs trusted request');eq(input.request,h.seen[0]);ok(input.prompt.includes(`token=${input.request.token}`));eq(h.sent[0].request,input.request);eq(h.requests.resolve(input.key,input.request.token),null);eq(h.requests.delivered(input.request),1);
});
test('REQORCH-02 same group begins second scope only after first scope ends',async()=>{
 const actors=[];const h=harness({turn:async x=>{ok(x.request,'scope missing');actors.push(x.request.message.userId);eq(h.requests.current(x.key),x.request);await Promise.resolve();return {text:'好'};}});
 const out=await Promise.all([h.orch.handle(evt()),h.orch.handle(evt('30002'))]);eq(out.map(x=>x.action),['replied','replied']);eq(actors,['30001','30002']);eq(h.seen.length,2);ok(h.seen[0].token!==h.seen[1].token);eq(h.requests.current('group:20001'),null);
});
test('REQORCH-03 throwing runner sends error within scope and always retires it',async()=>{
 const h=harness({turn:async()=>{throw new BridgeError('BACKEND_TIMEOUT','fixture');}});const out=await h.orch.handle(evt());eq(out.action,'error-voice');eq(h.sent.length,1);eq(h.sent[0].request,h.seen[0]);eq(h.requests.current('group:20001'),null);
});
test('REQORCH-04 explicit silence does not retry and retires the same request',async()=>{
 const inputs=[];const h=harness({turn:async x=>{inputs.push(x);return {text:'<SILENCE>'};}});const out=await h.orch.handle(evt('30001','20001',{mentioned:true}));eq(out.action,'silent');eq(inputs.length,1);ok(inputs[0].request);eq(h.seen.length,1);eq(h.sent.length,0);eq(h.requests.resolve(inputs[0].key,inputs[0].request.token),null);
});
test('REQORCH-05 skipped turn also retires scope without delivering',async()=>{
 const h=harness({mode:'mute'});eq((await h.orch.handle(evt())).action,'muted');eq(h.seen.length,1);eq(h.sent.length,0);eq(h.requests.current('group:20001'),null);
});
test('REQORCH-06 parallel groups keep independent delivery ownership',async()=>{
 const h=harness({turn:async x=>{ok(x.request);if(x.key==='group:20001'){h.requests.markDelivered(x.request);return {toolSent:h.requests.delivered(x.request)};}return {text:'B群正常回答'};}});
 const out=await Promise.all([h.orch.handle(evt()),h.orch.handle(evt('30002','20002'))]);eq(out.map(x=>x.action),['tool-sent','replied']);eq(h.sent.map(x=>x.key),['group:20002']);eq(h.seen.map(x=>h.requests.delivered(x)),[1,1]);
});
test('REQORCH-07 actual prompt keeps prior authors and resolves known quote without merging nickname',async()=>{
 const inputs=[];const h=harness({turn:async x=>{inputs.push(x);return {text:'接住了'};}});
 await h.orch.handle(evt('30001','20001',{nickname:'同名',messageId:'ma',text:'A的内容'}));
 await h.orch.handle(evt('30002','20001',{nickname:'同名',messageId:'mb',replyTo:'ma',text:'B的内容'}));
 ok(inputs[1].prompt.includes('"author":{"kind":"member","id":"30001"}'),'prior author ID missing');
 ok(inputs[1].prompt.includes('"reply":{"messageId":"ma","available":true'),'known quoted original must be resolved');
 ok(!inputs[1].prompt.includes('这条消息是在回复/点名别人'),'a quote must not always be called external');
});
await runAll();
