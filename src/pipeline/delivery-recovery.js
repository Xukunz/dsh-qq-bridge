// Direct host controls select private cached facts. They grant no backend execution.
import {BridgeError} from '../errors.js';
export function parseDeliveryRecovery(event){
 if(event?.mentionedOthers===true&&event.mentionedSelf!==true&&event.mentioned!==true)return null;
 const text=String(event?.text??'').trim().replace(/[。！？!?]+$/gu,'');
 if(!text||text.length>300||/[\n\r“”「」『』"'`]/u.test(text))return null;
 if(text==='补发这个请求全部结果')return {all:true};
 if(/^(?:继续交付|补发剩余结果|继续上次结果)$/u.test(text))return {all:false};
 const m=text.match(/^(?:继续交付|补发剩余结果|继续上次结果)\s+([^，。！？,!?；;]+)$/u);
 return m?{all:false,command:m[1]}:null;
}
export function createDeliveryRecovery({journal,controls,queryTopics,offlineWork=null,invalidateReferences=()=>{},invalidateOriginal=()=>{}}){
 const plans=new WeakMap(),bound=new WeakMap(),liveOrigins=new Map();
 function plan(status,data){const p=Object.freeze({status,kind:'delivery-recovery'});plans.set(p,data);return p;}
 return {
  attach(work,p,event){const data=plans.get(p);if(!data)throw new BridgeError('CONFIG_INVALID','补送不是当前宿主选择');if(data.selected.status!=='selected')return;const original=journal.selectionInfo(data.selected.selection,event);if(work.key!==event.key||work.userId!==event.userId||work.messageId!==(event.messageId??null)||work.text!==String(event.text??''))throw new BridgeError('CONFIG_INVALID','补送工作来源不符');liveOrigins.set(work.id,{...original,selection:data.selected.selection,text:data.selected.candidates.map(c=>c.command??c.label).join('、'),control:{key:work.key,userId:work.userId,messageId:work.messageId}});},
  invalidateControl(source){let actions=0;for(const original of liveOrigins.values())if(original.control?.key===source.key&&original.control.userId===source.userId&&original.control.messageId===source.messageId){try{const result=journal.retire(original.selection,'cancelled');actions+=result.actions;invalidateReferences(result.references);invalidateOriginal({key:original.key,userId:original.userId,messageId:original.messageId});}catch(error){if(!error.requestBoundary)throw error;}}return actions;},
  clarification(control){return plan('ambiguous',{selected:{status:'ambiguous'},controlKind:control.kind});},
  prepare(event){const directive=parseDeliveryRecovery(event);if(!directive)return null;let selected=journal.select(event,{...directive,includeComplete:Boolean(event.replyTo)});if(!event.replyTo&&selected.status==='missing')selected=journal.select(event,{...directive,includeComplete:true});return plan(selected.status,{selected});},
  control(event){
   const directive=controls.directive(event);if(!directive)return null;
   const active=controls.observe(event,{dryRun:true})??{...directive,candidates:[]};
   const cached=journal.controlCandidates(event),queued=offlineWork?.controlCandidates(event)??{ambiguous:false,candidates:[]};
   for(const candidate of active.candidates??[]){const origin=liveOrigins.get(candidate.actionId);if(origin){if(!cached.candidates.some(c=>c.actionId===origin.actionId))cached.candidates.push(origin);Object.assign(candidate,{messageId:origin.messageId,actionId:origin.actionId});}}
   const pending=queryTopics.cancelPending(event,{...directive,cancelled:active.candidates?.length??0},{dryRun:true});
   const candidates=[...(active.candidates??[]),...(cached.candidates??[]),...(queued.candidates??[]),...(pending.candidates??[])];
   const unique=new Map();for(const c of candidates){const related=c.questionId?queued.candidates.filter(q=>q.dependencies.some(d=>d.kind==='message'&&d.userId===event.userId&&d.messageId===c.messageId)):[];const alias=related.length===1?related[0]:c;const id=alias.messageId?`message:${alias.messageId}`:`action:${alias.actionId??alias.questionId}`;if(!unique.has(id))unique.set(id,alias);}
   if(cached.ambiguous||queued.ambiguous&&(!directive.all||!queued.candidates.length)||!directive.all&&unique.size>1)return {...directive,cancelled:0,durableCancelled:0,pendingCancelled:0,ambiguous:true,candidates:[...unique.values()].map(({messageId,text,questionId,revision})=>({messageId,text,questionId,revision}))};
   const current=controls.observe(event)??{...directive,cancelled:0};
   if(directive.kind==='correct'&&queued.candidates.length===1){const original=queued.candidates[0];current.correctionOf={...(current.correctionOf??{id:original.actionId,key:event.key,userId:event.userId,messageId:original.messageId,text:original.text}),offlineSources:original.dependencies,offlineQuery:original.queryView};}
   let offlineCancelled=0;for(const c of queued.candidates){offlineCancelled+=offlineWork.retire(c.handle,directive.kind==='correct'?'superseded':'cancelled').actions;}
   for(const c of queued.candidates)invalidateOriginal({key:event.key,userId:event.userId,messageId:c.messageId});
   const targetMessageIds=[...new Set([...(current.targetMessageIds??[]),...queued.candidates.map(c=>c.messageId).filter(Boolean)])];
   let durableCancelled=0;for(const c of cached.candidates){const r=journal.retire(c.selection,directive.kind==='correct'?'superseded':'cancelled');durableCancelled+=r.actions;invalidateReferences(r.references);invalidateOriginal({key:event.key,userId:event.userId,messageId:c.messageId});}
   const p=directive.kind==='cancel'?queryTopics.cancelPending(event,current):{pendingCancelled:0};
   return {...current,...p,targetMessageIds,ambiguous:false,durableCancelled,offlineCancelled};
  },
  bind(request,p,work){const data=plans.get(p);if(!data)throw new BridgeError('CONFIG_INVALID','补送不是当前宿主选择');const commands=data.selected.status==='selected'?journal.bindResume(request,data.selected.selection):[];const original=data.selected.status==='selected'?{actionId:journal.snapshot(request).actionId,messageId:journal.scope(request).messageId,selection:data.selected.selection,text:data.selected.candidates.map(c=>c.command??c.label).join('、')}:null;bound.set(request,{plan:p,commands,original});if(work&&original&&!liveOrigins.has(work.id))liveOrigins.set(work.id,{...original,key:request.key,userId:request.message.userId,control:{key:work.key,userId:work.userId,messageId:work.messageId}});return commands;},
  release(work){if(work){if(work.signal.aborted)this.invalidateControl({key:work.key,userId:work.userId,messageId:work.messageId});liveOrigins.delete(work.id);}},
  cancelBound(request){const data=bound.get(request);if(!data?.original)return;try{const result=journal.retire(data.original.selection,'cancelled');invalidateReferences(result.references);invalidateOriginal({key:request.key,userId:request.message.userId,messageId:data.original.messageId});}catch(error){if(!error.requestBoundary)throw error;}},
  commands(request){const data=bound.get(request);if(!data)throw new BridgeError('CONFIG_INVALID','补送未绑定');return [...data.commands];},
  hasResults:request=>Boolean(bound.get(request)?.original),
  isBound:request=>bound.has(request),
  notice(p){if(!plans.has(p))throw new BridgeError('CONFIG_INVALID','补送选择无效');return plans.get(p).controlKind?'有多个原请求，尚未取消或更正；请引用要控制的原消息。':p.status==='ambiguous'?'有多个原请求或结果，请引用要补送的原消息或数据，再说继续交付。':p.status==='blocked'?'这个原请求已经取消、更正或失效，不能补送。':'没有可确认归属于你的原结果；请引用原请求或结果。';},
 };
}
