import {test,eq,ok,rejects,runAll} from '../harness.mjs';
import {createIntentResolver} from '../../src/pipeline/intent.js';
import {createSocialTopics} from '../../src/pipeline/social-topics.js';
const key='group:20001';
function setup({mentioned=true,continuations}={}){
 const message={userId:'30001',messageId:'current',text:'你觉得这张图对应了什么',mentioned};
 const socialTopics=createSocialTopics({botUserId:'10001'});socialTopics.observe({key,...message},{eligible:true});
 const calls=[],logs=[];
 const resolver=createIntentResolver({socialTopics,continuations,isExplicitCommand:()=>false,
  judge:async input=>{calls.push(input);return '{"kind":"query","contextIds":["old-image"]}';},
  log:{audit:(event,data)=>logs.push({event,data})}});
 return {resolver,message,calls,logs};
}
test('ABSENTCONT-01 recovered direct request with unsupported source selection clarifies instead of retrying forever',async()=>{
 const h=setup();const result=await h.resolver.resolve({key,message:h.message});
 eq(result.kind,'clarify');ok(!result.continuation);ok(!result.answerFields);ok(result.socialDecision);
 const request={key,message:h.message};h.resolver.bind(request,result);
 await rejects(()=>h.resolver.assertAllowed(request,{route:'/agent/backend-query'}),'CONFIG_INVALID');
 h.resolver.assertAllowed(request,{route:'/agent/send'});
 ok(!h.calls[0].prompt.includes('只有确定本条接续下面同成员原话时才可另带contextIds数组'));
 ok(h.calls[0].prompt.includes('禁止输出contextIds'));
 ok(h.logs.some(l=>l.event==='intent.context-rejected'));
});
test('ABSENTCONT-02 unsupported historical context never grants a non-addressed message a reply',async()=>{
 const h=setup({mentioned:false});const result=await h.resolver.resolve({key,message:h.message});
 eq(result.kind,'unknown');ok(!result.continuation);ok(!result.socialDecision);
 const request={key,message:h.message};h.resolver.bind(request,result);
 await rejects(()=>h.resolver.assertAllowed(request,{route:'/agent/send'}),'PERMISSION_DENIED');
});
test('ABSENTCONT-03 an enabled continuation owner still rejects forged selections',async()=>{
 const h=setup({continuations:{candidates:()=>[{messageId:'real'}],select:()=>null,release(){}}});
 eq((await h.resolver.resolve({key,message:h.message})).kind,'unavailable');
});
await runAll();
