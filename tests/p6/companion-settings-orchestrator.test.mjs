import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {createOrchestrator} from '../../src/pipeline/orchestrator.js';import {createContextStore} from '../../src/router/context.js';import {createSocialRuntime} from '../../src/social/runtime.js';
const key='group:20001',userId='30001',now=()=>Date.parse('2026-10-31T12:01:00Z');
async function harness(){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'companion-orch-'));const social=createSocialRuntime({config:{social:{enabled:true,stateDir:dir,initiative:{enabled:true}},dsh:{sessionCwd:dir}},now});
 const source={key,userId,messageId:'old',text:'配装还没解决',time:now()};await social.observe(source,{eligible:false}).decision;
 assert.equal(social.proposeFollowup({source:social.normalizeSource(source),content:'配装有进展了吗',kind:'followup',dueAt:now()-1,expiresAt:now()+60000}).accepted,true);
 const message={userId,messageId:'current',text:'这套配装怎么样',mentioned:true,time:now()};await social.observe({key,...message},{eligible:false}).decision;
 const context=createContextStore({now}),sent=[],request={key,message};
 const deps={catalog:{},context,social,now,router:{route:()=>({layer:'L3',hint:'闲聊',candidates:[]})},sessions:{ensure:async()=> 'isolated-session'},behavior:{get:()=>({maxReplyMessages:3}),inQuietHours:()=>true,shouldJoinChat:()=>({ok:true})},sender:{send:async p=>{sent.push(p);return {ok:true};}}};
 return {social,message,request,context,sent,deps,close:()=>fs.rmSync(dir,{recursive:true,force:true})};
}
test('direct chats receive real quiet hints, do not carry optional followups and still answer after followups are disabled',async()=>{
 const h=await harness();try{
 const orch=createOrchestrator({...h.deps,turnRunner:async({prompt})=>{assert.match(prompt,/【当前状态】/);assert.doesNotMatch(prompt,/【回访】/);assert.equal(h.social.followupState(key).active,false);h.social.updateCompanionSettings({revision:0,settings:{followupEnabled:false}});return {text:'配装不错'};}});
 const result=await orch.handle({key,token:'offline-token',message:h.message,request:h.request,intent:{kind:'chat'}});assert.equal(result.action,'replied');assert.equal(h.sent.length,1);
 }finally{h.close();}
});
test('generated followup identity survives first bubble ACK; toggle suppresses later bubbles and records only delivered text',async()=>{
 const h=await harness();try{
 h.message.mentioned=false;h.deps.behavior.inQuietHours=()=>false;
 h.deps.sender.send=async p=>{h.sent.push(p);h.social.settleFollowup({key,outcome:'delivered'});h.social.updateCompanionSettings({revision:0,settings:{followupEnabled:false}});assert.equal(h.social.recheckRequestFollowup(h.request).allow,false);return {ok:true};};
 const orch=createOrchestrator({...h.deps,turnRunner:async({prompt})=>{assert.match(prompt,/【回访】/);return {text:'首'.repeat(450)+'尾'.repeat(300)};}});
 const result=await orch.handle({key,token:'offline-token',message:h.message,request:h.request,intent:{kind:'chat'}});assert.equal(result.sent,1);assert.equal(h.sent.length,1);assert.doesNotMatch(JSON.stringify(h.context.snapshot(key).recentTurns.filter(t=>t.isBot)),/尾/);
 }finally{h.close();}
});
