import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {test,eq,ok,rejects,runAll} from '../harness.mjs';
import {BridgeError} from '../../src/errors.js';
import {mutationBridge} from '../helpers/tool-mutation-bridge.mjs';
import {createDeliveryJournal} from '../../src/pipeline/delivery-journal.js';
import {createQueryDelivery} from '../../src/pipeline/query-delivery.js';
const text=h=>h.sent.flatMap(m=>m.filter(s=>s.type==='text').map(s=>s.data.text)).join('\n'),images=h=>h.sent.filter(m=>m.some(s=>s.type==='image'));
const disk=(h,name='delivery-recovery.json')=>{const file=path.join(h.state,name);return fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';};
test('TOOLFINAL-01 actual request token in ordinary payload is refused before intent or platform send',async()=>{const h=await mutationBridge();let token;try{h.setTurn(async input=>{token=input.request.token;const r=await h.call(input,'/agent/send',{messages:[`private:${token}`]});eq(r.status,403);ok(!disk(h).includes(token));return {text:'<SILENCE>'};});await h.run();eq(h.sent.length,0);ok(!fs.readFileSync(path.join(h.dir,'audit.log'),'utf8').includes(token));}finally{await h.close();}});
test('TOOLFINAL-02 runtime token in local write input is rejected before knowledge or collection mutation',async()=>{const h=await mutationBridge();try{h.setTurn(async input=>{const token=input.request.token;const a=await h.call(input,'/agent/kb-add',{term:`private:${token}`,definition:'fixture'}),b=await h.call(input,'/agent/sticker-collect',{tags:[token],desc:'fixture'});eq(a.status,403);eq(b.status,403);ok(!disk(h,'knowledge.json').includes(token));ok(!disk(h).includes(token));return {text:'<SILENCE>'};});await h.run();eq(h.sent.length,0);}finally{await h.close();}});
test('TOOLFINAL-05 runtime token returned as ACK never persists or counts delivered',async()=>{const h=await mutationBridge();try{h.setTurn(async input=>{const token=input.request.token;h.bridge.onebotApi.sendGroupMsg=async()=>({message_id:token});const r=await h.call(input,'/agent/send',{messages:['原文']} );eq(r.status,400);eq(h.bridge.requests.delivered(input.request),0);ok(!disk(h).includes(token));return {text:'<SILENCE>'};});await h.run();}finally{await h.close();}});
function fixture(){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tool-final-cap-')),file=path.join(dir,'journal.json'),key='group:20001',message={userId:'30001',messageId:'original',text:'ww帮助'},r={key,message,token:'actual-origin-runtime-secret'},journal=createDeliveryJournal({file,botUserId:'10001',identity:()=>({actionId:'original-action',key,userId:message.userId,messageId:message.messageId,text:message.text})});journal.bindFresh(r);return {dir,file,r,journal,close:async()=>{try{await journal.close();}catch{}fs.rmSync(dir,{recursive:true,force:true});}};}
test('TOOLFINAL-06 old private lease retains original secret guard after rebind and cancellation',async()=>{const h=fixture();try{const l=h.journal.reserveEffect(h.r,{kind:'kb-add',input:{term:'正常'}});h.journal.startEffect(l);h.journal.bindFresh({...h.r,token:'new-runtime-secret'});h.journal.invalidateSource({key:h.r.key,userId:'30001',messageId:'original'});await rejects(()=>h.journal.settleEffect(l,{state:'returned',result:{ok:true,added:true,entry:{id:'kb1',term:h.r.token,aliases:[],tags:[],category:''}}}),'CONFIG_INVALID');ok(!fs.readFileSync(h.file,'utf8').includes(h.r.token));}finally{await h.close();}});
test('TOOLFINAL-07 late backend result or error uses originating secret guard after new resume token',async()=>{
 for(const error of [false,true]){
  const h=fixture();let release,markStarted,delivery,page;
  try{
   const gate=new Promise(r=>release=r),started=new Promise(r=>markStarted=r);
   await h.journal.checkpointAsync(h.journal.scope(h.r));
   delivery=createQueryDelivery({journal:h.journal,callBudgetMs:20,sendTimeoutMs:1});
   page=delivery.run({request:h.r,key:h.r.key,command:'ww帮助',assertActive:()=>true,execute:async()=>{markStarted();await gate;if(error)throw new BridgeError('BACKEND_UNREACHABLE',h.r.token);return {empty:false,text:h.r.token,images:[],rejectedImages:[]};},send:async()=>{throw Error('secret must not be sent');}});
   await Promise.race([started,page.then(()=>{throw Error('backend did not start inside its window');})]);await page;
   const e={key:h.r.key,userId:'30001',messageId:'new-control',text:'继续交付 ww帮助'},selection=h.journal.select(e,{command:'ww帮助'});h.journal.bindResume({key:h.r.key,message:e,token:'new-resume-secret'},selection.selection);
   const op=h.journal.scope(h.r).operations.get('ww帮助');release();await op.executing;
   ok(!fs.readFileSync(h.file,'utf8').includes(h.r.token));eq(error?op.execution:op.frames[0].state,error?'unconfirmed':'unavailable');
  }finally{release?.();await page?.catch(()=>{});await delivery?.close();await h.close();}
 }
});
test('TOOLFINAL-11 existing body-token authentication stays valid without token persistence',async()=>{const h=await mutationBridge();try{h.setTurn(async input=>{const token=input.request.token,r=await fetch(`http://127.0.0.1:${h.bridge.agentApiServer.address().port}/agent/send`,{method:'POST',headers:{'content-type':'application/json','x-agent-call':'1'},body:JSON.stringify({key:input.key,token,messages:['正常认证消息']})});eq(r.status,200);ok(!disk(h).includes(token));return {text:'<SILENCE>'};});await h.run();eq(text(h),'正常认证消息');}finally{await h.close();}});