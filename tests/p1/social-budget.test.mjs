import { test, eq, runAll } from '../harness.mjs';
import { createBehaviorState } from '../../src/pipeline/behavior.js';
function make() {
 let time=new Date(2026,9,21,12,0,0).getTime();
 const b=createBehaviorState({now:()=>time,random:()=>0});
 b.update({participation:1,cooldownSec:0,maxPerHour:10,engagementWindowSec:60,followCooldownSec:1,maxFollowReplies:2});
 return {b,advance:ms=>time+=ms,now:()=>time};
}
test('SOCIAL-01 active markEngaged cannot reset count or extend original window',()=>{
 const h=make();h.b.markEngaged('g');const until=h.b.engagementOf('g').until;
 for(let i=0;i<2;i++){h.advance(2000);eq(h.b.shouldFollowUp('g'),true);h.b.markFollowUp('g');h.b.markEngaged('g');eq(h.b.engagementOf('g').until,until);}
 h.advance(2000);eq(h.b.shouldFollowUp('g'),false);eq(h.b.engagementOf('g').count,2);
});
test('SOCIAL-02 successful follow-up consumes shared hourly allowance',()=>{
 const h=make();h.b.update({maxPerHour:2});h.b.markSpoke('g');h.b.markEngaged('g');h.advance(2000);eq(h.b.shouldFollowUp('g'),true);h.b.markFollowUp('g');h.advance(2000);eq(h.b.shouldFollowUp('g'),false);eq(h.b.shouldJoinChat('g').reason,'hourly-cap');
});
test('SOCIAL-03 follow-up respects participation and quiet hours',()=>{
 const h=make();h.b.markEngaged('g');h.advance(2000);h.b.update({participation:0});eq(h.b.shouldFollowUp('g'),false);h.b.update({participation:1,quietHours:[{start:'11:00',end:'13:00'}]});eq(h.b.shouldFollowUp('g'),false);h.b.update({quietHours:[]});eq(h.b.shouldFollowUp('g'),true);
});
test('SOCIAL-04 last follow-up does not carry engagement past its original deadline',()=>{
 const h=make();h.b.markEngaged('g');h.advance(59000);h.b.markFollowUp('g');h.advance(1000);eq(h.b.engagementOf('g'),null);eq(h.b.shouldFollowUp('g'),false);
});
await runAll();
