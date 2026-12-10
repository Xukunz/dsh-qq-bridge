import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {test,eq,ok,rejects,runAll} from '../harness.mjs';
const {createAtomicSnapshotWriter}=await import('../../src/pipeline/atomic-snapshot-writer.js').catch(()=>({}));
const snap=n=>Buffer.from(JSON.stringify({items:Array.from({length:n},(_,i)=>i+1)}),'utf8');
const mk=()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'asw-'));return {dir,file:path.join(dir,'snap.json')};};
const cleanup=async(dir,w)=>{try{await w?.close();}catch{}fs.rmSync(dir,{recursive:true,force:true});};
const items=file=>JSON.parse(fs.readFileSync(file,'utf8')).items;
const failClosed=e=>e.code==='CONFIG_INVALID';

test('ASW01 writeSync commits full cumulative JSON bytes atomically with 0600 and intact UTF8',async()=>{
 const {dir,file}=mk();let w;
 try{
  w=createAtomicSnapshotWriter({file});
  const bytes=Buffer.from(JSON.stringify({items:['今汐','衍今台']}),'utf8');
  const r=w.writeSync(bytes);
  eq(r.generation,1);eq(r.durableGeneration,1);ok(Object.isFrozen(r));
  eq(fs.readFileSync(file,'utf8'),bytes.toString('utf8'));
  eq(fs.statSync(file).mode&0o777,0o600);
  eq(fs.readdirSync(dir),['snap.json']);
 }finally{await cleanup(dir,w);}
});

test('ASW02 worker starts lazily on first async write and stats() is frozen pure metadata',async()=>{
 const {dir,file}=mk();let w;
 try{
  w=createAtomicSnapshotWriter({file});
  ok(typeof w.stats==='function');
  const s=w.stats();ok(Object.isFrozen(s));
  eq(Object.keys(s).sort(),['closed','committed','failed','submitted','workerStarted','writes']);
  ok(Object.values(s).every(v=>typeof v==='number'||typeof v==='boolean'));
  eq(s.workerStarted,false);eq(s.closed,false);eq(s.failed,false);
  w.writeSync(snap(1));eq(w.stats().workerStarted,false);
  const r=await w.write(snap(2));
  eq(r.generation,2);eq(r.durableGeneration,2);ok(Object.isFrozen(r));
  eq(w.stats().workerStarted,true);
  eq(items(file),[1,2]);
 }finally{await cleanup(dir,w);}
});

test('ASW03 three back-to-back cumulative writes coalesce into 2 real commits and end at generation 3',async()=>{
 const {dir,file}=mk();let w;
 try{
  w=createAtomicSnapshotWriter({file});
  const p1=w.write(snap(1)),p2=w.write(snap(2)),p3=w.write(snap(3));
  const r1=await p1;
  ok(items(file).every((v,i)=>v===i+1));
  const [r2,r3]=await Promise.all([p2,p3]);
  eq(r1.generation,1);eq(r2.generation,2);eq(r3.generation,3);eq(r3.durableGeneration,3);
  ok(r2.durableGeneration>=2&&r2.durableGeneration<=3);
  eq(fs.readFileSync(file,'utf8'),snap(3).toString());
  const s=w.stats();eq(s.submitted,3);eq(s.committed,2);eq(s.writes,2);
 }finally{await cleanup(dir,w);}
});

test('ASW04 submitted bytes are copied immediately so caller mutation cannot corrupt a snapshot',async()=>{
 const {dir,file}=mk();let w;
 try{
  w=createAtomicSnapshotWriter({file});
  const bytes=Buffer.from(JSON.stringify({items:[1,2]}),'utf8');
  const p=w.write(bytes);bytes.fill(0);
  const r=await p;
  eq(r.generation,1);eq(fs.readFileSync(file,'utf8'),snap(2).toString());
 }finally{await cleanup(dir,w);}
});

test('ASW05 a synchronous write fences prior async work and stays final when the old reply arrives',async()=>{
 const {dir,file}=mk();let w;
 try{
  w=createAtomicSnapshotWriter({file});
  const p1=w.write(snap(1));
  const r=w.writeSync(snap(2));
  eq(r.generation,2);eq(r.durableGeneration,2);
  eq(fs.readFileSync(file,'utf8'),snap(2).toString());
  const r1=await p1;
  eq(r1.generation,1);ok(r1.durableGeneration>=1&&r1.durableGeneration<=2);
  eq(fs.readFileSync(file,'utf8'),snap(2).toString());
 }finally{await cleanup(dir,w);}
});

test('ASW06 an async write after the sync fence still becomes the latest durable snapshot',async()=>{
 const {dir,file}=mk();let w;
 try{
  w=createAtomicSnapshotWriter({file});
  const p1=w.write(snap(1));
  w.writeSync(snap(2));
  const r3=await w.write(snap(3));
  eq(r3.generation,3);eq(r3.durableGeneration,3);
  eq(fs.readFileSync(file,'utf8'),snap(3).toString());
  await p1;
  eq(fs.readFileSync(file,'utf8'),snap(3).toString());
 }finally{await cleanup(dir,w);}
});

test('ASW07 over-limit bytes are RATE_LIMITED and a later legal write still commits',async()=>{
 const {dir,file}=mk();let w;
 try{
  w=createAtomicSnapshotWriter({file,maxBytes:16});
  const big=Buffer.from(JSON.stringify({items:Array.from({length:20},(_,i)=>i+1)}));
  let threw=null;try{w.writeSync(big);}catch(e){threw=e;}
  eq(threw?.code,'RATE_LIMITED');
  await rejects(()=>w.write(big),'RATE_LIMITED');
  const r=w.writeSync(snap(1));
  eq(r.generation,1);eq(fs.readFileSync(file,'utf8'),snap(1).toString());
  eq(fs.statSync(file).mode&0o777,0o600);
 }finally{await cleanup(dir,w);}
});

test('ASW08 real symlink and hardlink targets are refused without overwriting and stay fail-closed',async()=>{
 for(const kind of ['symlink','hardlink']){
  const {dir,file}=mk();let w;
  try{
   const victim=path.join(dir,'victim.json');fs.writeFileSync(victim,'{"victim":true}');
   if(kind==='symlink')fs.symlinkSync(victim,file);else fs.linkSync(victim,file);
   w=createAtomicSnapshotWriter({file});
   await rejects(()=>w.write(snap(1)),failClosed);
   eq(fs.readFileSync(victim,'utf8'),'{"victim":true}');
   let threw=null;try{w.writeSync(snap(2));}catch(e){threw=e;}
   eq(threw?.code,'CONFIG_INVALID');
   eq(fs.readFileSync(victim,'utf8'),'{"victim":true}');
   await rejects(()=>w.write(snap(3)),failClosed);
   ok(fs.lstatSync(file).isSymbolicLink()||fs.statSync(file).nlink>=2);
   eq(fs.readFileSync(victim,'utf8'),'{"victim":true}');
  }finally{await cleanup(dir,w);}
 }
});

test('ASW09 a real directory as async target fails closed and never replaces the directory',async()=>{
 const {dir,file}=mk();let w;
 try{
  fs.mkdirSync(file);fs.writeFileSync(path.join(file,'marker.txt'),'keep');
  w=createAtomicSnapshotWriter({file});
  await rejects(()=>w.write(snap(1)),failClosed);
  ok(fs.statSync(file).isDirectory());
  eq(fs.readFileSync(path.join(file,'marker.txt'),'utf8'),'keep');
  await rejects(()=>w.write(snap(2)),failClosed);
  ok(fs.statSync(file).isDirectory());
 }finally{await cleanup(dir,w);}
});

test('ASW10 injected sync rename failure preserves old bytes and cleans its temp file',async()=>{
 const {dir,file}=mk();let w,fail=false;
 try{
  const fsImpl={...fs,renameSync(...args){if(fail)throw Error('fixture');return fs.renameSync(...args);}};
  w=createAtomicSnapshotWriter({file,fsImpl});
  w.writeSync(snap(1));
  fail=true;
  let threw=null;try{w.writeSync(snap(2));}catch(e){threw=e;}
  eq(threw?.code,'CONFIG_INVALID');ok(!String(threw?.message).includes('fixture'));
  eq(fs.readFileSync(file,'utf8'),snap(1).toString());
  eq(fs.readdirSync(dir),['snap.json']);
 }finally{await cleanup(dir,w);}
});

test('ASW11 close drains admitted work once, is idempotent and rejects all later writes',async()=>{
 const {dir,file}=mk();let w;
 try{
  w=createAtomicSnapshotWriter({file});
  const p=w.write(snap(1));
  const c1=w.close(),c2=w.close();
  ok(c1===c2);
  await c1;await c2;
  eq(w.stats().closed,true);
  const r=await p;
  eq(r.generation,1);
  eq(fs.readFileSync(file,'utf8'),snap(1).toString());
  await rejects(()=>w.write(snap(2)),failClosed);
  let threw=null;try{w.writeSync(snap(2));}catch(e){threw=e;}
  eq(threw?.code,'CONFIG_INVALID');
 }finally{await cleanup(dir,w);}
});

test('ASW12 a commit timeout fails closed permanently and never leaves partial bytes',async()=>{
 const {dir,file}=mk();let w;
 try{
  w=createAtomicSnapshotWriter({file,timeoutMs:1});
  await rejects(()=>w.write(snap(1)),failClosed);
  eq(w.stats().failed,true);
  await rejects(()=>w.write(snap(2)),failClosed);
  if(fs.existsSync(file))eq(fs.readFileSync(file,'utf8'),snap(1).toString());
 }finally{await cleanup(dir,w);}
});

test('ASW13 custom fsImpl commits synchronously but refuses async writes',async()=>{
 const {dir,file}=mk();let w;
 try{
  w=createAtomicSnapshotWriter({file,fsImpl:{...fs}});
  const r=w.writeSync(snap(1));
  eq(r.generation,1);eq(r.durableGeneration,1);
  eq(fs.readFileSync(file,'utf8'),snap(1).toString());
  eq(fs.statSync(file).mode&0o777,0o600);
  await rejects(()=>w.write(snap(2)),failClosed);
  eq(w.stats().workerStarted,false);
  eq(fs.readFileSync(file,'utf8'),snap(1).toString());
 }finally{await cleanup(dir,w);}
});

test('ASW14 a poisoned target fails closed without poisoning a sibling writer on another file',async()=>{
 const {dir}=mk();let a,b;
 try{
  const fileA=path.join(dir,'a.json'),fileB=path.join(dir,'b.json'),ghost=path.join(dir,'ghost.json');
  a=createAtomicSnapshotWriter({file:fileA});b=createAtomicSnapshotWriter({file:fileB});
  await a.write(snap(1));await b.write(snap(1));
  fs.unlinkSync(fileB);fs.symlinkSync(ghost,fileB);
  await rejects(()=>b.write(snap(2)),failClosed);
  ok(!fs.existsSync(ghost));
  const ra=await a.write(snap(2));
  eq(ra.generation,2);
  eq(fs.readFileSync(fileA,'utf8'),snap(2).toString());
  eq(a.stats().failed,false);eq(b.stats().failed,true);
 }finally{await cleanup(dir,a);await cleanup(dir,b);}
});

test('ASW15 a sync fence durably covers a coalesced pending generation before close',async()=>{
 const {dir,file}=mk();let w;
 try{
  w=createAtomicSnapshotWriter({file});
  const p1=w.write(snap(1)),p2=w.write(snap(2));
  const r=w.writeSync(snap(3));eq(r.durableGeneration,3);
  const results=await Promise.all([p1,p2]);eq(results.map(x=>x.generation),[1,2]);
  ok(results.every(x=>x.durableGeneration===3));
  await w.close();eq(items(file),[1,2,3]);eq(w.stats().writes,2);
 }finally{await cleanup(dir,w);}
});

test('ASW16 directory fsync failure is never acknowledged even after rename succeeded',async()=>{
 const {dir,file}=mk();let w;
 try{
  let calls=0,inject=true;
  const fsImpl={...fs,fsyncSync(fd){calls++;if(inject&&calls===2)throw Error('private-fixture');return fs.fsyncSync(fd);}};
  w=createAtomicSnapshotWriter({file,fsImpl});
  let error;try{w.writeSync(snap(1));}catch(e){error=e;}
  eq(error?.code,'CONFIG_INVALID');ok(!error.message.includes('private-fixture'));
  eq(items(file),[1]);eq(w.stats().committed,0);eq(w.stats().failed,true);
  inject=false;await rejects(()=>w.write(snap(2)),failClosed);
  let later;try{w.writeSync(snap(2));}catch(e){later=e;}eq(later?.code,'CONFIG_INVALID');
  await rejects(()=>w.close(),failClosed);eq(items(file),[1]);
 }finally{await cleanup(dir,w);}
});

await runAll();
