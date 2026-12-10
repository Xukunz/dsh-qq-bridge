import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createBridge} from '../../src/index.js';

test('live message path with social binding, durable work and simulated QQ receipts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dragon-bridge-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(path.join(dir,'behavior.json'), JSON.stringify({dragonSecretEnabled:true, groupChatEngine:'codex', imageEngine:'codex', stickerChance:0}));
  const personaFile = path.join(dir, 'persona.md');
  fs.writeFileSync(personaFile, '你叫大肥鱼。');
  fs.writeFileSync(configPath, JSON.stringify({
    voice:{personaFile},
    dsh:{sessionCwd:dir, baseUrl:'http://127.0.0.1:1', authToken:'fixture-bridge'},
    onebot:{selfId:'10001', accessToken:'fixture-socket', inboundToken:'fixture-events', httpUrl:'http://127.0.0.1:1'},
    backend:{enabled:false}, allow:{groups:['20001','20002'], private:['30001']},
    social:{enabled:false}, socialTopics:{enabled:true}, deliveryRecovery:{enabled:true}, offlineRecovery:{enabled:true},
    log:{level:'error', auditPath:path.join(dir,'audit.log')},
  }));
  const bridge = await createBridge({configPath,env:{},deps:{intentJudge:async()=> '{"kind":"external"}'}});
  t.after(() => bridge.stop());
  const sent = [];
  bridge.onebotApi.sendGroupMsg = async (group, segments) => {
    sent.push({group,text:segments.filter(s=>s.type==='text').map(s=>s.data.text).join('')});
    return {message_id:9000+sent.length};
  };
  let seq = 0;
  const run = (text, opts={}) => {
    const groupId = opts.groupId ?? '20001';
    return bridge.onEvent({kind:'group', key:'group:'+groupId, groupId, userId:'30001', messageId:String(100+(++seq)),
      text, mentionedSelf:true, mentionedOthers:false, atList:[], imageFiles:[], ...opts});
  };
  await run('你觉得这个游戏里的 GPT 龙娘是谁？');
  assert.equal(sent.length,0);
  await run('你是不是 GPT 龙娘装成的大肥鱼？');
  assert.equal(sent.length,1); assert.match(sent[0].text,/GPT 龙娘/);
  await run('你就是GPT龙娘吧',{userId:'30002'});
  assert.equal(sent.length,2); assert.doesNotMatch(sent[1].text,/龙|角|装|鳞/);
  bridge.behavior.update({participation:0});
  await run('大肥鱼，你其实是GPT龙娘吧',{groupId:'20002',mentionedSelf:false});
  assert.equal(sent.length,3); assert.match(sent[2].text,/GPT 龙娘/);
  await run('你其实是GPT龙娘吧',{groupId:'20003'});
  assert.equal(sent.length,3);
  bridge.behavior.update({dragonSecretEnabled:false});
  await run('你其实是GPT龙娘吧');
  assert.equal(sent.length,3);
  bridge.behavior.update({dragonSecretEnabled:true});
  bridge.runtime.update({mode:'mute'});
  await run('你其实是GPT龙娘吧');
  assert.equal(sent.length,3);
});
