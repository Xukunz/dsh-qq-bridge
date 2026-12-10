// Host-owned work exists before classifier/serial dispatch. Text cannot choose an owner.
import { randomUUID } from 'node:crypto';
import { BridgeError } from '../errors.js';
const KEY=/^(group|private):(?:\d{5,12}|[0-9a-fA-F]{16,64})$/;
const clean=text=>String(text??'').trim().replace(/[，。！？,.!?；;\s]+$/gu,'');
export function requestStopped(reason='cancelled') {
  const error=new BridgeError('AGENT_TOKEN_INVALID','原请求已取消或失效');
  error.requestBoundary=reason!=='shutdown';error.stopAction='request-cancelled';error.reason=reason;return error;
}
export function createRequestControls({catalog={},perKeyMax=50,totalMax=500,recallMax=1000,log}={}) {
  for(const n of [perKeyMax,totalMax,recallMax])if(!Number.isSafeInteger(n)||n<1)throw new RangeError('work limits must be positive integers');
  const pending=new Map(),records=new WeakMap(),recalled=new Map();let closed=false;
  const roles=[...(catalog.roles??[]),...Object.values(catalog.rolesByDomain??{}).flat()];
  const aliases=Object.values(catalog.domainAliases??{}).flat();
  const all=()=>[...pending.values()].flat();
  const sourceId=(key,userId,messageId)=>JSON.stringify([key,userId,messageId]);
  function valid(event) {
    if(typeof event?.key!=='string'||!KEY.test(event.key)||typeof event.userId!=='string'||!event.userId.trim()||event.userId!==event.userId.trim())return false;
    return event.key.startsWith('group:')?event.groupId===event.key.slice(6):event.userId===event.key.slice(8);
  }
  function record(work) {const r=records.get(work);if(!r)throw requestStopped('invalid-work');return r;}
  function directive(event) {
    if(event.mentionedOthers===true&&event.mentionedSelf!==true&&event.mentioned!==true)return null;
    const text=clean(event.text);
    if(!text||text.length>300||/[“”「」『』"'`]/u.test(text)||text.startsWith('/'))return null;
    if(/^(?:取消(?:我)?(?:的)?(?:所有|全部)(?:查询|请求)|(?:我)?刚才的(?:查询|请求)都取消)$/u.test(text))return {kind:'cancel',all:true};
    if(/^(?:取消(?:我)?(?:的)?(?:刚才(?:的)?|这次|这个|本次)?(?:查询|请求)|(?:刚才(?:那个|的查询)?|这个查询)?(?:不用|不要|别)(?:再)?查(?:询)?(?:了)?|停止查询)$/u.test(text))return {kind:'cancel'};
    if(event.replyTo&&/^(?:不用|不要|别)(?:再)?(?:回复|回答|回)(?:了)?$/u.test(text))return {kind:'cancel'};
    const generic=/^(?:换|改)(?:个|一个|另一个)?(?:角色|游戏|服务器)$/u.test(text);
    const correction=/^(?:(?:换|改)(?:成|为)|把.{1,32}(?:换|改)(?:成|为)|不是[^，,]{1,80}[，,]\s*(?:而)?是|更正(?:一下)?[：:]?)/u.test(text);
    const target=roles.some(r=>r&&text.includes(r))||aliases.some(a=>a&&text.includes(a))||/(?:uid|UID|服务器|服区|区服)/u.test(text);
    if(generic||(correction&&target))return {kind:'correct',needsClarification:generic};
    return null;
  }
  function stop(work,reason,sourceMessageId) {
    const r=record(work);if(work.signal.aborted||r.status==='finished')return false;
    r.status='cancelled';r.reason=reason;r.controller.abort({reason,sourceMessageId:sourceMessageId??null});return true;
  }
  // Called only by the host restore entrypoint, never by event-selected fields.
  function guardActive(assertActive) {
    try {const value=assertActive();if(value&&typeof value.then==='function'){Promise.resolve(value).catch(()=>{});return false;}return value===true;}catch{return false;}
  }
  function assertUsable(work) {
    const r=record(work);
    if(closed||work.signal.aborted||r.status==='finished')throw requestStopped(r.reason??'finished');
    if(r.assertRestored&&!guardActive(r.assertRestored)){stop(work,'offline-source-invalidated');throw requestStopped('offline-source-invalidated');}
  }
  function accept(event,options={},restored=null) {
      if(closed||!valid(event))return {accepted:false,reason:'invalid-work'};
      const messageId=typeof event.messageId==='string'&&event.messageId.trim()?event.messageId:null;
      if(messageId&&recalled.has(sourceId(event.key,event.userId,messageId)))return {accepted:false,reason:'recalled-before-arrival'};
      const list=pending.get(event.key)??[];
      if(messageId&&list.some(w=>w.messageId===messageId))return {accepted:false,reason:'pending-duplicate'};
      if(list.length>=perKeyMax||all().length>=totalMax)return {accepted:false,reason:'request-queue-overflow'};
      if(restored&&all().some(w=>w.id===restored.actionId))return {accepted:false,reason:'pending-action-duplicate'};
      const controller=new AbortController();
      const work=Object.freeze({id:restored?.actionId??randomUUID(),key:event.key,userId:event.userId,messageId,text:String(event.text??''),signal:controller.signal});
      records.set(work,{controller,assertRestored:restored?.assertActive,status:'queued',mainTouched:false,reason:null,
        correctionOf:options.correctionOf?structuredClone(options.correctionOf):null,questionContext:options.correctionOf?.questionInput?structuredClone(options.correctionOf.questionInput):null,
        clarification:options.ambiguous?structuredClone(options.candidates??[]):null,
        needsClarification:options.needsClarification===true,controlKind:options.kind??null});
      list.push(work);pending.set(event.key,list);return {accepted:true,work};
  }
  return {
    cancel:(work,reason='cancelled')=>stop(work,reason),
    // Only the admitted host collision path calls this; a repeated ID grants no new work.
    inspectDuplicate(event){const found=(pending.get(event.key)??[]).filter(w=>w.messageId&&w.messageId===event.messageId&&!w.signal.aborted);return {collision:found.some(w=>w.userId!==event.userId||w.text!==String(event.text??'')),userIds:[...new Set(found.map(w=>w.userId))]};},
    invalidateMessage({key,messageId}){if(typeof key!=='string'||!KEY.test(key)||typeof messageId!=='string'||!messageId.trim())return 0;let count=0;for(const work of pending.get(key)??[])if(work.messageId===messageId&&stop(work,'message-id-collision'))count++;return count;},
    link(work,{sources,assertActive}) {
      const r=record(work);
      if(!Array.isArray(sources)||!sources.length||sources.length>4||typeof assertActive!=='function'||sources.some(s=>s.key!==work.key||s.userId!==work.userId||typeof s.messageId!=='string'||!s.messageId||s.messageId.length>128||typeof s.text!=='string'||s.text.length>200))throw requestStopped('invalid-dependency');
      assertActive();r.fragments=sources.map(({key,userId,messageId,text})=>({key,userId,messageId,text}));r.assertDependencies=assertActive;
    },
    linkContext(work,{snapshot,assertActive}) {const r=record(work);r.questionContext=snapshot?structuredClone(snapshot):null;r.assertQuestionContext=assertActive;},
    accept:(event,options={})=>accept(event,options),
    restore(event,{actionId,assertActive}={}) {
      if(typeof actionId!=='string'||!actionId||actionId.length>128||actionId.trim()!==actionId||typeof assertActive!=='function')return {accepted:false,reason:'invalid-offline-source'};
      if(!guardActive(assertActive))return {accepted:false,reason:'offline-source-invalidated'};
      return accept(event,{}, {actionId,assertActive});
    },
    directive,
    observe(event,{dryRun=false}={}) {
      if(!valid(event))return null;
      const control=directive(event);if(!control)return null;
      for(const work of pending.get(event.key)??[]){if(record(work).assertRestored)try{assertUsable(work);}catch{/* An invalid offline source grants no correction context. */}}
      const list=(pending.get(event.key)??[]).filter(w=>!w.signal.aborted&&record(w).status!=='finished');
      let own=list.filter(w=>w.userId===event.userId);
      if(event.replyTo) {
        const sources=list.filter(w=>w.messageId===event.replyTo||record(w).fragments?.some(s=>s.messageId===event.replyTo));
        own=sources.every(w=>w.userId===event.userId)?sources:[];
      }
      if(!control.all&&own.length>1)return {...control,cancelled:0,ambiguous:true,candidates:own.map(w=>({messageId:w.messageId,text:w.text}))};
      if(!dryRun&&!own.length&&control.kind==='correct'&&!control.needsClarification)return null;
      const targets=control.all?own:own.slice(0,1);
      if(dryRun)return {...control,cancelled:0,ambiguous:false,candidates:targets.map(w=>({actionId:w.id,messageId:w.messageId,text:w.text})),targetMessageIds:targets.map(w=>w.messageId).filter(Boolean)};
      const correctionOf=control.kind==='correct'&&targets.length===1?{id:targets[0].id,key:targets[0].key,userId:targets[0].userId,messageId:targets[0].messageId,text:targets[0].text}:null;
      if(correctionOf){const r=record(targets[0]);try{r.assertDependencies?.();if(r.fragments)correctionOf.fragments=structuredClone(r.fragments);}catch{/* Invalid old input cannot become a new correction source. */}}
      if(correctionOf){const r=record(targets[0]);try{r.assertQuestionContext?.();if(r.questionContext)correctionOf.questionInput=structuredClone(r.questionContext);}catch{/* invalid question provenance cannot enter a new correction */}}
      const questionTargets=targets.flatMap(w=>{const r=record(w);return r.questionContext?[r.questionContext.question,...r.questionContext.questionParents]:[];});
      let cancelled=0;for(const target of targets)if(stop(target,control.kind==='correct'?'corrected':'cancelled',event.messageId))cancelled++;
      return {...control,cancelled,questionTargets,targetMessageIds:targets.map(w=>w.messageId).filter(Boolean),...(correctionOf?{correctionOf}:{}),...(!targets.length?{reason:'no-matching-request'}:{})};
    },
    wasRecalled:(key,userId,messageId)=>recalled.has(sourceId(key,userId,messageId)),
    recall(event, {remember=true} = {}) {
      const isGroup=event?.noticeType==='group_recall',isPrivate=event?.noticeType==='friend_recall';
      const key=isGroup&&event.groupId?`group:${event.groupId}`:isPrivate&&event.userId?`private:${event.userId}`:null;
      if(event?.kind!=='notice'||!key||!valid({key,userId:event.userId,groupId:event.groupId})||typeof event.messageId!=='string'||!event.messageId.trim())return {cancelled:0,reason:'invalid-recall'};
      const id=sourceId(key,event.userId,event.messageId);if(remember){recalled.delete(id);recalled.set(id,true);}
      while(recalled.size>recallMax){recalled.delete(recalled.keys().next().value);log?.audit?.('request.recall-marker-evicted',{limit:recallMax});}
      const targets=(pending.get(key)??[]).filter(w=>w.userId===event.userId&&(w.messageId===event.messageId||record(w).fragments?.some(s=>s.messageId===event.messageId)));
      let cancelled=0;for(const target of targets)if(stop(target,'recalled',event.messageId))cancelled++;
      return {cancelled,key,reason:'platform-recall'};
    },
    assert:assertUsable,
    describe(work) {const r=record(work);return {id:work.id,key:work.key,userId:work.userId,messageId:work.messageId,text:work.text,status:r.status,reason:r.reason,mainTouched:r.mainTouched,correctionOf:structuredClone(r.correctionOf),clarification:r.clarification?.map(c=>({...c,pending:(pending.get(work.key)??[]).some(w=>w!==work&&w.userId===work.userId&&w.messageId===c.messageId&&!w.signal.aborted)}))??null,controlKind:r.controlKind,needsClarification:r.needsClarification};},
    markMain(work) {assertUsable(work);const r=record(work);r.mainTouched=true;r.status='main';},
    finish(work) {const r=record(work);const list=pending.get(work.key)??[];const next=list.filter(w=>w!==work);if(next.length)pending.set(work.key,next);else pending.delete(work.key);if(r.status!=='cancelled')r.status='finished';},
    close() {closed=true;for(const work of all())stop(work,'shutdown');},
  };
}
