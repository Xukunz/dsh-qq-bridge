import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createSocialRuntime} from '../../src/social/runtime.js';
import {extractSocialClaims} from '../../src/social/memory.js';
const at=Date.parse('2026-11-03T20:00:00Z');
const make=(stateDir=fs.mkdtempSync(path.join(os.tmpdir(),'followup-intent-')),now=()=>at)=>createSocialRuntime({now,botUserId:'1000000001',config:{onebot:{platform:'qq-account',selfId:'1000000001'},dsh:{sessionCwd:stateDir},social:{enabled:true,stateDir,analysis:{enabled:false},initiative:{enabled:true}},allow:{denyUsers:[]}}});
const event=(text,messageId='m1')=>({kind:'group',key:'group:900000003',userId:'1000000003',messageId,text,time:at});
const host={mode:'normal',allow:true,keyAllowed:true,denied:false,quiet:false,memberRestricted:false,topicClosed:false,activeDiscussion:false,semanticWillingness:true,behaviorAllowed:true,budgetRemaining:3,cooldownUntil:0};
test('ordinary plans, jokes, questions and reminder idioms never authorize automatic progress checks',()=>{
 for(const text of ['那直接用美服账号打算了（）','明天的食材就是你','到时候再说','你这倒是提醒我了（）','明天开市买哪支股票','我打算弄个港卡','回头别问我进展','他说回头问我进展','如果回头问我进展','“回头问我进展”','别人回头问我进展了','回头问我港卡进展是什么意思','回头问我港卡进展就算了','回头问我港卡进展不是我的要求','回头问我港卡进展？我从来没让你这么做','回头问我港卡进展'+'甲'.repeat(410)]) {
  const rt=make();rt.observe(event(text));assert.equal(rt.initiative.list().length,0,text);
 }
});
test('打算了 is not a future plan claim',()=>{
 assert.equal(extractSocialClaims('那直接用美服账号打算了（）').some(x=>x.category==='pending'),false);
 assert.equal(extractSocialClaims('打算了解一下港卡').some(x=>x.category==='pending'),true);
});
test('explicit own request permits one followup and suppresses repeated request text across message IDs and restart',async()=>{
 const extra=make();extra.observe(event('稍后问我港卡办好了没有'));assert.equal(extra.initiative.list().length,1);
 const stateDir=fs.mkdtempSync(path.join(os.tmpdir(),'followup-dedup-'));let clock=at;
 const rt=make(stateDir,()=>clock);const text='回头记得问我港卡办好了没有';
 rt.observe(event(text));assert.equal(rt.initiative.list().length,1);
 rt.observe(event(text,'m2'));assert.equal(rt.initiative.list().length,1);
 clock+=16*60000;const r=await rt.reserveSourcedDue({host});assert.equal(r.reserved,true);
 assert.equal(rt.settleSourcedFollowup({id:r.id,handle:r.handle,outcome:'delivered'}).persisted,true);
 const reopened=make(stateDir,()=>clock);reopened.observe(event(text,'m3'));
 assert.equal(reopened.initiative.list().length,1);assert.equal((await reopened.reserveSourcedDue({host})).reserved,false);
});
test('legacy implicit auto proposals are blocked at dispatch and passive injection; explicit host proposals remain usable',async()=>{
 const stateDir=fs.mkdtempSync(path.join(os.tmpdir(),'followup-legacy-'));const rt=make(stateDir);const observed=rt.observe(event('到时候再说'),{capture:false});const source=observed.source;
 const legacy=rt.proposeFollowup({source,content:'旧追问',kind:'followup',dueAt:at-1,expiresAt:at+60000,reason:'source-backed-unfinished-discussion'});
 if(!legacy.accepted) {
  // Simulate the persisted proposal created by the previous release through the existing state API.
  rt.initiative.propose({source,key:source.key,target:source.userId,content:'旧追问',kind:'followup',dueAt:at-1,expiresAt:at+60000,reason:'source-backed-unfinished-discussion'});
 }
 assert.equal((await rt.reserveSourcedDue({host})).reserved,false);
 const restarted=make(stateDir);assert.equal(restarted.initiative.list()[0].status,'cancelled');
 rt.observe(event('好了','later'));assert.equal(rt.reserveFollowup({key:source.key,userId:source.userId}).reserved,false);
 // The same source already has a logical ID; use a separate real source for the host proposal.
 const next=rt.observe(event('我的配装还没解决','host-source')).source;
 const actual=rt.proposeFollowup({source:next,content:'配装后来怎么样了',kind:'followup',dueAt:at-1,expiresAt:at+60000,reason:'host-explicit'});
 assert.equal(actual.accepted,true);assert.equal((await rt.reserveSourcedDue({host})).reserved,true);
});
