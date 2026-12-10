// Durable platform packets reuse the existing target lane; no model-selected identities.
import {BridgeError,toBridgeError} from '../errors.js';
const rejected=error=>error?.code==='ONEBOT_AUTH_FAILED'||error?.code==='ONEBOT_ACTION_FAILED'&&Number.isFinite(error.detail?.retcode)&&error.detail.retcode!==0;
export function createToolMessageDelivery({journal,pace,callBudgetMs=23000,maxFramesPerCall=24}={}){
 if(!journal||typeof journal.reserveMessage!=='function'||typeof pace!=='function'||!Number.isSafeInteger(callBudgetMs)||callBudgetMs<1||!Number.isSafeInteger(maxFramesPerCall)||maxFramesPerCall<1)throw new BridgeError('CONFIG_INVALID','消息交付缺少私有账本或节奏器');
 const flights=new WeakMap();
 const check=fn=>{if(typeof fn!=='function')throw new BridgeError('CONFIG_INVALID','消息缺少来源守卫');const v=fn();if(v&&typeof v.then==='function'){Promise.resolve(v).catch(()=>{});throw new BridgeError('CONFIG_INVALID','消息守卫必须同步');}if(v!==true)throw new BridgeError('PERMISSION_DENIED','消息来源当前无效');};
 function summary(lease){const v=journal.describeMessage(lease),data=v.frames.filter(f=>!f.notice),count=s=>data.filter(f=>f.state===s).length;return {total:data.length,confirmed:count('confirmed'),pending:count('pending'),failed:count('failed'),unknown:count('unknown')+count('in-flight'),unavailable:count('unavailable'),complete:data.every(f=>f.state==='confirmed')&&!(v.metadata.rejectedImages??0)};}
 function result(lease){const v=journal.describeMessage(lease),data=v.frames.filter(f=>!f.notice),delivery=summary(lease),r=v.kind==='send'?{ok:true,sent:data.filter(f=>f.state==='confirmed').map(f=>f.ackMessageId),imagesSent:data.filter(f=>f.state==='confirmed').reduce((n,f)=>n+f.imageCount,0),rejectedImages:v.metadata.rejectedImages}:{ok:true,sent:data[0]?.state==='confirmed'?1:0,id:v.metadata.id,tags:v.metadata.tags};return {...r,delivery,...(!delivery.complete?{text:`仅部分发送：已确认${delivery.confirmed}/${delivery.total}条，${delivery.pending+delivery.failed}条待发，${delivery.unknown}条未确认，${delivery.unavailable+(v.metadata.rejectedImages??0)}条不可用。未确认消息不重发。`}:{})};}
 async function page(request,lease,input,limits={}){
  const deadline=limits.deadline??Date.now()+callBudgetMs,frameLimit=limits.frameLimit??maxFramesPerCall,scope=journal.scope(request),original=journal.describeMessage(lease);let attempted=0;
  async function deliver(index,{notice=false}={}){
   const frame=journal.messageFrame(lease,index);let attempt;
   const acknowledge=(ack,{onAccepted}={})=>{
    const id=ack?.messageId??ack?.message_id;
    journal.confirmMessageFrame(attempt,id,{onAccepted:()=>{
     onAccepted?.();
     if(notice)input.onNoticeDelivered?.({messageId:String(id)});
     else input.onDelivered?.({messageId:String(id),images:frame.imageCount});
    }});
   };
   return pace(scope,{request,key:request.key,assertActive:()=>check(input.assertActive),send:async packet=>{
    if(!notice){attempted++;limits.onAttempt?.();}
    try{
     const sent=await input.sendFrame(packet.segments,{onAcknowledged:acknowledge});
     if(journal.describeMessage(lease).frames[index].state!=='confirmed')acknowledge(sent);
     return sent;
    }catch(error){if(attempt&&journal.isWritable())try{journal.failMessageFrame(attempt,{knownRejected:rejected(error)});}catch{}throw error;}
   }},()=>({segments:journal.messageFrame(lease,index).segments}),deadline,()=>{
    check(input.assertActive);if(!notice&&input.beforeFrame){const v=input.beforeFrame();if(v&&typeof v.then==='function'){Promise.resolve(v).catch(()=>{});throw new BridgeError('CONFIG_INVALID','消息发送检查必须同步');}}
    attempt=journal.startMessageFrame(lease,index);
   },()=>{if(attempt&&journal.isWritable())journal.failMessageFrame(attempt,{knownRejected:true});});
  }
  async function notify(){
   try{
    check(input.assertActive);const state=summary(lease);if(state.complete||!state.confirmed||Date.now()>=deadline)return;
    const text=result(lease).text,index=journal.reserveMessageNotice(lease,text);
    if(index!==null)await deliver(index,{notice:true});
   }catch{/* The MCP response still reports partial facts; an uncertain notice is never replayed. */}
  }
  if(input.resumeOnly){const header='补送原结果：使用原缓存，不重新生成或查询；送达未确认的消息不重发。';const index=journal.reserveMessageNotice(lease,header);if(index!==null)try{await deliver(index,{notice:true});}catch(error){check(input.assertActive);}}
  for(let index=0;index<original.frames.length;index++){
   check(input.assertActive);const frame=journal.messageFrame(lease,index);
   if(frame.notice||!['pending','failed'].includes(frame.state)||attempted>=frameLimit)continue;
   try{const outcome=await deliver(index);if(!outcome.ready)break;}
   catch(error){
    const originalError=toBridgeError(error),err=new BridgeError(originalError.code,originalError.message);err.delivery=summary(lease);
    if(!['AGENT_TOKEN_INVALID','PERMISSION_DENIED','BACKEND_DISABLED'].includes(err.code))await notify();
    err.message+=`；已确认${err.delivery.confirmed}/${err.delivery.total}条，${err.delivery.unknown}条未确认，不重复发送未确认内容。`;throw err;
   }
  }
  check(input.assertActive);const view=journal.describeMessage(lease);
  if(view.frames.filter(f=>!f.notice).every(f=>f.state==='confirmed'))journal.completeMessage(lease);
  await notify();const response=result(lease);
  if(view.kind==='sticker'&&!response.delivery.complete&&!input.resumeOnly){const e=new BridgeError('ONEBOT_ACTION_FAILED','原表情送达未确认，未重复发送');e.delivery=response.delivery;throw e;}return response;
 }
 return {async resume(request,input={}){
  check(input.assertActive);const leases=journal.selectedMessageEffects(request),results=[],deadline=Math.min(input.deadline??Infinity,Date.now()+callBudgetMs),frameLimit=Math.min(input.frameLimit??maxFramesPerCall,maxFramesPerCall);let attempted=0;
  for(const lease of leases){
   journal.assertMessageResume(request,lease);
   if(attempted>=frameLimit||Date.now()>=deadline){results.push(result(lease));continue;}
   const kind=journal.describeMessage(lease).kind,assertActive=()=>{check(input.assertActive);journal.assertMessageResume(request,lease);return true;};
   results.push(await page(request,lease,{...input,resumeOnly:true,assertActive,beforeFrame:()=>input.beforeFrame?.(kind),onDelivered:ack=>input.onDelivered?.(ack,kind)},{deadline,frameLimit:frameLimit-attempted,onAttempt:()=>attempted++}));
  }
  const states=results.map(r=>r.delivery),count=k=>states.reduce((n,s)=>n+(s[k]??0),0),delivery={total:count('total'),confirmed:count('confirmed'),pending:count('pending'),failed:count('failed'),unknown:count('unknown'),unavailable:count('unavailable'),complete:states.every(s=>s.complete)};
  return {ok:true,verdict:delivery.complete?'answered':'partial',delivery,imagesSent:results.reduce((n,r)=>n+(r.imagesSent??(r.id&&r.sent===1?1:0)),0),effects:results.map((r,i)=>({kind:journal.describeMessage(leases[i]).kind,delivery:r.delivery})),note:'补送原结果；仅补确定未发缓存，未确认的消息不重发，不重新生成或执行本地写入。'};
 },async run(request,input={}){
  check(input.assertActive);if(typeof input.sendFrame!=='function')throw new BridgeError('CONFIG_INVALID','消息缺少平台单帧发送器');
  let lease=input.kind==='sticker'?journal.findStickerMessage(request,input.validatedInput.id):null;
  if(!lease){const p=typeof input.validatedInput.prepare==='function'?await input.validatedInput.prepare():input.validatedInput;check(input.assertActive);lease=journal.reserveMessage(request,{kind:input.kind,packets:p.packets,metadata:p.metadata});}
  const view=journal.describeMessage(lease);if(view.state==='returned')return result(lease);
  const scope=journal.scope(request);let lane=flights.get(scope);if(!lane){lane=new Map();flights.set(scope,lane);}
  // The journal's opaque effect is shared even when callers obtained different leases.
  const descriptor=journal.describeMessage(lease);const identity=descriptor.planHash??JSON.stringify(input.validatedInput);
  const old=lane.get(identity);if(old){await old;check(input.assertActive);return result(lease);}
  const promise=page(request,lease,input);lane.set(identity,promise);const cleanup=()=>{if(lane.get(identity)===promise)lane.delete(identity);if(!lane.size)flights.delete(scope);};promise.then(cleanup,cleanup);return promise;
 }};
}
