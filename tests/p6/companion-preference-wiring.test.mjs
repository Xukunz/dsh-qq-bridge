import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {test,eq,ok,runAll} from '../harness.mjs';import {createBridge} from '../../src/index.js';
test('PREFWIRE-01 actual console provider forwards a selected fact without overwriting another preference',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'preference-wiring-')),configPath=path.join(dir,'config.json');
 fs.writeFileSync(configPath,JSON.stringify({voice:{personaFile:path.resolve(import.meta.dirname,'../../persona/鲸鱼娘/persona.md')},dsh:{sessionCwd:path.join(dir,'state')},social:{enabled:true,stateDir:path.join(dir,'social'),analysis:{enabled:false}},onebot:{selfId:'10001',httpUrl:'http://127.0.0.1:1',listenPort:16490,accessToken:'local-test-token',inboundToken:'local-inbound-token'},backend:{enabled:true,baseUrl:'http://127.0.0.1:1',wsToken:'local-backend-token'},agentApi:{host:'127.0.0.1',port:16491},allow:{groups:['20001'],private:[],allowAllWhenEmpty:false}}));
 const bridge=await createBridge({configPath,deps:{turnRunner:async()=>({text:'unused'}),health:async()=>({ok:true}),history:{list:async()=>[],unread:async()=>[],markRead:async()=>0}}});
 try{
  const source=(text,messageId)=>bridge.social.normalizeSource({key:'group:20001',userId:'30001',messageId,text});
  const old=bridge.social.capture(source('我喜欢红茶','one')).accepted[0];bridge.social.capture(source('我喜欢咖啡','two'));
  const result=await bridge.consoleProviders.social.correct({key:'group:20001',userId:'30001',factId:old.factId,text:'我喜欢乌龙茶',source:'operator-console',scope:'member'});
  eq(result.status,'corrected');const facts=bridge.social.memoryFor({key:'group:20001',userId:'30001'}).facts;
  ok(facts.some(f=>f.text.includes('乌龙茶')));ok(facts.some(f=>f.text.includes('咖啡')));
 }finally{await bridge.stop();fs.rmSync(dir,{recursive:true,force:true});}
});await runAll();
