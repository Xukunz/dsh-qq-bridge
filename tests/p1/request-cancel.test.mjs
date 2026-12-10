import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import { createRequestRegistry } from '../../src/pipeline/requests.js';
const input=()=>({key:'group:20001',message:{userId:'30001',groupId:'20001',messageId:'m1',text:'ww今汐面板'}});
test('RCANCEL-01 linked work abort immediately revokes token and marks cancellation without losing ACK counts',async()=>{
 const r=createRequestRegistry(),work=new AbortController(),a=r.begin({...input(),signal:work.signal,actionId:'fixture-action'});eq(r.actionId(a),'fixture-action');eq(r.signal(a).aborted,false);work.abort({reason:'corrected'});eq(r.resolve(a.key,a.token),null);eq(r.signal(a).aborted,true);await rejects(()=>r.assertActive(a),e=>e.code==='AGENT_TOKEN_INVALID'&&e.requestBoundary&&e.stopAction==='request-cancelled');r.markDelivered(a);eq(r.delivered(a),1);const b=r.begin(input());r.cancel(a,'recalled');eq(r.resolve(b.key,b.token),b);
});
test('RCANCEL-02 already cancelled input never opens a token; normal end detaches external listener',async()=>{
 const r=createRequestRegistry(),work=new AbortController();work.abort();await rejects(()=>r.begin({...input(),signal:work.signal}),'AGENT_TOKEN_INVALID');const other=new AbortController(),a=r.begin({...input(),signal:other.signal});r.end(a);const b=r.begin(input());other.abort();eq(r.resolve(b.key,b.token),b);ok(r.signal(a).aborted);
});
await runAll();
