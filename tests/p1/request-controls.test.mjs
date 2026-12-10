import { test, eq, ok, runAll } from '../harness.mjs';
import { buildCatalog, loadSeed } from '../../src/router/catalog.js';
const {createRequestControls}=await import('../../src/pipeline/request-controls.js').catch(()=>({}));
const catalog=buildCatalog({seed:loadSeed()});
const event=(text='ww今汐面板',userId='30001',extra={})=>({kind:'group',key:'group:20001',groupId:'20001',userId,messageId:'m1',text,...extra});
const setup=opts=>createRequestControls({catalog,...opts});
test('CONTROL-01 cancellation targets the original member only; unrelated chatter and new query do not cancel',()=>{
 const c=setup(),a=c.accept(event()).work,b=c.accept(event('ww长离面板','30002',{messageId:'m2'})).work;eq(c.observe(event('别查了','30003',{messageId:'c1'})).cancelled,0);eq(a.signal.aborted,false);eq(c.observe(event('今天真热','30001')),null);eq(c.observe(event('ww长离面板','30001')),null);eq(c.observe(event('取消刚才的查询','30001')).cancelled,1);eq(a.signal.aborted,true);eq(b.signal.aborted,false);
});
test('CONTROL-02 ambiguous own work requires source reference; explicit all never cancels another member',()=>{
 const c=setup(),a=c.accept(event()).work,b=c.accept(event('ww长离面板','30001',{messageId:'m2'})).work,d=c.accept(event('ww帮助','30002',{messageId:'m3'})).work;eq(c.observe(event('不用查了')).ambiguous,true);eq(a.signal.aborted,false);eq(c.observe(event('不用查了','30001',{replyTo:'m1'})).cancelled,1);eq(b.signal.aborted,false);eq(c.observe(event('取消我的所有查询')).cancelled,1);eq(d.signal.aborted,false);
});
test('CONTROL-04 foreign quotes, at-others, slash bypass and cross-group controls cannot cancel original',()=>{
 const c=setup(),a=c.accept(event()).work;eq(c.observe(event('不用查了','30002',{replyTo:'m1'})).cancelled,0);eq(c.observe(event('不用查了','30001',{mentionedOthers:true,mentionedSelf:false})),null);eq(c.observe(event('/取消查询')),null);eq(c.observe(event('不用查了','30001',{key:'group:20002',groupId:'20002'})).cancelled,0);eq(a.signal.aborted,false);
});
test('CONTROL-05 recall uses original author, never operator, and can precede original message',()=>{
 const c=setup(),a=c.accept(event()).work;eq(c.recall({kind:'notice',noticeType:'group_recall',groupId:'20001',userId:'30002',operatorId:'30001',messageId:'m1'}).cancelled,0);eq(a.signal.aborted,false);eq(c.recall({kind:'notice',noticeType:'group_recall',groupId:'20001',userId:'30001',operatorId:'30002',messageId:'m1'}).cancelled,1);const d=setup();d.recall({kind:'notice',noticeType:'group_recall',groupId:'20001',userId:'30001',messageId:'late'});eq(d.accept(event('ww今汐面板','30001',{messageId:'late'})).reason,'recalled-before-arrival');eq(d.recall({kind:'notice',noticeType:'group_recall',groupId:'20001',messageId:'unknown'}).reason,'invalid-recall');
});
test('CONTROL-06 capacity, duplicate, immutable source and finish cleanup are bounded',()=>{
 const c=setup({perKeyMax:1,totalMax:2}),source=event(),a=c.accept(source).work;source.text='forged';eq(a.text,'ww今汐面板');eq(c.accept(event()).reason,'pending-duplicate');eq(c.accept(event('ww帮助','30002',{messageId:'m2'})).reason,'request-queue-overflow');c.finish(a);ok(c.accept(event('ww帮助','30002',{messageId:'m2'})).accepted);eq(c.observe(event('不用查了')).cancelled,0);c.close();eq(c.accept(event()).accepted,false);
});
test('CONTROL-07 a missing replacement target is clarification, not inheritance of the old role',()=>{
 const c=setup();c.accept(event());const changed=c.observe(event('换个角色'));eq(changed.kind,'correct');eq(changed.cancelled,1);eq(changed.needsClarification,true);
});
await runAll();
