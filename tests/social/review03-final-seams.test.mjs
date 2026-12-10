import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {createSocialRuntime} from '../../src/social/runtime.js';
import {createOrchestrator} from '../../src/pipeline/orchestrator.js';
const K='group:20001',U='30001';
function rt({dir=fs.mkdtempSync(path.join(os.tmpdir(),'review03-')),analyzer=null}={}){return {dir,r:createSocialRuntime({config:{social:{enabled:true,stateDir:dir,analysis:{enabled:Boolean(analyzer),timeoutMs:2000},initiative:{enabled:false}},dsh:{sessionCwd:dir},allow:{denyUsers:[]}},analyzer})}}
const e=(extra={})=>({key:K,userId:U,messageId:'m-original',text:'记住，我喜欢红茶',time:Date.now(),...extra});
test('MAIN-FINAL-1 acknowledged forget must mask actual serialized query references after reopen',async()=>{
 const {r,dir}=rt();const observation=r.observe(e());await observation.decision;assert.ok(observation.capture.accepted.length);
 r.forget({key:K,userId:U,all:true});const ack=await r.processRetirements({key:K,retire:async()=>({reason:'no-session'})});assert.equal(ack.acked,true);r.flush();
 const {r:next}=rt({dir});
 const retained={recentTurns:[],queryTopic:{inputSources:[{key:K,userId:U,messageId:'m-original',text:'我喜欢红茶'}],question:'关于红茶的问题'},pendingClarify:'你提到红茶，是这个意思吗'};
 const orch=createOrchestrator({social:next,context:{snapshot:()=>retained}});
 const prompt=orch.buildPrompt({key:K,token:'test-token',message:e({messageId:'new-query',text:'再查一下'}),decision:{layer:'L3',hint:'query',candidates:[]},intent:{kind:'query'}});
 assert.ok(!prompt.includes('红茶'),'reopened serialized queryTopic/pendingClarify resurrects forgotten source text');
});
test('MAIN-FINAL-2 actual unrelated or denying member messages must not attest a fabricated shared event',async()=>{
 const analyzer={analyze:async()=>({ok:true,analysis:{facts:[],styleHints:[],event:{title:'一起打深渊',participants:['30001','30002'],attestationMessageIds:['real-a','real-b']}}})};
 const {r}=rt({analyzer});
 r.observe(e({messageId:'real-a',text:'我今天一直在睡觉'}));r.observe(e({userId:'30002',messageId:'real-b',text:'我没有打游戏，也没参加深渊'}));await r.drain();
 const events=r.diagnostics().events;
 assert.ok(!events.some(v=>v.truthKind==='confirmed'),'untrusted event candidate plus arbitrary real message IDs manufactured confirmed experience');
 for(const uid of ['30001','30002'])assert.equal(r.relationshipView(K,uid).familiarity.evidence.sharedEvents,0,'unrelated messages must not count as shared experience evidence');
});

test('MAIN-FINAL-3 affirmative event-specific sources still establish actual shared experience',async()=>{
 const analyzer={analyze:async()=>({ok:true,analysis:{facts:[],styleHints:[],event:{title:'一起打深渊',participants:['30001','30002'],attestationMessageIds:['yes-a','yes-b']}}})};
 const {r}=rt({analyzer});r.observe(e({messageId:'yes-a',text:'我们昨天一起打了深渊'}));r.observe(e({userId:'30002',messageId:'yes-b',text:'对，我们昨天一起打了深渊'}));await r.drain();
 assert.ok(r.diagnostics().events.some(v=>v.truthKind==='confirmed'));
 for(const uid of ['30001','30002'])assert.ok(r.relationshipView(K,uid).familiarity.evidence.sharedEvents>0);
});
test('MAIN-FINAL-4 another member query keeps its own unmasked references and history',async()=>{
 const {r,dir}=rt();await r.observe(e()).decision;r.forget({key:K,userId:U,all:true});await r.processRetirements({key:K,retire:async()=>({reason:'no-session'})});r.flush();const {r:next}=rt({dir});
 const view={recentTurns:[{messageId:'m-original',userId:U,text:'我喜欢红茶'}],lastCommand:'ww今汐面板',subject:{role:'今汐'},queryTopic:{inputSources:[{key:K,userId:'30002',messageId:'b-source',text:'查询今汐面板'}],question:'查询今汐面板'}};
 const filtered=next.maskSnapshot(K,view);assert.equal(filtered.lastCommand,view.lastCommand);assert.equal(filtered.queryTopic.question,view.queryTopic.question);assert.ok(!filtered.recentTurns[0].text.includes('红茶'));
});
