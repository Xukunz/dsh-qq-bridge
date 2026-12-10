import {test,eq,rejects,runAll} from '../harness.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createSocialTopics} from '../../src/pipeline/social-topics.js';
const key='group:20001',userId='30001';
const request=(extra={})=>({id:'request',key,message:{userId,groupId:'20001',messageId:'social-source',text:'今天聊聊游戏',replyTo:null,...extra}});
function origin(kind='chat'){const topics=createSocialTopics({botUserId:'10001'}),r=request();topics.observe({key,...r.message},{eligible:true});const capture=topics.capture({key,message:r.message});topics.bind(r,topics.select(capture.capture,{kind}),{kind});return {topics,r,view:()=>topics.offlineView(r)};}
test('OFFSOC-01 original chat decision restores with private guard and records original ACK owner',()=>{const a=origin(),b=createSocialTopics({botUserId:'10001'}),r=request();b.bindOffline(r,{view:a.view(),assertActive:()=>true});b.assertAllowed(r);b.delivered(r,{messageId:'actual-ack'});const t=b.snapshot(key,{userId}).topics[0];eq(t.sources.find(s=>s.kind==='human').messageId,'social-source');});
test('OFFSOC-02 even query bypass must recheck original private source guard',async()=>{const a=origin('query'),b=createSocialTopics({botUserId:'10001'}),r=request();let live=true;b.bindOffline(r,{view:a.view(),assertActive:()=>live});live=false;await rejects(()=>b.assertAllowed(r),e=>e.socialTopicBoundary===true);});
test('OFFSOC-03 changed member, text and runtime fields cannot restore',async()=>{const a=origin();for(const change of [{userId:'30002'},{text:'different conversation'}])await rejects(()=>createSocialTopics({botUserId:'10001'}).bindOffline(request(change),{view:a.view(),assertActive:()=>true}),'CONFIG_INVALID');await rejects(()=>createSocialTopics({botUserId:'10001'}).bindOffline(request(),{view:{...a.view(),token:'secret'},assertActive:()=>true}),'CONFIG_INVALID');});
test('OFFSOC-04 missing or asynchronous guard cannot bind',async()=>{const a=origin();for(const [assertActive,code] of [[undefined,'CONFIG_INVALID'],[()=>false,'PERMISSION_DENIED'],[()=>Promise.resolve(true),'CONFIG_INVALID']])await rejects(()=>createSocialTopics({botUserId:'10001'}).bindOffline(request(),{view:a.view(),assertActive}),code);});
test('OFFSOC-05 restored topic refuses a persisted revoked inherited ACK',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'offline-social-revocation-')),file=path.join(dir,'social.json');
 try{const a=createSocialTopics({file,botUserId:'10001'}),r=request();a.observe({key,...r.message},{eligible:true});a.bind(r,a.select(a.capture({key,message:r.message}).capture,{kind:'chat'}),{kind:'chat'});a.delivered(r,{messageId:'parent-ack'});
  const child=request({messageId:'child',text:'继续聊聊',replyTo:'parent-ack'});a.observe({key,...child.message},{eligible:true});a.bind(child,a.select(a.capture({key,message:child.message}).capture,{kind:'chat'}),{kind:'chat'});const view=a.offlineView(child);
  a.invalidate({key,userId:'10001',messageId:'parent-ack'});const b=createSocialTopics({file,botUserId:'10001'});b.bindOffline(child,{view,assertActive:()=>true});await rejects(()=>b.assertAllowed(child),e=>e.socialTopicBoundary===true);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('OFFSOC-06 serializing a closed decision does not grant permission to speak',async()=>{const a=origin();a.topics.delivered(a.r,{messageId:'topic-ack'});const close={key,userId,messageId:'topic-close',text:'这个话题不聊了',replyTo:'topic-ack'};a.topics.observe(close,{eligible:true,control:true});a.topics.control(close);await rejects(()=>a.topics.assertAllowed(a.r),e=>e.socialTopicBoundary===true);eq(a.topics.offlineView(a.r).kind,'chat');eq(a.topics.deliverySources(a.r).map(s=>s.messageId),['social-source']);await rejects(()=>a.topics.assertAllowed(a.r),e=>e.socialTopicBoundary===true);});
await runAll();
