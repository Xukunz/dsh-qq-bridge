import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createAutonomyState} from '../../src/social/autonomy-state.js';
import {createAffectState} from '../../src/social/affect.js';

const H=3600000, DAY=24*H;
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qq-mood-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 let at=Date.UTC(2026,9,30,12);const now=()=>at;
 const file=path.join(dir,'autonomy.json');
 const open=()=>createAutonomyState({file,accountId:'10001',now});
 return {file,dir,now,advance:ms=>{at+=ms;},open,state:open()};
}
test('mood persists, decays, and rejects repeated evidence; affect evidence capacity rotates without replay',t=>{
 const f=fixture(t),s=f.state;
 const e={id:'event-one',time:f.now(),kind:'praise',magnitude:1,confidence:1};
 assert.equal(s.observe(e).applied,true);const joy=s.snapshot().mood.joy;
 assert.equal(s.observe(e).applied,false);assert.equal(f.open().snapshot().mood.joy,joy);
 f.advance(12*H);assert.ok(f.open().snapshot().mood.joy<joy);
 const file=path.join(f.dir,'affect.json');const affect=()=>createAffectState({file,now:f.now,config:{maxEvidence:2}});
 let a=affect();let first;
 for(let i=0;i<5;i++){
  const event={key:'group:20001',userId:'30001',messageId:'m'+i,text:'ok',time:f.now()};first??=event;
  assert.equal(a.applyEvent(event,{kind:'praise',magnitude:.1,confidence:1}).applied,true);f.advance(1000);
 }
 a.flush();a=affect();assert.equal(a.applyEvent(first,{kind:'praise',magnitude:1,confidence:1}).applied,false);
 assert.ok(a._debugState().seen<=2);assert.equal(fs.statSync(f.file).mode&0o777,0o600);
});
test('reflection attempts and action grants enforce durable quotas, policy changes and manual overrides',t=>{
 const f=fixture(t),s=f.state;s.update({enabled:true,timezone:'Asia/Shanghai'});
 assert.equal(s.beginReflection(),null);f.advance(3*H); // boot is not an instruction to publish/catch up
 const ticket=s.beginReflection();assert.ok(ticket.id);assert.equal(s.beginReflection(),null);
 s.finishReflection(ticket,{action:'none',topic:'rest',reason:'nothing to share'},{total:12,observed:true});
 const input={operation:'signature_set',signature:'今天想慢一点'};
 const grant=s.reserveAction({action:'signature',text:input.signature,topic:'rest'});
 assert.ok(grant);assert.equal(s.assertGrant(grant,input),true);assert.throws(()=>s.assertGrant({...grant},input));
 s.manualOverride('signature_set');assert.throws(()=>s.assertGrant(grant,input));
 s.settleAction(grant.id,{status:'cancelled'});assert.equal(s.reserveAction({action:'signature',text:'new',topic:'different'}),null);
 s.update({resumeSignature:true});f.advance(4*H);
 const next=s.reserveAction({action:'qzone',text:'摸鱼时间',topic:'fish'});assert.ok(next);
 s.settleAction(next.id,{status:'unknown'});
 assert.equal(f.open().reserveAction({action:'qzone',text:'摸鱼时间',topic:'fish'}),null);
 f.advance(DAY);assert.ok(f.open().snapshot().actions.some(x=>x.status==='unknown'));
});
test('corrupt state and invalid policy fail closed only for autonomy',t=>{
 const f=fixture(t);assert.throws(()=>f.state.update({timezone:'not/a/timezone'}));
 fs.writeFileSync(f.file,'{bad');const s=f.open();assert.equal(s.snapshot().writable,false);
 assert.equal(s.beginReflection(),null);assert.throws(()=>s.update({enabled:true}));
});

test('manual ownership survives a failed autonomy save, restart and account journal expiry',async t=>{
 const {createDeliveryJournal}=await import('../../src/pipeline/delivery-journal.js');
 const {createToolEffects}=await import('../../src/pipeline/tool-effects.js');
 const {createAccountControl}=await import('../../src/onebot/account-control.js');
 const f=fixture(t),journalFile=path.join(f.dir,'account.json');
 const openJournal=()=>createDeliveryJournal({file:journalFile,botUserId:'10001',now:f.now,trackAccountOverrides:true,identity:r=>({actionId:'manual-one',key:r.key,userId:r.message.userId,messageId:r.message.messageId,text:r.message.text})});
 let journal=openJournal(),fail=false;
 const injected=new Proxy(fs,{get:(target,key)=>key==='renameSync'?(...args)=>{if(fail)throw Error('state disk fault');return fs.renameSync(...args);}:target[key]});
 const state=createAutonomyState({file:f.file,accountId:'10001',now:f.now,fsImpl:injected,manualRevisions:()=>journal.accountOverrides?.()??{}});
 state.update({enabled:true});fail=true;let signature='old';
 const controller=createAccountControl({platform:'qq-account',expectedSelfId:'10001',autonomy:state,onManual:op=>state.manualOverride(op),effects:createToolEffects({journal}),api:{call:async(action,p)=>{
  if(action==='get_login_info')return {user_id:'10001'};if(action==='get_stranger_info')return {long_nick:signature};if(action==='set_self_longnick'){signature=p.longNick;return {result:0};}throw Error(action);
 }}});
 const request={key:'group:20001',message:{userId:'30001',messageId:'manual',text:'改签名'}};journal.bindFresh(request);
 await controller.execute({operation:'signature_set',signature:'人工签名'},{request,assertActive:()=>true});
 assert.equal(signature,'人工签名');assert.equal(state.snapshot().writable,false);
 f.advance(3*DAY);journal=openJournal();
 const restored=createAutonomyState({file:f.file,accountId:'10001',now:f.now,manualRevisions:()=>journal.accountOverrides?.()??{}});
 assert.equal(restored.snapshot().manual.signature,true);
 assert.equal(restored.reserveAction({action:'signature',text:'不应覆盖',topic:'rest'}),null);
 restored.update({resumeSignature:true});assert.ok(restored.reserveAction({action:'signature',text:'恢复自主',topic:'rest'}));
});

test('reflection narratives are filtered before storage and cancelled drafts leave no narrative',async t=>{
 const {createAutonomy}=await import('../../src/social/autonomy.js');const f=fixture(t);
 f.state.update({enabled:true});f.advance(3*H);let writes=0;
 const worker=createAutonomy({state:f.state,now:f.now,getHost:async()=>({ready:true}),accountControl:{executeAutonomous:async()=>{writes++;}},filterText:text=>({ok:!text.includes('private-key'),text}),reflect:async()=>({action:'signature',text:'慢慢来',topic:'rest',reason:'private-key',usage:{observed:true,total:20}})});
 await worker.tick();assert.equal(writes,0);assert.equal(fs.readFileSync(f.file,'utf8').includes('private-key'),false);
 f.advance(3*H);const ticket=f.state.beginReflection();f.state.invalidateSources();
 f.state.finishReflection(ticket,{action:'none',reason:'discard-this-draft',topic:'discarded-topic'},{observed:true,total:30});
 const disk=fs.readFileSync(f.file,'utf8');assert.equal(disk.includes('discard-this-draft'),false);assert.equal(disk.includes('discarded-topic'),false);
 assert.equal(f.state.snapshot().reflections.at(-1).tokens,30);await worker.stop();
});

test('fresh autonomous policy inherits effective quiet windows without resetting saved operator settings',t=>{
 const f=fixture(t);fs.unlinkSync(f.file);
 const open=()=>createAutonomyState({file:f.file,accountId:'10001',now:f.now,initialPolicy:{timezone:'Asia/Shanghai',quietHours:[{start:'18:00',end:'01:00'}]}});
 const state=open();state.update({enabled:true});f.advance(3*H);
 assert.equal(state.beginReflection(),null);assert.equal(state.snapshot().lastGate,'quiet-hours');
 state.update({quietHours:[]});assert.deepEqual(open().snapshot().policy.quietHours,[]);
});

test('independent reflection refuses tool output and malformed actions, and returns measured usage',async()=>{
 const {buildEntries}=await import('../../scripts/install-dsh-mcp.mjs');
 const preset=buildEntries().find(e=>e.config?.id==='qq-reflect');assert.ok(preset,'dedicated reflection preset');
 assert.ok(preset.config.plugins.some(p=>p.name==='./qq-intent-guard.mjs'));
 const {createDshReflection,parseReflection}=await import('../../src/dsh/reflection.js');
 assert.throws(()=>parseReflection('{"action":"qzone","text":"x","topic":"fish","reason":"r","token":"fake"}'));
 assert.throws(()=>parseReflection('{"action":"qzone","text":"@30001 今天说了秘密","topic":"fish","reason":"r"}'));
 let delivered='';const mapping={};
 const sessions={snapshot:()=>({sessions:mapping}),ensure:async key=>(mapping[key]='reflection-only'),deliver:async(key,prompt)=>{delivered=prompt;return {ok:true,sessionId:mapping[key]};},retire:async key=>{delete mapping[key];return {retired:true};}};
 let tools=0;
 const stream={awaitTurn:async()=>({text:'{"action":"none","text":"","topic":"rest","reason":"没有合适内容"}',toolCalls:tools,usages:[{inputTokens:12,outputTokens:8}]}),forget:()=>{}};
 const ref=createDshReflection({sessions,stream});
 const r=await ref.reflect({key:'private:10001',persona:'喜欢摸鱼',mood:{joy:.3},recentActions:[]});
 assert.equal(r.action,'none');assert.equal(r.usage.total,20);assert.match(delivered,/不是群友消息/);
 tools=1;await assert.rejects(()=>ref.reflect({key:'private:10001',persona:'fish',mood:{},recentActions:[]}));await ref.close();
});

test('eligible autonomous tick shares real QQ executor, persists unknown writes and never replays after restart',async t=>{
 const {createAutonomy}=await import('../../src/social/autonomy.js');const {createAccountControl}=await import('../../src/onebot/account-control.js');
 const f=fixture(t);f.state.update({enabled:true});f.advance(3*H);let writes=0,calls=0;
 const controller=createAccountControl({platform:'qq-account',expectedSelfId:'10001',autonomy:f.state,api:{call:async action=>{if(action==='get_login_info')return {user_id:'10001'};if(action==='send_qzone_msg'){writes++;throw Error('unknown network outcome');}throw Error(action);}}});
 const worker=createAutonomy({state:f.state,accountControl:controller,now:f.now,getHost:async()=>({ready:true}),assertHost:()=>true,persona:()=> '喜欢摸鱼',reflect:async()=>{calls++;return {action:'qzone',text:'今天适合慢悠悠地摸鱼',topic:'fish',reason:'心情轻松',usage:{total:20,observed:true}};}});
 await worker.tick();assert.equal(writes,1);assert.equal(calls,1);assert.equal(f.state.snapshot().actions[0].status,'unknown');
 await worker.tick();assert.equal(calls,1);
 const reloaded=f.open();assert.equal(reloaded.snapshot().actions[0].status,'unknown');assert.equal(reloaded.reserveAction({action:'qzone',text:'今天适合慢悠悠地摸鱼',topic:'fish'}),null);
 await worker.stop();
});

test('manual override while an autonomous signature awaits identity wins inside the shared serial lane',async t=>{
 const {createAccountControl}=await import('../../src/onebot/account-control.js');const f=fixture(t);f.state.update({enabled:true});
 const grant=f.state.reserveAction({action:'signature',text:'自主签名',topic:'fish'});let release,entered;
 const blocked=new Promise(r=>{release=r;}),waiting=new Promise(r=>{entered=r;});let signature='旧签名',writes=[];
 let block=true;
 const controller=createAccountControl({platform:'qq-account',expectedSelfId:'10001',autonomy:f.state,
  onManual:op=>f.state.manualOverride(op),effects:{run:(_r,o)=>o.invoke()},api:{call:async(action,params)=>{
   if(action==='get_login_info'){if(block){block=false;entered();await blocked;}return {user_id:'10001'};}
   if(action==='get_stranger_info')return {nickname:'fish',long_nick:signature};
   if(action==='set_self_longnick'){signature=params.longNick;writes.push(signature);return {result:0};}throw Error(action);
  }}});
 const automatic=controller.executeAutonomous({operation:'signature_set',signature:'自主签名'},{grant,assertActive:()=>true}).catch(e=>e);
 await waiting;
 const manual=controller.execute({operation:'signature_set',signature:'人工签名'},{request:{key:'group:20001',message:{userId:'30001',messageId:'manual',text:'改签名'}},assertActive:()=>true});
 // Allow the valid manual request to mark its override before the older automatic call proceeds.
 await new Promise(r=>setImmediate(r));release();await Promise.all([automatic,manual]);
 assert.equal(signature,'人工签名');assert.deepEqual(writes,['人工签名']);
});

test('trusted social decisions update self mood; forget invalidates in-flight drafts without exporting member text',async t=>{
 const {createSocialRuntime}=await import('../../src/social/runtime.js');const f=fixture(t);
 const social=createSocialRuntime({botUserId:'10001',now:f.now,config:{onebot:{platform:'qq-account',selfId:'10001'},allow:{denyUsers:[]},dsh:{sessionCwd:f.dir},social:{enabled:true,analysis:{enabled:true},initiative:{enabled:false}}},
  analyzer:{analyze:async()=>({ok:true,analysis:{facts:[],emotion:{event:'praised',dims:{joy:.9},certainty:'certain'},styleHints:[]}})},onAffect:event=>f.state.observe(event),onInvalidate:()=>f.state.invalidateSources()});
 const before=f.state.snapshot().mood.joy;
 const observation=social.observe({key:'group:20001',userId:'30001',messageId:'praise',text:'private original member text',time:f.now()});
 await observation.decision;assert.ok(f.state.snapshot().mood.joy>before);
 assert.equal(fs.readFileSync(f.file,'utf8').includes('private original member text'),false);
 const revision=f.state.snapshot().revision;social.recall({key:'group:20001',userId:'30001',messageId:'praise'});assert.ok(f.state.snapshot().revision>revision);
});

test('original console authenticates autonomy read/settings and assembles a valid mood page',async t=>{
 const {createConsoleServer,CONSOLE_PAGE}=await import('../../src/console/server.js');const vm=await import('node:vm');const f=fixture(t);
 const server=createConsoleServer({config:{console:{host:'127.0.0.1',port:0,token:'test-console-token'}},providers:{autonomy:{get:()=>f.state.snapshot(),update:patch=>f.state.update(patch)}}});
 const address=await server.listen();t.after(()=>server.close());const base='http://127.0.0.1:'+address.port;
 const get=await fetch(base+'/api/autonomy');assert.equal(get.status,401);
 const headers={'x-console-token':'test-console-token','content-type':'application/json'};
 const view=await fetch(base+'/api/autonomy',{headers});assert.equal(view.status,200);assert.equal((await view.json()).policy.enabled,false);
 const saved=await fetch(base+'/api/autonomy',{method:'POST',headers,body:JSON.stringify({enabled:true,timezone:'Asia/Shanghai'})});assert.equal(saved.status,200);
 const invalid=await fetch(base+'/api/autonomy',{method:'POST',headers,body:JSON.stringify({operation:'qzone_publish'})});assert.equal(invalid.status,400);
 assert.match(CONSOLE_PAGE,/data-view="autonomy"/);assert.match(CONSOLE_PAGE,/自主心情/);
 new vm.Script(CONSOLE_PAGE.match(/<script>([\s\S]*?)<\/script>/)[1]);
});

// 线上 2026-11-24：56 次反思全部因 none + 空 topic 被判 REFLECTION_INVALID。
test('reflection: choosing none/wait with an empty topic is valid; posting still needs a topic', async () => {
  const {parseReflection} = await import('../../src/dsh/reflection.js');
  assert.equal(parseReflection('{"action":"none","text":"","topic":"","reason":"心情平淡，不必硬发"}').action, 'none');
  assert.equal(parseReflection('{"action":"wait","text":"","topic":"","reason":"晚点"}').action, 'wait');
  assert.throws(() => parseReflection('{"action":"qzone","text":"想吃白米饭","topic":"","reason":"x"}'), {code: 'REFLECTION_INVALID'});
});
