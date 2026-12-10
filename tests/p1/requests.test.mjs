import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import { createRequestRegistry } from '../../src/pipeline/requests.js';
const input=(key='group:20001',userId='30001',over={})=>({key,message:{userId,groupId:key.startsWith('group:')?key.slice(6):undefined,messageId:`m-${userId}`,text:'查面板',images:['fixture:original'],atList:['10001'],...over}});
function registry(){let n=0;return createRequestRegistry({uuid:()=>`request-${++n}`,tokenFactory:()=>`test-opaque-${n}`});}
test('REQUEST-01 snapshot preserves original trusted actor and image arrays',()=>{
  const r=registry();const source=input();const a=r.begin(source);source.message.userId='30002';source.message.images.push('fixture:other');source.message.atList.push('other');
  eq(a.message.userId,'30001');eq(a.message.images,['fixture:original']);eq(a.message.atList,['10001']);ok(Object.isFrozen(a));ok(Object.isFrozen(a.message));ok(Object.isFrozen(a.message.images));eq(r.resolve(a.key,a.token),a);
});
test('REQUEST-02 pending same-group overlap rejected, different groups independent',async()=>{
  const r=registry();const a=r.begin(input());await rejects(()=>r.begin(input('group:20001','30002')),'AGENT_TOKEN_INVALID');const b=r.begin(input('group:20002','30002'));eq(r.current(a.key),a);eq(r.current(b.key),b);
});
test('REQUEST-03 closed token cannot authorize next request in same group',()=>{
  const r=registry();const a=r.begin(input());eq(r.end(a),true);eq(r.resolve(a.key,a.token),null);const b=r.begin(input('group:20001','30002'));ok(a.token!==b.token);eq(r.resolve(a.key,a.token),null);eq(r.resolve(b.key,b.token),b);
});
test('REQUEST-04 closing old request cannot revoke new request',()=>{
  const r=registry();const a=r.begin(input());r.end(a);const b=r.begin(input('group:20001','30002'));eq(r.end(a),false);eq(r.current(b.key),b);
});
test('REQUEST-05 wrong-group token and forged request object rejected',async()=>{
  const r=registry();const a=r.begin(input());eq(r.resolve('group:20002',a.token),null);eq(r.resolve(a.key,'bad-token'),null);await rejects(()=>r.assertActive({...a}),'AGENT_TOKEN_INVALID');
});
test('REQUEST-06 sent counts belong to original request, including late acknowledgement',()=>{
  const r=registry();const a=r.begin(input());r.markDelivered(a,2);r.end(a);const b=r.begin(input('group:20001','30002'));r.markDelivered(a);eq(r.delivered(a),3);eq(r.delivered(b),0);r.markDelivered(b);eq(r.delivered(b),1);
});
test('REQUEST-07 close revokes active tokens and rejects future work',async()=>{
  const r=registry();const a=r.begin(input());r.close();eq(r.current(a.key),null);eq(r.resolve(a.key,a.token),null);await rejects(()=>r.assertActive(a),'AGENT_TOKEN_INVALID');await rejects(()=>r.begin(input()),'AGENT_TOKEN_INVALID');
});
test('REQUEST-08 empty identity and contradictory conversation rejected',async()=>{
  for(const i of [input('group:20001',''),input('group:20001','30001',{groupId:'20002'}),input('invalid','30001'),input('private:30002','30001')])await rejects(()=>registry().begin(i),'AGENT_TOKEN_INVALID');
});
test('REQUEST-09 deterministic factories still cannot resurrect a retired token',()=>{
  const r=createRequestRegistry({uuid:()=> 'same-id',tokenFactory:()=> 'test-same-secret'});const a=r.begin(input());r.end(a);const b=r.begin(input('group:20001','30002'));ok(a.id!==b.id);ok(a.token!==b.token);eq(r.resolve(a.key,a.token),null);
});
test('REQUEST-10 default tokens satisfy existing opaque-token schema',()=>{
  const r=createRequestRegistry();const a=r.begin(input());ok(typeof a.token==='string'&&a.token.length>=8);eq(r.delivered(a),0);
});
await runAll();
