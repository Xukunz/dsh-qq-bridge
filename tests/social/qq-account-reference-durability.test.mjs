import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test,eq,ok,runAll} from '../harness.mjs';
import {createSocialTopics} from '../../src/pipeline/social-topics.js';
test('QQREF-01 observed-only ACK aliases must not claim durable storage across restart',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qqref-'));const file=path.join(dir,'topics.json');
 try {
  const topics=createSocialTopics({file,botUserId:'1000000001'});
  topics.observe({kind:'group',key:'group:900000001',groupId:'900000001',userId:'12345678',messageId:'1001',text:'真实来源',time:Date.now(),mentionedSelf:true,mentionedOthers:false,atList:[],imageFiles:[]},{eligible:true});
  const ref=topics.recordBotReference({key:'group:900000001',userId:'12345678',sourceMessageId:'1001',messageId:'2001',text:'已发送文本'});
  eq(ref.ok,true,'genuine source can have an in-memory reference');
  const restarted=createSocialTopics({file,botUserId:'1000000001'});
  eq(restarted.snapshot('group:900000001',{userId:'12345678'}).topics.length,0,'no persisted topic contains that ACK');
  eq(ref.persisted,false,'an alias absent from restart storage must not claim persistence');
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
await runAll();
