import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createContextStore} from '../../src/router/context.js';
import {createIntentResolver,parseIntent} from '../../src/pipeline/intent.js';
import {createOrchestrator} from '../../src/pipeline/orchestrator.js';
import {createQqTools} from '../../src/mcp/tools-qq.js';
import {createStickerLibrary} from '../../src/stickers/library.js';
const KEY='group:20001';
function fixture({kind='chat',summary=null,join=true,stickers=null,chance=0.6}={}) {
 let at=1000000;
 const context=createContextStore({now:()=>at});const sent=[],inputs=[];
 const resolver=createIntentResolver({context,isExplicitCommand:()=>false,judge:async({message})=>JSON.stringify({kind,...(message.images?.length&&summary?{visual:summary}:{})})});
 const orch=createOrchestrator({context,resolveIntent:v=>resolver.resolve(v),sessions:{ensure:async()=> 'fixture'},router:{route:()=>({layer:'L3',hint:'chat',candidates:[]})},behavior:{get:()=>({stickerChance:chance}),shouldFollowUp:()=>false,shouldJoinChat:()=>({ok:join}),markSpoke(){},markEngaged(){}},stickers,turnRunner:async v=>{inputs.push(v);return {text:'随口接一句'};},sender:{send:async v=>{sent.push(v);return {ok:true};}}});
 async function run(text,extra={}) {const message={text,userId:'30001',groupId:'20001',messageId:'m'+(sent.length+inputs.length+1),mentioned:false,...extra};context.push({key:KEY,...message});return orch.handle({key:KEY,token:'fixture-token-123',contextRecorded:true,message});}
 return {context,resolver,orch,sent,inputs,run,advance:ms=>at+=ms};
}
test('casual group auto output is independent, classified query still quotes original',async()=>{
 const c=fixture();await c.run('聊两句');assert.equal(c.sent[0].replyToMessageId,undefined);
 const q=fixture({kind:'query'});await q.run('帮我看一下');assert.equal(q.sent[0].replyToMessageId,'m1');
});
test('explicit qq_reply still passes requested reference untouched',async()=>{
 let payload;const tools=createQqTools({agent:{send:async p=>{payload=p;return {ok:true};}}});
 await tools.find(t=>t.name==='qq_reply').handler({key:KEY,token:'fixture-token',messageId:'original',text:'答复'});assert.equal(payload.body.replyToMessageId,'original');
});
test('image judged during speaking suppression remains available to later text without extra judge',async()=>{
 const f=fixture({join:false,summary:{status:'readable',summary:'NASDAQ INTC -30.85%，负号和下行线表示下跌，红色是跌。'}});
 assert.equal((await f.run('[图片]',{messageId:'image1',images:['fixture-image']})).action,'ignored-chat');
 assert.equal(f.inputs.length,0);
 // Direct invitation bypasses the speaking probability/cooldown without changing stored facts.
 await f.run('这不是满屏红吗',{messageId:'follow1',mentioned:true});
 assert.match(f.inputs[0].prompt,/-30.85%/);assert.match(f.inputs[0].prompt,/image1/);assert.match(f.inputs[0].prompt,/未核实|观察/);
});
test('visual source TTL, exact owner, recall and duplicate collision are respected',()=>{
 const f=fixture();const v={status:'readable',summary:'TSM -6.68%'};
 f.context.push({key:KEY,userId:'30001',messageId:'pic',text:'[图片]'});
 assert.equal(f.context.annotateVisual({key:KEY,message:{userId:'other',messageId:'pic'},visual:v}),false);
 assert.equal(f.context.annotateVisual({key:KEY,message:{userId:'30001',messageId:'pic'},visual:v}),true);
 assert.equal(f.context.visualTurns('group:20002').length,0);assert.equal(f.context.visualTurns(KEY).length,1);
 f.advance(300001);assert.equal(f.context.visualTurns(KEY).length,0);
 f.context.push({key:KEY,userId:'30001',messageId:'new',text:'[图片]'});
 f.context.annotateVisual({key:KEY,message:{userId:'30001',messageId:'new'},visual:v});f.context.revokeVisual(KEY,{userId:'30001',messageId:'new'});
 assert.equal(f.context.annotateVisual({key:KEY,message:{userId:'30001',messageId:'new'},visual:v}),false);
 f.context.push({key:KEY,userId:'30001',messageId:'same',text:'[图片]'});f.context.push({key:KEY,userId:'30002',messageId:'same',text:'[图片]'});
 assert.equal(f.context.annotateVisual({key:KEY,message:{userId:'30001',messageId:'same'},visual:v}),false);
});
test('no-image or aborted classification cannot create visual facts; legacy intent remains valid',async()=>{
 assert.deepEqual(parseIntent('{"kind":"chat"}'),{kind:'chat'});
 const f=fixture();f.context.push({key:KEY,userId:'30001',messageId:'x',text:'hello'});
 const resolver=createIntentResolver({context:f.context,isExplicitCommand:()=>false,judge:async()=>JSON.stringify({kind:'chat',visual:{status:'readable',summary:'invented'}})});
 await resolver.resolve({key:KEY,message:{userId:'30001',messageId:'x',text:'hello'}});assert.equal(f.context.visualTurns(KEY).length,0);
 const controller=new AbortController();controller.abort();
 await resolver.resolve({key:KEY,signal:controller.signal,message:{userId:'30001',messageId:'x',text:'[图片]',images:['fixture-image']}});assert.equal(f.context.visualTurns(KEY).length,0);
 assert.throws(()=>parseIntent('{"kind":"chat","userId":"other"}'));
});
test('unreadable image produces honest unavailable note, not fabricated visual claims',async()=>{
 const f=fixture({join:false,summary:{status:'unreadable',summary:''}});await f.run('[图片]',{messageId:'bad',images:['fixture-image']});
 await f.run('你看到了吗',{mentioned:true});assert.match(f.inputs[0].prompt,/未能|不可用|读不清/);
});
test('meaningfully tagged stickers appear as bounded optional actual IDs; generic placeholders do not',async()=>{
 const items=Array.from({length:20},(_,i)=>({id:'real'+i,tags:['开心','笑'],desc:'小猫笑脸'}));items.push({id:'generic',tags:['表情'],desc:'本地表情包（可在控制台/ manifest.json 里补标签：开心/无语/安慰/得意…）'});
 const f=fixture({stickers:{list:()=>items}});await f.run('开心');
 assert.match(f.inputs[0].prompt,/qq_send_sticker/);assert.match(f.inputs[0].prompt,/real0/);assert.doesNotMatch(f.inputs[0].prompt,/generic|real19/);
 for(const [kind,chance] of [['chat',0],['query',1]]){const h=fixture({kind,chance,stickers:{list:()=>items}});await h.run('开心');assert.doesNotMatch(h.inputs[0].prompt,/real0/);}
});
test('placeholder instructions are not sticker semantic evidence',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'chat-media-sticker-'));
 try {fs.writeFileSync(path.join(dir,'a.png'),Buffer.from('89504e470d0a1a0a','hex'));fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify({items:[{id:'a',file:'a.png',tags:['表情'],desc:'本地表情包（可在控制台/ manifest.json 里补标签：开心/无语/安慰/得意…）'}]}));assert.equal(createStickerLibrary({dir}).search('安慰').length,0);}finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('actual bridge connects observed skipped image, sticker candidates and plain chat; query still quotes',async()=>{
 const {createBridge}=await import('../../src/index.js');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'chat-media-wire-'));const state=path.join(dir,'state');fs.mkdirSync(state);
 const stickers=path.join(dir,'stickers');fs.mkdirSync(stickers);fs.writeFileSync(path.join(stickers,'cat.png'),Buffer.from('89504e470d0a1a0a','hex'));fs.writeFileSync(path.join(stickers,'manifest.json'),JSON.stringify({items:[{id:'cat',file:'cat.png',tags:['无语'],desc:'小猫无语'}]}));
 const configPath=path.join(dir,'config.json');fs.writeFileSync(path.join(dir,'persona.md'),'# 测试角色\n普通群聊，身份如实。');fs.writeFileSync(configPath,JSON.stringify({dsh:{sessionCwd:state,baseUrl:'http://127.0.0.1:1',authToken:'fixture-dsh-token'},onebot:{selfId:'10001',httpUrl:'http://127.0.0.1:1',accessToken:'fixture-qq-token',inboundToken:'fixture-inbound-token'},backend:{wsToken:'fixture-backend-token',baseUrl:'http://127.0.0.1:1'},allow:{groups:['20001'],private:[],allowAllWhenEmpty:false},voice:{personaFile:path.join(dir,'persona.md')},stickers:{enabled:true,dir:stickers},send:{replyToTrigger:true,gapMs:0},log:{level:'error',auditPath:path.join(dir,'audit.log')}}));
 const inputs=[],frames=[];let bridge;
 try {
 bridge=await createBridge({configPath,env:{},deps:{intentJudge:async({message})=>JSON.stringify({kind:message.text==='查一下'?'query':'chat',...(message.images?.length?{visual:{status:'readable',summary:'NASDAQ INTC -30.85%，负数表示下跌'}}:{})}),turnRunner:async v=>{inputs.push(v);return {text:'随口聊一句'};}}});
 bridge.sessions.ensure=async()=> 'local-fixture';bridge.onebotApi.sendGroupMsg=async(_id,message)=>{frames.push(message);return {message_id:String(frames.length)};};
 bridge.behavior.update({participation:0,stickerChance:1,cooldownSec:0,maxPerHour:60});
 const run=(text,extra={})=>bridge.onEvent({kind:'group',key:KEY,groupId:'20001',userId:'30001',messageId:Math.random().toString(36).slice(2),text,mentionedSelf:false,mentionedOthers:false,atList:[],imageFiles:[],...extra});
 assert.equal((await run('[图片]',{imageFiles:['base64://iVBORw0KGgo=']})).action,'ignored-chat');assert.equal(inputs.length,0);
 bridge.behavior.update({participation:1});await run('无语，这不是满屏红吗',{mentionedSelf:true});
 assert.match(inputs[0].prompt,/-30.85%/);assert.match(inputs[0].prompt,/"id":"cat"/);assert.equal(frames[0].some(s=>s.type==='reply'),false);
 await run('查一下');assert.equal(frames.at(-1).some(s=>s.type==='reply'),true);
 } finally {if(bridge)await bridge.stop();fs.rmSync(dir,{recursive:true,force:true});}
});
