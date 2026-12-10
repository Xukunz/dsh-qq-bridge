import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {createCompanionSettings,COMPANION_FIELDS} from '../../src/social/companion-settings.js';
import {createSocialRuntime} from '../../src/social/runtime.js';
const dir=()=>fs.mkdtempSync(path.join(os.tmpdir(),'companion-settings-'));
const config=stateDir=>({social:{enabled:true,stateDir,analysis:{enabled:false},initiative:{enabled:true}},dsh:{sessionCwd:stateDir}});
const event=(text,id='m1')=>({key:'group:20001',userId:'30001',messageId:id,text,time:Date.parse('2026-10-31T12:00:00Z')});
test('settings persist atomically, reject stale revisions and unsupported or invalid fields',()=>{
 const file=path.join(dir(),'settings.json'),s=createCompanionSettings({file});
 const first=s.snapshot();assert.equal(COMPANION_FIELDS.length,17);
 const updated=s.update({revision:first.revision,settings:{memoryTopK:2,followupEnabled:false}});
 assert.equal(updated.settings.memoryTopK,2);assert.equal(createCompanionSettings({file}).snapshot().settings.followupEnabled,false);
 for(const body of [{revision:first.revision,settings:{memoryTopK:3}},{revision:updated.revision,settings:{memoryTopK:'3'}},{revision:updated.revision,settings:{embedding_enabled:true}},{revision:updated.revision,settings:{followupDelayMinutes:90,followupTtlMinutes:20}}])assert.throws(()=>s.update(body));
 assert.equal(s.snapshot().settings.memoryTopK,2);
});
test('corrupt settings are preserved and read-only; failed save never changes effective settings',()=>{
 const file=path.join(dir(),'settings.json');fs.writeFileSync(file,'broken');const bad=createCompanionSettings({file});assert.equal(bad.snapshot().writable,false);assert.throws(()=>bad.update({revision:0,settings:{memoryTopK:2}}));assert.equal(fs.readFileSync(file,'utf8'),'broken');
 const target=path.join(dir(),'settings.json');const blocked=new Proxy(fs,{get(o,k){return k==='renameSync'?()=>{throw Error('denied');}:Reflect.get(o,k);}});
 const s=createCompanionSettings({file:target,fsImpl:blocked});assert.throws(()=>s.update({revision:0,settings:{memoryTopK:2}}));assert.equal(s.snapshot().settings.memoryTopK,4);assert.equal(s.snapshot().writable,false);
});
test('real runtime hot settings bound injection, disable optional capture/recall and keep forget functional',()=>{
 const rt=createSocialRuntime({config:config(dir())});const src=rt.normalizeSource(event('我喜欢红茶'));rt.capture(src);rt.afterDelivery({source:src,text:'你之前说过红茶'});
 const update=settings=>rt.updateCompanionSettings({revision:rt.companionSettings().revision,settings});
 assert.match(rt.beforePrompt({key:src.key,source:src}).lines.join(''),/红茶/);
 update({memoryEnabled:false,dialogueRecall:false,dialogueCapture:false,followupEnabled:false,styleFeedback:false});
 const prompt=rt.beforePrompt({key:src.key,source:src}).lines.join('');assert.doesNotMatch(prompt,/【记忆】|【对话片段】|【真实互动日期】/);
 assert.equal(rt.afterDelivery({source:rt.normalizeSource(event('刚买了蛋糕','m2')),text:'今天吃蛋糕'}).episodeRecorded,false);
 assert.equal(rt.proposeFollowup({}).accepted,false);assert.equal(rt.recheckBeforeSend({key:src.key}).allow,false);
 rt.capture(rt.normalizeSource(event('忘掉红茶','forget')));update({memoryEnabled:true,dialogueRecall:true});assert.doesNotMatch(rt.beforePrompt({key:src.key,source:src}).lines.join(''),/你之前说过红茶/);
});
test('phase recap uses unshown scoped delivered excerpts, retracts with sources; busy hints never enter tool prompts',()=>{
 let at=Date.parse('2026-10-31T12:01:00Z');const rt=createSocialRuntime({config:config(dir()),now:()=>at,selfContext:()=>({label:'平静',energy:.2,mood:{}})});
 rt.updateCompanionSettings({revision:0,settings:{dialogueContextTurns:1,phaseRecap:true,busyHints:true}});
 for(let i=1;i<=3;i++){at+=1000;rt.afterDelivery({source:rt.normalizeSource(event('之前的配装'+i,'m'+i)),text:'配装回复'+i});}
 const src=rt.normalizeSource(event('配装','next')),p=rt.beforePrompt({key:src.key,source:src,host:{quiet:true}}).lines.join('');
 assert.match(p,/【阶段回顾】/);assert.match(p,/【当前状态】/);assert.match(p,/配装回复1/);
 assert.doesNotMatch(rt.beforePrompt({key:src.key,source:src,kind:'query',host:{quiet:true}}).lines.join(''),/【当前状态】/);
 assert.doesNotMatch(rt.beforePrompt({key:src.key,source:{...src,userId:'30002'}}).lines.join(''),/配装回复1/);
 rt.recall({key:src.key,userId:src.userId,messageId:'m1'});assert.doesNotMatch(rt.beforePrompt({key:src.key,source:src}).lines.join(''),/配装回复1/);
});

test('imported timing defaults remain valid and uncertainty budget is independent of fact count',()=>{
 const cfg=config(dir());cfg.social.initiative={enabled:true,followupDelayMs:3600000,followupTtlMs:3610000};const rt=createSocialRuntime({config:cfg});
 assert.ok(rt.companionSettings().settings.followupTtlMinutes>rt.companionSettings().settings.followupDelayMinutes);
 for(const [i,text] of ['我叫小明','我叫小红','我最喜欢红茶','我最喜欢咖啡'].entries())rt.capture(rt.normalizeSource(event(text,'claim'+i)));
 rt.updateCompanionSettings({revision:0,settings:{memoryTopK:1,uncertainTopK:4,memoryMaxChars:4000}});
 const line=rt.beforePrompt({key:'group:20001',source:rt.normalizeSource(event('之前的偏好','next'))}).lines.find(l=>l.startsWith('【记忆】'));
 assert.equal(JSON.parse(line.slice(4)).uncertain.length,4);
});
test('disabling sourced followups during async recheck blocks sends but preserves actual delivery settlement',async()=>{
 let at=Date.parse('2026-10-31T12:01:00Z');const cfg=config(dir());cfg.onebot={platform:'qq-account',selfId:'10001'};
 const rt=createSocialRuntime({config:cfg,now:()=>at,botUserId:'10001'}),src=rt.normalizeSource(event('配装问题还没解决'));
 await rt.observe({...event('配装问题还没解决')},{eligible:false}).decision;
 const proposed=rt.proposeFollowup({source:src,content:'配装后来怎么样了',kind:'followup',dueAt:at-1,expiresAt:at+600000});assert.equal(proposed.accepted,true);
 const host={mode:'normal',allow:true,keyAllowed:true,denied:false,memberRestricted:false,topicClosed:false,quiet:false,activeDiscussion:false,semanticWillingness:true,behaviorAllowed:true,budgetRemaining:3,cooldownUntil:0,key:src.key};
 const reserved=await rt.reserveSourcedDue({getHost:()=>host});assert.equal(reserved.reserved,true);
 const checked=await rt.recheckSourcedDue({id:reserved.id,handle:reserved.handle,getHost:async()=>{rt.updateCompanionSettings({revision:0,settings:{followupEnabled:false}});return host;}});assert.equal(checked.allow,false);
 const ack=rt.settleSourcedFollowup({id:reserved.id,handle:reserved.handle,outcome:'delivered'});assert.equal(ack.ok,true);assert.equal(ack.persisted,true);
});
