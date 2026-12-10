import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';
const ROOT=path.resolve(import.meta.dirname,'../..');
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
async function immediate(promise){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('boundary directive was queued behind active generation')),500);})]);}finally{clearTimeout(timer);}}
async function harness({turn,participation=1,dir=fs.mkdtempSync(path.join(os.tmpdir(),'interaction-bridge-'))}={}) {
 const state=path.join(dir,'state');fs.mkdirSync(state,{recursive:true});
 fs.writeFileSync(path.join(state,'behavior.json'),JSON.stringify({participation,cooldownSec:0,maxPerHour:10,followCooldownSec:0}));
 const configPath=path.join(dir,'config.json');fs.writeFileSync(configPath,JSON.stringify({dsh:{sessionCwd:state,baseUrl:'http://127.0.0.1:1'},onebot:{selfId:'10001',accessToken:'test-access-token',inboundToken:'test-inbound-token',httpUrl:'http://127.0.0.1:1'},backend:{enabled:true,wsToken:'test-backend-token',baseUrl:'http://127.0.0.1:1'},voice:{personaFile:path.join(ROOT,'persona/鲸鱼娘/persona.md')},allow:{groups:['20001'],denyUsers:['30009'],allowAllWhenEmpty:false},stickers:{enabled:true,autoCollect:false,dir:path.join(dir,'stickers')},log:{level:'error',auditPath:path.join(dir,'audit.log')}}));
 const inputs=[],sent=[],queries=[];
 const bridge=await createBridge({configPath,env:{},deps:{intentJudge:async()=>'{"kind":"chat"}',turnRunner:async input=>{inputs.push(input);return turn?turn(input):{text:'收到'};}}});bridge.sessions.ensure=async()=> 'fixture-session';
 bridge.backend.execute=async payload=>{queries.push(payload);return {empty:false,text:'查询结果',images:[],rejectedImages:[]};};bridge.onebotApi.sendGroupMsg=async(groupId,message)=>{sent.push({groupId,message});return {message_id:sent.length};};
 await new Promise(r=>bridge.agentApiServer.listen(0,'127.0.0.1',r));let seq=0;
 const run=(text,userId='30001',extra={})=>bridge.onEvent({kind:'group',key:'group:20001',groupId:'20001',userId,nickname:'同名',messageId:`m-${++seq}`,text,mentionedSelf:false,mentionedOthers:false,atList:[],imageFiles:[],...extra});
 const call=async(input,route='/agent/backend-query',body={command:'ww今汐面板'})=>{const token=input.prompt.match(/token=(\S+)/)[1];const response=await fetch(`http://127.0.0.1:${bridge.agentApiServer.address().port}${route}`,{method:'POST',headers:{'content-type':'application/json','x-agent-call':'1','x-agent-token':token},body:JSON.stringify({key:input.key,...body})});return {status:response.status,body:await response.json()};};
 return {dir,state,bridge,inputs,sent,queries,run,call,close:async({cleanup=true}={})=>{bridge.agentApiServer.closeAllConnections();await bridge.stop();if(cleanup)fs.rmSync(dir,{recursive:true,force:true});}};
}
test('INTERACTBRIDGE-01 opt-out persists even with participation zero, and direct request stays available',async()=>{
 const h=await harness({participation:0});try{eq((await h.run('以后别主动回我')).action,'interaction-silence');eq(h.inputs.length,0);eq(h.bridge.interactions.isRestricted('group:20001','30001'),true);ok(fs.existsSync(path.join(h.state,'interaction-boundaries.json')));eq((await h.run('帮我看看','30001',{mentionedSelf:true,atList:['10001']})).action,'replied');eq(h.sent.length,1);}finally{await h.close();}
});
test('INTERACTBRIDGE-02 @ permits one response while next unsolicited message remains restricted',async()=>{
 const h=await harness();try{await h.run('以后别主动回我','30001',{mentionedSelf:true});eq(h.sent.length,0);eq((await h.run('找你聊一下','30001',{mentionedSelf:true})).action,'replied');eq((await h.run('今天又来了')).action,'interaction-silence');eq((await h.run('这条你可以回')).action,'replied');eq((await h.run('顺便说个事')).action,'interaction-silence');eq((await h.run('同名另一个人','30002')).action,'replied');eq(h.bridge.interactions.isRestricted('group:20001','30001'),true);}finally{await h.close();}
});
test('INTERACTBRIDGE-03 same-message no-reply overrides @ and explicit command without backend execution',async()=>{
 let h;h=await harness({turn:async input=>{await h.call(input);return {toolSent:1};}});try{eq((await h.run('ww今汐面板，这条不用回','30001',{mentionedSelf:true})).action,'interaction-silence');eq(h.inputs.length,0);eq(h.sent.length,0);eq(h.queries.length,0);}finally{await h.close();}
});
test('INTERACTBRIDGE-04 new same-member opt-out blocks an in-flight proactive HTTP tool callback',async()=>{
 const entered=deferred(),release=deferred();let h,result,first,control;h=await harness({turn:async input=>{entered.resolve();await release.promise;result=await h.call(input);return {text:'迟到的主动回复'};}});
 try{first=h.run('今天天气不错');first.catch(()=>{});await entered.promise;control=h.run('以后别主动回我');control.catch(()=>{});eq((await immediate(control)).action,'interaction-silence');release.resolve();eq((await first).action,'interaction-silence');eq(result.status,403);eq(h.queries.length,0);eq(h.sent.length,0);}finally{release.resolve();await Promise.allSettled([first,control].filter(Boolean));await h.close();}
});
test('INTERACTBRIDGE-06 restriction survives bridge restart, another member cannot restore it',async()=>{
 const first=await harness();await first.run('以后别主动回我');await first.close({cleanup:false});const second=await harness({dir:first.dir});try{eq((await second.run('主动闲聊')).action,'interaction-silence');await second.run('现在可以继续主动回我了','30002');eq(second.bridge.interactions.isRestricted('group:20001','30001'),true);await second.run('现在可以继续主动回我了');eq((await second.run('恢复互动')).action,'replied');}finally{await second.close();}
});
test('INTERACTBRIDGE-07 other addressee, blocked member and chat text cannot alter global mode or another member boundary',async()=>{
 const h=await harness();try{await h.run('以后别主动回我','30001',{mentionedOthers:true,atList:['30002']});await h.run('以后别主动回我','30009',{mentionedSelf:true});eq(h.bridge.interactions.isRestricted('group:20001','30001'),false);eq(h.bridge.interactions.isRestricted('group:20001','30009'),false);await h.run('现在全群静默','30002',{mentionedSelf:true});eq((await h.run('还能聊天','30001',{mentionedSelf:true})).action,'replied');ok(!fs.existsSync(path.join(h.state,'runtime.json')));}finally{await h.close();}
});
test('INTERACTBRIDGE-08 one-message invitation is accepted even when proactive participation is zero',async()=>{
 const h=await harness({participation:0});try{await h.run('以后别主动回我');eq((await h.run('这条你可以回')).action,'replied');eq(h.sent.length,1);eq(h.bridge.interactions.isRestricted('group:20001','30001'),true);eq(h.inputs.length,1);}finally{await h.close();}
});
await runAll();
