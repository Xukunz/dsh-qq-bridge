// A packet is one physical platform message, never a sender's aggregate count.
import {createHash} from 'node:crypto';import {BridgeError} from '../errors.js';
const invalid=()=>{throw new BridgeError('CONFIG_INVALID','平台消息帧形状或状态无效');};
const plain=v=>v!==null&&typeof v==='object'&&(Object.getPrototypeOf(v)===Object.prototype||Object.getPrototypeOf(v)===null);
const fields=(v,keys)=>plain(v)&&Object.keys(v).every(k=>keys.includes(k));
const safe=v=>typeof v==='string'&&v.length>0&&v.length<=128&&v===v.trim();
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const frameStates=new Set(['pending','in-flight','confirmed','failed','unknown','unavailable']);
function meta(kind,v,hasSecret){
 if(kind==='send'){if(!fields(v,['rejectedImages'])||!integer(v.rejectedImages))invalid();return {rejectedImages:v.rejectedImages};}
 if(kind!=='sticker'||!fields(v,['id','tags'])||!safe(v.id)||!Array.isArray(v.tags)||v.tags.length>12||v.tags.some(t=>typeof t!=='string'||hasSecret(t))||hasSecret(v.id)||Buffer.byteLength(JSON.stringify(v))>262144)invalid();return {id:v.id,tags:[...v.tags]};
}
function packet(value){
 if(!Array.isArray(value)||!value.length||value.length>64)invalid();
 return value.map(s=>{if(!fields(s,['type','data']))invalid();const d=s.data;
  if(s.type==='text'&&fields(d,['text'])&&typeof d.text==='string'&&d.text.length<=32768)return {type:'text',data:{text:d.text}};
  if(s.type==='reply'&&fields(d,['id'])&&safe(d.id))return {type:'reply',data:{id:d.id}};
  if(s.type==='at'&&fields(d,['qq'])&&safe(d.qq))return {type:'at',data:{qq:d.qq}};
  if(s.type==='image'&&fields(d,['file'])&&typeof d.file==='string'&&/^(?:base64:\/\/|https?:\/\/)/iu.test(d.file))return {type:'image',data:{file:d.file}};
  invalid();
 });
}
export function createMessageRecord(kind,packets,metadata,{hasSecret=()=>false}={}){
 if(!['send','sticker'].includes(kind)||!Array.isArray(packets)||packets.length>256||kind==='sticker'&&packets.length!==1)invalid();
 const p=packets.map(packet),m=meta(kind,metadata,hasSecret),planHash=createHash('sha256').update(JSON.stringify([kind,p,m])).digest('hex');
 const frames=p.map(segments=>{const values=segments.flatMap(s=>Object.values(s.data)),privateData=values.some(v=>hasSecret(v)),reference=segments.some(s=>s.type==='image'&&/^https?:\/\//iu.test(s.data.file));return {state:'pending',segments,imageCount:segments.filter(s=>s.type==='image').length,resource:privateData?'private':reference?'reference':'inline'};});
 if(kind==='sticker'&&frames[0].imageCount!==1)invalid();return {planHash,metadata:m,frames};
}
export function readMessageRecord(raw,kind,{hasSecret=()=>false,loading=true}={}){
 if(!fields(raw,['planHash','metadata','frames','lastNotice'])||typeof raw.planHash!=='string'||!/^[a-f0-9]{64}$/u.test(raw.planHash)||!Array.isArray(raw.frames)||raw.frames.length>288||raw.lastNotice!==undefined&&(typeof raw.lastNotice!=='string'||raw.lastNotice.length>2000||hasSecret(raw.lastNotice)))invalid();
 const metadata=meta(kind,raw.metadata,hasSecret);let notices=0;
 const frames=raw.frames.map(f=>{
  if(!fields(f,['state','segments','imageCount','resource','ackMessageId','attemptId','notice'])||!frameStates.has(f.state)||!integer(f.imageCount)||f.imageCount>64||!['inline','reference','private'].includes(f.resource)||f.notice!==undefined&&f.notice!==true||f.ackMessageId!==undefined&&(!safe(f.ackMessageId)||hasSecret(f.ackMessageId))||f.attemptId!==undefined&&(!safe(f.attemptId)||hasSecret(f.attemptId)))invalid();
  if(f.notice&&++notices>32||f.state==='confirmed'&&!safe(f.ackMessageId)||!['pending','unavailable'].includes(f.state)&&!safe(f.attemptId))invalid();
  const segments=f.segments===undefined?undefined:packet(f.segments);
  if(segments&&segments.filter(s=>s.type==='image').length!==f.imageCount||f.state==='confirmed'&&segments||['pending','failed'].includes(f.state)&&!segments||!segments&&f.state==='in-flight'&&f.resource!=='private')invalid();
  if(loading&&segments&&segments.some(s=>Object.values(s.data).some(v=>hasSecret(v))))invalid();
  const state=loading?(f.state==='in-flight'?'unknown':['pending','failed'].includes(f.state)&&f.resource==='reference'?'unavailable':f.state):f.state;
  return {...f,state,...(segments&&state!=='unavailable'?{segments}:{}),...(state==='unavailable'?{segments:undefined}:{})};
 });
 if(frames.length-notices>256||kind==='sticker'&&frames.filter(f=>!f.notice).length!==1)invalid();
 return {planHash:raw.planHash,metadata,frames,...(raw.lastNotice!==undefined?{lastNotice:raw.lastNotice}:{})};
}
export function serializeMessageRecord(raw){
 return {...raw,frames:raw.frames.map(f=>{const value={...f};if(f.state==='confirmed'||f.resource==='private'){delete value.segments;if(f.state!=='confirmed')value.state=['in-flight','unknown'].includes(f.state)?'unknown':'unavailable';}return value;})};
}
export const messageBytes=record=>Buffer.byteLength(JSON.stringify(record));
