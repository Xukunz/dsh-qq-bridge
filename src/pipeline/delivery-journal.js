// Durable facts belong to trusted logical actions, never a model supplied identity.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {BridgeError} from '../errors.js';
import {createAtomicSnapshotWriter} from './atomic-snapshot-writer.js';
import {createJournalSnapshotEncoder} from './journal-snapshot-encoder.js';
import {createMessageRecord} from './tool-message-records.js';
import {effectKey,readEffect,effectBytes,serializeEffect} from './tool-effect-records.js';
const normalize=v=>String(v).replace(/\s+/gu,'').toLowerCase();
const safe=v=>typeof v==='string'&&v.length>0&&v.length<=128&&v.trim()===v;
const keyOK=v=>typeof v==='string'&&/^(?:group|private):(?:\d{5,12}|[a-fA-F0-9]{16,64})$/u.test(v);
const ownerOK=(key,user)=>keyOK(key)&&safe(user)&&(!key.startsWith('private:')||key.slice(8)===user);
const executionStates=new Set(['not-started','in-flight','returned','unconfirmed']);
const frameStates=new Set(['pending','in-flight','confirmed','failed','unknown','unavailable']);
const actionStates=new Set(['active','cancelled','superseded','expired']);
const invalid=message=>{throw new BridgeError('CONFIG_INVALID',message);};
const limited=message=>{throw new BridgeError('RATE_LIMITED',message);};
const denied=reason=>{const e=new BridgeError('PERMISSION_DENIED','原交付来源或版本已失效');e.requestBoundary=true;e.stopAction='request-cancelled';e.reason=reason;throw e;};
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const identityHash=i=>digest([i.key,i.userId,i.messageId,i.text]);
const inputHash=e=>digest([e.key,e.userId,e.messageId,e.text??'',e.replyTo??null]);
const frameBytes=f=>Buffer.byteLength(f.text??'')+Buffer.byteLength(typeof f.image==='string'?f.image:f.image?.data??'');
export function createDeliveryJournal({file,identity,botUserId,fsImpl=fs,now=()=>Date.now(),secrets=[],maxActions=1024,maxOperations=32,maxRetainedBytes=67108864,maxStateBytes=100663296,ttlMs=86400000,trackAccountOverrides=false}={}){
 if(typeof file!=='string'||!path.isAbsolute(file)||typeof identity!=='function'||!safe(botUserId))invalid('持久交付账本配置无效');
 for(const n of [maxActions,maxOperations,maxRetainedBytes,maxStateBytes,ttlMs])if(!Number.isSafeInteger(n)||n<1)invalid('持久交付账本上限必须为正整数');
 const revocations=new Map(),records=new Map(),bindings=new WeakMap(),scopes=new WeakSet(),selections=new WeakMap(),effectLeases=new WeakMap(),messageAttempts=new WeakMap();let writable=true;
 // Two bounded ownership stamps outlive expiring request payloads. Never contain member data.
 const accountOverrides={};
 // Write-time target checks belong to the serialized writer; parent lstat can see a replaced inode.
 const writer=createAtomicSnapshotWriter({file,maxBytes:maxStateBytes,fsImpl});
 // The encoder is constructed before load/expiry can run; it caches only normalized frame byte
 // fragments keyed by current values and never holds record, scope or frame references.
 const encoder=createJournalSnapshotEncoder();
 const hasSecret=v=>typeof v==='string'&&(secrets.some(s=>typeof s==='string'&&s.length&&v.includes(s))||/https?:\/\/[^\s/?#]*@/iu.test(v));
 // A guard captures one actual originating token; no history-wide token registry.
 function runtimeGuard(request){const token=request?.token;return value=>typeof token==='string'&&token.length>0&&typeof value==='string'&&value.includes(token);}
 function secretGuard(request){const runtime=runtimeGuard(request);return value=>hasSecret(value)||runtime(value);}
 function assertRuntimeInput(request,value){const contains=runtimeGuard(request),queue=[value],seen=new Set();while(queue.length){const v=queue.pop();if(typeof v==='string'){if(contains(v))throw new BridgeError('SENSITIVE_BLOCKED','内容包含当前请求凭据，已拒绝处理');}else if(v&&typeof v==='object'&&!seen.has(v)){seen.add(v);for(const key of Object.keys(v)){if(contains(key))throw new BridgeError('SENSITIVE_BLOCKED','内容包含当前请求凭据，已拒绝处理');queue.push(v[key]);}}}}
 function original(request){
  const i=identity(request),m=request?.message;
  if(!i||!safe(i.actionId)||!ownerOK(i.key,i.userId)||i.messageId!==null&&!safe(i.messageId)||typeof i.text!=='string'||!m||request.key!==i.key||m.userId!==i.userId||(m.messageId??null)!==i.messageId||String(m.text??'')!==i.text)invalid('宿主原请求身份无效');
  return {actionId:i.actionId,key:i.key,userId:i.userId,messageId:i.messageId,fingerprint:identityHash(i)};
 }
 const same=(a,b)=>['actionId','key','userId','messageId','fingerprint'].every(k=>a[k]===b[k]);
 function dependenciesFor(meta,list){
  if(!Array.isArray(list)||list.length>32)invalid('交付来源过多或形状不符');
  const result=[];
  for(const d of list){if(!d||!['message','reply'].includes(d.kind)||d.key!==meta.key||!safe(d.messageId)||(d.kind==='message'?d.userId!==meta.userId:d.userId!==botUserId))invalid('交付来源归属无效');if(!result.some(s=>s.kind===d.kind&&s.messageId===d.messageId))result.push({kind:d.kind,key:d.key,userId:d.userId,messageId:d.messageId});}
  if(meta.messageId&&!result.some(s=>s.kind==='message'&&s.messageId===meta.messageId))result.unshift({kind:'message',key:meta.key,userId:meta.userId,messageId:meta.messageId});
  if(result.length>32)invalid('交付来源超过上限，不能静默截断');return result;
 }
 function expire(){let dropped=false;for(const [id,r] of revocations)if(now()-r.at>=ttlMs){revocations.delete(id);dropped=true;}applyRevocations();for(const [id,s] of records)if(now()-s.createdAt>=ttlMs){if(s.status!=='expired'){s.status='expired';s.revision++;}records.delete(id);dropped=true;}if(dropped)encoder.clear();}
 function summary(op){const count=state=>op.frames.filter(f=>f.state===state).length;return {command:op.command,execution:op.execution,total:op.frames.length,confirmed:count('confirmed'),pending:count('pending'),failed:count('failed'),unknown:count('unknown')+count('in-flight'),unavailable:count('unavailable'),unavailableImages:op.unavailableImages,retained:op.retained};}
 const complete=op=>op.execution==='returned'&&op.frames.length>0&&op.frames.every(f=>f.state==='confirmed')&&!op.unavailableImages;
 const revokedSource=d=>revocations.has(JSON.stringify([d.key,d.userId,d.messageId,d.kind==='reply']));
 function applyRevocations(){if(!revocations.size)return;for(const s of records.values())if(s.status==='active'&&(s.dependencies.some(revokedSource)||references(s).some(r=>revokedSource({key:r.key,userId:botUserId,messageId:r.messageId,kind:'reply'})))){s.status='cancelled';s.revision++;}}
 function checkScope(s,revision){expire();if(s.status!=='active'||s.revision!==revision||records.get(s.actionId)!==s)denied(s.status);}
 function binding(request){const b=bindings.get(request);if(!b)invalid('交付请求尚未由宿主绑定');if(b.mode==='fresh'&&!same(b.meta,original(request)))invalid('原请求快照发生变化');return b;}
 function safeFile(){
  let stat;try{stat=fsImpl.lstatSync(file);}catch(e){if(e.code==='ENOENT')return false;throw e;}
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>maxStateBytes)invalid('持久交付文件类型或大小不安全');return true;
 }
 function readFrame(f){
  if(!f||!['text','image'].includes(f.kind)||!frameStates.has(f.state)||f.bytes!==undefined&&(!Number.isSafeInteger(f.bytes)||f.bytes<0)||f.text!==undefined&&typeof f.text!=='string'||f.image!==undefined&&!(typeof f.image==='string'||f.image&&typeof f.image==='object'&&typeof f.image.data==='string')||f.state==='confirmed'&&!safe(f.ackMessageId))invalid('交付帧状态损坏');
  const state=f.state==='in-flight'?'unknown':f.state;
  return {kind:f.kind,state,bytes:Number.isSafeInteger(f.bytes)?f.bytes:frameBytes(f),...(f.text!==undefined?{text:f.text}:{}),...(f.image!==undefined?{image:typeof f.image==='string'?f.image:{kind:f.image.kind,data:f.image.data}}:{}),...(safe(f.ackMessageId)?{ackMessageId:f.ackMessageId}:{})};
 }
 function readOperation(op){
  if(!op||typeof op.command!=='string'||!op.command.trim()||op.command.length>4096||!executionStates.has(op.execution)||!Array.isArray(op.frames)||typeof op.preview!=='string'||typeof op.retained!=='boolean'||typeof op.empty!=='boolean'||!Number.isSafeInteger(op.unavailableImages)||op.unavailableImages<0||op.lastNotice!==null&&typeof op.lastNotice!=='string'||op.retentionReason!==undefined&&op.retentionReason!=='private-resource')invalid('交付操作状态损坏');
  return {command:op.command,execution:op.execution==='in-flight'?'unconfirmed':op.execution,frames:op.frames.map(readFrame),preview:op.preview.slice(0,2000),lastNotice:op.lastNotice,retained:op.retained,empty:op.empty,unavailableImages:op.unavailableImages,...(op.retentionReason?{retentionReason:op.retentionReason}:{}),executionError:op.executionError&&typeof op.executionError.code==='string'&&typeof op.executionError.message==='string'?new BridgeError(op.executionError.code,op.executionError.message):null,running:null,executing:null};
 }
 try{
  if(safeFile()){
   const data=JSON.parse(fsImpl.readFileSync(file,'utf8'));if(Object.keys(data).some(k=>!['version','actions','revocations','accountOverrides'].includes(k))||data.version!==1||!Array.isArray(data.actions)||data.actions.length>maxActions)invalid('交付账本版本或形状不符');
   if(data.accountOverrides!==undefined){
    if(!data.accountOverrides||typeof data.accountOverrides!=='object'||Array.isArray(data.accountOverrides)||Object.entries(data.accountOverrides).some(([k,v])=>!['signature','qzone'].includes(k)||typeof v!=='string'||!/^[a-f0-9]{64}$/.test(v)))invalid('人工账号接管标记无效');
    Object.assign(accountOverrides,data.accountOverrides);
   }
   if(data.revocations!==undefined&&(!Array.isArray(data.revocations)||data.revocations.length>maxActions))invalid('交付撤回标记形状损坏');
   for(const r of data.revocations??[]){if(!r||Object.keys(r).some(k=>!['key','userId','messageId','isBot','at'].includes(k))||!keyOK(r.key)||!safe(r.userId)||!safe(r.messageId)||typeof r.isBot!=='boolean'||r.isBot&&r.userId!==botUserId||!Number.isFinite(r.at))invalid('交付撤回标记无效');const id=JSON.stringify([r.key,r.userId,r.messageId,r.isBot]);if(revocations.has(id))invalid('交付撤回标记重复');revocations.set(id,r);}
   let loadedBytes=0;
   for(const raw of data.actions){
    if(raw&&Object.keys(raw).some(k=>!['actionId','key','userId','messageId','fingerprint','createdAt','revision','status','dependencies','operations','effects'].includes(k)))invalid('交付action含未知元数据');
    if(!raw||!safe(raw.actionId)||!ownerOK(raw.key,raw.userId)||raw.messageId!==null&&!safe(raw.messageId)||typeof raw.fingerprint!=='string'||!/^[a-f0-9]{64}$/u.test(raw.fingerprint)||!Number.isFinite(raw.createdAt)||!Number.isSafeInteger(raw.revision)||raw.revision<1||!actionStates.has(raw.status)||!Array.isArray(raw.operations)||raw.operations.length>maxOperations||records.has(raw.actionId))invalid('交付action状态损坏');
    const s={actionId:raw.actionId,key:raw.key,userId:raw.userId,messageId:raw.messageId,fingerprint:raw.fingerprint,createdAt:raw.createdAt,revision:raw.revision,status:raw.status,dependencies:dependenciesFor(raw,raw.dependencies),operations:new Map(),effects:new Map()};
    for(const data of raw.operations){if(Object.keys(data).some(k=>!['command','execution','frames','preview','lastNotice','retained','empty','unavailableImages','executionError','retentionReason'].includes(k)))invalid('交付操作含未知元数据');const op=readOperation(data),k=normalize(op.command);for(const frame of op.frames)loadedBytes+=frameBytes(frame);if(loadedBytes>maxRetainedBytes)invalid('既有交付载荷超出当前上限');if(s.operations.has(k))invalid('同一交付操作重复');s.operations.set(k,op);}if(raw.effects!==undefined&&!Array.isArray(raw.effects))invalid('副作用事实列表无效');
    for(const data of raw.effects??[]){const effect=readEffect(data,{hasSecret});if(s.effects.has(effect.key))invalid('副作用事实重复');s.effects.set(effect.key,effect);loadedBytes+=effectBytes(effect);}
    if(s.operations.size+s.effects.size>maxOperations||loadedBytes>maxRetainedBytes)invalid('既有副作用事实超出当前容量');records.set(s.actionId,s);scopes.add(s);
   }expire();fsImpl.chmodSync(file,0o600);
  }
 }catch(e){if(e instanceof BridgeError)throw e;invalid('持久交付账本无法读取，拒绝丢失既有执行事实');}
 function serialFrame(f){
  // Validate live state without converting in-flight facts before writing them.
  readFrame(f);const payload=f.state==='confirmed'?{}:{...(f.text!==undefined?{text:f.text}:{}),...(f.image!==undefined?{image:typeof f.image==='string'?f.image:{kind:f.image.kind,data:f.image.data}}:{})};
  if(hasSecret(payload.text)||hasSecret(typeof payload.image==='string'?payload.image:payload.image?.data))return {kind:f.kind,state:'unavailable',bytes:0};
  return {kind:f.kind,state:f.state,bytes:f.state==='confirmed'?0:frameBytes(f),...payload,...(safe(f.ackMessageId)?{ackMessageId:f.ackMessageId}:{})};
 }
 function serializeChecked(){
  let bytes=0;
  for(const s of records.values())for(const [k,op] of s.operations)if(k!==normalize(op.command))invalid('交付操作键与原命令不一致');
  const actions=[...records.values()].map(s=>({actionId:s.actionId,key:s.key,userId:s.userId,messageId:s.messageId,fingerprint:s.fingerprint,createdAt:s.createdAt,revision:s.revision,status:s.status,dependencies:s.dependencies,...(s.effects.size?{effects:[...s.effects.values()].map(effect=>{const value=serializeEffect(effect,{hasSecret});bytes+=effectBytes(effect);return value;})}:{}),operations:[...s.operations.values()].map(op=>{
   readOperation(op);if(hasSecret(op.command))invalid('交付命令含配置凭证，不能持久化');
   for(const frame of op.frames)bytes+=frameBytes(frame);const frames=op.frames.map(serialFrame),filtered=frames.filter((f,i)=>f.state==='unavailable'&&op.frames[i].state!=='unavailable');
   return {command:op.command,execution:op.execution,frames,preview:hasSecret(op.preview)?'':op.preview.slice(0,2000),lastNotice:hasSecret(op.lastNotice)?null:op.lastNotice,retained:op.retained&&!filtered.length,empty:op.empty,unavailableImages:op.unavailableImages+filtered.filter(f=>f.kind==='image').length,...(filtered.length?{retentionReason:'private-resource'}:op.retentionReason?{retentionReason:op.retentionReason}:{}),...(op.executionError?{executionError:{code:String(op.executionError.code??'BACKEND_UNREACHABLE'),message:hasSecret(op.executionError.message)?'后台执行结果未确认':String(op.executionError.message??'后台执行结果未确认')}}:{})};
  })}));
  if(actions.length>maxActions||actions.some(a=>a.operations.length+(a.effects?.length??0)>maxOperations)||bytes>maxRetainedBytes)limited('持久交付缓存已达上限，未丢弃原事实');
  const view={version:1,actions,...(revocations.size?{revocations:[...revocations.values()]}:{}),...(Object.keys(accountOverrides).length?{accountOverrides:{...accountOverrides}}:{})};
  // Normalization, global validation, secret filtering and unfiltered retained-byte accounting
  // above still run on every call; only the JSON byte encoding of the normalized view is cached.
  const data=encoder.encode(view,{retainedBytes:bytes});if(data.length>maxStateBytes)limited('持久交付状态文件已达上限');return data;
 }
 function serialize(){try{return serializeChecked();}catch(error){encoder.clear();throw error;}}
 function bytesForCommit(){applyRevocations();if(!writable)invalid('持久交付账本写入已失效');return serialize();}
 function writeFailed(){writable=false;encoder.clear();invalid('持久交付状态写入失败，不能开始新的执行或发送');}
 function writeJournal(){
  const data=bytesForCommit();
  try{writer.writeSync(data);return true;}catch{writeFailed();}
 }
 function ownedScope(scope){if(!scopes.has(scope)||records.get(scope.actionId)!==scope)invalid('不是本账本持有的交付scope');}
 function checkpoint(scope){ownedScope(scope);return writeJournal();}
 function checkpointAsync(scope){
  try{
   ownedScope(scope);const data=bytesForCommit();
   try{
    // The writer copies immediately. Do not retain this full encoded buffer while it commits.
    // Injected fs functions keep their real fault behavior; never serialize or ignore them.
    if(fsImpl===fs)return writer.write(data).then(()=>true,writeFailed);
    writer.writeSync(data);return Promise.resolve(true);
   }catch{writeFailed();}
  }catch(error){return Promise.reject(error);}
 }
 function allFrames(s){return [...s.operations.values()].flatMap(op=>op.frames).concat([...s.effects.values()].flatMap(effect=>effect.message?.frames??[]));}
 function references(s){return allFrames(s).filter(f=>safe(f.ackMessageId)).map(f=>({key:s.key,userId:s.userId,messageId:f.ackMessageId}));}
 function messageSummary(effect){const frames=effect.message.frames.filter(f=>!f.notice),count=state=>frames.filter(f=>f.state===state).length;return {type:'message',kind:effect.kind,label:effect.kind==='sticker'?'表情':'普通消息',total:frames.length,confirmed:count('confirmed'),pending:count('pending'),failed:count('failed'),unknown:count('unknown')+count('in-flight'),unavailable:count('unavailable'),rejectedImages:effect.message.metadata.rejectedImages??0,complete:frames.every(f=>f.state==='confirmed')&&!(effect.message.metadata.rejectedImages??0)};}
 function matching(s,event,{command,includeComplete=false}={}){
  const ref=frames=>!event.replyTo||s.messageId===event.replyTo||frames.some(f=>f.ackMessageId===event.replyTo),matches=[];
  for(const [key,op] of s.operations)if(ref(op.frames)&&(command===undefined||normalize(command)===key)&&(includeComplete||!complete(op)))matches.push({scope:s,key,op});
  if(command===undefined)for(const [key,effect] of s.effects)if(effect.message&&ref(effect.message.frames)&&(includeComplete||!messageSummary(effect).complete))matches.push({type:'message',scope:s,key,effect});
  return matches;
 }
 function matchFacts(m){return m.type==='message'?messageSummary(m.effect):{command:m.op.command,...summary(m.op)};}
 function makeSelection(event,s,matches){const selection=Object.freeze({});selections.set(selection,{scope:s,revision:s.revision,inputHash:inputHash(event),key:event.key,userId:event.userId,matches});return selection;}
 function anchors(event){return [...records.values()].filter(s=>s.key===event.key&&(s.messageId===event.replyTo||allFrames(s).some(f=>f.ackMessageId===event.replyTo)));}
 function retireScopes(list,reason){let actions=0;const refs=[];for(const s of new Set(list))if(s.status==='active'){s.status=reason;s.revision++;actions++;refs.push(...references(s));}if(actions){encoder.clear();checkpoint(list[0]);}return {actions,references:refs};}
 function effectRecord(lease,{late=false}={}){
  const own=effectLeases.get(lease);if(!own)invalid('不是本账本私有副作用租约');expire();
  const {scope,effect,revision}=own;
  if(records.get(scope.actionId)!==scope||scope.effects.get(effect.key)!==effect)denied('expired-effect');
  if(!late)checkScope(scope,revision);if(!writable)invalid('副作用账本写入已失效');return own;
 }
 return {
  accountOverrides:()=>({...accountOverrides}),
  reserveEffect(request,{kind,input}={}){
   const b=binding(request);if(b.mode!=='fresh')denied('effect-resume-not-selected');
   const guard=secretGuard(request),key=effectKey(kind,input,{hasSecret:guard}),hadScope=Boolean(b.scope||records.has(b.meta?.actionId));
   if(revocations.size>=maxActions)limited('撤回标记已满，不开始新副作用');if(!writable)invalid('副作用账本写入已失效');
   const scope=this.scope(request);let effect=scope.effects.get(key);
   if(!effect){
    if(scope.operations.size+scope.effects.size>=maxOperations)limited('原action操作容量已满');
    effect={key,kind,inputHash:key.slice(kind.length+1),state:'not-started',result:null};scope.effects.set(key,effect);
    const field=trackAccountOverrides&&kind==='account-control'?{signature_set:'signature',qzone_publish:'qzone'}[input?.operation]:null;
    if(field)accountOverrides[field]=digest([scope.actionId,key]);
    try{checkpoint(scope);}catch(error){if(writable){scope.effects.delete(key);if(!hadScope&&!scope.effects.size&&!scope.operations.size){records.delete(scope.actionId);scopes.delete(scope);b.scope=null;}}throw error;}
   }
   const lease=Object.freeze({});effectLeases.set(lease,{scope,effect,revision:scope.revision,hasSecret:secretGuard(request)});return lease;
  },
  describeEffect(lease){const {effect}=effectRecord(lease);return {kind:effect.kind,state:effect.state,result:structuredClone(effect.result)};},
  startEffect(lease){const {scope,effect}=effectRecord(lease);if(effect.state!=='not-started')invalid('已有副作用不能再次开始');effect.state='in-flight';checkpoint(scope);},
  settleEffect(lease,value){
   if(!value||Object.keys(value).some(k=>!['state','result'].includes(k))||!['returned','unconfirmed'].includes(value.state))invalid('副作用返回事实无效');
   const {scope,effect,hasSecret:guard}=effectRecord(lease,{late:true});
   if(effect.message)invalid('消息交付只能由真实逐帧ACK确认');
   if(!['in-flight','unconfirmed','returned'].includes(effect.state))invalid('没有开始过原副作用');
   const candidate=readEffect({...effect,state:value.state,result:value.state==='returned'?value.result:null},{hasSecret:guard,loading:false});
   if(value.state==='unconfirmed'&&value.result!==undefined)invalid('未确认副作用不能含成功结果');
   if(effect.state==='returned'){if(JSON.stringify(effect)!==JSON.stringify(candidate))invalid('不能覆盖或降级已确认副作用');return;}
   Object.assign(effect,candidate);try{checkpoint(scope);}catch(error){effect.state='unconfirmed';effect.result=null;throw error;}
  },
  reserveMessage(request,{kind,packets,metadata}={}){
   const b=binding(request),hadScope=Boolean(b.scope||records.has(b.meta?.actionId));assertRuntimeInput(request,{packets,metadata});
   const plan=createMessageRecord(kind,packets,metadata,{hasSecret:secretGuard(request)}),scope=this.scope(request);
   if(kind==='sticker'&&[...scope.effects.values()].some(e=>e.kind==='sticker'&&e.message&&e.message.planHash!==plan.planHash))throw new BridgeError('RATE_LIMITED','原请求已有表情计划，不能切换目标重复发送');
   const key=effectKey(kind,{planHash:plan.planHash}),existed=scope.effects.has(key),lease=this.reserveEffect(request,{kind,input:{planHash:plan.planHash}}),own=effectRecord(lease);
   if(own.effect.message){if(own.effect.message.planHash!==plan.planHash)invalid('不能替换原消息计划');return lease;}
   if(own.effect.state!=='not-started')invalid('既有消息缺少可核实原帧');own.effect.message=plan;
   try{checkpoint(scope);}catch(error){if(writable){delete own.effect.message;if(!existed)scope.effects.delete(key);if(!hadScope&&!scope.operations.size&&!scope.effects.size){records.delete(scope.actionId);scopes.delete(scope);b.scope=null;}try{writeJournal();}catch{}}throw error;}return lease;
  },
  findStickerMessage(request,id){const b=binding(request);if(b.mode!=='fresh')denied('message-resume-not-selected');const scope=b.scope??records.get(b.meta?.actionId);if(!scope)return null;checkScope(scope,b.revision??scope.revision);for(const effect of scope.effects.values())if(effect.kind==='sticker'&&effect.message?.metadata.id===id){const lease=Object.freeze({});effectLeases.set(lease,{scope,effect,revision:scope.revision,hasSecret:secretGuard(request)});return lease;}return null;},
  describeMessage(lease){const {effect}=effectRecord(lease);if(!effect.message)invalid('不是消息帧效果');return {kind:effect.kind,state:effect.state,planHash:effect.message.planHash,result:structuredClone(effect.result),metadata:structuredClone(effect.message.metadata),frames:effect.message.frames.map(({segments,...f})=>structuredClone(f))};},
  messageFrame(lease,index){const {effect}=effectRecord(lease);if(!Number.isSafeInteger(index)||!effect.message?.frames[index])invalid('不是原消息帧');return structuredClone(effect.message.frames[index]);},
  startMessageFrame(lease,index){const own=effectRecord(lease),frame=own.effect.message?.frames[index];if(!frame||!['pending','failed'].includes(frame.state))invalid('原消息帧不允许再发送');frame.state='in-flight';frame.attemptId=randomUUID();own.effect.state='in-flight';checkpoint(own.scope);const attempt=Object.freeze({});messageAttempts.set(attempt,{...own,frame,attemptId:frame.attemptId});return attempt;},
  confirmMessageFrame(attempt,messageId,{onAccepted}={}){
   const own=messageAttempts.get(attempt);if(!own||records.get(own.scope.actionId)!==own.scope||!allFrames(own.scope).includes(own.frame)||own.frame.attemptId!==own.attemptId)invalid('不是原物理发送尝试');
   const id=typeof messageId==='number'&&Number.isFinite(messageId)?String(messageId):messageId;if(!safe(id)||own.hasSecret(id))throw new BridgeError('ONEBOT_ACTION_FAILED','平台缺少真实ACK，当前帧未确认');
   const frame=own.frame;if(frame.state==='confirmed'){if(frame.ackMessageId!==id)invalid('不能更改已确认ACK');return false;}
   if(!this.assertAcknowledgement(own.scope,frame,id)){frame.state='unknown';frame.ackMessageId=id;checkpoint(own.scope);throw new BridgeError('ONEBOT_ACTION_FAILED','平台ACK归属冲突，当前帧未确认');}
   if(!['in-flight','unknown'].includes(frame.state))invalid('原消息没有待确认尝试');frame.ackMessageId=id;frame.state='confirmed';delete frame.segments;let callbackError;try{onAccepted?.();}catch(error){callbackError=error;}checkpoint(own.scope);if(callbackError)throw callbackError;return true;
  },
  failMessageFrame(attempt,{knownRejected=false}={}){const own=messageAttempts.get(attempt);if(!own||own.frame.attemptId!==own.attemptId||records.get(own.scope.actionId)!==own.scope)invalid('不是原发送失败尝试');if(own.frame.state==='in-flight'){own.frame.state=knownRejected?'failed':'unknown';checkpoint(own.scope);}},
  reserveMessageNotice(lease,text){const {scope,effect}=effectRecord(lease),message=effect.message;if(!message||typeof text!=='string'||!text||text.length>2000||hasSecret(text))invalid('部分交付说明无效');if(message.lastNotice===text||message.frames.filter(f=>f.notice).length>=32)return null;const previous=message.lastNotice,index=message.frames.length;message.frames.push({state:'pending',segments:[{type:'text',data:{text}}],imageCount:0,resource:'inline',notice:true});message.lastNotice=text;try{checkpoint(scope);}catch(error){message.frames.pop();if(previous===undefined)delete message.lastNotice;else message.lastNotice=previous;throw error;}return index;},
  completeMessage(lease){const {scope,effect}=effectRecord(lease),message=effect.message;if(!message||message.frames.some(f=>!f.notice&&f.state!=='confirmed'))invalid('原数据消息尚未全部确认');const frames=message.frames.filter(f=>!f.notice),result=effect.kind==='send'?{ok:true,sent:frames.map(f=>f.ackMessageId),imagesSent:frames.reduce((n,f)=>n+f.imageCount,0),rejectedImages:message.metadata.rejectedImages}:{ok:true,sent:1,id:message.metadata.id,tags:message.metadata.tags};effect.state='returned';effect.result=result;try{checkpoint(scope);}catch(error){effect.state='unconfirmed';effect.result=null;throw error;}return structuredClone(result);},
  assertBound(request){const b=binding(request);if(b.scope)checkScope(b.scope,b.revision);if(!writable)invalid('持久交付账本写入已失效');return true;},
  sources(request){const b=binding(request);if(b.scope)checkScope(b.scope,b.revision);return structuredClone(b.scope?.dependencies??b.dependencies);},
  deliveryFact(request,command,messageId){this.assertOperation(request,command);const s=this.scope(request),op=s.operations.get(normalize(command));if(!op||!op.frames.some(f=>f.state==='confirmed'&&f.ackMessageId===messageId))invalid('补送缺少原结果真实ACK');return {key:s.key,userId:s.userId,messageId:s.messageId,actionId:s.actionId,command:op.command,dependencies:structuredClone(s.dependencies)};},
  selectionInfo(selection,event){const c=selections.get(selection);if(!c||inputHash(event)!==c.inputHash)invalid('补送选择不属于当前准入');checkScope(c.scope,c.revision);return {actionId:c.scope.actionId,key:c.scope.key,userId:c.scope.userId,messageId:c.scope.messageId};},
  isSafeAcknowledgement(messageId,request){return safe(messageId)&&!secretGuard(request)(messageId);},
  assertAcknowledgement(scope,frame,messageId,request){if(!safe(messageId)||secretGuard(request)(messageId))throw new BridgeError('ONEBOT_ACTION_FAILED','平台ACK内容无效，不能持久确认');if(!scopes.has(scope)||!allFrames(scope).includes(frame))invalid('ACK不是宿主持有的帧');for(const s of records.values())if(s.key===scope.key)for(const f of allFrames(s))if(f!==frame&&f.ackMessageId===messageId)return false;return true;},
  hasAcknowledgement(key,messageId){return [...records.values()].some(s=>s.key===key&&allFrames(s).some(f=>f.ackMessageId===messageId));},
  controlCandidates(event){
   expire();if(!ownerOK(event?.key,event.userId))return {ambiguous:false,candidates:[]};if(event.replyTo&&new Set(anchors(event).map(s=>s.actionId)).size>1)return {ambiguous:true,candidates:[]};
   const candidates=[];for(const s of records.values()){
    if(s.key!==event.key||s.userId!==event.userId||s.status!=='active')continue;
    const matches=matching(s,event,{includeComplete:Boolean(event.replyTo)});
    if(matches.length)candidates.push({actionId:s.actionId,messageId:s.messageId,text:matches.map(m=>m.type==='message'?messageSummary(m.effect).label:m.op.command).join('、'),selection:makeSelection(event,s,matches)});
   }return {ambiguous:false,candidates};
  },
  inspectAdmission(event){
   if(!ownerOK(event?.key,event.userId)||!safe(event.messageId))return {duplicate:false,collision:false,references:[],userIds:[]};expire();
   const found=[...records.values()].filter(s=>s.key===event.key&&(s.dependencies.some(d=>d.kind==='message'&&d.messageId===event.messageId)||references(s).some(r=>r.messageId===event.messageId)));
   if(!found.length)return {duplicate:false,collision:false,references:[],userIds:[]};const exact=found.every(s=>s.userId===event.userId&&s.messageId===event.messageId&&s.fingerprint===identityHash({key:event.key,userId:event.userId,messageId:event.messageId,text:String(event.text??'')}));
   if(exact)return {duplicate:true,collision:false,references:[],userIds:[event.userId]};const result=retireScopes(found,'cancelled');return {duplicate:true,collision:true,...result,userIds:[...new Set(found.map(s=>s.userId))]};
  },
  bindFresh(request,{dependencies=[]}={}){
   const meta=original(request),deps=dependenciesFor(meta,dependencies);expire();if(deps.some(revokedSource))denied('source-recalled');const existing=records.get(meta.actionId);if(existing&&!same(meta,existing))invalid('同一action的原始身份发生变化');if(existing&&existing.status!=='active')denied(existing.status);bindings.set(request,{mode:'fresh',meta,dependencies:deps,scope:existing??null,revision:existing?.revision??1});
  },
  scope(request){const b=binding(request);if(b.scope){checkScope(b.scope,b.revision);return b.scope;}expire();let s=records.get(b.meta.actionId);if(s&&!same(b.meta,s))invalid('原action归属冲突');if(!s){if(records.size>=maxActions)limited('持久交付action容量已满');s={...b.meta,createdAt:now(),revision:1,status:'active',dependencies:b.dependencies,operations:new Map(),effects:new Map()};records.set(s.actionId,s);scopes.add(s);}b.scope=s;b.revision=s.revision;checkScope(s,b.revision);return s;},
  assertOperation(request,command){expire();if(revocations.size>=maxActions)limited('交付撤回标记已满，暂不开始新执行或发送');if(!writable)invalid('持久交付账本写入已失效');if(typeof command!=='string'||!command.trim()||command.length>4096||secretGuard(request)(command))invalid('交付命令无效');const b=binding(request),s=this.scope(request),k=normalize(command);if(b.mode==='resume'&&!b.commands.includes(k))denied('unselected-operation');if(!s.operations.has(k)&&s.operations.size+s.effects.size>=maxOperations)limited('原action查询操作已达上限');return {resumeOnly:b.mode==='resume'};},
  checkpoint,checkpointAsync,
  select(event,{command,all=false,includeComplete=false}={}){
   expire();if(!ownerOK(event?.key,event.userId)||event.messageId!==null&&event.messageId!==undefined&&!safe(event.messageId)||typeof event.text!=='string')invalid('补送当前来源无效');
   if(event.replyTo){const anchors=[...records.values()].filter(s=>s.key===event.key&&(s.messageId===event.replyTo||allFrames(s).some(f=>f.ackMessageId===event.replyTo)));if(new Set(anchors.map(s=>s.actionId)).size>1)return {status:'ambiguous',candidates:[]};}
   const owned=[...records.values()].filter(s=>s.key===event.key&&s.userId===event.userId),matches=[];let blocked=false;
   for(const s of owned){const found=matching(s,event,{command,includeComplete});if(s.status!=='active'){if(found.length)blocked=true;continue;}matches.push(...found);}
   const candidates=matches.map(m=>({sourceMessageId:m.scope.messageId,createdAt:m.scope.createdAt,...matchFacts(m)}));
   if(!matches.length)return {status:blocked?'blocked':'missing',candidates};
   if(new Set(matches.map(m=>m.scope)).size>1||matches.length>1&&!all)return {status:'ambiguous',candidates};
   const selection=Object.freeze({}),s=matches[0].scope;selections.set(selection,{scope:s,revision:s.revision,inputHash:inputHash(event),key:event.key,userId:event.userId,matches});return {status:'selected',selection,candidates};
  },
  bindResume(request,selection){
   const c=selections.get(selection);if(!c)invalid('不是宿主补送选择');if(request.key!==c.key||request.message?.userId!==c.userId||inputHash({key:request.key,...request.message})!==c.inputHash)invalid('补送选择不属于当前消息');checkScope(c.scope,c.revision);
   if(c.matches.some(m=>m.type==='message'?c.scope.effects.get(m.key)!==m.effect:c.scope.operations.get(m.key)!==m.op))denied('changed-operation');
   const commands=c.matches.filter(m=>m.type!=='message').map(m=>m.key),effects=c.matches.filter(m=>m.type==='message').map(m=>m.key);
   bindings.set(request,{mode:'resume',scope:c.scope,revision:c.revision,commands,effects});return c.matches.filter(m=>m.type!=='message').map(m=>m.op.command);
  },
  selectedMessageEffects(request){const b=binding(request);if(b.mode!=='resume')invalid('补送必须绑定宿主私有恢复选择');checkScope(b.scope,b.revision);return b.effects.map(key=>{const effect=b.scope.effects.get(key);if(!effect?.message)denied('changed-effect');const lease=Object.freeze({});effectLeases.set(lease,{scope:b.scope,effect,revision:b.revision,hasSecret:secretGuard(request)});return lease;});},
  assertMessageResume(request,lease){const b=binding(request),own=effectRecord(lease);if(b.mode!=='resume'||b.scope!==own.scope||!b.effects.includes(own.effect.key))denied('unselected-effect');return true;},
  invalidateSource({key,userId,messageId,isBot=false,remember=false}){
   if(!keyOK(key)||!safe(userId)||!safe(messageId))return {actions:0,references:[]};
   const markerId=JSON.stringify([key,userId,messageId,isBot]);let remembered=false;
   if(remember&&(!isBot||userId===botUserId)&&!revocations.has(markerId)){
    expire();if(revocations.size>=maxActions){for(const s of records.values())if(s.status==='active'){s.status='cancelled';s.revision++;}writeJournal();limited('交付撤回标记已满，不能继续旧请求');}
    revocations.set(markerId,{key,userId,messageId,isBot,at:now()});remembered=true;encoder.clear();
   }
   const list=[...records.values()].filter(s=>s.key===key&&(isBot&&userId===botUserId&&references(s).some(r=>r.messageId===messageId)||s.dependencies.some(d=>d.messageId===messageId&&(isBot?userId===botUserId&&d.kind==='reply':d.kind==='message'&&d.userId===userId))));const result=retireScopes(list,'cancelled');if(remembered&&!result.actions)writeJournal();return result;
  },
  retire(selection,reason){if(!['cancelled','superseded'].includes(reason))invalid('原交付停止原因无效');const c=selections.get(selection);if(!c)invalid('不是宿主交付控制选择');checkScope(c.scope,c.revision);return retireScopes([c.scope],reason);},
  snapshot(request){const b=binding(request),s=b.scope??records.get(b.meta?.actionId);return {status:s?.status??'bound',...(s?{actionId:s.actionId,revision:s.revision}:{}),operations:s?[...s.operations.values()].map(summary):[],effects:s?[...s.effects.values()].map(effect=>({kind:effect.kind,state:effect.state})):[]};},
  assertRuntimeInput,
  protectRuntimeOperation(request,record,source){
   const b=binding(request);if(!b.scope||b.scope.operations.get(normalize(record.command))!==record)invalid('不是原请求后台记录');
   const contains=runtimeGuard(request),privateText=contains(source?.text);
   for(const frame of record.frames)if(privateText&&frame.kind==='text'||contains(frame.text)||contains(typeof frame.image==='string'?frame.image:frame.image?.data)){
    delete frame.text;delete frame.image;frame.bytes=0;frame.state='unavailable';record.retained=false;record.retentionReason='private-resource';
   }
   if(privateText||contains(record.preview))record.preview='';
   for(const name of ['executionError','preExecutionError'])if(contains(record[name]?.message))record[name]=new BridgeError(record[name].code,'后台执行信息含原请求凭据，已隐藏；不自动重新执行');
  },
  close(){writable=false;encoder.clear();return writer.close();},
  isWritable:()=>writable,
 };
}
