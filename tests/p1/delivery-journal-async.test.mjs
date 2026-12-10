import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {test,eq,ok,rejects,runAll} from '../harness.mjs';
import {createDeliveryJournal} from '../../src/pipeline/delivery-journal.js';
const key='group:20001',userId='30001';
function harness(options={}){const dir=options.dir??fs.mkdtempSync(path.join(os.tmpdir(),'delivery-journal-')),file=path.join(dir,'journal.json'),identities=new WeakMap();let clock=0,n=0;const identity=r=>identities.get(r);const journal=createDeliveryJournal({file,identity,botUserId:'10001',now:()=>clock,...options});const request=(extra={})=>{const actionId=extra.actionId??`action-${++n}`,message={userId,groupId:'20001',messageId:`source-${actionId}`,text:'ww帮助',...(extra.message??{})},r={key:extra.key??key,message,token:'fixture-token-not-for-state'};identities.set(r,{actionId,key:r.key,userId:message.userId,messageId:message.messageId??null,text:message.text});return r;};const bind=(extra={},dependencies=[])=>{const r=request(extra);journal.bindFresh(r,{dependencies});return r;};const operation=(r,command='ww帮助',extra={})=>{journal.assertOperation(r,command);const scope=journal.scope(r),op={command,execution:'returned',frames:[{kind:'text',text:'结果原文',state:'pending',bytes:12}],preview:'结果预览',lastNotice:null,retained:true,empty:false,unavailableImages:0,...extra};scope.operations.set(command.replace(/\s+/g,'').toLowerCase(),op);return {scope,op};};const event=(extra={})=>({key,userId,messageId:`resume-${++n}`,text:'继续交付',...extra});return {journal,request,bind,operation,event,file,dir,time:v=>clock=v,reload:()=>harness({...options,dir}),close:()=>fs.rmSync(dir,{recursive:true,force:true})};}
const disk=h=>JSON.parse(fs.readFileSync(h.file,'utf8'));
test('JASYNC-01 synchronous legacy checkpoint still saves a legal operation with intact UTF-8 text and 0600 mode',async()=>{const h=harness();try{
 const r=h.bind(),{scope}=h.operation(r,'ww帮助',{frames:[{kind:'text',text:'结果原文',state:'pending',bytes:12}]});
 eq(h.journal.checkpoint(scope),true);const text=fs.readFileSync(h.file,'utf8');
 ok(text.includes('结果原文'));eq(JSON.parse(text).actions[0].operations[0].command,'ww帮助');eq(fs.statSync(h.file).mode&0o777,0o600);
 }finally{await h.journal?.close?.();h.close();}});
test('JASYNC-02 awaited checkpointAsync rebuilds from actual disk keeping original action operation frames and ownership',async()=>{const h=harness();let second;try{
 const r=h.bind(),{scope}=h.operation(r,'ww帮助',{frames:[{kind:'text',text:'原帧',state:'pending',bytes:6},{kind:'text',state:'confirmed',ackMessageId:'real-ack',bytes:0}]});
 await h.journal.checkpointAsync(scope);
 second=h.reload();const e=second.event(),s=second.journal.select(e);eq(s.status,'selected');
 const next=second.request({message:{messageId:e.messageId,text:e.text}});eq(second.journal.bindResume(next,s.selection),['ww帮助']);
 eq(second.journal.snapshot(next).operations[0].command,'ww帮助');
 eq(second.journal.scope(next).operations.get('ww帮助').frames.map(f=>f.state),['pending','confirmed']);
 const info=second.journal.selectionInfo(s.selection,e);eq([info.key,info.userId,info.messageId],[key,userId,r.message.messageId]);
 eq(second.journal.select(second.event({userId:'30002'})).status,'missing');
 }finally{await second?.journal?.close?.();await h.journal?.close?.();h.close();}});
test('JASYNC-03 cumulative live snapshot keeps both operations on disk after the two async commits complete',async()=>{const h=harness();try{
 const r=h.bind();h.operation(r,'ww帮助');const first=h.journal.checkpointAsync(h.journal.scope(r));
 h.operation(r,'ww排行');const second=h.journal.checkpointAsync(h.journal.scope(r));
 await Promise.all([first,second]);
 eq(disk(h).actions[0].operations.map(o=>o.command),['ww帮助','ww排行']);
 }finally{await h.journal?.close?.();h.close();}});
test('JASYNC-04 sync source invalidation or retire right after async commit never revives the scope on disk',async()=>{for(const mode of ['invalidateSource','retire']){const h=harness();try{
 const a=h.bind(),{scope}=h.operation(a),pending=h.journal.checkpointAsync(scope);
 if(mode==='invalidateSource')eq(h.journal.invalidateSource({key,userId,messageId:a.message.messageId}).actions,1);
 else{const s=h.journal.select(h.event({replyTo:a.message.messageId}));eq(h.journal.retire(s.selection,'cancelled').actions,1);}
 await pending;eq(disk(h).actions[0].status,'cancelled');eq(h.journal.snapshot(a).status,'cancelled');
 ok(['missing','blocked'].includes(h.journal.select(h.event({replyTo:a.message.messageId})).status));
 }finally{await h.journal?.close?.();h.close();}}});
test('JASYNC-05 unsafe symlink write fails CONFIG_INVALID poisons later commits and keeps victim bytes',async()=>{const h=harness();try{
 const r=h.bind(),{scope}=h.operation(r),victim=path.join(h.dir,'victim.json');
 fs.writeFileSync(victim,'{"victim":true}');fs.symlinkSync(victim,h.file);
 await rejects(()=>h.journal.checkpointAsync(scope),'CONFIG_INVALID');
 eq(fs.readFileSync(victim,'utf8'),'{"victim":true}');
 await rejects(()=>h.journal.checkpointAsync(scope),'CONFIG_INVALID');
 await rejects(()=>h.journal.checkpoint(scope),'CONFIG_INVALID');
 eq(fs.readFileSync(victim,'utf8'),'{"victim":true}');
 }finally{try{await h.journal?.close?.();}catch(e){if(e?.code!=='CONFIG_INVALID')throw e;}h.close();}});
test('JASYNC-06 close drains admitted async commits idempotently then refuses sync and async commits',async()=>{const h=harness();try{
 const r=h.bind(),{scope}=h.operation(r,'ww帮助'),admitted=h.journal.checkpointAsync(scope),done=[];
 admitted.then(()=>done.push('write'),()=>done.push('failed'));
 const first=h.journal.close();ok(first===h.journal.close(),'close must stay idempotent on the same promise');
 await first;eq(done,['write'],'close must drain admitted async commits');
 ok(fs.readFileSync(h.file,'utf8').includes('ww帮助'));
 await rejects(()=>h.journal.checkpoint(scope),'CONFIG_INVALID');
 await rejects(()=>h.journal.checkpointAsync(scope),'CONFIG_INVALID');
 }finally{await h.journal?.close?.();h.close();}});
test('JASYNC-07 state size overflow rejects RATE_LIMITED without overwriting old bytes and recovers after removal',async()=>{const h=harness({maxStateBytes:1800});try{
 const a=h.bind(),{scope}=h.operation(a);
 await h.journal.checkpointAsync(scope);const before=fs.readFileSync(h.file,'utf8');
 scope.operations.get('ww帮助').frames=[{kind:'text',text:'甲'.repeat(2000),state:'pending',bytes:6000}];
 await rejects(()=>h.journal.checkpointAsync(scope),'RATE_LIMITED');
 eq(fs.readFileSync(h.file,'utf8'),before);eq(h.journal.isWritable(),true);
 scope.operations.delete('ww帮助');h.operation(a,'ww排行');
 await h.journal.checkpointAsync(scope);const after=fs.readFileSync(h.file,'utf8');
 ok(after.includes('ww排行'));ok(!after.includes('甲甲'));
 }finally{await h.journal?.close?.();h.close();}});
test('JASYNC-08 async commit performs no main-thread fsyncSync while the actual disk record is correct',async()=>{
 const real=fs.fsyncSync;let syncs=0,h;fs.fsyncSync=(...args)=>{syncs++;return real(...args);};
 try{h=harness();const r=h.bind(),{scope}=h.operation(r,'ww帮助',{frames:[{kind:'text',text:'异步原文',state:'pending',bytes:12}]});
 await h.journal.checkpointAsync(scope);eq(syncs,0,'async commit must not fsync on the main thread');
 const text=fs.readFileSync(h.file,'utf8');ok(text.includes('异步原文'));
 eq(JSON.parse(text).actions[0].operations[0].command,'ww帮助');eq(fs.statSync(h.file).mode&0o777,0o600);
 }finally{fs.fsyncSync=real;await h?.journal?.close?.();h?.close();}});
test('JASYNC-09 legal target replacement keeps durable async and sync commits while the main thread sees the stale replaced inode',async()=>{
 for(const mode of ['async','sync']){const h=harness();const realLstat=fs.lstatSync;let oldFD,patched=false;try{
  const r=h.bind(),{scope,op}=h.operation(r,'ww帮助');
  await h.journal.checkpointAsync(scope);
  oldFD=fs.openSync(h.file,'r');
  const replacement=path.join(h.dir,`replacement-${mode}.json`);
  fs.copyFileSync(h.file,replacement);fs.renameSync(replacement,h.file);
  eq(fs.fstatSync(oldFD).nlink,0,'replaced old inode must be nlink 0');
  const live=realLstat(h.file);eq(live.nlink,1);ok(live.isFile());
  const staleStat=fs.fstatSync(oldFD);
  fs.lstatSync=(target,...rest)=>String(target)===h.file?staleStat:realLstat.call(fs,target,...rest);patched=true;
  op.preview='目标替换后的新预览';
  if(mode==='async')eq(await h.journal.checkpointAsync(scope),true);else eq(h.journal.checkpoint(scope),true);
  eq(h.journal.isWritable(),true);
  eq(disk(h).actions[0].operations[0].preview,'目标替换后的新预览');
  eq(fs.statSync(h.file).mode&0o777,0o600);
 }finally{if(patched)fs.lstatSync=realLstat;await h.journal?.close?.();if(oldFD!==undefined)fs.closeSync(oldFD);h.close();}}});
test('JASYNC-10 real hardlink victim is refused by the worker even when the parent preflight sees the old legal stat',async()=>{const h=harness();const realLstat=fs.lstatSync;let patched=false;try{
 const r=h.bind(),{scope}=h.operation(r,'ww帮助');
 await h.journal.checkpointAsync(scope);
 const goodStat=realLstat(h.file);ok(goodStat.isFile()&&goodStat.nlink===1);
 const victim=path.join(h.dir,'victim-hardlink.json');fs.writeFileSync(victim,'victim-bytes-jasync10');
 fs.unlinkSync(h.file);fs.linkSync(victim,h.file);eq(realLstat(h.file).nlink,2);
 fs.lstatSync=(target,...rest)=>String(target)===h.file?goodStat:realLstat.call(fs,target,...rest);patched=true;
 await rejects(()=>h.journal.checkpointAsync(scope),'CONFIG_INVALID');
 eq(fs.readFileSync(victim,'utf8'),'victim-bytes-jasync10');
 await rejects(()=>h.journal.checkpointAsync(scope),'CONFIG_INVALID');
 await rejects(()=>h.journal.checkpoint(scope),'CONFIG_INVALID');
 eq(fs.readFileSync(victim,'utf8'),'victim-bytes-jasync10');
 }finally{if(patched)fs.lstatSync=realLstat;try{await h.journal?.close?.();}catch(e){if(e?.code!=='CONFIG_INVALID')throw e;}h.close();}});
await runAll();
