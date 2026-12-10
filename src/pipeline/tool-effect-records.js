// Bounded data protocol only. Request/action authority stays in deliveryJournal.
import {createHash} from 'node:crypto';
import {BridgeError} from '../errors.js';
import {readMessageRecord,serializeMessageRecord,messageBytes} from './tool-message-records.js';
const kinds=new Set(['send','sticker','sticker-collect','kb-add','mark-read','account-control']);
const states=new Set(['not-started','in-flight','returned','unconfirmed']);
const invalid=()=>{throw new BridgeError('CONFIG_INVALID','副作用事实形状、状态或私有数据无效');};
const plain=v=>v!==null&&typeof v==='object'&&(Object.getPrototypeOf(v)===Object.prototype||Object.getPrototypeOf(v)===null);
const fields=(v,names)=>plain(v)&&Object.keys(v).every(k=>names.includes(k));
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const string=(v,max)=>typeof v==='string'&&v.length<=max;
const strings=(v,count,max)=>Array.isArray(v)&&v.length<=count&&v.every(s=>string(s,max));
const id=v=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=128||typeof v==='number'&&Number.isFinite(v);
const runtime=/^(?:__proto__|prototype|constructor|token|cookie|authorization|password|secret|prompt|requestId|actionId|sessionId|lease|signal|controller|promise)$/iu;
function canonical(value,{maxBytes,hasSecret=()=>false}){
 const stack=new Set();let nodes=0;
 function visit(v,depth){
  if(++nodes>10000||depth>12)invalid();
  if(typeof v==='string'){if(hasSecret(v))invalid();return v;}
  if(v===null||typeof v==='boolean')return v;
  if(typeof v==='number'){if(!Number.isFinite(v))invalid();return v;}
  if(typeof v!=='object'||!Array.isArray(v)&&!plain(v)||stack.has(v))invalid();
  stack.add(v);let result;
  if(Array.isArray(v)){if(Object.keys(v).length!==v.length)invalid();result=v.map(x=>visit(x,depth+1));}
  else {result={};for(const k of Object.keys(v).sort()){if(runtime.test(k)||hasSecret(k))invalid();result[k]=visit(v[k],depth+1);}}
  stack.delete(v);return result;
 }
 const copied=visit(value,0),encoded=JSON.stringify(copied);
 if(Buffer.byteLength(encoded)>maxBytes||hasSecret(encoded))invalid();return {copied,encoded};
}
export function effectKey(kind,input,options={}){
 if(!kinds.has(kind)||!plain(input))invalid();
 const {encoded}=canonical(input,{...options,maxBytes:65536});
 const inputHash=createHash('sha256').update(encoded).digest('hex');return `${kind}:${inputHash}`;
}
function resultFor(kind,value,hasSecret){
 const {copied:r}=canonical(value,{maxBytes:262144,hasSecret});
 if(!plain(r)||r.ok!==true)invalid();
 if(kind==='account-control'){if(!fields(r,['ok','operation','accountId','verified','details'])||!['profile_update','signature_set','avatar_set','online_status_set','group_card_set','qzone_publish','qzone_delete'].includes(r.operation)||!string(r.accountId,12)||!/^\d{5,12}$/.test(r.accountId)||typeof r.verified!=='boolean'||!plain(r.details)||Object.keys(r.details).some(k=>!['nickname','signature','sex','status','accepted','tid','visibility','imageCount','card','groupId'].includes(k)))invalid();}
 else if(kind==='mark-read'){if(!fields(r,['ok','seq'])||!integer(r.seq))invalid();}
 else if(kind==='kb-add'){
  const e=r.entry;if(!fields(r,['ok','added','entry'])||typeof r.added!=='boolean'||!fields(e,['id','term','aliases','tags','category'])||!id(e.id)||!string(e.term,80)||!e.term.trim()||!strings(e.aliases,8,262144)||!strings(e.tags,8,262144)||!string(e.category,40))invalid();
 }else if(kind==='sticker-collect'){
  if(!fields(r,['ok','collected'])||!Array.isArray(r.collected)||r.collected.length>8)invalid();
  for(const e of r.collected)if(!fields(e,['id','file','tags','desc','bytes','mime','source','addedAt','enabled','added'])||!id(e.id)||!string(e.file,200)||!strings(e.tags,12,262144)||!string(e.desc,300)||!integer(e.bytes)||!string(e.mime,100)||e.source!==undefined&&!string(e.source,100)||e.addedAt!==undefined&&!string(e.addedAt,100)||e.enabled!==undefined&&typeof e.enabled!=='boolean'||e.added!==undefined&&typeof e.added!=='boolean')invalid();
 }else if(kind==='send'){
  if(!fields(r,['ok','sent','imagesSent','rejectedImages'])||!Array.isArray(r.sent)||r.sent.length>256||!r.sent.every(id)||!integer(r.imagesSent)||!integer(r.rejectedImages))invalid();
 }else if(kind==='sticker'){
  if(!fields(r,['ok','sent','id','tags'])||![0,1].includes(r.sent)||!id(r.id)||!strings(r.tags,12,262144))invalid();
 }else invalid();
 return r;
}
export function readEffect(raw,{hasSecret=()=>false,loading=true}={}){
 if(!fields(raw,['key','kind','inputHash','state','result','message'])||!kinds.has(raw.kind)||typeof raw.inputHash!=='string'||!/^[0-9a-f]{64}$/u.test(raw.inputHash)||raw.key!==`${raw.kind}:${raw.inputHash}`||!states.has(raw.state))invalid();
 const result=raw.state==='returned'?resultFor(raw.kind,raw.result,hasSecret):null;
 if(raw.state!=='returned'&&raw.result!==null)invalid();
 if(raw.message!==undefined&&!['send','sticker'].includes(raw.kind))invalid();
 const message=raw.message===undefined?undefined:readMessageRecord(raw.message,raw.kind,{hasSecret,loading});
 if(message){
  if(effectKey(raw.kind,{planHash:message.planHash})!==raw.key)invalid();
  if(raw.state==='returned'){
   const frames=message.frames.filter(f=>!f.notice);
   if(frames.some(f=>f.state!=='confirmed'))invalid();
   const expected=raw.kind==='send'?{ok:true,sent:frames.map(f=>f.ackMessageId),imagesSent:frames.reduce((n,f)=>n+f.imageCount,0),rejectedImages:message.metadata.rejectedImages}:{ok:true,sent:1,id:message.metadata.id,tags:message.metadata.tags};
   if(canonical(result,{maxBytes:262144,hasSecret}).encoded!==canonical(expected,{maxBytes:262144,hasSecret}).encoded)invalid();
  }
 }
 return {key:raw.key,kind:raw.kind,inputHash:raw.inputHash,state:loading&&raw.state==='in-flight'?'unconfirmed':raw.state,result,...(message?{message}:{})};
}
export const effectBytes=record=>(record.result===null?0:Buffer.byteLength(JSON.stringify(record.result)))+(record.message?messageBytes(record.message):0);
export function serializeEffect(record,{hasSecret=()=>false}={}){const value=readEffect(record,{hasSecret,loading:false});if(value.message)value.message=serializeMessageRecord(value.message);return value;}
