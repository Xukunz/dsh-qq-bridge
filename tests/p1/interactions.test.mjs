import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import { createInteractionState } from '../../src/pipeline/interactions.js';
const event=(text,userId='30001',key='group:20001',extra={})=>({key,userId,text,mentionedSelf:true,...extra});
const tmp=()=>path.join(fs.mkdtempSync(path.join(os.tmpdir(),'interaction-')),'boundaries.json');
test('INTERACT-01 this-message silence does not create a member restriction or consume ordinary quoted speech',()=>{
 const s=createInteractionState();eq(s.observe(event('这条不用回')).silent,true);eq(s.isRestricted('group:20001','30001'),false);eq(s.observe(event('他说“这条不用回”，后来又问了')).silent,false);eq(s.observe(event('不用回这条')).silent,true);
});
test('INTERACT-02 same nickname cannot merge opt-out, and restrictions stay in their original conversation',()=>{
 const s=createInteractionState();eq(s.observe(event('以后别主动回我')).silent,true);eq(s.isRestricted('group:20001','30001'),true);eq(s.isRestricted('group:20001','30002'),false);eq(s.isRestricted('group:20002','30001'),false);s.observe(event('现在可以继续主动回我了','30002'));eq(s.isRestricted('group:20001','30001'),true);
});
test('INTERACT-03 one-message invitation leaves persistent restriction intact; explicit restore removes only own restriction',()=>{
 const s=createInteractionState();s.observe(event('以后别主动回我'));eq(s.isInvitation('这条你可以回'),true);s.observe(event('这条你可以回'));eq(s.isRestricted('group:20001','30001'),true);s.observe(event('现在可以继续主动回我了'));eq(s.isRestricted('group:20001','30001'),false);
});
test('INTERACT-04 persistent state is private, token-free and survives restart',()=>{
 const file=tmp(),s=createInteractionState({file});const result=s.observe({...event('以后别主动回我'),token:'must-not-store'});eq(result.persisted,true);eq(fs.statSync(file).mode&0o777,0o600);ok(!fs.readFileSync(file,'utf8').includes('must-not-store'));ok(!fs.readFileSync(file,'utf8').includes('以后别主动回我'));eq(createInteractionState({file}).isRestricted('group:20001','30001'),true);
});
test('INTERACT-05 corrupted existing state fails closed instead of forgetting restrictions',async()=>{
 const file=tmp();fs.writeFileSync(file,'{bad');await rejects(()=>createInteractionState({file}),'CONFIG_INVALID');
});
test('INTERACT-06 persistence failure retains in-memory boundary and reports no restart guarantee',()=>{
 const file=tmp(),s=createInteractionState({file,fsImpl:{...fs,renameSync(){throw new Error('fixture readonly');}}});eq(s.observe(event('以后别主动回我')).persisted,false);eq(s.isRestricted('group:20001','30001'),true);eq(s.isWritable(),false);
});
test('INTERACT-07 newly restricted actor stops old proactive work but not direct or query work',async()=>{
 const s=createInteractionState();const make=()=>({key:'group:20001',message:{userId:'30001',text:'聊聊',mentioned:false}});const proactive=make(),query=make(),direct=make();s.bind(proactive,{kind:'proactive'});s.bind(query,{kind:'query'});s.bind(direct,{kind:'direct'});s.observe(event('以后别主动回我'));await rejects(()=>s.assertAllowed(proactive),'PERMISSION_DENIED');s.assertAllowed(query);s.assertAllowed(direct);
});
test('INTERACT-08 @other instruction and global mute words cannot create member or global privileges',()=>{
 const s=createInteractionState();eq(s.observe(event('以后别主动回我','30001','group:20001',{mentionedSelf:false,mentionedOthers:true})).silent,false);eq(s.isRestricted('group:20001','30001'),false);eq(s.observe(event('现在全群静默')).silent,false);
});
test('INTERACT-09 same-message hush clause overrides a query, quoted hush does not, and mixed member preference need not cancel direct query',()=>{
 const s=createInteractionState();eq(s.observe(event('ww今汐面板，这条不用回')).silent,true);eq(s.observe(event('他说“这条不用回”，帮我看看')).silent,false);eq(s.observe(event('他说，这条不用回')).silent,false);const mixed=event('以后别主动回我，先查今汐面板');eq(s.observe(mixed).silent,false);eq(s.isRestricted(mixed.key,mixed.userId),true);const query={key:mixed.key,message:{...mixed,mentioned:true}};s.bind(query,{kind:'query'});s.assertAllowed(query);
});
test('INTERACT-10 malformed or whitespace-altered identities cannot create persistent restrictions',()=>{
 const s=createInteractionState();for(const e of [event('以后别主动回我',' 30001'),event('以后别主动回我','30001 '),event('以后别主动回我','30001','invalid')])eq(s.observe(e).silent,false);
});
await runAll();
