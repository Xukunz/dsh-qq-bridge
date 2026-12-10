// Social episodes never supply query identities, slots or global runtime authority.
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {BridgeError} from '../errors.js';
import {redactString} from '../log.js';
const validKey=v=>typeof v==='string'&&/^(?:group|private):(?:\d{5,12}|[a-fA-F0-9]{16,64})$/.test(v);
const safe=v=>typeof v==='string'&&v.length>0&&v.length<=128&&v===v.trim();
const clean=t=>String(t??'').trim().replace(/[，。！？,.!?；;\s]+$/gu,'');
const validOwner=(key,userId)=>validKey(key)&&safe(userId)&&(!key.startsWith('private:')||key.slice(8)===userId);
const revocationKey=(id,userId='*')=>JSON.stringify([id,userId]);
const fail=message=>{throw new BridgeError('CONFIG_INVALID',message);};
const hash=(key,m)=>createHash('sha256').update(JSON.stringify([key,m.userId,m.messageId,m.text??'',m.replyTo??null])).digest('hex');
function directive(event){
 if(event.mentionedOthers&&!event.mentionedSelf&&!event.mentioned)return null;
 const parts=clean(event.text).replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|'[^']*'|`[^`]*`/gu,'[引述]').split(/[，,；;。！？!?\n]+/u).map(clean).filter(Boolean),found=[];
 const subject='(?:这个话题|这话题|本话题|这段讨论|这个讨论|刚才的话题|这件事)';
 const close=new RegExp(`^${subject}(?:先|就|暂时)?(?:不聊(?:了)?|别(?:再)?(?:聊|接(?:话)?|提)(?:了)?|不要(?:再)?(?:聊|接(?:话)?|提)(?:了)?|到此为止|结束(?:了)?)$`,'u');
 const restore=new RegExp(`^${subject}(?:现在)?(?:可以|能)(?:继续|再)聊(?:了)?$`,'u');
 let reported=false;
 for(let i=0;i<parts.length;i++){
  if(/^(?:他说|她说|有人说|原话(?:是)?|例如|比如|举例|示例|样例)[：:]?$/u.test(parts[i]))reported=true;
  if(reported)continue;
  if(close.test(parts[i]))found.push('close-topic');else if(restore.test(parts[i]))found.push('restore-topic');
 }
 return found.length?{kind:found.at(-1),silent:found.length===parts.length}:null;
}
export function createSocialTopics({file,fsImpl=fs,now=()=>Date.now(),redact=t=>redactString(t,[]),botUserId='bot',openTtlMs=1200000,closedTtlMs=86400000,maxOpen=8,maxSources=8,maxObserved=40,log}={}){
 for(const n of [openTtlMs,closedTtlMs,maxOpen,maxSources,maxObserved])if(!Number.isSafeInteger(n)||n<1)throw RangeError('invalid social topic limit');
 if(maxSources<2)throw RangeError('social topics require human and ACK source slots');
 const topics=new Map(),observed=new Map(),revoked=new Map(),aliases=new Map(),captures=new WeakMap(),decisions=new WeakMap(),bound=new WeakMap();let writable=true;
 const text=t=>String(redact(String(t??''))).slice(0,200);
 const validSource=s=>s&&!isRevoked(s.key,s.messageId,s.userId)&&!s.revoked;
 function isRevoked(key,id,userId){const list=revoked.get(key);return list?.has(revocationKey(id))===true||userId!==undefined&&list?.has(revocationKey(id,userId))===true||[...topics.values()].some(t=>t.key===key&&t.sources.some(s=>s.revoked&&s.messageId===id&&(userId===undefined||s.userId===userId)));}
 function markRevoked(key,id,userId){let list=revoked.get(key);if(!list){list=new Map();revoked.set(key,list);}list.set(revocationKey(id,userId),now());}
 function prune(){
  for(const [id,t] of topics)if(now()-(t.closed?t.closedAt:t.lastAt)>=(t.closed?closedTtlMs:openTtlMs))topics.delete(id);
  for(const [key,list] of revoked){for(const [id,at] of list)if(now()-at>=Math.max(closedTtlMs,openTtlMs))list.delete(id);if(!list.size)revoked.delete(key);}
 }
 const own=(key,userId)=>{prune();return [...topics.values()].filter(t=>t.key===key&&t.userId===userId);};
 function human(t){return t.sources.filter(s=>s.kind==='human'&&validSource(s)).at(-1);}
 function snapshotTopic(t){return {id:t.id,key:t.key,userId:t.userId,closed:t.closed,ambiguous:t.ambiguous,revision:t.revision,createdAt:t.createdAt,lastAt:t.lastAt,closedAt:t.closedAt,sources:structuredClone(t.sources.filter(validSource))};}
 function persist(){
  if(!file||!writable)return false;const tmp=file+'.tmp';
  try{prune();fsImpl.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});fsImpl.writeFileSync(tmp,JSON.stringify({version:1,topics:[...topics.values()]}),{mode:0o600});fsImpl.renameSync(tmp,file);fsImpl.chmodSync(file,0o600);return true;}
  catch{writable=false;try{fsImpl.unlinkSync(tmp);}catch{}log?.warn?.('social-topic.persist-failed',{file,memoryOnly:true});return false;}
 }
 if(file){try{
  const data=JSON.parse(fsImpl.readFileSync(file,'utf8'));if(data.version!==1||!Array.isArray(data.topics))throw Error();
  for(const t of data.topics){
   if(!t||!safe(t.id)||!validOwner(t.key,t.userId)||typeof t.closed!=='boolean'||typeof t.ambiguous!=='boolean'||!Number.isSafeInteger(t.revision)||t.revision<1||![t.createdAt,t.lastAt].every(Number.isFinite)||(t.closed&&!Number.isFinite(t.closedAt))||!Array.isArray(t.sources)||t.sources.length>maxSources||topics.has(t.id))throw Error();
   const sources=t.sources.map(s=>{if(!s||!safe(s.messageId)||!safe(s.userId)||!['human','bot'].includes(s.kind)||typeof s.text!=='string'||!Number.isFinite(s.time))throw Error();return {key:t.key,userId:s.userId,messageId:s.messageId,kind:s.kind,text:text(s.text),time:s.time,revoked:s.revoked===true,...(s.kind==='bot'&&safe(s.sourceMessageId)?{sourceMessageId:s.sourceMessageId}:{})};});
   topics.set(t.id,{id:t.id,key:t.key,userId:t.userId,closed:t.closed,ambiguous:t.ambiguous,revision:t.revision,createdAt:t.createdAt,lastAt:t.lastAt,closedAt:t.closed?t.closedAt:null,sources});
  }prune();
 }catch(e){if(e.code!=='ENOENT')throw new BridgeError('CONFIG_INVALID','社交话题状态损坏，不能静默丢失边界');}}
 function current(key,message){if(!validOwner(key,message.userId))fail('话题成员不属于当前会话');const list=observed.get(key)??[],matches=list.filter(s=>s.messageId===message.messageId);const source=matches[0];if(matches.length!==1||!source.eligible||!validSource(source)||source.userId!==message.userId||source.hash!==hash(key,message))fail('当前话题来源没有宿主确认');return source;}
 function reference(key,userId,id){
  if(!id)return {status:'missing',topic:null,source:null};
  const matches=own(key,userId).filter(t=>t.sources.some(s=>s.messageId===id));
  if(matches.length>1)return {status:'ambiguous',topic:null,source:null};
  if(matches.length){const t=matches[0],source=human(t);const referenced=t.sources.find(s=>s.messageId===id);return {status:source&&validSource(referenced)?'confirmed':'unavailable',topic:t,source,referenceSource:referenced};}
  if(isRevoked(key,id,botUserId))return {status:'unavailable',topic:null,source:null};
  const foreign=[...topics.values()].filter(t=>t.key===key&&t.sources.some(s=>s.messageId===id));
  const alias=aliases.get(key)?.get(id),source=(observed.get(key)??[]).find(s=>s.messageId===id&&s.eligible&&validSource(s))??(alias&&!isRevoked(key,id)&&validSource(alias.source)?alias.source:null)??foreign.map(human).find(Boolean);
  return {status:source?'observed':'missing',topic:null,source:source??null,referenceSource:alias?{key,userId:botUserId,messageId:id,kind:'bot',text:'',time:alias.at,revoked:false,sourceMessageId:alias.source.messageId}:foreign.flatMap(t=>t.sources).find(s=>s.messageId===id)??source};
 }
 function addSource(t,source){
  if(t.sources.some(s=>s.messageId===source.messageId))return;
  t.sources.push({key:t.key,userId:source.userId,messageId:source.messageId,kind:source.kind,text:text(source.text),time:source.time,revoked:source.revoked===true,...(source.kind==='bot'&&safe(source.sourceMessageId)?{sourceMessageId:source.sourceMessageId}:{})});
  while(t.sources.length>maxSources){const lastHuman=t.sources.findLastIndex(s=>s.kind==='human'),lastBot=t.sources.findLastIndex(s=>s.kind==='bot');let index=t.sources.findIndex((s,i)=>i!==lastHuman&&i!==lastBot);if(index<0)index=0;t.sources.splice(index,1);}
 }
 function createTopic(key,userId,source,closedAt=null){
  const t={id:'social-'+randomUUID(),key,userId,closed:closedAt!==null,ambiguous:false,revision:1,createdAt:now(),lastAt:now(),closedAt,sources:[]};addSource(t,source);topics.set(t.id,t);
  const open=own(key,userId).filter(q=>!q.closed);while(open.length>maxOpen)topics.delete(open.shift().id);return t;
 }
 function getDecision(handle){const d=decisions.get(handle);if(!d)fail('不是宿主话题决定');return d;}
 function deny(reason){const e=new BridgeError('PERMISSION_DENIED','当前社交回复不符合话题边界');e.interactionBoundary=true;e.socialTopicBoundary=true;e.reason=reason;throw e;}
 function assertAllowed(request){
  const b=bound.get(request);if(!b)throw new BridgeError('AGENT_TOKEN_INVALID','社交话题未绑定到请求');
  b.assertOffline?.();
  if(['query','clarify'].includes(b.kind))return true;
  const d=b.decision;prune();
  if(!validSource(d.source)||now()-d.at>=openTtlMs||d.sourceIds.some(s=>isRevoked(d.key,s.messageId,s.userId)))deny('stale-topic-source');
  if(d.mode==='unavailable')deny('unavailable-topic');
  let t=d.topicId?topics.get(d.topicId):null;if(d.topicId&&!t)deny('expired-topic');
  if(t&&!human(t))deny('unavailable-topic');
  if(!t)t=own(d.key,d.userId).find(q=>q.closed&&q.sources.some(s=>s.messageId===d.source.messageId||d.replyTo&&s.messageId===d.replyTo));
  if(!b.invited&&(t?.closed||d.mode==='uncertain'))deny('closed-topic');return true;
 }
 const plain=v=>v!==null&&typeof v==='object'&&(Object.getPrototypeOf(v)===Object.prototype||Object.getPrototypeOf(v)===null);
 const fields=(v,allowed)=>plain(v)&&Object.keys(v).every(k=>allowed.includes(k));
 function checkOffline(v,r){
  if(!fields(v,['version','key','userId','messageId','text','kind','invited','decision'])||v.version!==1||v.key!==r.key||v.userId!==r.message.userId||v.messageId!==(r.message.messageId??null)||v.text!==String(r.message.text??'')||!['query','clarify','chat','direct'].includes(v.kind)||typeof v.invited!=='boolean')fail('恢复社交解释不属于原消息');
  const d=v.decision;if(d===null){if(!['query','clarify'].includes(v.kind))fail('恢复社交缺少来源');return;}
  if(!fields(d,['key','userId','hash','replyTo','at','kind','mode','topicId','source','sourceIds'])||d.key!==v.key||d.userId!==v.userId||d.hash!==hash(r.key,r.message)||d.replyTo!==(r.message.replyTo??null)||!Number.isFinite(d.at)||d.kind!==v.kind||!['query','new','linked','unavailable','uncertain'].includes(d.mode)||d.topicId!==null&&!safe(d.topicId))fail('恢复社交决定结构无效');
  const source=d.source;
  if(!fields(source,['key','userId','messageId','kind','text','time','revoked'])||source.key!==v.key||source.userId!==v.userId||source.messageId!==v.messageId||source.kind!=='human'||typeof source.text!=='string'||source.text.length>200||!Number.isFinite(source.time)||typeof source.revoked!=='boolean'||!Array.isArray(d.sourceIds)||d.sourceIds.length>32||d.sourceIds.some(s=>!fields(s,['messageId','userId'])||!safe(s.messageId)||!safe(s.userId)))fail('恢复社交来源无效');
 }
 function offlineGuard(assertActive){
  if(typeof assertActive!=='function')fail('恢复社交缺少宿主守卫');
  return ()=>{const result=assertActive();if(result&&typeof result.then==='function'){Promise.resolve(result).catch(()=>{});fail('恢复社交守卫必须同步');}if(result!==true)deny('offline-source-invalidated');};
 }
 return {
  observe(event,{eligible=false,control=false}={}){
   if(!validOwner(event.key,event.userId)||!safe(event.messageId)||event.userId===botUserId)return {recorded:false};
   const list=observed.get(event.key)??[],duplicate=list.some(s=>s.messageId===event.messageId)||[...topics.values()].some(t=>t.key===event.key&&t.sources.some(s=>s.messageId===event.messageId))||aliases.get(event.key)?.has(event.messageId);
   if(duplicate){markRevoked(event.key,event.messageId);for(const t of topics.values())if(t.key===event.key)for(const s of t.sources)if(s.messageId===event.messageId){s.revoked=true;s.text='';}persist();}
   list.push({key:event.key,userId:event.userId,messageId:event.messageId,text:eligible?text(event.text):'',kind:'human',time:now(),hash:hash(event.key,event),eligible,control:control===true,revoked:Boolean(duplicate)});while(list.length>maxObserved)list.shift();observed.set(event.key,list);return {recorded:eligible&&!duplicate};
  },
  inspectDuplicate(event){
   if(!validOwner(event.key,event.userId)||!safe(event.messageId))return {collision:false,userIds:[]};
   const observations=(observed.get(event.key)??[]).filter(s=>s.messageId===event.messageId);
   if(observations.length===1&&validSource(observations[0])&&observations[0].hash===hash(event.key,event))return {collision:false,userIds:[]};
   const sources=[...observations,...[...topics.values()].filter(t=>t.key===event.key).flatMap(t=>t.sources),...[...(aliases.get(event.key)?.values()??[])].map(a=>a.source)].filter(s=>s.messageId===event.messageId);
   const userIds=[...new Set(sources.filter(s=>s.kind==='human').map(s=>s.userId))];
   markRevoked(event.key,event.messageId);for(const s of sources){s.revoked=true;s.text='';}persist();
   return {collision:true,userIds};
  },
  capture({key,message}){
   const source=current(key,message),ref=reference(key,message.userId,message.replyTo),candidates=own(key,message.userId).filter(human),capture=Object.freeze({});
   captures.set(capture,{key,userId:message.userId,source,hash:hash(key,message),replyTo:message.replyTo??null,at:now(),reference:ref,candidates:candidates.map(t=>({id:t.id,sourceIds:t.sources.filter(s=>s.kind==='human'&&validSource(s)).map(s=>({messageId:s.messageId,userId:s.userId}))}))});
   return {capture,candidates:candidates.map(t=>({id:t.id,closed:t.closed,text:human(t).text,sourceMessageId:human(t).messageId})),reference:{status:ref.status,...(ref.topic?{topicId:ref.topic.id}:{})}};
  },
  select(capture,choice={}){
   const c=captures.get(capture);if(!c||!validSource(c.source)||now()-c.at>=openTtlMs)fail('话题捕获已经失效');
   if(Object.keys(choice).some(k=>!['kind','topicIds','newTopic'].includes(k))||!['chat','query','clarify','direct'].includes(choice.kind)||choice.topicIds!==undefined&&(!Array.isArray(choice.topicIds)||choice.topicIds.length!==1||!c.candidates.some(t=>t.id===choice.topicIds[0]))||choice.newTopic!==undefined&&choice.newTopic!==true||choice.newTopic&&choice.topicIds)fail('模型话题选择无效');
   if(c.source.control&&!['query','clarify'].includes(choice.kind))fail('请求控制输入不能成为社交决定');
   const ref=c.reference;let mode='new',topicId=choice.topicIds?.[0]??null;
   if(['query','clarify'].includes(choice.kind)){mode='query';c.source.query=true;}
   else if(ref.status==='confirmed'){if(choice.newTopic||topicId&&topicId!==ref.topic.id)fail('不能更换可信引用话题');topicId=ref.topic.id;mode='linked';}
   else if(['unavailable','ambiguous'].includes(ref.status))mode='unavailable';
   else if(topicId)mode='linked';
   else if(!choice.newTopic&&own(c.key,c.userId).some(t=>t.closed))mode='uncertain';
   const handle=Object.freeze({}),selected=c.candidates.find(t=>t.id===topicId);
   decisions.set(handle,{...c,kind:choice.kind,mode,topicId,sourceIds:[{messageId:c.source.messageId,userId:c.source.userId},...(selected?.sourceIds??[]),...(ref.referenceSource?[{messageId:ref.referenceSource.messageId,userId:ref.referenceSource.userId}]:[])]});return handle;
  },
  bind(request,decision,{kind,invited=false}={}){
   if(!safe(request.message.messageId)&&['query','clarify'].includes(kind)){if(decision||!validOwner(request.key,request.message.userId))fail('缺少平台ID的查询绑定无效');bound.set(request,{kind,invited:false,decision:null});return;}
   let d;if(decision)d=getDecision(decision);else if(['query','clarify'].includes(kind)){const c=this.capture({key:request.key,message:request.message});d=getDecision(this.select(c.capture,{kind}));}else fail('缺少宿主社交决定');
   if(d.key!==request.key||d.userId!==request.message.userId||d.hash!==hash(request.key,request.message)||d.kind!==kind)fail('社交决定不属于当前消息');bound.set(request,{kind,invited:invited===true,decision:d});
  },
  offlineView(request){
   const b=bound.get(request);if(!b)throw new BridgeError('AGENT_TOKEN_INVALID','社交话题未绑定到请求');b.assertOffline?.();const d=b.decision;
   const decision=d?{key:d.key,userId:d.userId,hash:d.hash,replyTo:d.replyTo,at:d.at,kind:d.kind,mode:d.mode,topicId:d.topicId,source:{key:d.source.key,userId:d.source.userId,messageId:d.source.messageId,kind:'human',text:text(d.source.text),time:d.source.time,revoked:d.source.revoked===true},sourceIds:structuredClone(d.sourceIds)}:null;
   const v={version:1,key:request.key,userId:request.message.userId,messageId:request.message.messageId??null,text:String(request.message.text??''),kind:b.kind,invited:b.invited,decision};checkOffline(v,request);return v;
  },
  deliverySources(request){
   // Exporting bound facts is independent of the current permission to speak.
   const b=bound.get(request);if(!b)throw new BridgeError('AGENT_TOKEN_INVALID','社交话题未绑定到请求');b.assertOffline?.();
   if(['query','clarify'].includes(b.kind)||!b.decision)return [];
   // Social context cannot borrow another member's identity or turn it into query authority.
   const sources=b.decision.sourceIds.filter(s=>s.userId===request.message.userId||s.userId===botUserId).map(s=>({kind:s.userId===botUserId?'reply':'message',key:request.key,userId:s.userId,messageId:s.messageId}));
   return [...new Map(sources.map(s=>[JSON.stringify(s),s])).values()];
  },
  bindOffline(request,{view,assertActive}={}){
   const guard=offlineGuard(assertActive);guard();checkOffline(view,request);const v=structuredClone(view);
   bound.set(request,{kind:v.kind,invited:v.invited,decision:v.decision,assertOffline:guard});
  },
  assertAllowed,
  delivered(request,{messageId,backendResult=false}={}){
   const b=bound.get(request);if(!b||!safe(String(messageId??'')))return false;const d=b.decision;if(!d||!validSource(d.source))return false;
   let map=aliases.get(d.key);if(!map){map=new Map();aliases.set(d.key,map);}const id=String(messageId);
   const previous=map.get(id),oldBot=[...topics.values()].filter(t=>t.key===d.key).flatMap(t=>t.sources).find(s=>s.kind==='bot'&&s.messageId===id);
   if(isRevoked(d.key,id,botUserId)||(observed.get(d.key)??[]).some(s=>s.messageId===id)||previous&&(previous.source.messageId!==d.source.messageId||previous.source.userId!==d.userId)||oldBot&&oldBot.sourceMessageId!==d.source.messageId){markRevoked(d.key,id);for(const t of topics.values())if(t.key===d.key)for(const s of t.sources)if(s.messageId===id){s.revoked=true;s.text='';}persist();return false;}
   map.set(id,{source:d.source,at:now()});while(map.size>maxObserved)map.delete(map.keys().next().value);
   if(backendResult||['query','clarify'].includes(b.kind))return false;
   let t=d.topicId?topics.get(d.topicId):own(d.key,d.userId).find(q=>q.sources.some(s=>s.messageId===d.source.messageId));
   if(d.topicId&&!t)return false;
   if(!t){try{assertAllowed(request);}catch{return false;}const closed=b.invited&&d.mode==='uncertain'?own(d.key,d.userId).filter(q=>q.closed):[];
    if(b.invited&&d.mode==='uncertain'&&!closed.length)return false;
    t=createTopic(d.key,d.userId,d.source,closed.length?Math.min(...closed.map(q=>q.closedAt)):null);d.topicId=t.id;}
   addSource(t,d.source);addSource(t,{key:d.key,userId:botUserId,messageId:id,kind:'bot',text:'',time:now(),revoked:false,sourceMessageId:d.source.messageId});if(!t.closed)t.lastAt=now();persist();return true;
  },
  control(event){
   const control=directive(event),empty={kind:null,silent:false,applied:0,ambiguous:false};if(!control||!validOwner(event.key,event.userId))return empty;
   let entry;try{entry=current(event.key,event);}catch{return empty;}entry.control=true;
   const ref=reference(event.key,event.userId,event.replyTo);let targets=[];
   if(event.replyTo){
    if(ref.topic&&ref.status==='confirmed')targets=[ref.topic];
    else if(!ref.topic&&control.kind==='close-topic'&&ref.source){const t=createTopic(event.key,event.userId,ref.source,now());if(ref.referenceSource&&validSource(ref.referenceSource))addSource(t,ref.referenceSource);targets=[t];}
   }else{
    const owned=own(event.key,event.userId);
    targets=owned.filter(t=>control.kind==='close-topic'?!t.closed:t.closed);
    if(control.kind==='close-topic'){
     const recent=(observed.get(event.key)??[]).filter(s=>s.userId===event.userId&&s.messageId!==event.messageId&&s.eligible&&!s.control&&!s.query&&validSource(s)&&now()-s.time>=0&&now()-s.time<openTtlMs),alreadyClosed=[];
     for(const source of recent){const known=owned.find(t=>t.sources.some(s=>s.messageId===source.messageId));if(known){if(known.closed&&!alreadyClosed.includes(known))alreadyClosed.push(known);continue;}const t=createTopic(event.key,event.userId,source,now());targets.push(t);}
     if(!targets.length)targets=alreadyClosed;
    }
   }
   const ambiguous=targets.length>1;if(ambiguous&&control.kind==='restore-topic')return {...control,applied:0,ambiguous:true,persisted:false};
   for(const t of targets){if(control.kind==='close-topic'){if(!t.closed){t.closed=true;t.closedAt=now();t.revision++;}t.ambiguous=ambiguous;}else{t.closed=false;t.closedAt=null;t.ambiguous=false;t.lastAt=now();t.revision++;}}
   return {...control,applied:targets.length,ambiguous,persisted:targets.length?persist():false};
  },
  invalidate({key,userId,messageId},{remember=true}={}){
   if(!validKey(key)||!safe(userId)||!safe(messageId))return 0;let count=0;
   for(const s of observed.get(key)??[])if(s.messageId===messageId&&s.userId===userId){s.revoked=true;s.text='';count++;}
   for(const t of topics.values())if(t.key===key)for(const s of t.sources)if(s.messageId===messageId&&s.userId===userId){s.revoked=true;s.text='';count++;}
   if(count||remember)markRevoked(key,messageId,userId);if(count)persist();return count;
  },
  recordBotReference({key=null,userId=null,sourceMessageId=null,messageId=null,text:botText=''}={}){
   prune();
   const fail=reason=>({ok:false,reason,persisted:false});
   if(!validKey(key)||!safe(userId)||!safe(String(messageId??''))||!safe(String(sourceMessageId??'')))return fail('invalid');
   const owner=String(userId), replyId=String(messageId), srcId=String(sourceMessageId);
   if(!validOwner(key,owner))return fail('invalid-owner');
   // Collision / namespace checks first: a real bot ACK may never alias a human message or another source.
   for(const t of topics.values()){if(t.key!==key)continue;for(const s of t.sources){
     if(s.messageId===replyId&&!(s.kind==='bot'&&s.sourceMessageId===srcId))return fail('ack-collision');
     if(s.messageId===srcId&&s.kind==='human'&&s.userId!==owner)return fail('foreign-source');
   }}
   for(const s of observed.get(key)??[])if(s.messageId===replyId)return fail('ack-collision');
   if(isRevoked(key,replyId,botUserId)||isRevoked(key,srcId,owner))return fail('revoked');
   // Genuine, owner-bound source only: observed eligible human source or a human source in the owner's topic.
   const observedSource=(observed.get(key)??[]).find(s=>s.messageId===srcId&&s.userId===owner&&s.eligible&&validSource(s));
   const owned=[...topics.values()].filter(t=>t.key===key&&t.userId===owner);
   const matches=owned.map(t=>({topic:t,source:t.sources.find(s=>s.kind==='human'&&s.messageId===srcId&&s.userId===owner&&validSource(s))})).filter(x=>x.source);
   if(!observedSource&&matches.length===0)return fail('source-unknown');
   const source=observedSource??matches[0].source;
   let map=aliases.get(key);if(!map){map=new Map();aliases.set(key,map);}
   const previous=map.get(replyId);
   if(previous&&(previous.source.messageId!==srcId||previous.source.userId!==owner))return fail('ack-collision');
   const oldBot=[...topics.values()].filter(t=>t.key===key).flatMap(t=>t.sources).find(s=>s.kind==='bot'&&s.messageId===replyId);
   if(oldBot&&oldBot.sourceMessageId!==srcId)return fail('ack-collision');
   // A closed topic is never reopened by an ACK: report it instead of restoring the source.
   const openTopic=matches.map(x=>x.topic).find(t=>!t.closed)??null;
   if(!openTopic&&matches.length>0&&matches.every(x=>x.topic.closed))return fail('topic-closed');
   map.set(replyId,{source:{...source},at:now()});while(map.size>maxObserved)map.delete(map.keys().next().value);
   if(openTopic){addSource(openTopic,{key,userId:botUserId,messageId:replyId,kind:'bot',text:'',time:now(),revoked:false,sourceMessageId:srcId});openTopic.lastAt=now();}
   // aliases is memory-only: persist() serializes topics, so only an attached topic can be durable.
   const persisted=openTopic?persist():false;
   return {ok:true,persisted:persisted===true,linked:openTopic?'topic':'alias',messageId:replyId,sourceMessageId:srcId};
  },
  snapshot(key,{userId}={}){return {topics:own(key,userId).map(snapshotTopic)};},
  isWritable:()=>writable,
 };
}
