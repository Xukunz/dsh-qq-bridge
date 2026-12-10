import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';
const ROOT=path.resolve(import.meta.dirname,'../..');
const event=(userId='30001',groupId='20001',images=[])=>({kind:'group',key:`group:${groupId}`,groupId,userId,messageId:`m-${userId}-${groupId}`,text:'查今汐面板',mentionedSelf:true,mentionedOthers:false,atList:['10001'],imageFiles:images,nickname:userId});
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
async function harness(turn) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'request-bridge-'));
 const config={dsh:{sessionCwd:path.join(dir,'state'),baseUrl:'http://127.0.0.1:1'},onebot:{selfId:'10001',accessToken:'test-access-token',inboundToken:'test-inbound-token',httpUrl:'http://127.0.0.1:1'},backend:{wsToken:'test-backend-token',enabled:true,baseUrl:'http://127.0.0.1:1'},voice:{personaFile:path.join(ROOT,'persona/鲸鱼娘/persona.md')},agentApi:{host:'127.0.0.1'},allow:{groups:['20001','20002'],denyUsers:['30009'],allowAllWhenEmpty:false},stickers:{enabled:true,autoCollect:false,dir:path.join(dir,'stickers')},log:{level:'error',auditPath:path.join(dir,'audit.log')}};
 const configPath=path.join(dir,'config.json');fs.writeFileSync(configPath,JSON.stringify(config));
 const bridge=await createBridge({configPath,env:{},deps:turn?{turnRunner:turn}:{}});const calls=[],sent=[];
 bridge.social.grantReuseConsent({key:'group:20001',userId:'30001',by:'member',source:{messageId:'fixture-consent-30001',text:'这张梗图可以收藏随便用',time:1}});bridge.social.grantReuseConsent({key:'group:20001',userId:'30002',by:'member',source:{messageId:'fixture-consent-30002',text:'这张梗图可以收藏随便用',time:1}}); bridge.sessions.ensure=async k=>`s-${k}`;bridge.backend.execute=async data=>{calls.push(data);return {empty:false,text:'结果',images:['base64://AA'],rejectedImages:[]};};bridge.onebotApi.sendGroupMsg=async(groupId,message)=>{sent.push({groupId,message});return {message_id:sent.length};};
 await new Promise(r=>bridge.agentApiServer.listen(0,'127.0.0.1',r));
 const call=async(input,route='/agent/backend-query',body={command:'ww今汐面板'})=>{const token=input.prompt.match(/token=(\S+)/)[1];const response=await fetch(`http://127.0.0.1:${bridge.agentApiServer.address().port}${route}`,{method:'POST',headers:{'content-type':'application/json','x-agent-call':'1','x-agent-token':token},body:JSON.stringify({key:input.key,...body})});return {status:response.status,body:await response.json()};};
 return {bridge,calls,sent,call,dir,close:async()=>{bridge.agentApiServer.closeAllConnections();await bridge.stop();fs.rmSync(dir,{recursive:true,force:true});}};
}
test('REQBRIDGE-03 current image collection stays attached to A while B queues',async()=>{
 const entered=deferred(),release=deferred(),collections=[];let h;
 const a=Buffer.from('89504e470d0a1a0a010203','hex'),b=Buffer.from('89504e470d0a1a0a040506','hex');
 h=await harness(async input=>{if(input.message.userId==='30001'){entered.resolve();await release.promise;collections.push(await h.call(input,'/agent/sticker-collect',{tags:['test'],meta:{kind:'meme'}}));}return {text:'收到'};});
 try{const first=h.bridge.onEvent({...event('30001','20001',[`base64://${a.toString('base64')}`]),text:'看这个梗图表情包'});await entered.promise;const second=h.bridge.onEvent({...event('30002','20001',[`base64://${b.toString('base64')}`]),text:'看这个梗图表情包'});release.resolve();await Promise.all([first,second]);eq(collections[0].status,200);const files=fs.readdirSync(path.join(h.dir,'stickers')).filter(f=>f.endsWith('.png'));eq(files.length,1);eq(fs.readFileSync(path.join(h.dir,'stickers',files[0])).toString('hex'),a.toString('hex'));}finally{release.resolve();await h.close();}
});
test('REQBRIDGE-05 late send acknowledgement stays with retired A and cannot start a second message',async()=>{
 const sendEntered=deferred(),sendRelease=deferred(),bEntered=deferred(),bRelease=deferred();let pending,firstInput,secondInput,h;
 h=await harness(async input=>{if(input.message.userId==='30001'){firstInput=input;pending=h.call(input,'/agent/send',{messages:['第一条','第二条']});await sendEntered.promise;return {toolSent:1};}secondInput=input;bEntered.resolve();await bRelease.promise;return {text:'B正常回答'};});
 const original=h.bridge.onebotApi.sendGroupMsg;let calls=0;
 h.bridge.onebotApi.sendGroupMsg=async(...args)=>{calls++;if(calls===1){sendEntered.resolve();await sendRelease.promise;}return original(...args);};
 try{await h.bridge.onEvent(event());const next=h.bridge.onEvent(event('30002'));await bEntered.promise;sendRelease.resolve();eq((await pending).status,401);eq(calls,1);ok(firstInput.request);eq(h.bridge.requests.delivered(firstInput.request),1);eq(h.bridge.requests.delivered(secondInput.request),0);bRelease.resolve();eq((await next).action,'replied');eq(h.sent.map(x=>x.message.find(p=>p.type==='text').data.text),['第一条','B正常回答']);}finally{sendRelease.resolve();bRelease.resolve();if(pending)await pending;await h.close();}
});
test('REQBRIDGE-07 observed background retains authors without executing or admitting denied members',async()=>{
 const inputs=[];const h=await harness(async input=>{inputs.push(input);return {text:'收到'};});
 try{
 await h.bridge.onEvent({...event('30002'),messageId:'background',text:'后台消息',mentionedSelf:false,mentionedOthers:true,atList:['30003']});
 await h.bridge.onEvent({...event('30004','20009'),messageId:'denied',text:'不应可见'});
 await h.bridge.onEvent({...event('30009'),messageId:'denied-user',text:'不应泄漏的成员',mentionedSelf:false,mentionedOthers:true,atList:['30003']});
 eq(h.sent.length,0);eq(inputs.length,0);
 await h.bridge.onEvent({...event(),messageId:'question',replyTo:'background'});eq(inputs.length,1);ok(inputs[0].prompt.includes('"messageId":"background","author":{"kind":"member","id":"30002"}'),'observable background identity missing');ok(!inputs[0].prompt.includes('不应可见'),'denied group text entered model context');ok(!inputs[0].prompt.includes('不应泄漏的成员'),'denied member entered context');eq(h.sent.length,1);
 const rows=h.bridge.context.snapshot('group:20001').recentTurns;eq(rows.filter(r=>r.messageId==='question').length,1,'inbound observation must not be duplicated');
 }finally{await h.close();}
});
test('REQBRIDGE-08 history API preserves platform IDs, quote and mentions; status is scoped',async()=>{
 const results=[];let h;h=await harness(async input=>{const history=await h.call(input,'/agent/read',{op:'group_history'});const status=await h.call(input,'/agent/read',{op:'status'});results.push({history,status});return {text:'收到'};});
 h.bridge.context.markQueried('group:20001',{userId:'30001',command:'ww今汐面板',domain:'wuthering-waves'});
 h.bridge.onebotApi.call=async action=>{eq(action,'get_group_msg_history');return {messages:[{message_id:44,user_id:30001,sender:{nickname:'同名'},message:[{type:'reply',data:{id:'43'}},{type:'at',data:{qq:'30002'}},{type:'text',data:{text:'原文'}}]},{message_id:45,sender:{nickname:'无身份'},message:[{type:'text',data:{text:'未知作者'}}]}]};};
 try{await h.bridge.onEvent(event('30002'));await h.bridge.onEvent(event());eq(results[0].history.status,200);const [known,unknown]=results[0].history.body.items;eq(known.userId,'30001');eq(known.replyTo,'43');eq(known.atList,['30002']);eq(unknown.userId,null);eq(results[0].status.body.health.lastDomain,null,'B status must not expose A domain');eq(results[1].status.body.health.lastDomain,'wuthering-waves','A status must retain own domain');}finally{await h.close();}
});
test('REQBRIDGE-09 history lookup cannot reintroduce a denied member into model input',async()=>{
 let result,h;h=await harness(async input=>{result=await h.call(input,'/agent/read',{op:'group_history'});return {text:'收到'};});
 h.bridge.onebotApi.call=async()=>({messages:[{message_id:51,user_id:30001,message:[{type:'text',data:{text:'允许的背景'}}]},{message_id:52,user_id:30009,message:[{type:'text',data:{text:'黑名单背景'}}]}]});
 try{await h.bridge.onEvent(event());eq(result.status,200);eq(result.body.items.map(m=>m.userId),['30001']);ok(!JSON.stringify(result.body).includes('黑名单背景'));}finally{await h.close();}
});
await runAll();
