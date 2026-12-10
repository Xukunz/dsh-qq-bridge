import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {createBridge} from '../../src/index.js';
import {createConsoleServer} from '../../src/console/server.js';
import {companionSupportCatalog} from '../../src/social/companion-catalog.js';
test('real bridge provider and authenticated HTTP change runtime settings; complete upstream schema is read-only',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'companion-console-wire-')),configPath=path.join(dir,'config.json');
 fs.writeFileSync(configPath,JSON.stringify({voice:{personaFile:path.resolve(import.meta.dirname,'../../persona/鲸鱼娘/persona.md')},dsh:{sessionCwd:path.join(dir,'state')},social:{enabled:true,stateDir:path.join(dir,'social'),analysis:{enabled:false},initiative:{enabled:true}},onebot:{selfId:'10001',httpUrl:'http://127.0.0.1:1',listenPort:16490,accessToken:'local-test-token',inboundToken:'local-inbound-token'},backend:{enabled:true,baseUrl:'http://127.0.0.1:1',wsToken:'local-backend-token'},agentApi:{host:'127.0.0.1',port:16491},allow:{groups:['20001'],private:[],allowAllWhenEmpty:false}}));
 const bridge=await createBridge({configPath,deps:{turnRunner:async()=>({text:'unused'}),health:async()=>({ok:true}),history:{list:async()=>[],unread:async()=>[],markRead:async()=>0}}});
 const http=createConsoleServer({config:{console:{host:'127.0.0.1',port:0,token:'isolated-test-token'}},providers:bridge.consoleProviders});
 try{
  const {port}=await http.listen(),url='http://127.0.0.1:'+port+'/api/companion',headers={'x-console-token':'isolated-test-token','content-type':'application/json'};
  assert.equal((await fetch(url)).status,401);
  const snapshot=await(await fetch(url,{headers})).json();assert.deepEqual(snapshot.catalog.entries,[]);assert.equal(snapshot.fields.length,17);
  assert.ok(snapshot.catalog.entries.every(e=>e.status!=='adapted'||snapshot.fields.some(f=>f.key===e.setting)));
  const source=bridge.social.normalizeSource({key:'group:20001',userId:'30001',messageId:'one',text:'我喜欢红茶'});bridge.social.capture(source);
  assert.match(bridge.social.beforePrompt({key:source.key,source}).lines.join(''),/【记忆】/);
  const saved=await fetch(url,{method:'POST',headers,body:JSON.stringify({revision:snapshot.revision,settings:{memoryEnabled:false}})});assert.equal(saved.status,200);
  assert.doesNotMatch(bridge.social.beforePrompt({key:source.key,source}).lines.join(''),/【记忆】/);
  const unsupported=await fetch(url,{method:'POST',headers,body:JSON.stringify({revision:1,settings:{'weather.credential':'should-not-be-stored'}})});assert.equal(unsupported.status,400);
  const stale=await fetch(url,{method:'POST',headers,body:JSON.stringify({revision:0,settings:{memoryEnabled:true}})});assert.equal(stale.status,400);
  assert.equal(bridge.consoleProviders.companion.get().settings.memoryEnabled,false);
  const html=await(await fetch('http://127.0.0.1:'+port+'/?token=isolated-test-token')).text();assert.match(html,/#\/memory\/companion/);
 }finally{await http.close();await bridge.stop();fs.rmSync(dir,{recursive:true,force:true});}
});
