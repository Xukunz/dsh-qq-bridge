// Model proposes IDs; only host observations can become request input sources.
import {createHash} from 'node:crypto';
import {BridgeError} from '../errors.js';
const fail=()=>{throw new BridgeError('CONFIG_INVALID','连续输入来源不存在、归属不唯一或已经失效');};
const identity=(key,message)=>createHash('sha256').update(JSON.stringify([key,message.userId,message.messageId,message.text??''])).digest('hex');
export function createContinuations({context,isExplicitCommand=()=>false,now=()=>Date.now(),maxAgeMs=15000,maxRecords=40,maxSources=4,maxText=200}={}) {
 for(const n of [maxAgeMs,maxRecords,maxSources,maxText])if(!Number.isSafeInteger(n)||n<1)throw new RangeError('continuation limits must be positive integers');
 const observations=new Map(),captures=new WeakMap(),pending=new Set(),handles=new WeakMap(),active=new Set();let closed=false;
 const retained=entry=>[...entry.sources,entry.current];
 const changed=entry=>{if(retained(entry).some(source=>source.revoked)&&entry.onRevoke&&!entry.notified){entry.notified=true;entry.onRevoke();}};
 function recordOf(handle){const entry=handles.get(handle);if(!entry||!entry.valid||closed||retained(entry).some(s=>s.revoked))fail();return entry;}
 function revoke({key,userId,messageId}) {
  if(typeof messageId!=='string'||!messageId)return 0;let count=0;const seen=new Set();
  for(const source of [...(observations.get(key)??[]),...[...pending,...active].flatMap(handle=>retained(captures.get(handle)??handles.get(handle)))]) {
   if(seen.has(source)||source.key!==key||source.userId!==userId||source.messageId!==messageId)continue;
   seen.add(source);if(!source.revoked){source.revoked=true;count++;}
  }
  for(const handle of active)changed(handles.get(handle));return count;
 }
 return {
  observe(event,{eligible=false}={}) {
   if(closed||typeof event.key!=='string'||typeof event.userId!=='string'||!event.userId)return;
   const list=observations.get(event.key)??[],text=String(event.text??''),id=event.messageId;
   // A duplicate can collide with a record retained only by an in-flight capture.
   const all=[...list,...[...pending,...active].flatMap(h=>retained(captures.get(h)??handles.get(h)))];
   const duplicates=typeof id==='string'&&id?all.filter(s=>s.key===event.key&&s.messageId===id):[];
   for(const previous of duplicates)revoke(previous);
   const usable=eligible&&typeof id==='string'&&id&&id.length<=128&&id===id.trim()&&text.trim()&&text.length<=maxText&&!event.replyTo&&!event.mentionedOthers&&!(event.imageFiles?.length)
    &&!text.trim().startsWith('/')&&!/^(?:例如|比如|举例|他说|她说|原话是)/u.test(text.trim())&&!/[“”「」『』"'`]|\[(?:图片|合并转发|卡片|文件|视频|语音)\]/u.test(text);
   list.push({key:event.key,userId:event.userId,messageId:typeof id==='string'?id:null,text:usable?text:'',hash:identity(event.key,event),time:now(),eligible:Boolean(usable),revoked:duplicates.length>0});
   while(list.length>maxRecords)list.shift();observations.set(event.key,list);
  },
  candidates({key,message}) {
   if(closed||message.replyTo||isExplicitCommand(message.text))return [];
   const list=observations.get(key)??[],matches=list.filter(s=>s.messageId===message.messageId),current=matches[0];
   if(matches.length!==1||current.revoked||current.hash!==identity(key,message))return [];
   const sources=[],capturedAt=now();
   for(let i=list.indexOf(current)-1;i>=0&&sources.length<maxSources;i--) {
    const source=list[i];if(source.userId!==message.userId)continue;
    const known=context?.requestReference?.(key,{userId:source.userId,messageId:source.messageId});
    if(!source.eligible||source.revoked||isExplicitCommand(source.text)||(known&&known.status!=='missing'))break;
    if(current.time-source.time<0||current.time-source.time>maxAgeMs||capturedAt-source.time>maxAgeMs||capturedAt-source.time<0)break;
    sources.unshift(source);
   }
   const result=sources.map(({key,userId,messageId,text,time})=>({key,userId,messageId,text,time}));
   if(sources.length){captures.set(result,{sources,current,hash:current.hash,key,userId:message.userId,capturedAt,valid:true});pending.add(result);}return result;
  },
  select({key,message,contextIds,candidates}) {
   const capture=captures.get(candidates);
   if(closed||!capture?.valid||!pending.has(candidates)||capture.hash!==identity(key,message)||capture.current.revoked||!Array.isArray(contextIds)||!contextIds.length||contextIds.length>maxSources||new Set(contextIds).size!==contextIds.length)fail();
   // Source eligibility belongs to the host snapshot shown to the classifier.
   // Model latency must not expire an eligible source; the pending capture itself
   // still has a bounded lifetime, and recalls/collisions are always rechecked.
   const elapsed=now()-capture.capturedAt;if(elapsed<0||elapsed>maxAgeMs)fail();
   const selected=contextIds.map(id=>capture.sources.find(s=>s.messageId===id));
   if(selected.some(s=>!s||s.revoked||capture.capturedAt-s.time>maxAgeMs||capture.capturedAt-s.time<0))fail();
   const sources=capture.sources.filter(s=>selected.includes(s)),handle=Object.freeze({});
   handles.set(handle,{key,userId:message.userId,messageId:message.messageId,current:capture.current,sources,valid:true,notified:false,onRevoke:null});active.add(handle);pending.delete(candidates);capture.valid=false;return handle;
  },
  derive(handle,{key,message}) {
   const previous=recordOf(handle),matches=(observations.get(key)??[]).filter(s=>s.messageId===message.messageId),current=matches[0];
   if(previous.key!==key||previous.userId!==message.userId||matches.length!==1||current.revoked||current.hash!==identity(key,message))fail();
   const derived=Object.freeze({});
   handles.set(derived,{key,userId:message.userId,messageId:message.messageId,current,sources:[...previous.sources],valid:true,notified:false,onRevoke:null});active.add(derived);return derived;
  },
  describe(handle){const entry=recordOf(handle);return {key:entry.key,userId:entry.userId,messageId:entry.messageId,sources:entry.sources.map(({key,userId,messageId,text,time})=>({key,userId,messageId,text,time}))};},
  assert(handle){recordOf(handle);},
  attach(handle,onRevoke){const entry=handles.get(handle);if(!entry?.valid||typeof onRevoke!=='function')fail();entry.onRevoke=onRevoke;changed(entry);},
  revoke,
  release(handle){const entry=handles.get(handle)??captures.get(handle);if(entry){entry.valid=false;entry.onRevoke=null;}active.delete(handle);pending.delete(handle);},
  close(){closed=true;for(const h of [...active,...pending]){const e=handles.get(h)??captures.get(h);e.valid=false;e.onRevoke=null;}active.clear();pending.clear();observations.clear();},
 };
}
