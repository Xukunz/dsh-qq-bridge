// Durable account-owned mood and single-use autonomous action grants. No member text/credentials.
import fs from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {commitLocalFile,assertLocalTarget} from '../pipeline/local-commit.js';
import {AUTONOMY_DEFAULTS,MOOD_BASELINE,HOUR,DAY,advanceMood,actionAllowed,quietNow,validateAutonomyPatch} from './autonomy-policy.js';

const copy=v=>structuredClone(v), hash=v=>createHash('sha256').update(typeof v==='string'?v:JSON.stringify(v)).digest('hex');
const safe=(v,n)=>typeof v==='string'&&v.length>0&&v.length<=n;
const deny=()=>{throw Object.assign(new Error('自主授权已失效或来源不符'),{code:'PERMISSION_DENIED'});};
const EFFECTS={praise:{joy:.12,amusement:.04},teasing:{amusement:.08},conflict:{frustration:.08,concern:.02},attack:{frustration:.08,concern:.02},correction:{concern:.05},repetition:{tiredness:.06}};
export function createAutonomyState({file,accountId,now=()=>Date.now(),fsImpl=fs,manualRevisions=()=>({}),initialPolicy={}}={}){
 if(!/^\d{5,12}$/.test(String(accountId)))throw new Error('自主状态需要绑定普通 QQ 账号');
 let writable=true,lastGate='not-started';const grants=new WeakMap();
 let state={version:1,accountId:String(accountId),revision:1,bornAt:now(),lastAt:now(),mood:{...MOOD_BASELINE},policy:{...copy(AUTONOMY_DEFAULTS),...validateAutonomyPatch(initialPolicy)},manual:{signature:false,qzone:false},manualRevisions:{},events:[],replayBefore:-1,reflections:[],actions:[],topics:[],lastInteractionAt:0,eventWeight:0};
 function persist(){
  if(!writable)throw new Error('自主状态不可写，已暂停');
  try{commitLocalFile(file,JSON.stringify(state),{fsImpl});}catch(error){writable=false;lastGate='state-unwritable';throw error;}
 }
 function prune(){
  state.reflections=state.reflections.filter(r=>now()-r.at<7*DAY).slice(-64);
  state.actions=state.actions.filter(a=>now()-a.at<30*DAY).slice(-128);
  state.topics=state.topics.filter(t=>now()-t.at<7*DAY).slice(-64);
 }
 function updateMood(){state.mood=advanceMood(state.mood,state.lastAt,now());state.lastAt=Math.max(state.lastAt,now());}
 try{
  assertLocalTarget(file,{fsImpl});
  const raw=fsImpl.readFileSync(file,'utf8');if(Buffer.byteLength(raw)>524288)throw new Error('oversize');
  const d=JSON.parse(raw);
  if(d.version!==1||d.accountId!==String(accountId)||!Number.isSafeInteger(d.revision)||d.revision<1||!Number.isFinite(d.lastAt)||!Number.isFinite(d.bornAt)||!Number.isFinite(d.replayBefore)||!Number.isFinite(d.eventWeight)||!Number.isFinite(d.lastInteractionAt)||!d.manual||typeof d.manual.signature!=='boolean'||typeof d.manual.qzone!=='boolean')throw new Error('invalid-state');
  if(!d.mood||Object.keys(MOOD_BASELINE).some(k=>!Number.isFinite(d.mood[k])||d.mood[k]<0||d.mood[k]>1))throw new Error('invalid-mood');
  if(d.manualRevisions!==undefined&&(!d.manualRevisions||typeof d.manualRevisions!=='object'||Array.isArray(d.manualRevisions)||Object.entries(d.manualRevisions).some(([k,v])=>!['signature','qzone'].includes(k)||typeof v!=='string'||!/^[a-f0-9]{64}$/.test(v))))throw new Error('invalid-manual-revisions');
  const {reflectionMinGapMs,callTokenReserve,actionGapMs,...editable}=d.policy??{};
  validateAutonomyPatch(editable);
  if(reflectionMinGapMs!==HOUR/2||callTokenReserve!==8192||actionGapMs!==4*HOUR||Object.keys(AUTONOMY_DEFAULTS).some(k=>!Object.hasOwn(d.policy,k)))throw new Error('invalid-policy');
  for(const [field,limit] of [['events',512],['reflections',64],['actions',128],['topics',64]])if(!Array.isArray(d[field])||d[field].length>limit)throw new Error('invalid-capacity');
  if(d.events.some(e=>!safe(e.id,64)||!Number.isFinite(e.at))||d.topics.some(e=>!safe(e.topic,80)||!Number.isFinite(e.at)))throw new Error('invalid-evidence');
  if(d.reflections.some(r=>!safe(r.id,64)||!Number.isFinite(r.at)||!Number.isFinite(r.tokens)||r.tokens<0||!['running','done','unknown','failed','cancelled'].includes(r.status)))throw new Error('invalid-reflection');
  if(d.actions.some(a=>!safe(a.id,64)||!Number.isFinite(a.at)||!['signature','qzone'].includes(a.action)||!['reserved','running','confirmed','accepted','unknown','failed','cancelled'].includes(a.status)||!safe(a.text,2000)||!safe(a.topic,80)||!/^[a-f0-9]{64}$/.test(a.contentHash)))throw new Error('invalid-action');
  state=d;state.manualRevisions??={};let recovered=false;
  for(const row of [...state.reflections,...state.actions])if(['reserved','running'].includes(row.status)){row.status='unknown';recovered=true;}
  prune();updateMood();if(recovered)persist();
 }catch(error){if(error.code==='ENOENT'){try{persist();}catch{}}else{writable=false;lastGate='state-corrupt';}}
 function syncManual(){
  if(!writable)return;const current=manualRevisions();let changed=false;
  for(const field of ['signature','qzone'])if(current[field]!==state.manualRevisions[field]){
   if(current[field]!==undefined&&!/^[a-f0-9]{64}$/.test(current[field]))throw new Error('人工接管账本无效');
   state.manual[field]=true;if(current[field]===undefined)delete state.manualRevisions[field];else state.manualRevisions[field]=current[field];changed=true;
  }
  if(changed){state.revision++;for(const a of state.actions)if(a.status==='reserved')a.status='cancelled';persist();}
 }
 try{syncManual();}catch{writable=false;lastGate='manual-state-unavailable';}
 function enabled(){try{syncManual();}catch{return false;}return writable&&state.policy.enabled;}
 function fail(reason){lastGate=reason;return null;}
 function checkedMutation(fn){if(!writable)throw new Error('自主状态不可写，已暂停');fn();persist();}
 function inputFor(a){return a.action==='signature'?{operation:'signature_set',signature:a.text}:{operation:'qzone_publish',content:a.text,visibility:'friends'};}
 const api={
  observe(event){
   if(!writable||!event||!safe(event.id,256)||!Number.isFinite(event.time)||event.time<=state.replayBefore||event.time>now()+60000||!Object.hasOwn(EFFECTS,event.kind))return {applied:false};
   const id=hash(event.id);if(state.events.some(e=>e.id===id))return {applied:false};
   updateMood();const weight=Math.min(1,Math.max(0,Number(event.magnitude)||0))*Math.min(1,Math.max(0,Number(event.confidence)||0));
   for(const [k,v] of Object.entries(EFFECTS[event.kind]))state.mood[k]=Math.min(.8,state.mood[k]+v*weight);
   state.events.push({id,at:event.time,kind:event.kind});state.events.sort((a,b)=>a.at-b.at);
   while(state.events.length>512)state.replayBefore=Math.max(state.replayBefore,state.events.shift().at);
   state.lastInteractionAt=now();state.eventWeight=Math.min(5,state.eventWeight+weight);
   try{persist();return {applied:true};}catch{return {applied:false,reason:'state-unwritable'};}
  },
  snapshot(){
   try{syncManual();}catch{/* persistence failure pauses autonomy */}
   const mood=advanceMood(state.mood,state.lastAt,now()),attempts=state.reflections.filter(r=>now()-r.at<DAY);
   const dominant=Object.keys(mood).sort((a,b)=>mood[b]-mood[a])[0];
   return {...copy(state),supported:true,mood,energy:Math.max(.1,Math.min(1,.8-mood.tiredness*.6-mood.frustration*.2)),label:{joy:'心情不错',amusement:'有点想玩梗',frustration:'有点烦',tiredness:'想安静一会',concern:'有点挂心'}[dominant],writable,lastGate,
    usage:{attempts:attempts.length,tokens:attempts.reduce((n,r)=>n+r.tokens,0),unobserved:attempts.filter(r=>!r.usageObserved).length},
    actions:copy(state.actions.slice(-20)),reflections:copy(state.reflections.slice(-10)),events:state.events.slice(-8).map(e=>({kind:e.kind,at:e.at})),
   };
  },
  update(patch){
   const clean=validateAutonomyPatch(patch);syncManual();checkedMutation(()=>{
    const {resumeSignature,resumeQzone,...policy}=clean;state.policy={...state.policy,...policy};
    if(resumeSignature)state.manual.signature=false;if(resumeQzone)state.manual.qzone=false;
    state.revision++;for(const a of state.actions)if(a.status==='reserved')a.status='cancelled';
   });return api.snapshot();
  },
  beginReflection({forceEvent=false}={}){
   if(!enabled())return fail('disabled');prune();
   const at=now(),p=state.policy,last=state.reflections.at(-1),daily=state.reflections.filter(r=>at-r.at<DAY);
   if(quietNow(p,at))return fail('quiet-hours');
   if(last&&at-last.at<p.reflectionMinGapMs)return fail('reflection-gap');
   if(at-(last?.at??state.bornAt)<p.reflectionIntervalMs&&!(forceEvent&&state.eventWeight>=1.5))return fail('not-due');
   if(daily.length>=p.reflectionsPerDay)return fail('reflection-daily-limit');
   if(daily.reduce((n,r)=>n+r.tokens,0)+p.callTokenReserve>p.dailyTokens)return fail('token-budget');
   const ticket=Object.freeze({id:randomUUID(),revision:state.revision});
   state.reflections.push({id:ticket.id,at,tokens:p.callTokenReserve,usageObserved:false,status:'running'});state.eventWeight=0;
   try{persist();lastGate='reflecting';return ticket;}catch{return null;}
  },
  finishReflection(ticket,result,usage={}){
   const row=state.reflections.find(r=>r.id===ticket?.id);if(!row||row.status!=='running')return false;
   row.status=result?.cancelled||ticket.revision!==state.revision?'cancelled':result?.failed?'failed':'done';
   if(usage.observed&&Number.isFinite(usage.total)&&usage.total>=0){row.tokens=Math.ceil(usage.total);row.usageObserved=true;}
   if(row.status!=='cancelled'){
    row.action=result?.action??'none';row.reason=String(result?.reason??'').slice(0,180);
    if(safe(result?.topic,80))row.topic=result.topic;
   }
   // Private thought summaries are deliberately not durable narrative memory.
   try{persist();return row.status==='done';}catch{return false;}
  },
  reserveAction(candidate){
   if(!enabled()||!candidate||!safe(candidate.text,candidate.action==='signature'?255:500)||!safe(candidate.topic,80))return fail('invalid-candidate');
   prune();const proposed={...candidate,contentHash:hash(candidate.text.trim())};
   const reason=actionAllowed(state,proposed,now());if(reason)return fail(reason);
   const row={id:randomUUID(),action:candidate.action,text:candidate.text.trim(),topic:candidate.topic,contentHash:proposed.contentHash,at:now(),revision:state.revision,status:'reserved'};
   state.actions.push(row);state.topics.push({topic:row.topic,at:now()});
   const grant=Object.freeze({id:row.id,accountId:state.accountId,revision:state.revision,expiresAt:now()+10*60000});
   try{persist();grants.set(grant,hash(inputFor(row)));lastGate='action-reserved';return grant;}catch{return null;}
  },
  assertGrant(grant,input){
   const row=state.actions.find(a=>a.id===grant?.id);
   if(!enabled()||!grants.has(grant)||grants.get(grant)!==hash(input)||grant.accountId!==state.accountId||grant.revision!==state.revision||grant.expiresAt<now()||!row||!['reserved','running'].includes(row.status)||state.manual[row.action]||!state.policy[row.action+'Enabled']||quietNow(state.policy,now()))deny();
   return true;
  },
  startAction(grant,input){api.assertGrant(grant,input);const row=state.actions.find(a=>a.id===grant.id);if(row.status!=='reserved')deny();row.status='running';persist();},
  settleAction(id,outcome){
   const row=state.actions.find(a=>a.id===id);if(!row)return false;
   if(!['reserved','running'].includes(row.status))return false;
   if(!['confirmed','accepted','unknown','failed','cancelled'].includes(outcome?.status))throw new Error('无效的自主行动结果');
   row.status=outcome.status;row.verified=outcome.verified===true;
   if(safe(outcome.tid,128))row.tid=outcome.tid;if(outcome.code)row.code=String(outcome.code).slice(0,80);
   persist();lastGate='action-'+row.status;return true;
  },
  invalidateSources(){if(!writable)return;checkedMutation(()=>{state.revision++;state.eventWeight=0;for(const a of state.actions)if(a.status==='reserved')a.status='cancelled';});},
  manualOverride(operation){
   const field={signature_set:'signature',qzone_publish:'qzone'}[operation];if(!field||!writable)return;
   checkedMutation(()=>{state.manual[field]=true;state.revision++;for(const a of state.actions)if(a.status==='reserved')a.status='cancelled';});
  },
  gate(reason){lastGate=reason;},
 };
 return api;
}
