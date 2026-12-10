import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createSelfAccountMemory} from '../../src/social/self-account-memory.js';
import {createAccountControl} from '../../src/onebot/account-control.js';

function fixture(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qq-self-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return {dir,file:path.join(dir,'self-account.json')};}
const birthday='10月30日，本鱼生日。🎂\n蛋糕可以多来一块，白米饭也不能少。';
test('confirmed own posts survive restart with identity, readable dates and screenshot correspondence; a nickname alone proves nothing',t=>{
 const f=fixture(t),open=()=>createSelfAccountMemory({file:f.file,accountId:'10001',timezone:'Asia/Shanghai'});let memory=open();
 memory.record({id:'birthday',operation:'qzone_publish',input:{content:birthday,visibility:'friends'},result:{ok:true,accountId:'10001',verified:true,details:{tid:'post-one',visibility:'friends'}},status:'confirmed',at:Date.UTC(2026,9,30,10)});
 memory=open();const lines=memory.context({key:'group:20001',query:'大肥鱼 10月30日，本鱼生日。蛋糕可以多来一块，白米饭也不能少。广告 小火炉'}).join('\n');
 assert.match(lines,/10001/);assert.match(lines,/发布.*说说/);assert.match(lines,/2026-10-30/);assert.match(lines,/蛋糕可以多来一块/);assert.match(lines,/内容对应/);assert.match(lines,/广告/);
 assert.doesNotMatch(memory.context({key:'group:20001',query:'大肥鱼'}).join('\n'),/【自身内容对应】/);
 assert.equal(fs.statSync(f.file).mode&0o777,0o600);
});
test('manual profile/signature and autonomous actions share memory; unknown writes, private posts and other groups are not asserted as public facts',async t=>{
 const f=fixture(t),memory=createSelfAccountMemory({file:f.file,accountId:'10001',filterText:text=>({ok:!text.includes('private-key'),text})});let signature='old';
 const control=createAccountControl({platform:'qq-account',expectedSelfId:'10001',effects:{run:(_r,o)=>o.invoke()},onAction:event=>memory.record(event),api:{call:async(action,p)=>{
  if(action==='get_login_info')return {user_id:'10001'};if(action==='get_stranger_info')return {long_nick:signature};if(action==='set_self_longnick'){signature=p.longNick;return {result:0};}
  if(action==='send_qzone_msg')throw Error('unknown outcome');throw Error(action);
 }}});
 const request={key:'group:20001',message:{userId:'30001',messageId:'m',text:'改签名'}};
 await control.execute({operation:'signature_set',signature:'慢慢游'},{request,assertActive:()=>true});
 await assert.rejects(()=>control.execute({operation:'qzone_publish',content:'不知道是否发出',visibility:'friends'},{request,assertActive:()=>true}));
 memory.record({operation:'group_card_set',input:{card:'群甲',groupId:'20001'},result:{ok:true,accountId:'10001',verified:true,details:{groupId:'20001',card:'群甲'}},status:'confirmed'});
 memory.record({operation:'qzone_publish',input:{content:'only-self-private',visibility:'self'},result:{ok:true,accountId:'10001',verified:true,details:{tid:'private',visibility:'self'}},status:'confirmed'});
 memory.record({operation:'signature_set',input:{signature:'private-key'},result:{ok:true,accountId:'10001',verified:true,details:{}},status:'confirmed'});
 const lines=memory.context({key:'group:20002'}).join('\n');assert.match(lines,/慢慢游/);assert.match(lines,/结果.*未确认/);assert.doesNotMatch(lines,/群甲|only-self-private|private-key/);
 assert.match(memory.context({key:'group:20001'}).join('\n'),/群甲/);
 assert.equal(fs.readFileSync(f.file,'utf8').includes('private-key'),false);
 const reflectionHistory=memory.recentActions();assert.ok(reflectionHistory.some(r=>r.text==='慢慢游'));assert.ok(!JSON.stringify(reflectionHistory).includes('不知道是否发出'));assert.ok(!JSON.stringify(reflectionHistory).includes('群甲'));
});
test('actual bridge injects own-action memory even with social hints disabled and an image-only message',async t=>{
 const {createBridge}=await import('../../src/index.js');const {createAutonomyState}=await import('../../src/social/autonomy-state.js');const f=fixture(t),state=path.join(f.dir,'state');fs.mkdirSync(state);
 const store=createAutonomyState({file:path.join(state,'autonomy.json'),accountId:'10001'});store.update({enabled:true});const grant=store.reserveAction({action:'qzone',text:birthday,topic:'birthday'});store.settleAction(grant.id,{status:'confirmed',verified:true,tid:'post-one'});
 fs.writeFileSync(path.join(f.dir,'persona.md'),'你叫大肥鱼。');const configPath=path.join(f.dir,'config.json');fs.writeFileSync(configPath,JSON.stringify({dsh:{sessionCwd:state,baseUrl:'http://127.0.0.1:1',authToken:'fixture-dsh'},onebot:{platform:'qq-account',selfId:'10001',httpUrl:'http://127.0.0.1:1',accessToken:'fixture-qq',inboundToken:'fixture-inbound'},backend:{baseUrl:'http://127.0.0.1:1',wsToken:'fixture-backend'},voice:{personaFile:path.join(f.dir,'persona.md')},allow:{groups:['20001'],private:[],allowAllWhenEmpty:false},social:{enabled:false},log:{level:'error',auditPath:path.join(f.dir,'audit.log')}}));let bridge,captured='';
 try{bridge=await createBridge({configPath,env:{},deps:{intentJudge:async()=>'{"kind":"chat","visual":{"status":"readable","summary":"大肥鱼：10月30日，本鱼生日。蛋糕可以多来一块，白米饭也不能少。下方为小火炉广告"}}',turnRunner:async input=>{captured=input.prompt;return {text:'<SILENCE>'};}}});bridge.sessions.ensure=async()=> 'fixture';bridge.behavior.update({participation:1,cooldownSec:0});
 await bridge.onEvent({kind:'group',key:'group:20001',groupId:'20001',userId:'30001',messageId:'image',text:'[图片]',mentionedSelf:true,atList:[],imageFiles:['base64://iVBORw0KGgo=']});
 assert.match(captured,/【自身账号事实】/);assert.match(captured,/post-one/);assert.match(captured,/【自身内容对应】/);assert.match(captured,/发布.*说说/);
 }finally{if(bridge)await bridge.stop();}
});
