import { test, eq, rejects, runAll } from '../harness.mjs';
import { summarizeDecisions } from '../../src/evaluation/metrics.js';
const row = (requestId, over={}) => ({requestId,expectation:'reply',outcome:'answered',deliveryConfirmed:true,semanticConfirmed:true,...over});
test('METRIC-01 empty denominators are unknown, never perfect', () => {
  const s=summarizeDecisions([]); eq(s.reply,{total:0,correct:0,rate:null}); eq(s.silence,{total:0,correct:0,rate:null});
});
test('METRIC-02 confirmed delivery, silence and failure use distinct evidence', () => {
  const s=summarizeDecisions([row('a'),row('b',{outcome:'unknown',deliveryConfirmed:false}),row('c',{expectation:'silence',outcome:'silent',deliveryConfirmed:false}),row('d',{expectation:'silence',outcome:'send-failed',deliveryConfirmed:false})]);
  eq(s.reply,{total:2,correct:1,rate:0.5}); eq(s.silence,{total:2,correct:1,rate:0.5}); eq(s.outcomes.unknown,1); eq(s.total,4);
});
test('METRIC-03 delivered error explanation is a response, not successful query', () => {
  const s=summarizeDecisions([row('a',{query:true,outcome:'backend-failed'}),row('b',{query:true,outcome:'clarified'}),row('c',{query:true})]);
  eq(s.responses,{total:3,delivered:3,rate:1}); eq(s.reply.correct,2); eq(s.queries,{total:3,answered:1,clarified:1});
});
test('METRIC-04 exceptions, optional and disputed remain visible, not reply denominators', () => {
  const s=summarizeDecisions([row('a',{excludedReason:'cancelled',outcome:'silent',deliveryConfirmed:false}),row('b',{expectation:'optional',outcome:'silent',deliveryConfirmed:false}),row('c',{expectation:'disputed'})]);
  eq(s.total,3); eq(s.reply.total,0); eq(s.excluded,{cancelled:1}); eq(s.optional,1); eq(s.disputed,1);
});
test('METRIC-05 wrong actor cannot become query success', () => {
  const s=summarizeDecisions([row('a',{query:true,expectedActor:'A',actualActor:'B'})]); eq(s.wrongActorCount,1); eq(s.queries.answered,0); eq(s.reply.correct,0);
});
test('METRIC-06 duplicate requests and unconfirmed answered records fail closed', async () => {
  await rejects(()=>summarizeDecisions([row('a'),row('a')]),'INVALID_OBSERVATION');
  await rejects(()=>summarizeDecisions([row('b',{deliveryConfirmed:false})]),'INVALID_OBSERVATION');
  await rejects(()=>summarizeDecisions([row('c',{excludedReason:'did-not-like-result'})]),'INVALID_OBSERVATION');
  await rejects(()=>summarizeDecisions([row('d',{outcome:'silent'})]),'INVALID_OBSERVATION');
});
test('METRIC-07 missing expected actor evidence is not proven success', () => {
  const s=summarizeDecisions([row('a',{query:true,expectedActor:'A'})]); eq(s.queries.answered,0); eq(s.reply.correct,0); eq(s.unverifiedActorCount,1);
});
test('METRIC-08 transport evidence alone cannot pass M02 semantic response or query success',async()=>{
 const s=summarizeDecisions([row('a',{semanticConfirmed:undefined,query:true}),row('b',{semanticConfirmed:false,outcome:'clarified'}),row('c',{outcome:'partial'})]);
 eq(s.responses,{total:3,delivered:3,rate:1});eq(s.reply,{total:3,correct:0,rate:0});eq(s.unverifiedReplyCount,1);eq(s.queries.answered,0);
 await rejects(()=>summarizeDecisions([row('d',{semanticConfirmed:'yes'})]),'INVALID_OBSERVATION');
});
await runAll();
