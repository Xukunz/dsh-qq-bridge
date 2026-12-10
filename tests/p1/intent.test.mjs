import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import { parseIntent, createIntentResolver } from '../../src/pipeline/intent.js';
import { createContextStore } from '../../src/router/context.js';
const input=(text='我这号怎么培养',extra={})=>({key:'group:20001',token:'must-not-enter-classifier',message:{userId:'30001',groupId:'20001',text,mentioned:false,...extra}});
function harness({kind='query',judge,initialMode='normal'}={}){let mode=initialMode;const calls=[],logs=[],context=createContextStore();const resolver=createIntentResolver({context,isExplicitCommand:text=>text==='ww今汐面板',mode:()=>mode,isInvitation:text=>text==='这条你可以回',judge:async value=>{calls.push(value);return judge?judge(value):JSON.stringify({kind});},log:{audit:(event,data)=>logs.push({event,data})}});return {resolver,calls,logs,context,setMode:value=>mode=value};}
test('INTENT-01 only the five exact kind JSON values are accepted, never identities or commands',async()=>{
 for(const kind of ['query','clarify','chat','external','unknown'])eq(parseIntent(JSON.stringify({kind})),{kind});
 for(const raw of ['<SILENCE>','```json\n{"kind":"query"}\n```','null','[]','{"kind":"direct"}','{"kind":"query","userId":"30002"}','{"kind":"query","command":"ww绑定"}',' '.repeat(2048)])await rejects(()=>parseIntent(raw),'DSH_PROTOCOL_MISMATCH');
});
test('INTENT-02 pure commands and normal direct invitations bypass judge; queries-only natural requests do not',async()=>{
 const h=harness();eq((await h.resolver.resolve(input('ww今汐面板'))).kind,'query');eq((await h.resolver.resolve(input('帮个忙',{mentioned:true}))).kind,'direct');eq((await h.resolver.resolve(input('这条你可以回'))).kind,'direct');eq(h.calls.length,0);h.setMode('queries-only');eq((await h.resolver.resolve(input('帮个忙',{mentioned:true}))).kind,'query');eq(h.calls.length,1);h.setMode('mute');eq((await h.resolver.resolve(input())).kind,'muted');eq(h.calls.length,1);
});
test('INTENT-03 classifier receives trusted authors and target context, but no current turn token',async()=>{
 const h=harness();h.context.push({key:'group:20001',userId:'30002',messageId:'old',nickname:'同名',text:'别的成员的内容'});const out=await h.resolver.resolve(input('我这号怎么培养',{replyTo:'old',nickname:'同名',atList:[]}));eq(out.kind,'query');const p=h.calls[0].prompt;ok(p.includes('"id":"30002"'));ok(p.includes('"authorId":"30001"'));ok(p.includes('我这号怎么培养'));ok(!p.includes('must-not-enter-classifier'));ok(!p.includes('【会话】key='));
});
test('INTENT-04 judge errors and malformed classifications remain unavailable, never synthetic chat or query',async()=>{
 for(const judge of [()=>{throw Object.assign(new Error('raw-secret'),{code:'DSH_UNREACHABLE'});},()=>'{"kind":"query","userId":"30002"}']){const h=harness({judge});eq((await h.resolver.resolve(input())).kind,'unavailable');ok(!JSON.stringify(h.logs).includes('raw-secret'));}
});
test('INTENT-05 known chat cannot execute backend query, while classified query retains original tool policy responsibility',async()=>{
 const h=harness();const chat={key:'group:20001',message:{userId:'30001'}},query={key:'group:20001',message:{userId:'30002'}};h.resolver.bind(chat,{kind:'chat'});h.resolver.bind(query,{kind:'query'});await rejects(()=>h.resolver.assertAllowed(chat,{route:'/agent/backend-query'}),'PERMISSION_DENIED');h.resolver.assertAllowed(query,{route:'/agent/backend-query'});h.resolver.assertAllowed(chat,{route:'/agent/send'});h.setMode('queries-only');await rejects(()=>h.resolver.assertAllowed(chat),'PERMISSION_DENIED');h.resolver.assertAllowed(query);h.setMode('mute');await rejects(()=>h.resolver.assertAllowed(query),'PERMISSION_DENIED');
});
test('INTENT-06 unresolved or external classifications never gain action eligibility',async()=>{
 const h=harness();for(const kind of ['external','unknown','unavailable','muted']){const request={key:'group:20001',message:{userId:'30001'}};h.resolver.bind(request,{kind});await rejects(()=>h.resolver.assertAllowed(request,{route:'/agent/send'}),'PERMISSION_DENIED');}
});
test('INTENT-07 clarification may read the catalog and send a question, but cannot execute a guessed backend query',async()=>{
 const h=harness();const request={key:'group:20001',message:{userId:'30001'}};h.resolver.bind(request,{kind:'clarify'});h.resolver.assertAllowed(request,{route:'/agent/catalog'});h.resolver.assertAllowed(request,{route:'/agent/send'});await rejects(()=>h.resolver.assertAllowed(request,{route:'/agent/backend-query'}),'CONFIG_INVALID');
});
await runAll();
