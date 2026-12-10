// Confirmed clarification questions retain revocable input sources independently.
import { BridgeError } from '../errors.js';
import { DOMAINS } from './catalog.js';
const safeId=v=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=128;
const fail=()=>{const e=new BridgeError('CONFIG_INVALID','原澄清问题已经结束、失效或归属不唯一，请重新确认');e.queryTopicBoundary=true;throw e;};
export function createPendingQuestions({context,now=()=>Date.now(),ttlMs=1200000,maxMembers=128,maxQuestions=8,maxAcks=16,maxDependencies=32}={}) {
 for(const n of [ttlMs,maxMembers,maxQuestions,maxAcks,maxDependencies])if(!Number.isSafeInteger(n)||n<1)throw new RangeError('question limits must be positive integers');
 const conversations=new Map(),watchers=new WeakMap(),sourceGuards=new WeakMap();let sequence=0;
 function notify(q,reason,exceptRequestId){for(const w of watchers.get(q)??[])if(!w.notified&&w.requestId!==exceptRequestId){w.notified=true;w.callback(reason);}}
 function retire(key,q,reason='question-invalidated') {
  if(q.invalidated)return false;q.invalidated=true;
  context?.invalidateReplyReferences?.(key,{requestId:q.requestId});notify(q,reason);return true;
 }
 function members(key,create=false){let m=conversations.get(key);if(!m&&create){m=new Map();conversations.set(key,m);}return m;}
 function member(key,userId,create=false) {
  const group=members(key,create);if(!group)return null;let m=group.get(userId);
  if(m)for(const [id,q] of m)if(now()-q.createdAt>=ttlMs){retire(key,q,'question-expired');m.delete(id);}
  if(!m&&create){m=new Map();group.set(userId,m);}
  if(create&&m){group.delete(userId);group.set(userId,m);while(group.size>maxMembers){const oldest=group.keys().next().value;for(const q of group.get(oldest).values())retire(key,q,'question-member-evicted');group.delete(oldest);}}
  return m;
 }
 const all=key=>[...(members(key)?.values()??[])].flatMap(m=>[...m.values()]).filter(q=>now()-q.createdAt<ttlMs);
 function ackMatches(key,q,messageId){const r=context?.replyReference?.(key,{userId:q.userId,messageId});return r?.status==='confirmed'&&r.kind==='clarify'&&r.requestId===q.requestId&&r.sourceMessageId===q.sourceMessageId;}
 function sourceActive(key,source) {
  if(source.kind==='reply') {const r=context?.replyReference?.(key,{userId:source.userId,messageId:source.messageId});return r?.status==='confirmed'&&r.kind==='clarify'&&r.requestId===source.requestId;}
  const ref=context?.requestReference?.(key,{userId:source.userId,messageId:source.messageId});
  if(ref&&['foreign','ambiguous'].includes(ref.status))return false;
  const seen=(context?.snapshot?.(key,{userId:source.userId}).recentTurns??[]).filter(t=>t.messageId===source.messageId);
  return seen.length<2&&!seen.some(t=>t.isBot||t.userId!==source.userId||(source.text&&t.text!==source.text));
 }
 function live(key,q,seen=new Set()) {
  if(!q||q.invalidated||q.ambiguous||seen.has(q.id))return false;
  const guard=sourceGuards.get(q);if(guard){let valid=false;try{const result=guard();if(result&&typeof result.then==='function')Promise.resolve(result).catch(()=>{});else valid=result===true;}catch{}if(!valid){retire(key,q,'question-source-invalidated');return false;}}
  if(now()-q.createdAt>=ttlMs||member(key,q.userId)?.get(q.id)!==q){retire(key,q,'question-evicted');return false;}
  seen.add(q.id);
  const ids=new Set([q.sourceMessageId,...q.ackMessageIds]);
  if(all(key).some(other=>other!==q&&(ids.has(other.sourceMessageId)||other.ackMessageIds.some(id=>ids.has(id))))){q.ambiguous=true;retire(key,q,'question-collision');return false;}
  const sources=[{kind:'message',userId:q.userId,messageId:q.sourceMessageId,text:q.text},...q.dependencies];
  if(!sources.every(s=>sourceActive(key,s))||!q.ackMessageIds.some(id=>ackMatches(key,q,id))){retire(key,q,'question-source-invalidated');return false;}
  if(q.choices.length&&!q.choices.some(c=>{const child=member(key,q.userId)?.get(c.id);return child?.revision===c.revision&&(!child.resolvedBy||q.resolvedBy===child.resolvedBy)&&live(key,child,new Set(seen));})){retire(key,q,'question-options-invalidated');return false;}
  return true;
 }
 function view(q){const {signature,...data}=q;return structuredClone(data);}
 function find(key,{userId,id,revision,requestId,previousRequestId}){const q=member(key,userId)?.get(id);if(!live(key,q)||q.revision!==revision||(q.resolvedBy&&q.resolvedBy!==requestId&&q.resolvedBy!==previousRequestId))fail();return q;}
 function dependencies(key,userId,input) {
  if(!Array.isArray(input))return null;const map=new Map();
  for(const raw of input){const s={key,userId,messageId:raw.messageId,kind:raw.kind??'message',...(raw.kind==='reply'?{requestId:raw.requestId}:{text:String(raw.text??'').slice(0,200)})};
   if(raw.key!==key||raw.userId!==userId||!safeId(s.messageId)||!['message','reply'].includes(s.kind)||(s.kind==='reply'&&!safeId(s.requestId)))return null;
   const identity=JSON.stringify([s.kind,s.messageId,s.requestId]);if(map.has(identity)&&JSON.stringify(map.get(identity))!==JSON.stringify(s))return null;map.set(identity,s);
  }
  return map.size<=maxDependencies?[...map.values()]:null;
 }
 return {
  record(key,input) {
   const {userId,requestId,sourceMessageId,ackMessageId}=input;
   if(input.assertSource!==undefined&&typeof input.assertSource!=='function')return null;
   if(!/^(?:group|private):[\da-zA-Z]+$/.test(String(key))||![userId,requestId,sourceMessageId,ackMessageId].every(safeId))return null;
   const ref=context?.replyReference?.(key,{userId,messageId:ackMessageId});
   if(ref?.status!=='confirmed'||ref.kind!=='clarify'||ref.requestId!==requestId||ref.sourceMessageId!==sourceMessageId||now()-ref.confirmedAt>=ttlMs)return null;
   const deps=dependencies(key,userId,input.dependencies??[]);if(!deps)return null;
   const data={userId,requestId,sourceMessageId,question:String(input.question??'').slice(0,200),text:String(input.text??'').slice(0,200),domain:DOMAINS.includes(input.domain)?input.domain:null,
    subject:Object.fromEntries(['role','uid','server'].filter(k=>safeId(input.subject?.[k])).map(k=>[k,input.subject[k]])),candidates:structuredClone(input.candidates??[]).slice(0,8),choices:structuredClone(input.choices??[]).slice(0,8),dependencies:deps,command:typeof input.command==='string'?input.command.slice(0,200):null};
   const {question:questionText,...identity}=data,records=member(key,userId,true),signature=JSON.stringify(identity),existing=[...records.values()].find(q=>q.requestId===requestId);
   if(existing){if(existing.signature!==signature){existing.ambiguous=true;retire(key,existing,'question-input-changed');return null;}if(existing.resolvedBy||!live(key,existing))return null;
    if(!existing.ackMessageIds.includes(ackMessageId)){existing.ackMessageIds.push(ackMessageId);existing.ackMessageIds=existing.ackMessageIds.slice(-maxAcks);existing.question=[existing.question,questionText].filter(Boolean).join('\n').slice(0,200);}return view(existing);}
   const q={...data,id:`question-${++sequence}`,revision:sequence,createdAt:ref.confirmedAt,ackMessageIds:[ackMessageId],signature,invalidated:false,ambiguous:false,resolvedBy:null};
   if(input.assertSource)sourceGuards.set(q,input.assertSource);
   const ids=new Set([sourceMessageId,ackMessageId]);for(const old of all(key))if(ids.has(old.sourceMessageId)||[...old.ackMessageIds,...old.dependencies.map(d=>d.messageId)].some(id=>ids.has(id))){old.ambiguous=true;q.ambiguous=true;retire(key,old,'question-collision');}
   records.set(q.id,q);while(records.size>maxQuestions){const id=records.keys().next().value;retire(key,records.get(id),'question-capacity-evicted');records.delete(id);}
   return live(key,q)?view(q):null;
  },
  snapshot(key,{userId}={}){return [...(member(key,userId)?.values()??[])].filter(q=>!q.resolvedBy&&live(key,q)).map(view);},
  reference(key,{userId,messageId}={}) {
   const matches=all(key).filter(q=>q.sourceMessageId===messageId||q.ackMessageIds.includes(messageId));if(!matches.length)return {status:'missing'};
   if(matches.length!==1||matches.some(q=>q.ambiguous))return {status:'ambiguous'};const q=matches[0];if(q.userId!==userId)return {status:'foreign'};
   if(!live(key,q))return {status:q.ambiguous?'ambiguous':'invalidated'};if(q.resolvedBy)return {status:'resolved'};return {status:'confirmed',question:view(q)};
  },
  assert(key,selector){find(key,selector);},
  describe(key,selector){return view(find(key,selector));},
  watch(key,selectors,callback) {
   const subscriptions=[];
   try {for(const selector of selectors){const q=find(key,selector),w={requestId:selector.requestId,callback,notified:false};let set=watchers.get(q);if(!set){set=new Set();watchers.set(q,set);}set.add(w);subscriptions.push([set,w]);}}
   catch(e){for(const [set,w] of subscriptions)set.delete(w);throw e;}
   return ()=>{for(const [set,w] of subscriptions)set.delete(w);};
  },
  resolve(key,selector){const q=find(key,selector);if(!safeId(selector.requestId))fail();q.resolvedBy=selector.requestId;notify(q,'question-resolved',selector.requestId);return q.id;},
  observe(event) {
   for(const q of all(event.key)){
    const source=[{kind:'message',userId:q.userId,messageId:q.sourceMessageId,text:q.text},...q.dependencies].filter(s=>s.messageId===event.messageId);
    if(q.ackMessageIds.includes(event.messageId)||source.some(s=>s.kind==='reply'||s.userId!==event.userId||s.text!==String(event.text??'').slice(0,200))){q.ambiguous=true;retire(event.key,q,'question-collision');}
   }
  },
  invalidate(key,selector={}) {
   const fields=Object.entries(selector).filter(([k,v])=>['userId','requestId','sourceMessageId','messageId'].includes(k)&&safeId(v));
   if(!fields.some(([k])=>k!=='userId')||(fields.some(([k])=>k==='sourceMessageId')&&!fields.some(([k])=>k==='userId')))return 0;
   let count=0;for(const q of all(key))if(!q.invalidated&&fields.every(([k,v])=>k==='messageId'?q.ackMessageIds.includes(v)||q.dependencies.some(d=>d.messageId===v):k==='sourceMessageId'?q.sourceMessageId===v||q.dependencies.some(d=>d.kind==='message'&&d.messageId===v):k==='requestId'?q.requestId===v||q.dependencies.some(d=>d.kind==='reply'&&d.requestId===v):q[k]===v)){if(retire(key,q))count++;}return count;
  },
 };
}
