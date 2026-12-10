import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createSocialRuntime} from '../../src/social/runtime.js';
import {createOrchestrator} from '../../src/pipeline/orchestrator.js';
const K='group:20001',U='30001';
function rt(extra={}) {
 const dir=extra.dir??fs.mkdtempSync(path.join(os.tmpdir(),'runtime-review-'));
 const social={enabled:true,stateDir:dir,analysis:{enabled:false,timeoutMs:2000},initiative:{enabled:true,followupDelayMs:1,followupTtlMs:600000},...extra.social};
 const config={social,dsh:{sessionCwd:dir},allow:{denyUsers:[]}};
 return {r:createSocialRuntime({config,now:extra.now,analyzer:extra.analyzer}),dir,config};
}
const e=(over={})=>({key:K,userId:U,messageId:'m1',text:'你好',time:Date.now(),...over});
test('MAIN-R1 disabled social must retain legacy RAG in actual orchestrator prompt',()=>{
 const {r}=rt({social:{enabled:false}});
 const knowledge={search:()=>[{id:'kb1',term:'暗号',definition:'ONLY-KB-FACT'}]};
 const orch=createOrchestrator({social:r,knowledge,context:{snapshot:()=>({recentTurns:[]})}});
 const prompt=orch.buildPrompt({key:K,token:'test-token',decision:{layer:'L3',hint:'chat',candidates:[]},message:e()});
 assert.ok(prompt.includes('ONLY-KB-FACT'),'disabled social facade suppressed existing knowledge fallback');
});
test('MAIN-R2 acknowledged forget masks must survive reopen and cover retained source history',async()=>{
 const {r,dir}=rt();
 const source=e({messageId:'remember1',text:'记住，我喜欢红茶'});
 const result=r.observe(source);await result.decision;
 assert.ok(result.capture.accepted.length>0,'setup must actually capture the preference');
 const forgotten=r.forget({key:K,userId:U,all:true});assert.ok(forgotten.forgotten.length>0,'setup must forget real stored fact');
 const turn={messageId:'remember1',userId:U,text:'我喜欢红茶'};
 assert.ok(!r.maskTurns(K,[turn])[0].text.includes('红茶'),'setup: mask before reopen');
 const cleaned=await r.processRetirements({key:K,retire:async()=>({reason:'no-session'})});assert.equal(cleaned.acked,true,'setup: durable invalidation ACK');r.flush();
 const {r:reopened}=rt({dir});
 assert.ok(!reopened.maskTurns(K,[turn])[0].text.includes('红茶'),'reopened runtime exposed forgotten source retained by context/offline history');
});
test('MAIN-R3 model kind may not upgrade unclassified host image even after broad reuse consent',()=>{
 const {r}=rt();r.observe(e({messageId:'grant',text:'我的表情包可以收藏'}));
 const source=r.normalizeSource(e({messageId:'pic',text:'看这个'}));
 const result=r.stickerEligibility({source,meta:{kind:'unknown'},modelMeta:{kind:'meme',consent:true,reusable:true,trusted:true}});
 assert.equal(result.collectible,false,'untrusted model kind upgraded unknown host asset');
});
test('MAIN-R4 quoted examples are not affirmative image-reuse consent',()=>{
 const {r}=rt();r.observe(e({messageId:'quoted',text:'“可以收藏”这句话只是举例'}));
 assert.equal(r.diagnostics().stickerConsent.granted,0,'quoted example incorrectly granted consent');
});
test('MAIN-R5 global analyzer admission must enforce its bound before scheduled jobs start',async()=>{
 let release;const blocked=new Promise(resolve=>{release=resolve});let active=0,peak=0;
 const analyzer={analyze:async()=>{active++;peak=Math.max(peak,active);await blocked;active--;return {ok:true,analysis:{facts:[],styleHints:[]}}}};
 const {r}=rt({social:{analysis:{enabled:true,timeoutMs:2000}},analyzer});
 for(let i=0;i<13;i++)r.observe(e({key:`group:${21000+i}`,messageId:`queue-${i}`}));
 await new Promise(resolve=>setImmediate(resolve));release();await r.drain();
 assert.ok(peak<=12,`13 ordinary sources admitted ${peak} active analyses despite declared total limit 12`);
});
test('MAIN-R6 earlier due item in another group must not starve eligible local followup',async()=>{
 let at=Date.now();const {r}=rt({now:()=>at});
 for(const [i,key] of [K,'group:20002'].entries()){
  const observed=r.observe(e({key,messageId:`original-${i}`,time:at}));await observed.decision;
  const proposed=r.proposeFollowup({source:observed.source,kind:'followup',content:'继续之前的讨论',dueAt:at+1,expiresAt:at+600000});
  assert.equal(proposed.accepted,true,'setup must create real eligible proposal');
 }
 at+=2;const observed=r.observe(e({key:'group:20002',messageId:'new-window',time:at}));await observed.decision;
 const local=r.reserveFollowup({key:'group:20002',userId:U,mode:'normal'});
 assert.equal(local.reserved,true,`eligible local proposal was blocked by unrelated oldest proposal: ${local.reason}`);
});
