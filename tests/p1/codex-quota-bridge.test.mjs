import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createBridge} from '../../src/index.js';

const exhausted = () => Object.assign(new Error('synthetic quota event'),{code:'CODEX_QUOTA_EXHAUSTED'});
async function fixture(t,{enabled=true,failure=exhausted}={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qq-fallback-'));
  const file=path.join(dir,'config.json');
  const personaFile=path.join(dir,'persona.md');
  fs.writeFileSync(personaFile,'你是大肥鱼。');
  fs.writeFileSync(path.join(dir,'behavior.json'),JSON.stringify({groupChatEngine:'codex',imageEngine:'codex',codexQuotaFallbackToDsh:enabled}));
  fs.writeFileSync(file,JSON.stringify({voice:{personaFile},dsh:{sessionCwd:dir,baseUrl:'http://127.0.0.1:1',authToken:'fixture-dsh'},
    onebot:{selfId:'10001',httpUrl:'http://127.0.0.1:1',accessToken:'fixture-qq',inboundToken:'fixture-in'},
    allow:{groups:['20001']},social:{enabled:false}, socialTopics:{enabled:true},deliveryRecovery:{enabled:true},offlineRecovery:{enabled:true},
    backend:{enabled:false},log:{level:'error',auditPath:path.join(dir,'audit.log')}}));
  const calls={chat:0,other:0,classifiers:[],dsh:[],sent:[]};
  const bridge=await createBridge({configPath:file,env:{},deps:{
    codexChat:async()=>{ calls.chat++;throw failure(); },codexGenerate:async()=>{calls.other++;throw failure();}
  }});
  t.after(async()=>{await bridge.stop();fs.rmSync(dir,{force:true,recursive:true});});
  bridge.dshIntentJudge.judge=async({message})=>{calls.classifiers.push(message.images.length);return JSON.stringify({kind:'chat',...(message.images.length?{visual:{status:'readable',task:'read-text',summary:'读字'}}:{})});};
  bridge.sessions.ensure=async()=> 'fake-dsh-only';
  bridge.stream.awaitTurn=async()=>({text:'我接到了。',usages:[]});
  bridge.sessions.deliver=async(key,prompt,{requestId,images,beforeDispatch})=>{
    assert.doesNotMatch(prompt,/【会话】key=.+token=/u);
    beforeDispatch({requestId,rpcId:requestId,endpoint:'session/prompt',sessionId:'fake-dsh-only'});
    calls.dsh.push({key,images,prompt});
    return {ok:true,submission:'accepted',sessionId:'fake-dsh-only'};
  };
  bridge.onebotApi.sendGroupMsg=async(group,segments)=>{
    calls.sent.push(segments.filter(s=>s.type==='text').map(s=>s.data.text).join(''));
    return {message_id:8000+calls.sent.length};
  };
  let next=60;
  const run=(text,imageFiles=[])=>bridge.onEvent({kind:'group',key:'group:20001',groupId:'20001',userId:'30001',
    messageId:String(++next),text,mentionedSelf:true,mentionedOthers:false,atList:[],imageFiles});
  return {bridge,calls,run};
}
test('first exhausted chat switches the current durable job to DSH and subsequent chat skips Codex',async t=>{
  const {bridge,calls,run}=await fixture(t);
  for(const text of ['说句你好呀','再说一次呀']){
    assert.equal((await run(text)).action,'replied');
  }
  assert.equal(calls.chat,1);assert.equal(calls.dsh.length,2);
  assert.deepEqual(calls.sent,['我接到了。','我接到了。']);
  assert.ok(bridge.offlineWork.snapshot().every(j=>j.state==='completed' && j.attemptCount===1));
});
test('image classifier quota falls back on current image; DSH receives pixels in the reply',async t=>{
  const {calls,run}=await fixture(t);
  const pixel='base64://iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6L8AAAAASUVORK5CYII=';
  assert.equal((await run('读出图片里的小字',[pixel])).action,'replied');
  assert.equal(calls.other,1);assert.equal(calls.chat,0);
  assert.deepEqual(calls.classifiers,[1]);assert.ok(calls.dsh[0].images[0].data.length);
  assert.deepEqual(calls.sent,['我接到了。']);
});
test('disabled setting and network errors do not dispatch to DSH', async t=>{
  for(const options of [{enabled:false},{failure:()=>new Error('timeout')}]){
    const {calls,run}=await fixture(t,options);
    assert.equal((await run('跟我说句话呀')).action,'error-voice');
    assert.equal(calls.chat,1);assert.equal(calls.dsh.length,0);
  }
});
