// T3-JOURNAL-ENCODER-IMPLEMENT-06 — formal delivery-journal tests for the journal frame encoding
// change (Task 1 only). DJ-01..DJ-06 migrate the six accepted T3-JOURNAL-CACHE-CONTRACT-05
// baseline cases with their original assertions preserved verbatim; source
// .humanness-dev/evidence/journal-cache-contract-05/contract.test.mjs (sha256
// 16c1c700f276ce05bac3100bbea8627d39bc44bf3b8571438ba78e3e21efa3a3). Only fixture plumbing
// changed: fixtures now live under a fresh self-owned 0700 root inside this process TMPDIR and
// are preserved; the private fixed run-02 script is never re-run. Cost observations count real
// JSON.stringify work around real checkpoints and restore in finally; no product stats API.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {test,eq,ok,rejects,runAll} from '../harness.mjs';
import {createDeliveryJournal} from '../../src/pipeline/delivery-journal.js';

const KEY='group:20001',USER='30001',BOT='10001';
const fixturesRoot=fs.mkdtempSync(path.join(os.tmpdir(),'journal-encoder-06-'));
function harness(fixtureName,options={}){
  const dir=options.dir??path.join(fixturesRoot,fixtureName);
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const file=path.join(dir,'journal.json');
  const identities=new WeakMap();
  let clock=0,n=0;
  const identity=r=>identities.get(r);
  const journal=createDeliveryJournal({file,identity,botUserId:BOT,now:()=>clock,...options});
  const request=(extra={})=>{
    const actionId=extra.actionId??`action-${++n}`;
    const message={userId:USER,groupId:'20001',messageId:`source-${actionId}`,text:'ww帮助',...(extra.message??{})};
    const r={key:extra.key??KEY,message,token:'fixture-token-not-for-state'};
    identities.set(r,{actionId,key:r.key,userId:message.userId,messageId:message.messageId??null,text:message.text});
    return r;
  };
  const bind=(extra={},dependencies=[])=>{const r=request(extra);journal.bindFresh(r,{dependencies});return r;};
  const operation=(r,command='ww帮助',extra={})=>{
    journal.assertOperation(r,command);
    const scope=journal.scope(r);
    const op={command,execution:'returned',frames:[{kind:'text',text:'结果原文',state:'pending',bytes:12}],preview:'结果预览',lastNotice:null,retained:true,empty:false,unavailableImages:0,...extra};
    scope.operations.set(command.replace(/\s+/g,'').toLowerCase(),op);
    return {scope,op};
  };
  const event=(extra={})=>({key:KEY,userId:USER,messageId:`resume-${++n}`,text:'继续交付',...extra});
  return {journal,request,bind,operation,event,file,dir,reload:()=>harness(fixtureName,{...options,dir}),close:()=>{}};
}
const rawDisk=h=>fs.readFileSync(h.file,'utf8');
const diskActions=h=>JSON.parse(rawDisk(h)).actions;
const actionOf=(h,id)=>diskActions(h).find(x=>x.actionId===id);

// ---------- migrated CACHE-01..06 baselines (original assertions preserved) ----------
test('DJ-01 migrated CACHE-01 checkpoint(A) alone persists B latest record/frames text state and ACK without a stale per-scope cache',()=>{
  const h=harness('case-01');
  const a=h.bind({actionId:'case01-a'});
  const {scope:sa}=h.operation(a,'ww帮助',{frames:[{kind:'text',text:'A-RAW-01',state:'pending',bytes:8}],preview:'A-PREVIEW-01'});
  eq(h.journal.checkpoint(sa),true);
  const b=h.bind({actionId:'case01-b'});
  const {scope:sb,op:ob}=h.operation(b,'ww排行',{frames:[{kind:'text',text:'B-OLD-01',state:'pending',bytes:8}],preview:'B-PREVIEW-OLD'});
  eq(h.journal.checkpoint(sb),true);
  ob.frames=[
    {kind:'text',state:'confirmed',ackMessageId:'ack-b-latest',bytes:0},
    {kind:'text',text:'B-LATEST-RAW',state:'pending',bytes:12},
    {kind:'image',image:{kind:'base64',data:'base64://QUJD'},state:'pending',bytes:13},
  ];
  ob.preview='B-LATEST-PREVIEW';
  eq(h.journal.checkpoint(sa),true);
  eq(diskActions(h).map(x=>x.actionId),['case01-a','case01-b']);
  const oa=actionOf(h,'case01-a').operations[0];
  eq(oa.command,'ww帮助');
  eq(oa.frames[0].text,'A-RAW-01');
  eq(oa.frames[0].bytes,8);
  const bd=actionOf(h,'case01-b').operations[0];
  eq(bd.command,'ww排行');
  eq(bd.execution,'returned');
  eq(bd.preview,'B-LATEST-PREVIEW');
  eq(bd.frames.length,3);
  eq(bd.frames.map(f=>f.state),['confirmed','pending','pending']);
  eq(bd.frames[0].ackMessageId,'ack-b-latest');
  eq(bd.frames[0].bytes,0);
  eq(bd.frames[1].text,'B-LATEST-RAW');
  eq(bd.frames[1].bytes,12);
  eq(bd.frames[2].image,{kind:'base64',data:'base64://QUJD'});
  eq(bd.frames[2].bytes,13);
});
test('DJ-02 migrated CACHE-02 content changes including private payload never mint a new scope.revision authorization epoch',async()=>{
  const h=harness('case-02',{secrets:['fixture-secret']});
  const a=h.bind({actionId:'case02-a'});
  const {scope,op}=h.operation(a,'ww帮助',{frames:[{kind:'text',text:'V1-RAW-02',state:'pending',bytes:9}]});
  eq(h.journal.checkpoint(scope),true);
  eq(scope.revision,1);
  op.frames.push({kind:'text',text:'V2-RAW-02',state:'pending',bytes:9});
  op.preview='V2-PREVIEW-02';
  eq(h.journal.checkpoint(scope),true);
  eq(scope.revision,1);
  eq(h.journal.snapshot(a).revision,1);
  ok(h.journal.assertBound(a)===true,'bound request must stay authorized');
  ok(h.journal.scope(a)===scope,'bound request must reach the same live scope');
  op.frames.push({kind:'text',text:'fixture-secret-payload-02',state:'pending',bytes:25});
  eq(h.journal.checkpoint(scope),true);
  eq(scope.revision,1);
  ok(h.journal.assertBound(a)===true,'private content change must not change authorization');
  ok(h.journal.scope(a)===scope);
  ok(!rawDisk(h).includes('fixture-secret'),'fixture secret must never reach disk');
  const sel=h.journal.select(h.event({replyTo:a.message.messageId}));
  eq(sel.status,'selected');
  eq(h.journal.retire(sel.selection,'cancelled').actions,1);
  eq(scope.revision,2);
  await rejects(()=>h.journal.assertBound(a),'PERMISSION_DENIED');
});
test('DJ-03 migrated CACHE-03 cross-scope command/Map-key inconsistency cannot hide behind another scope checkpoint',async()=>{
  const h=harness('case-03');
  const a=h.bind({actionId:'case03-a'});
  const {scope:sa}=h.operation(a,'ww帮助',{frames:[{kind:'text',text:'A-RAW-03',state:'pending',bytes:8}]});
  eq(h.journal.checkpoint(sa),true);
  const b=h.bind({actionId:'case03-b'});
  const {scope:sb,op:ob}=h.operation(b,'ww排行',{frames:[{kind:'text',text:'B-RAW-03',state:'pending',bytes:8}]});
  eq(h.journal.checkpoint(sb),true);
  const before=fs.readFileSync(h.file);
  ob.command='ww动态改名';
  await rejects(()=>h.journal.checkpoint(sa),'CONFIG_INVALID');
  ok(fs.readFileSync(h.file).equals(before),'disk bytes must stay unchanged after checkpoint(A)');
  await rejects(()=>h.journal.checkpoint(sb),'CONFIG_INVALID');
  ok(fs.readFileSync(h.file).equals(before),'disk bytes must stay unchanged after checkpoint(B)');
  eq(h.journal.isWritable(),true);
  ob.command='ww排行';
  eq(h.journal.checkpoint(sa),true);
  eq(diskActions(h).map(x=>x.actionId),['case03-a','case03-b']);
  eq(actionOf(h,'case03-b').operations[0].command,'ww排行');
  eq(actionOf(h,'case03-b').operations[0].frames[0].text,'B-RAW-03');
});
test('DJ-04 migrated CACHE-04 global retained bytes count secret-filtered payloads; RATE_LIMITED keeps bytes; rollback fix commits latest',async()=>{
  const h=harness('case-04',{maxRetainedBytes:20,secrets:['fixture-secret']});
  const a=h.bind({actionId:'case04-a'});
  const {scope:sa}=h.operation(a,'ww帮助',{frames:[{kind:'text',text:'AAAAAAAAAA',state:'pending',bytes:10}]});
  eq(h.journal.checkpoint(sa),true);
  const b=h.bind({actionId:'case04-b'});
  const {op:ob}=h.operation(b,'ww排行',{frames:[{kind:'text',text:'BBBBBB',state:'pending',bytes:6}]});
  ob.frames=[{kind:'text',text:'fixture-secret-0123456789',state:'pending',bytes:25}];
  const beforeJoin=fs.readFileSync(h.file);
  await rejects(()=>h.journal.checkpoint(sa),'RATE_LIMITED');
  ok(fs.readFileSync(h.file).equals(beforeJoin),'join overflow must not rewrite disk bytes');
  eq(ob.frames[0].text,'fixture-secret-0123456789','live memory must not be silently trimmed');
  eq(h.journal.isWritable(),true);
  ob.frames=[{kind:'text',text:'B-FIXED-A',state:'pending',bytes:9}];
  eq(h.journal.checkpoint(sa),true);
  eq(actionOf(h,'case04-b').operations[0].frames[0].text,'B-FIXED-A');
  ok(!rawDisk(h).includes('fixture-secret'),'fixture secret must never reach disk');
  ob.frames=[{kind:'text',text:'fixture-secret-ZZZZZZZZZZ',state:'pending',bytes:25}];
  const beforeModify=fs.readFileSync(h.file);
  await rejects(()=>h.journal.checkpoint(sa),'RATE_LIMITED');
  ok(fs.readFileSync(h.file).equals(beforeModify),'modify overflow must not rewrite disk bytes');
  ob.frames=[{kind:'text',text:'B-FIXED-B',state:'pending',bytes:9}];
  eq(h.journal.checkpoint(sa),true);
  eq(actionOf(h,'case04-b').operations[0].frames[0].text,'B-FIXED-B','commit must carry the newest fixed content');
  ok(!rawDisk(h).includes('B-FIXED-A'),'no stale cached content may survive');
  ok(!rawDisk(h).includes('fixture-secret'));
});
test('DJ-05 migrated CACHE-05 in-flight facts persist as in-flight and convert to unconfirmed/unknown only on reopen',()=>{
  const h=harness('case-05');
  const a=h.bind({actionId:'case05-a'});
  const {scope}=h.operation(a,'ww帮助',{
    execution:'in-flight',
    frames:[
      {kind:'text',text:'IN-FLIGHT-RAW',state:'in-flight',bytes:13},
      {kind:'image',image:{kind:'base64',data:'base64://SU5G'},state:'in-flight',bytes:13},
      {kind:'text',state:'confirmed',ackMessageId:'ack-live-05',bytes:0},
    ],
  });
  eq(h.journal.checkpoint(scope),true);
  const diskOp=actionOf(h,'case05-a').operations[0];
  eq(diskOp.execution,'in-flight');
  eq(diskOp.frames.map(f=>f.state),['in-flight','in-flight','confirmed']);
  eq(diskOp.frames[0].text,'IN-FLIGHT-RAW');
  eq(diskOp.frames[0].bytes,13);
  eq(diskOp.frames[1].image,{kind:'base64',data:'base64://SU5G'});
  eq(diskOp.frames[1].bytes,13);
  eq(diskOp.frames[2].ackMessageId,'ack-live-05');
  eq(diskOp.frames[2].bytes,0);
  const second=h.reload();
  const e=second.event({replyTo:a.message.messageId});
  const s=second.journal.select(e);
  eq(s.status,'selected');
  const next=second.request({message:{messageId:e.messageId,text:e.text,replyTo:e.replyTo}});
  eq(second.journal.bindResume(next,s.selection),['ww帮助']);
  const reloaded=second.journal.scope(next).operations.get('ww帮助');
  eq(reloaded.execution,'unconfirmed');
  eq(reloaded.frames.map(f=>f.state),['unknown','unknown','confirmed']);
  eq(reloaded.frames[0].text,'IN-FLIGHT-RAW');
  eq(reloaded.frames[1].image,{kind:'base64',data:'base64://SU5G'});
  eq(reloaded.frames[2].ackMessageId,'ack-live-05');
});
test('DJ-06 migrated CACHE-06 filtered image payload is honestly unavailable after reopen while live memory stays untouched',()=>{
  const h=harness('case-06',{secrets:['fixture-image-secret']});
  const a=h.bind({actionId:'case06-a'});
  const imageRef='https://example.invalid/fixture-image-secret.png';
  const {scope,op}=h.operation(a,'ww帮助',{frames:[{kind:'image',image:imageRef,state:'pending',bytes:48}]});
  eq(h.journal.checkpoint(scope),true);
  eq(op.frames[0].image,imageRef,'persistence must not rewrite the live frame payload');
  eq(op.frames[0].state,'pending');
  eq(op.retained,true);
  eq(op.unavailableImages,0);
  const diskOp=actionOf(h,'case06-a').operations[0];
  eq(diskOp.frames.length,1);
  eq(diskOp.frames[0].kind,'image');
  eq(diskOp.frames[0].state,'unavailable');
  eq(diskOp.frames[0].bytes,0);
  ok(!Object.hasOwn(diskOp.frames[0],'image'),'filtered payload must not be persisted');
  eq(diskOp.retained,false);
  eq(diskOp.retentionReason,'private-resource');
  eq(diskOp.unavailableImages,1);
  ok(!rawDisk(h).includes('fixture-image-secret'),'fixture secret must never reach disk');
  const second=h.reload();
  const e=second.event();
  const s=second.journal.select(e);
  eq(s.status,'selected');
  const next=second.request({message:{messageId:e.messageId,text:e.text}});
  eq(second.journal.bindResume(next,s.selection),['ww帮助']);
  const state=second.journal.snapshot(next).operations[0];
  eq(state.retained,false);
  eq(state.unavailableImages,1);
  eq(state.unavailable,1);
  eq(state.total,1);
});

// ---------- Task 1 additions ----------
const FINGERPRINT_ENC_A1='e4d9d3dd835c7d94bb3b7a18a252cd53c9842b64622da30fef062efcfb8f2a9c';
test('DJ-07 durable bytes are byte-exact against the old whole JSON format (literal and hand-built reference)',()=>{
  const h=harness('dj-07');
  const a=h.bind({actionId:'enc-a1'});
  const {scope}=h.operation(a,'ww帮助',{frames:[
    {kind:'text',text:'结果原文',state:'pending',bytes:12},
    {kind:'text',state:'confirmed',ackMessageId:'ack-a1',bytes:0},
    {kind:'image',image:{kind:'base64',data:'base64://QUJD'},state:'pending',bytes:13},
  ]});
  eq(h.journal.checkpoint(scope),true);
  const bytes=fs.readFileSync(h.file);
  const expectedView={version:1,actions:[{actionId:'enc-a1',key:KEY,userId:USER,messageId:'source-enc-a1',fingerprint:FINGERPRINT_ENC_A1,createdAt:0,revision:1,status:'active',dependencies:[{kind:'message',key:KEY,userId:USER,messageId:'source-enc-a1'}],operations:[{command:'ww帮助',execution:'returned',frames:[{kind:'text',state:'pending',bytes:12,text:'结果原文'},{kind:'text',state:'confirmed',bytes:0,ackMessageId:'ack-a1'},{kind:'image',state:'pending',bytes:13,image:{kind:'base64',data:'base64://QUJD'}}],preview:'结果预览',lastNotice:null,retained:true,empty:false,unavailableImages:0}]}]};
  ok(bytes.equals(Buffer.from(JSON.stringify(expectedView))),'durable bytes must equal native whole JSON of the hand-built normalized view');
  const expectedLiteral='{"version":1,"actions":[{"actionId":"enc-a1","key":"group:20001","userId":"30001","messageId":"source-enc-a1","fingerprint":"e4d9d3dd835c7d94bb3b7a18a252cd53c9842b64622da30fef062efcfb8f2a9c","createdAt":0,"revision":1,"status":"active","dependencies":[{"kind":"message","key":"group:20001","userId":"30001","messageId":"source-enc-a1"}],"operations":[{"command":"ww帮助","execution":"returned","frames":[{"kind":"text","state":"pending","bytes":12,"text":"结果原文"},{"kind":"text","state":"confirmed","bytes":0,"ackMessageId":"ack-a1"},{"kind":"image","state":"pending","bytes":13,"image":{"kind":"base64","data":"base64://QUJD"}}],"preview":"结果预览","lastNotice":null,"retained":true,"empty":false,"unavailableImages":0}]}]}';
  eq(bytes.toString('utf8'),expectedLiteral,'durable bytes must match the literal old-format JSON exactly');
});
test('DJ-07b escaping-heavy durable bytes equal native whole JSON of the hand-built normalized view',()=>{
  const h=harness('dj-07b');
  const a=h.bind({actionId:'enc-a2'});
  const raws=[
    {kind:'text',text:'引"号\\反斜杠',state:'pending',bytes:16},
    {kind:'text',text:'换行\n制表\t',state:'pending',bytes:12},
    {kind:'text',text:'中文😀',state:'pending',bytes:10},
    {kind:'text',text:'\uD800孤立',state:'pending',bytes:11},
    {kind:'text',text:'\uFFFD替换',state:'pending',bytes:11},
    {kind:'image',image:'https://example.invalid/a"b.png',state:'pending',bytes:31},
    {kind:'text',state:'confirmed',ackMessageId:'ack"a2',bytes:0},
  ];
  const {scope}=h.operation(a,'ww帮助',{frames:raws});
  eq(h.journal.checkpoint(scope),true);
  const bytes=fs.readFileSync(h.file);
  const expectedView={version:1,actions:[{actionId:'enc-a2',key:KEY,userId:USER,messageId:'source-enc-a2',fingerprint:'__computed__',createdAt:0,revision:1,status:'active',dependencies:[{kind:'message',key:KEY,userId:USER,messageId:'source-enc-a2'}],operations:[{command:'ww帮助',execution:'returned',frames:[
    {kind:'text',state:'pending',bytes:Buffer.byteLength('引"号\\反斜杠'),text:'引"号\\反斜杠'},
    {kind:'text',state:'pending',bytes:Buffer.byteLength('换行\n制表\t'),text:'换行\n制表\t'},
    {kind:'text',state:'pending',bytes:Buffer.byteLength('中文😀'),text:'中文😀'},
    {kind:'text',state:'pending',bytes:Buffer.byteLength('\uD800孤立'),text:'\uD800孤立'},
    {kind:'text',state:'pending',bytes:Buffer.byteLength('\uFFFD替换'),text:'\uFFFD替换'},
    {kind:'image',state:'pending',bytes:Buffer.byteLength('https://example.invalid/a"b.png'),image:'https://example.invalid/a"b.png'},
    {kind:'text',state:'confirmed',bytes:0,ackMessageId:'ack"a2'},
  ],preview:'结果预览',lastNotice:null,retained:true,empty:false,unavailableImages:0}]}]};
  expectedView.actions[0].fingerprint=fingerprintOf(KEY,USER,'source-enc-a2','ww帮助');
  ok(bytes.equals(Buffer.from(JSON.stringify(expectedView))),'escaping-heavy durable bytes must equal the old whole JSON encoding');
  ok(bytes.toString('utf8').includes('\\ud800'),'lone surrogate must stay escaped exactly as native JSON');
  ok(bytes.toString('utf8').includes('\uFFFD'),'replacement character must not be treated as a lone surrogate');
});
test('DJ-08 real ACK then writer failure keeps the confirmed memory fact and stops new persistence authority',async()=>{
  let fail=false;
  const h=harness('dj-08',{fsImpl:{...fs,renameSync(...args){if(fail)throw Error('fixture disk failure');return fs.renameSync(...args);}}});
  const r=h.bind(),{scope,op}=h.operation(r,'ww帮助',{frames:[{kind:'text',text:'原数据',state:'in-flight',bytes:9}]});
  h.journal.checkpoint(scope);
  op.frames[0]={kind:'text',state:'confirmed',ackMessageId:'late-real',bytes:0};
  fail=true;
  await rejects(()=>h.journal.checkpoint(scope),'CONFIG_INVALID');
  eq(h.journal.snapshot(r).operations[0].confirmed,1);
  eq(h.journal.isWritable(),false);
  await rejects(()=>h.journal.assertOperation(r,'ww排行'),'CONFIG_INVALID');
  fail=false;
  const second=h.reload(),e=second.event(),s=second.journal.select(e),next=second.request({message:{messageId:e.messageId,text:e.text}});
  second.journal.bindResume(next,s.selection);
  eq(second.journal.snapshot(next).operations[0].unknown,1);
});
test('DJ-09 repeated checkpoints reuse normalized frame encoding while keeping newest durable bytes',()=>{
  const h=harness('dj-09');
  const r=h.bind(),{scope,op}=h.operation(r,'ww帮助',{frames:[{kind:'text',text:'缓存帧一',state:'pending',bytes:21},{kind:'text',text:'缓存帧二',state:'pending',bytes:21}]});
  const real=JSON.stringify;let calls=0;const counts=[],bytes=[];
  JSON.stringify=(...args)=>{calls++;return real(...args);};
  try{
    h.journal.checkpoint(scope);counts.push(calls);calls=0;bytes.push(fs.readFileSync(h.file));
    h.journal.checkpoint(scope);counts.push(calls);calls=0;bytes.push(fs.readFileSync(h.file));
    op.frames=[{kind:'text',text:'换成新值',state:'pending',bytes:15},op.frames[1]];
    h.journal.checkpoint(scope);counts.push(calls);calls=0;bytes.push(fs.readFileSync(h.file));
    h.journal.checkpoint(scope);counts.push(calls);calls=0;bytes.push(fs.readFileSync(h.file));
  }finally{JSON.stringify=real;}
  ok(bytes[1].equals(bytes[0]),'unchanged round must keep identical durable bytes');
  ok(bytes[3].equals(bytes[2]),'changed round must stay byte stable afterwards');
  ok(bytes[2].toString('utf8').includes('换成新值'),'commit must carry the newest frame text');
  ok(!bytes[2].toString('utf8').includes('缓存帧一'),'no stale cached frame may survive');
  ok(counts[1]<counts[0],`unchanged frames must skip real JSON work (${counts[1]} !< ${counts[0]})`);
  ok(counts[2]>counts[1],`changed frame must do real encoding work again (${counts[2]} !> ${counts[1]})`);
  ok(counts[3]<counts[2],`changed frame must be reused again afterwards (${counts[3]} !< ${counts[2]})`);
});
test('DJ-10 aliased frames and held old references always serialize the newest values across scopes',()=>{
  const h=harness('dj-10');
  const a=h.bind({actionId:'alias-a'}),b=h.bind({actionId:'alias-b'});
  const shared={kind:'text',text:'共享初值',state:'pending',bytes:21};
  const {scope:sa}=h.operation(a,'ww帮助',{frames:[shared]});
  const {scope:sb,op:ob}=h.operation(b,'ww排行',{frames:[shared]});
  eq(h.journal.checkpoint(sa),true);
  eq(diskFrames(h),[['共享初值'],['共享初值']]);
  shared.text='共享新值';
  const held=ob.frames;
  ob.frames=[{kind:'text',text:'替换后',state:'pending',bytes:12}];
  eq(h.journal.checkpoint(sa),true);
  eq(diskFrames(h),[['共享新值'],['替换后']]);
  held[0].text='旧引用再改';
  eq(h.journal.checkpoint(sb),true);
  eq(diskFrames(h),[['旧引用再改'],['替换后']]);
});
const diskFrames=h=>JSON.parse(rawDisk(h)).actions.map(x=>x.operations[0].frames.map(f=>f.text??null));
test('DJ-11 oversized frames and above-1MiB retained state commit newest bytes through the bypass paths',()=>{
  const h=harness('dj-11');
  const r=h.bind(),{scope,op}=h.operation(r,'ww帮助',{frames:[{kind:'text',text:'甲'.repeat(300*1024),state:'pending',bytes:921600}]});
  eq(h.journal.checkpoint(scope),true);
  ok(rawDisk(h).includes('甲'.repeat(100)),'oversized frame must still be committed');
  op.frames=[{kind:'text',text:'乙'.repeat(1200*1024),state:'pending',bytes:3686400}];
  eq(h.journal.checkpoint(scope),true);
  const text=rawDisk(h);
  ok(text.includes('乙'.repeat(100)),'above-1MiB retained state must commit through the whole native path');
  ok(!text.includes('甲'),'no stale oversized frame may survive');
});
test('DJ-12 effect and revocation subtrees stay byte stable while query frames still reuse',()=>{
  const h=harness('dj-12');
  const a=h.bind({actionId:'fx-a'});
  const {scope,op}=h.operation(a,'ww帮助',{frames:[{kind:'text',text:'帧内容',state:'pending',bytes:12}]});
  const lease=h.journal.reserveEffect(a,{kind:'send',input:{planHash:'p1'}});
  h.journal.startEffect(lease);
  h.journal.settleEffect(lease,{state:'returned',result:{ok:true,sent:['effect-ack-1'],imagesSent:0,rejectedImages:0}});
  h.journal.invalidateSource({key:KEY,userId:USER,messageId:'never-existed',remember:true});
  const real=JSON.stringify;let calls=0;const counts=[],bytes=[];
  JSON.stringify=(...args)=>{calls++;return real(...args);};
  try{
    // The effect and revocation commits above already warmed the frame cache; change one frame so
    // this round must do real encoding work again and the repeat must reuse around opaque subtrees.
    op.frames=[{kind:'text',text:'帧内容二',state:'pending',bytes:15}];
    h.journal.checkpoint(scope);counts.push(calls);calls=0;bytes.push(fs.readFileSync(h.file));
    h.journal.checkpoint(scope);counts.push(calls);calls=0;bytes.push(fs.readFileSync(h.file));
  }finally{JSON.stringify=real;}
  ok(bytes[1].equals(bytes[0]),'effect and revocation subtrees must stay byte stable');
  const disk=JSON.parse(bytes[1].toString('utf8'));
  const result=disk.actions[0].effects[0].result;
  eq(result.ok,true);eq(result.sent,['effect-ack-1']);eq(result.imagesSent,0);eq(result.rejectedImages,0);
  eq(disk.revocations.length,1);
  ok(counts[1]<counts[0],`query frames must still be reused around opaque subtrees (${counts[1]} !< ${counts[0]})`);
});
function fingerprintOf(key,userId,messageId,text){
  return createHash('sha256').update(JSON.stringify([key,userId,messageId,text])).digest('hex');
}
await runAll();
