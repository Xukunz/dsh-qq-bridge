import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import { createAgentApi } from '../../src/agent-api/server.js';
import { createRequestRegistry } from '../../src/pipeline/requests.js';
import { createInteractionState } from '../../src/pipeline/interactions.js';
import { createIntentResolver } from '../../src/pipeline/intent.js';
import { createContextStore } from '../../src/router/context.js';
import { buildCatalog, loadSeed } from '../../src/router/catalog.js';
const catalog=buildCatalog({seed:loadSeed()});
const key='group:20001';
const make=(userId='30001')=>({key,message:{userId,groupId:'20001',messageId:`m-${userId}`,text:'查面板',images:['fixture:original']}});
async function harness(over={}) {
  const requests=createRequestRegistry();const request=requests.begin(make());const sent=[],calls=[];
  const api=createAgentApi({requests,tokens:{lookup:k=>requests.current(k)?.token??'legacy-test-token'},catalog,context:createContextStore(),
    backend:{execute:async data=>{calls.push(data);return {empty:false,text:'面板结果',images:['base64://AA','base64://BB'],rejectedImages:[]};},health:async()=>({ok:true})},
    sender:{send:async m=>{sent.push(m);return {messageId:`s-${sent.length}`};}},
    userIdFor:()=> '30002',readonlyAllow:['ww','sr','nte'],deny:['绑定','登录','签到'],isAllowedKey:k=>k===key,
    stickers:{},collectSticker:async(k,opts,r)=> r?.message.images??[],...over});
  const server=api.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const call=async(endpoint,body={},token=request.token,bodyToken=false,k=key)=>{
    const r=await fetch(`http://127.0.0.1:${server.address().port}${endpoint}`,{method:'POST',headers:{'content-type':'application/json','x-agent-call':'1',...(!bodyToken?{'x-agent-token':token}:{})},body:JSON.stringify({key:k,...body,...(bodyToken?{token}:{})})});
    return {status:r.status,body:await r.json()};
  };
  return {requests,request,sent,calls,api,call,close:()=>new Promise(r=>{server.closeAllConnections();server.close(r);})};
}
test('REQAPI-01 valid opaque token binds backend actor and returns complete existing result',async()=>{
  const h=await harness();try{const r=await h.call('/agent/backend-query',{command:'ww今汐面板',userId:'30002'});eq(r.status,200);eq(h.calls[0].user,'30001');eq(r.body.imagesSent,2);eq(h.sent.length,3);eq(h.sent.filter(s=>s.images?.length).length,2);eq(h.sent[0].request,h.request);ok(!JSON.stringify(r.body).includes(h.request.token));}finally{await h.close();}
});
test('REQAPI-02 body token remains equivalent to header token',async()=>{
  const h=await harness();try{const r=await h.call('/agent/catalog',{},h.request.token,true);eq(r.status,200);}finally{await h.close();}
});
test('REQAPI-03 retired, wrong-group and legacy unscoped tokens do not execute',async()=>{
  const h=await harness();try{h.requests.end(h.request);const newer=h.requests.begin(make('30002'));eq((await h.call('/agent/backend-query',{command:'ww今汐面板'})).status,401);eq((await h.call('/agent/catalog',{},newer.token,false,'group:20002')).status,401);h.requests.end(newer);eq((await h.call('/agent/catalog',{},'legacy-test-token')).status,401);eq(h.calls.length,0);}finally{await h.close();}
});
test('REQAPI-04 retired request cannot deliver late backend results into next turn',async()=>{
  let enter,release;const entered=new Promise(r=>enter=r);const wait=new Promise(r=>release=r);
  const h=await harness({backend:{execute:async()=>{enter();await wait;return {empty:false,text:'late result',images:[],rejectedImages:[]};}}});
  try{const pending=h.call('/agent/backend-query',{command:'ww今汐面板'});await entered;h.requests.end(h.request);const b=h.requests.begin(make('30002'));release();const r=await pending;eq(r.status,401);eq(h.sent.length,0);eq(h.requests.current(key),b);}finally{release();await h.close();}
});
test('REQAPI-05 internal handler needs a trusted active request when registry is injected',async()=>{
  const h=await harness();try{await rejects(()=>h.api.handlers['/agent/backend-query']({command:'ww今汐面板'},key),'AGENT_TOKEN_INVALID');eq(h.calls.length,0);}finally{await h.close();}
});
test('REQAPI-06 collection receives request snapshot, never latest group image',async()=>{
  const h=await harness();try{const r=await h.call('/agent/sticker-collect',{tags:['test']});eq(r.status,200);eq(r.body.collected,['fixture:original']);}finally{await h.close();}
});
test('REQAPI-07 valid request does not bypass original readonly policy',async()=>{
  const h=await harness();try{const r=await h.call('/agent/backend-query',{command:'ww绑定123456789'});eq(r.status,403);eq(h.calls.length,0);}finally{await h.close();}
});
test('REQAPI-08 active proactive request cannot bypass a newly applied interaction boundary',async()=>{
 const interactions=createInteractionState();const h=await harness({validateRequest:r=>interactions.assertAllowed(r)});
 try{interactions.bind(h.request,{kind:'proactive'});interactions.observe({key,userId:'30001',text:'以后别主动回我'});const result=await h.call('/agent/backend-query',{command:'ww今汐面板'});eq(result.status,403);eq(h.calls.length,0);eq(h.sent.length,0);}finally{await h.close();}
});
test('REQAPI-09 host route metadata blocks classified-chat backend execution without breaking chat send',async()=>{
 const resolver=createIntentResolver({judge:async()=>'{"kind":"chat"}',context:createContextStore(),isExplicitCommand:()=>false});const h=await harness({validateRequest:(r,meta)=>resolver.assertAllowed(r,meta)});
 try{resolver.bind(h.request,{kind:'chat'});eq((await h.call('/agent/backend-query',{command:'ww今汐面板',kind:'query'})).status,403);eq(h.calls.length,0);eq((await h.call('/agent/send',{messages:['聊聊']})).status,200);eq(h.sent.length,1);}finally{await h.close();}
});
await runAll();
