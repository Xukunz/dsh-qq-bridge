import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {test,eq,ok,runAll} from '../harness.mjs';
// Unit tests for src/pipeline/journal-snapshot-encoder.js. Every byte expectation is the real
// native whole-snapshot JSON encoding of the same view; every cache expectation is observed by
// counting real JSON.stringify work around real encodes (observation installed before the
// dynamic import, always restored in finally, assertions run outside the window). No product
// debug/stats API is used and no wall-clock number is used as a benefit claim.
const MODULE='../../src/pipeline/journal-snapshot-encoder.js';
let fresh=0;
const loadEncoder=()=>import(`${MODULE}?fresh=${++fresh}`);
const observe=()=>{const real=JSON.stringify;let calls=0;JSON.stringify=(...args)=>{calls++;return real(...args);};return {take(){const c=calls;calls=0;return c;},restore(){JSON.stringify=real;}};};
const native=view=>Buffer.from(JSON.stringify(view));
const frame=(text,over={})=>({kind:'text',state:'pending',bytes:6,text,...over});
const op=(frames,over={})=>({command:'ww帮助',execution:'returned',frames,preview:'结果预览',lastNotice:null,retained:true,empty:false,unavailableImages:0,...over});
const view=(operations,actionOver={})=>({version:1,actions:[{actionId:'action-1',key:'group:20001',userId:'30001',messageId:'source-1',fingerprint:'f'.repeat(64),createdAt:1,revision:1,status:'active',dependencies:[],...actionOver,operations}]});
const sameBytes=(out,v)=>ok(out.equals(native(v)),`bytes must equal native whole JSON, got ${JSON.stringify(out.toString('utf8').slice(0,160))}`);

test('ENC-01 encode returns a fresh Buffer byte-identical to native whole JSON without mutating the view',async()=>{
  const {createJournalSnapshotEncoder}=await loadEncoder();const enc=createJournalSnapshotEncoder();
  const v=view([op([frame('结果原文'),{kind:'image',state:'confirmed',bytes:0,ackMessageId:'ack-1'},{kind:'image',state:'pending',bytes:9,image:{kind:'base64',data:'base64://AA'}},{kind:'text',state:'unavailable',bytes:0}])]);
  const before=JSON.stringify(v);
  const out=enc.encode(v,{retainedBytes:100});
  ok(Buffer.isBuffer(out));sameBytes(out,v);
  eq(JSON.stringify(v),before,'encode must not mutate snapshot, scope, record or frame objects');
  const zeroed=out.fill(0);
  const again=enc.encode(v,{retainedBytes:100});
  sameBytes(again,v);ok(!again.equals(zeroed),'caller Buffer mutation must not pollute later encodes');
});
test('ENC-02 quotes newlines CJK emoji and lone surrogates stay byte exact and never collapse into U+FFFD',async()=>{
  const {createJournalSnapshotEncoder}=await loadEncoder();const enc=createJournalSnapshotEncoder();
  const texts=['q"uote\\slash','line\nbreak\ttab','中文CJK内容','😀🎉emoji','\uD800','\uDC00','\uFFFD','\uD83D','\u0000nul','反斜\\n字面'];
  const v=view([op(texts.map((t,i)=>frame(t,{bytes:i,ackMessageId:i%2?`a"c${i}`:undefined})))]);
  sameBytes(enc.encode(v,{retainedBytes:0}),v);sameBytes(enc.encode(v,{retainedBytes:0}),v);
  const lone=view([op([frame('\uD800',{bytes:1})])]),repl=view([op([frame('\uFFFD',{bytes:1})])]),loneAgain=view([op([frame('\uD800',{bytes:1})])]);
  sameBytes(enc.encode(lone,{retainedBytes:0}),lone);
  sameBytes(enc.encode(repl,{retainedBytes:0}),repl);
  sameBytes(enc.encode(loneAgain,{retainedBytes:0}),loneAgain);
});
test('ENC-03 missing empty typed and reordered fields stay distinct and byte exact',async()=>{
  const {createJournalSnapshotEncoder}=await loadEncoder();const enc=createJournalSnapshotEncoder();
  const cases=[
   {kind:'text',state:'pending',bytes:1},
   {kind:'text',state:'pending',bytes:1,text:''},
   {kind:'text',state:'pending',bytes:1,text:undefined},
   {kind:'image',state:'pending',bytes:1},
   {kind:'image',state:'pending',bytes:1,image:''},
   {kind:'image',state:'pending',bytes:1,image:{kind:'',data:''}},
   {kind:'image',state:'pending',bytes:1,image:{data:'DD',kind:'KK'}},
   {kind:'image',state:'pending',bytes:1,image:{kind:'KK',data:'DD'}},
   {text:'TT',kind:'text',state:'pending',bytes:1},
   {kind:'text',bytes:1,state:'pending',text:'TT'},
  ];
  const v=view([op(cases)]);
  sameBytes(enc.encode(v,{retainedBytes:0}),v);sameBytes(enc.encode(v,{retainedBytes:0}),v);
  for(const single of cases){const one=view([op([single])]);sameBytes(enc.encode(one,{retainedBytes:0}),one);sameBytes(enc.encode(one,{retainedBytes:0}),one);}
  const swapped=view([op([cases[1],cases[0],...cases.slice(2)])]);sameBytes(enc.encode(swapped,{retainedBytes:0}),swapped);sameBytes(enc.encode(v,{retainedBytes:0}),v);
});
test('ENC-04 non-cacheable and hooked values keep real toJSON keys and accessor frames are never cached',async()=>{
  const {createJournalSnapshotEncoder}=await loadEncoder();const enc=createJournalSnapshotEncoder();
  const seen=[];
  const hookedFrame={kind:'text',state:'pending',bytes:1,toJSON(key){seen.push(`frame:${key}`);return {k:key}}};
  const hookedPreview={toJSON(key){seen.push(`prop:${key}`);return ['p',key]}};
  const unknownField={kind:'text',state:'pending',bytes:2,text:'ok',extra:1};
  let reads=0;const accessorFrame={kind:'text',state:'pending',bytes:3};
  Object.defineProperty(accessorFrame,'text',{get(){reads++;return 'GETTER-TEXT'},enumerable:true,configurable:true});
  const v=view([op([frame('first'),hookedFrame,accessorFrame,unknownField],{preview:hookedPreview})]);
  const ref=native(v),base=reads;
  seen.length=0;
  const out=enc.encode(v,{retainedBytes:0});const first=reads-base;
  ok(out.equals(ref));eq(first,1,'encode must read the accessor frame exactly once');
  const out2=enc.encode(v,{retainedBytes:0});const second=reads-base-first;
  ok(out2.equals(ref));eq(second,1,'accessor frame must never be cached and is read once per encode');
  const ours=seen.join(',');
  ok(ours.includes('frame:1'),`array element toJSON must see its real index: ${JSON.stringify(seen)}`);
  ok(ours.includes('prop:preview'),`property toJSON must see its real property name: ${JSON.stringify(seen)}`);
});
test('ENC-05 repeated equal values skip real encoding work while changed values encode again',async()=>{
  const o=observe();let counts,outs,v1,v2;
  try{
   const {createJournalSnapshotEncoder}=await loadEncoder();const enc=createJournalSnapshotEncoder();
   v1=view([op([frame('AAAA'),{kind:'image',state:'pending',bytes:3,image:'base64://QQ=='}])]);
   v2=view([op([frame('BBBB'),{kind:'image',state:'pending',bytes:3,image:'base64://QQ=='}])]);
   outs=[enc.encode(v1,{retainedBytes:0})];
   const c1=o.take();
   outs.push(enc.encode(v1,{retainedBytes:0}));const c2=o.take();
   outs.push(enc.encode(v1,{retainedBytes:0}));const c3=o.take();
   outs.push(enc.encode(v2,{retainedBytes:0}));const c4=o.take();
   outs.push(enc.encode(v2,{retainedBytes:0}));const c5=o.take();
   counts=[c1,c2,c3,c4,c5];
  }finally{o.restore();}
  const [c1,c2,c3,c4,c5]=counts;
  sameBytes(outs[0],v1);sameBytes(outs[1],v1);sameBytes(outs[2],v1);sameBytes(outs[3],v2);sameBytes(outs[4],v2);
  ok(c2<c1,`equal second encode must do less real JSON work (${c2} !< ${c1})`);
  eq(c3,c2,'stable repeated values must keep the same reduced work');
  ok(c4>c2,`changed value must do real encoding work again (${c4} !> ${c2})`);
  ok(c5<c4,`changed value repeated must skip work again (${c5} !< ${c4})`);
  eq(c5,c2,'stable encode work must not depend on how often the cache warmed up');
});
test('ENC-06 frames larger than maxEntryBytes bypass the cache while small siblings still reuse',async()=>{
  const o=observe();let counts,counts2,counts3,outs,outs2,outs3,bigV,mixV,smallV;
  try{
   const {createJournalSnapshotEncoder}=await loadEncoder();
   const enc=createJournalSnapshotEncoder();
   bigV=view([op([frame('x'.repeat(300*1024),{bytes:307200})])]);
   outs=[enc.encode(bigV,{retainedBytes:0})];const a1=o.take();
   outs.push(enc.encode(bigV,{retainedBytes:0}));const a2=o.take();counts=[a1,a2];
   const tiny=createJournalSnapshotEncoder({maxEntryBytes:8});
   smallV=view([op([frame('tiny',{bytes:4})])]);
   outs2=[tiny.encode(smallV,{retainedBytes:0})];const b1=o.take();
   outs2.push(tiny.encode(smallV,{retainedBytes:0}));const b2=o.take();counts2=[b1,b2];
   mixV=view([op([frame('small',{bytes:5}),frame('y'.repeat(300*1024),{bytes:307200})])]);
   outs3=[enc.encode(mixV,{retainedBytes:0})];const d1=o.take();
   outs3.push(enc.encode(mixV,{retainedBytes:0}));const d2=o.take();counts3=[d1,d2];
  }finally{o.restore();}
  sameBytes(outs[0],bigV);sameBytes(outs[1],bigV);sameBytes(outs2[0],smallV);sameBytes(outs2[1],smallV);sameBytes(outs3[0],mixV);sameBytes(outs3[1],mixV);
  eq(counts[1],counts[0],'oversized frame must never be cached');
  eq(counts2[1],counts2[0],'frame above maxEntryBytes must never be cached');
  ok(counts3[1]<counts3[0],'small sibling frame must still be reused around an oversized frame');
});
test('ENC-07 retainedBytes above 1MiB clears the cache and uses the whole native JSON path',async()=>{
  const o=observe();let counts,outs,v;
  try{
   const {createJournalSnapshotEncoder}=await loadEncoder();const enc=createJournalSnapshotEncoder();
   v=view([op([frame('RRRR'),frame('SSSS')])]);
   outs=[enc.encode(v,{retainedBytes:0})];const c1=o.take();
   outs.push(enc.encode(v,{retainedBytes:0}));const c2=o.take();
   outs.push(enc.encode(v,{retainedBytes:1048576}));const c3=o.take();
   outs.push(enc.encode(v,{retainedBytes:1048577}));const c4=o.take();
   outs.push(enc.encode(v,{retainedBytes:0}));const c5=o.take();
   outs.push(enc.encode(v,{retainedBytes:0}));const c6=o.take();
   counts=[c1,c2,c3,c4,c5,c6];
  }finally{o.restore();}
  for(const out of outs)sameBytes(out,v);
  const [c1,c2,c3,c4,c5,c6]=counts;
  ok(c2<c1,'first repeat must reuse the cache');
  eq(c3,c2,'retainedBytes at the 1MiB boundary must still reuse');
  eq(c4,1,'retainedBytes above 1MiB must use the existing whole native JSON->Buffer path');
  eq(c5,c1,'large state bypass must clear the cache first');
  eq(c6,c2,'cache must warm up again after the large state round');
});
test('ENC-08 maxEntries cap evicts least recently used entries inside one round and never rejects legal frames',async()=>{
  const A=frame('AAAA'),B=frame('BBBB'),C=frame('CCCC');
  const rounds=view([op([A,B,A,C])]);
  const o=observe();let counts,capCounts,outs;
  try{
   const {createJournalSnapshotEncoder}=await loadEncoder();
   const enc=createJournalSnapshotEncoder({maxEntries:2});
   outs=[enc.encode(rounds,{retainedBytes:0})];const c1=o.take();
   outs.push(enc.encode(rounds,{retainedBytes:0}));const c2=o.take();
   counts=[c1,c2];
   const one=createJournalSnapshotEncoder({maxEntries:1});
   const two=view([op([frame('1111'),frame('2222')])]);
   one.encode(two,{retainedBytes:0});const d1=o.take();
   one.encode(two,{retainedBytes:0});const d2=o.take();
   const roomy=createJournalSnapshotEncoder({maxEntries:4});
   roomy.encode(two,{retainedBytes:0});const e1=o.take();
   roomy.encode(two,{retainedBytes:0});const e2=o.take();
   capCounts=[d1,d2,e1,e2];
  }finally{o.restore();}
  sameBytes(outs[0],rounds);sameBytes(outs[1],rounds);
  ok(counts[1]<counts[0],`LRU must keep the recently reused A and C so the repeat does less work (${counts[1]} !< ${counts[0]})`);
  eq(capCounts[1],capCounts[0],'maxEntries=1 cannot reuse both frames of a two frame round');
  ok(capCounts[3]<capCounts[2],'maxEntries=4 must reuse both frames');
});
test('ENC-09 budget is exact and survivor entries keep paying for shared detached prefix keys',async()=>{
  const A={kind:'text',state:'pending',bytes:1,text:'T'.repeat(200),image:'I1'.repeat(50)};
  const B={kind:'text',state:'pending',bytes:1,text:'T'.repeat(200),image:'I2'.repeat(50)};
  const C={kind:'text',state:'failed',bytes:1,text:'x'};
  const caches=async (K,one)=>{
   const o=observe();
   try{
    const {createJournalSnapshotEncoder}=await loadEncoder();const enc=createJournalSnapshotEncoder({maxCacheBytes:K});
    const v=view([op([one])]);
    enc.encode(v,{retainedBytes:0});const c1=o.take();
    enc.encode(v,{retainedBytes:0});const c2=o.take();
    return c2<c1;
   }finally{o.restore();}
  };
  const minimal=async one=>{let lo=1,hi=1<<18;while(lo<hi){const mid=(lo+hi)>>1;if(await caches(mid,one))hi=mid;else lo=mid+1;}return lo;};
  const costA=await minimal(A),costB=await minimal(B),costC=await minimal(C);
  eq(costB,costA,'equal length keys and payloads must cost the same');
  ok(costC<costA,'the smaller frame must cost less than the shared large ones');
  ok(await caches(costA,A),'entry costing exactly maxCacheBytes must cache');
  ok(!(await caches(costA-1,A)),'entry one byte above maxCacheBytes must bypass');
  const o=observe();let counts;
  try{
   const {createJournalSnapshotEncoder}=await loadEncoder();
   const enc=createJournalSnapshotEncoder({maxCacheBytes:costB+costC-1});
   enc.encode(view([op([A])]),{retainedBytes:0});const r1=o.take();
   enc.encode(view([op([B])]),{retainedBytes:0});const r2=o.take();
   enc.encode(view([op([B,C])]),{retainedBytes:0});const r3=o.take();
   enc.encode(view([op([B,C])]),{retainedBytes:0});const r4=o.take();
   counts=[r1,r2,r3,r4];
  }finally{o.restore();}
  ok(counts[3]>counts[2],`survivor B must keep paying for the shared meta/text keys so B+C cannot coexist (${counts[3]} !> ${counts[2]})`);
});
test('ENC-10 clear frees the whole budget and effects subtrees are never cached',async()=>{
  const o=observe();let counts,counts2,outs,v,effView;
  try{
   const {createJournalSnapshotEncoder}=await loadEncoder();
   const enc=createJournalSnapshotEncoder();
   v=view([op([frame('ZZZZ')])]);
   outs=[enc.encode(v,{retainedBytes:0})];const c1=o.take();
   outs.push(enc.encode(v,{retainedBytes:0}));const c2=o.take();
   enc.clear();
   outs.push(enc.encode(v,{retainedBytes:0}));const c3=o.take();
   outs.push(enc.encode(v,{retainedBytes:0}));const c4=o.take();
   counts=[c1,c2,c3,c4];
   effView=view([op([frame('FFFF')])],{});
   effView.actions[0].effects=[{kind:'text',state:'pending',bytes:1,text:'EFFECT'}];
   const tight=createJournalSnapshotEncoder({maxEntries:1});
   tight.encode(effView,{retainedBytes:0});const d1=o.take();
   tight.encode(effView,{retainedBytes:0});const d2=o.take();
   counts2=[d1,d2];
  }finally{o.restore();}
  for(const out of outs)sameBytes(out,v);
  ok(counts[1]<counts[0],'warm cache must reduce real JSON work');
  eq(counts[2],counts[0],'clear must drop every entry and free the whole budget');
  eq(counts[3],counts[1],'cache must warm up again after clear');
  ok(counts2[1]<counts2[0],'op frames must stay reusable even when an effects tree carries frame-shaped values');
});
// ---- actual retained-memory regressions (main-review R1, ordinary-Node compatible per R3) ----
// These observe REAL retained primitive strings through node:v8 heap snapshots, exactly like the
// independent review proof; they never trust the encoder's internally reported thresholds. The
// standard entry point (tests/run_all.sh -> plain `node <test>`) supplies no global.gc, so each
// case owns a GC-enabled child observer (defined inside this file, materialized into this test's
// own TMPDIR fixture dir): bounded heap (--max-old-space-size=384), NODE_OPTIONS removed,
// inherited environment/niceness, and it stays in the caller's process group so the guarded
// resource monitor covers it. Assertions run in the parent and keep their full strength.
const OBSERVER_SOURCE=`import fs from 'node:fs';
import path from 'node:path';
import {getHeapSnapshot} from 'node:v8';
import {pipeline} from 'node:stream/promises';
const [scenario,encoderUrl,workDir]=process.argv.slice(2);
if(typeof global.gc!=='function')throw new Error('observer must run with --expose-gc in its own argv');
const {createJournalSnapshotEncoder}=await import(encoderUrl);
const collect=async()=>{await new Promise(r=>setImmediate(r));global.gc();global.gc();};
let snap=0;
async function retainedStrings(marker,length){
  const heapPath=path.join(workDir,'heap-'+(snap++)+'.heapsnapshot');
  await pipeline(getHeapSnapshot(),fs.createWriteStream(heapPath,{flags:'wx',mode:0o600}));
  const heap=JSON.parse(fs.readFileSync(heapPath,'utf8'));
  const nf=heap.snapshot.meta.node_fields,nt=heap.snapshot.meta.node_types[0];
  const ni=k=>nf.indexOf(k),nstep=nf.length;
  const out=[];
  for(let o=0;o<heap.nodes.length;o+=nstep){
    const type=nt[heap.nodes[o+ni('type')]],name=heap.strings[heap.nodes[o+ni('name')]];
    if(type==='string'&&name.startsWith(marker)&&name.length===length)out.push({id:heap.nodes[o+ni('id')],selfSize:heap.nodes[o+ni('self_size')]});
  }
  return out;
}
const result={scenario};
if(scenario==='prefix'){
  const marker='JSE06-PREFIX-RETAINED-';
  const keep=(()=>{
    const enc=createJournalSnapshotEncoder();
    const text=marker+'x'.repeat(1000-marker.length);
    const frame=image=>({kind:'text',state:'pending',bytes:1,text,image});
    const view=frames=>({version:1,actions:[{operations:[{frames}]}]});
    enc.encode(view([frame('image-A'),frame('image-B'),frame('image-C')]),{retainedBytes:0});
    enc.encode(view([frame('image-B')]),{retainedBytes:0});
    return enc;
  })();
  await collect();
  result.copies=await retainedStrings(marker,1000);
  keep.clear();
}else if(scenario==='bounds'){
  const marker='JSE06-BOUNDS-RETAINED-';
  const enc=createJournalSnapshotEncoder();
  const view=()=>({version:1,actions:[{operations:[{frames:[{kind:'text',state:'pending',bytes:1,text:marker+'x'.repeat(1000-marker.length),image:'img'}]}]}]});
  const stages=[];
  enc.encode(view(),{retainedBytes:0});
  enc.encode(view(),{retainedBytes:0});
  await collect();
  stages.push((await retainedStrings(marker,1000)).length);
  enc.clear();
  await collect();
  stages.push((await retainedStrings(marker,1000)).length);
  enc.encode(view(),{retainedBytes:0});
  enc.encode(view(),{retainedBytes:2*1024*1024});
  await collect();
  stages.push((await retainedStrings(marker,1000)).length);
  enc.encode(view(),{retainedBytes:0});
  const badView=()=>{
    const v=view();
    v.actions[0].operations[0].frames=[
      {kind:'text',state:'pending',bytes:1,text:marker+'x'.repeat(1000-marker.length)},
      {kind:'text',state:'pending',bytes:2,text:'ok',big:1n},
    ];
    return v;
  };
  let bad=badView();let threw=null;
  try{enc.encode(bad,{retainedBytes:0});}catch(e){threw=e;}
  bad=null;
  await collect();
  stages.push((await retainedStrings(marker,1000)).length);
  result.stages=stages;
  result.threwType=threw===null?null:threw.constructor.name;
}else if(scenario==='meta'){
  const marker='JSE06-META-RETAINED-';
  const enc=createJournalSnapshotEncoder();
  const view=()=>({version:1,actions:[{operations:[{frames:[{kind:'text',state:'pending',bytes:1,text:'short',ackMessageId:marker+'y'.repeat(1000-marker.length)}]}]}]});
  enc.encode(view(),{retainedBytes:0});
  enc.encode(view(),{retainedBytes:0});
  await collect();
  result.copies=await retainedStrings(marker,1000);
  enc.clear();
}else{
  throw new Error('unknown scenario '+scenario);
}
console.log(JSON.stringify(result));
`;
function heapScenario(scenario){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'journal-encoder-06-heap-'));
  const observer=path.join(dir,'observer.mjs');
  fs.writeFileSync(observer,OBSERVER_SOURCE,{flag:'wx',mode:0o600});
  const encoderUrl=new URL('../../src/pipeline/journal-snapshot-encoder.js',import.meta.url).href;
  const env={...process.env};
  delete env.NODE_OPTIONS;
  const child=spawnSync(process.execPath,['--max-old-space-size=384','--expose-gc',observer,scenario,encoderUrl,dir],{cwd:process.cwd(),env,encoding:'utf8',timeout:120000});
  if(child.status!==0)throw new Error(`heap observer ${scenario} failed (status ${child.status}): ${child.stderr}`);
  return JSON.parse(child.stdout);
}
test('ENC-11 index buckets and entries share one detached text-key copy across leaves and after creator eviction',async()=>{
  const {copies}=await heapScenario('prefix');
  eq(copies.length,1,`the surviving cache must retain exactly ONE detached text-key copy shared by the bucket and entries, got ${JSON.stringify(copies)}`);
});
test('ENC-12 retained key copies stay bounded on creator eviction, clear, large-state bypass and encode errors',async()=>{
  const {stages,threwType}=await heapScenario('bounds');
  eq(stages[0],1,'warm cache retains one detached text-key copy');
  eq(stages[1],0,'clear must drop every retained key copy');
  eq(stages[2],0,'the above-1MiB whole-native path must clear retained keys first');
  eq(threwType,'TypeError','the fixture encode error must be the native BigInt TypeError');
  eq(stages[3],0,'an encode error must clear every retained key copy');
});
test('ENC-13 meta keys are detached copies that never pin original frame strings',async()=>{
  const {copies}=await heapScenario('meta');
  eq(copies.length,0,`raw meta-key part strings must never be retained (metaKey is an explicit detached UTF-16 copy), got ${JSON.stringify(copies)}`);
});
await runAll();
