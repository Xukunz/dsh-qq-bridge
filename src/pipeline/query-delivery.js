// Request-local execution and frame acknowledgements; target-local paced sending.
// Diagnostics never contain tokens, raw backend payloads or image bytes.
import { BridgeError, toBridgeError } from '../errors.js';
import { snapshotDeliveryMedia } from './delivery-media.js';
import { splitToolText } from '../render/tool-result.js';
const normalize = command => String(command).replace(/\s+/g, '').toLowerCase();
const acknowledged = sent => !sent?.silent && (sent?.delivered > 0 || sent?.messageId != null || sent?.message_id != null);
const definitelyRejected = err => err?.code === 'ONEBOT_AUTH_FAILED'
  || (err?.code === 'ONEBOT_ACTION_FAILED' && Number.isFinite(err.detail?.retcode) && err.detail.retcode !== 0);
async function within(promise, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return {ready:false};
  let timer;
  try {
    return await Promise.race([promise.then(value=>({ready:true,value})),new Promise(resolve=>{timer=setTimeout(()=>resolve({ready:false}),remaining);})]);
  } finally { clearTimeout(timer); }
}
export function createQueryDelivery({ maxFramesPerCall = 24, maxOperations = 32, maxRetainedBytes = 64 * 1024 * 1024,
  gapMs = 0, callBudgetMs = 23000, sendTimeoutMs = 10000, journal, media = {} } = {}) {
  for (const value of [maxFramesPerCall,maxOperations,maxRetainedBytes,callBudgetMs,sendTimeoutMs]) if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError('delivery limits must be positive integers');
  if (!Number.isFinite(gapMs) || gapMs < 0) throw new RangeError('gapMs must be nonnegative');
  const requests=new WeakMap(),targets=new Map(),recovering=new WeakMap(),pendingAcks=new WeakMap(),flights=new Set();
  let closed=false,closing=null;
  const stopped=()=>new BridgeError('CONFIG_INVALID','交付协调器已关闭');
  function track(promise){flights.add(promise);const done=()=>flights.delete(promise);promise.then(done,done);return promise;}
  function close(){
    if(closing)return closing;closed=true;
    closing=(async()=>{while(flights.size)await Promise.allSettled([...flights]);for(const lane of targets.values())clearTimeout(lane.timer);targets.clear();})();
    return closing;
  }
  const durable=scope=>scope.durableJournal===journal&&Boolean(journal);
  const checkpoint=scope=>{
    try{return Promise.resolve(durable(scope)?(typeof journal.checkpointAsync==='function'?journal.checkpointAsync(scope):journal.checkpoint(scope)):undefined);}
    catch(error){return Promise.reject(error);}
  };
  const startReserveMs=Math.min(sendTimeoutMs,Math.max(1,Math.floor(callBudgetMs/2)));
  function summary(record) {
    const count=state=>record.frames.filter(f=>f.state===state&&(state!=='confirmed'||!pendingAcks.has(f))).length;
    const value = { execution: record.execution, total: record.frames.length, confirmed: count('confirmed'),
      pending: count('pending'), failed: count('failed'), unknown: count('unknown')+count('in-flight')+record.frames.filter(f=>f.state==='confirmed'&&pendingAcks.has(f)).length,
      unavailable: count('unavailable'), unavailableImages: record.unavailableImages, retained: record.retained };
    value.complete = record.execution === 'returned' && value.total > 0 && value.confirmed === value.total && value.unavailableImages === 0 && !record.persistenceError;
    return value;
  }
  function partialNote(record) {
    if (record.execution === 'in-flight') return '后台仍在执行，结果尚未确认。同一请求继续相同命令只等待原执行，不重新查询后台。';
    const d = summary(record);
    return `结果仅部分交付：已确认${d.confirmed}/${d.total}帧，剩余${d.pending + d.failed}帧待发，${d.unknown}帧送达未确认，${d.unavailableImages}张图片不可用。`
      + (!d.retained ? (record.retentionReason==='private-resource'?`含凭据的${d.unavailable}帧未持久保留，不能自动重查。`:`缓存上限导致${d.unavailable}帧未保留，不能自动重查。`) : '同一请求继续相同命令只补确定未发部分，不重查后台，不重发未确认帧。');
  }
  function resultFor(record) {
    if (record.empty) return { ok: false, verdict: 'error', command: record.command,
      error: { code: 'BACKEND_EMPTY', message: '后台没有返回可交付内容', retriable: false }, delivery: summary(record) };
    const delivery = summary(record);
    return { ok: true, verdict: delivery.complete ? 'answered' : 'partial', command: record.command,
      text: record.preview, imagesSent: record.frames.filter(f => f.kind === 'image' && f.state === 'confirmed' && !pendingAcks.has(f)).length,
      note: delivery.complete ? null : partialNote(record), delivery };
  }
  // A queued slot may outlive this HTTP page, but must never start after its deadline.
  // The tail remains chained until the predecessor settles, so timeouts cannot bypass it.
  async function sendPaced(scope,input,payload,deadline,onStart=()=>{},onNotStarted=()=>{}) {
    const target = input.request?.key ?? input.key ?? scope;
    let lane = targets.get(target);
    if (!lane) { lane={tail:Promise.resolve(),queued:0,lastStart:null,timer:null};targets.set(target,lane); }
    clearTimeout(lane.timer);lane.queued += 1;
    const task = track(lane.tail.then(async()=>{
      const delay=lane.lastStart === null ? 0 : Math.max(0,lane.lastStart + gapMs - Date.now());
      if (Date.now()+delay+startReserveMs > deadline) {
        // Spend only a real target cooldown in this window; do not spin through
        // repeated pages while a valid platform gap is longer than one page.
        if (delay > 0) await new Promise(resolve=>setTimeout(resolve,Math.min(delay,Math.max(0,deadline-Date.now()))));
        return {started:false};
      }
      if (delay) await new Promise(resolve=>setTimeout(resolve,delay));
      input.assertActive();
      if (Date.now()+startReserveMs > deadline) return {started:false};
      let outgoing=typeof payload==='function'?payload():payload;
      if(outgoing&&typeof outgoing.then==='function')outgoing=await outgoing;
      if(!outgoing)return {started:false};
      let prepared=false,transmitted=false;
      try{
        input.assertActive();if(Date.now()+startReserveMs>deadline)return {started:false};
        prepared=true;const preparation=onStart();
        if(preparation&&typeof preparation.then==='function')await preparation;
        input.assertActive();
        if(Date.now()+startReserveMs>deadline){prepared=false;await onNotStarted();return {started:false};}
        lane.lastStart=Date.now();transmitted=true;
        return {started:true,sent:await input.send(outgoing)};
      }catch(error){if(prepared&&!transmitted)await onNotStarted();throw error;}
    }));
    lane.tail=task.then(()=>{},()=>{});
    const cleanup=()=>{
      lane.queued -= 1;
      if (!lane.queued) {
        lane.timer=setTimeout(()=>{if(!lane.queued && targets.get(target)===lane)targets.delete(target);},Math.max(0,(lane.lastStart ?? Date.now())+gapMs-Date.now()));
        lane.timer.unref?.();
      }
    };
    task.then(cleanup,cleanup);
    const outcome=await within(task,deadline);
    return outcome.ready && outcome.value.started ? {ready:true,sent:outcome.value.sent} : {ready:false};
  }
  async function notify(record,scope,input,deadline){
    const text=partialNote(record);if(text===record.lastNotice)return;
    let confirmed=false,previous,current;
    const onDelivered=()=>{if(!confirmed){confirmed=true;input.onNoticeDelivered?.();}};
    try{
      const outcome=await sendPaced(scope,input,()=>{
        current=partialNote(record);if(summary(record).complete||current===record.lastNotice)return null;
        return {text:current,images:[],onDelivered};
      },deadline,async()=>{previous=record.lastNotice;record.lastNotice=current;await checkpoint(scope);},async()=>{
        if(record.lastNotice===current){record.lastNotice=previous;await checkpoint(scope);}
      });
      if(outcome.ready&&acknowledged(outcome.sent))onDelivered();
    }catch{/* Never retry a notice whose actual outcome is unknown. */}
  }
  function retain(record, result, operations, persistMedia=false) {
    record.preview = String(result.text ?? '').slice(0,2000);
    record.frames = splitToolText(result.text).map(text => ({kind:'text',text,state:'pending',bytes:Buffer.byteLength(text)}));
    record.unavailableImages = result.rejectedImages?.length ?? 0;
    for (const image of result.images ?? []) {
      let retainedImage=image;
      if(persistMedia){try{retainedImage=snapshotDeliveryMedia(image,media).image;}catch{record.unavailableImages+=1;continue;}}
      const data = typeof retainedImage === 'string' ? retainedImage : retainedImage?.data;
      if (typeof data !== 'string' || !data) { record.unavailableImages += 1;continue; }
      record.frames.push({kind:'image',image:structuredClone(retainedImage),state:'pending',bytes:Buffer.byteLength(data)});
    }
    const retainedBytes = [...operations.values()].reduce((sum,r)=>sum+r.frames.reduce((n,f)=>n+(f.bytes ?? 0),0),0);
    if (retainedBytes > maxRetainedBytes) {
      record.retained = false;
      for (const frame of record.frames) { delete frame.text;delete frame.image;frame.bytes=0;frame.state='unavailable'; }
    }
    record.empty = !record.frames.length && !record.unavailableImages;
  }
  function startExecution(record,scope,input,deadline){
    record.execution='in-flight';delete record.preExecutionError;let invoked=false;
    record.executing=track(Promise.resolve().then(async()=>{
      try{await checkpoint(scope);}catch(error){record.execution='not-started';throw error;}
      input.assertActive();if(Date.now()>=deadline)throw new BridgeError('RATE_LIMITED','本次查询窗口已结束，尚未调用后台');
      invoked=true;const result=await input.execute();
      record.execution='returned';retain(record,result,scope.operations,durable(scope));if(durable(scope))journal.protectRuntimeOperation(input.request,record,result);
      try{await checkpoint(scope);}catch(error){
        if(error.code==='RATE_LIMITED'){
          record.retained=false;for(const frame of record.frames){delete frame.text;delete frame.image;frame.bytes=0;frame.state='unavailable';}
          try{await checkpoint(scope);}catch(next){record.persistenceError=next;}
        }else record.persistenceError=error;
      }
    }).catch(async error=>{
      const original=toBridgeError(error);record.execution=invoked?'unconfirmed':'not-started';
      record.executionError=new BridgeError(original.code,invoked?`${original.message}；后台执行结果未确认，本请求不会自动重新执行`:original.message);
      if(!invoked)record.preExecutionError=original;
      if(durable(scope))journal.protectRuntimeOperation(input.request,record);
      try{await checkpoint(scope);}catch(next){record.persistenceError=next;}
    }));
  }
  async function work(record, scope, input, deadline, {frameLimit=maxFramesPerCall,onAttempt=()=>{}}={}) {
    input.assertActive();
    if(record.persistenceError)throw record.persistenceError;
    if(input.resumeOnly&&record.execution==='not-started')return resultFor(record);
    if (record.execution === 'not-started') startExecution(record,scope,input,deadline);
    if(record.executing){
      const execution=await within(record.executing,deadline);
      input.assertActive();
      if (!execution.ready) return resultFor(record);
    }
    const pending=record.frames.map(frame=>pendingAcks.get(frame)).filter(Boolean);
    if(pending.length){const barrier=await within(track(Promise.all(pending)),deadline);input.assertActive();if(!barrier.ready)return resultFor(record);}
    if(record.persistenceError)throw record.persistenceError;
    if(record.preExecutionError){record.preExecutionError.delivery=summary(record);throw record.preExecutionError;}
    if (record.execution === 'unconfirmed') {
      const err = new BridgeError(record.executionError?.code??'BACKEND_UNREACHABLE', record.executionError?.message??'原后台执行结果未确认，不会自动重新执行');
      err.delivery = summary(record);throw err;
    }
    input.assertActive();
    if(input.resumeOnly){for(const frame of record.frames){const image=frame.image,ref=typeof image==='string'?image:image?.data;if(['pending','failed'].includes(frame.state)&&frame.kind==='image'&&/^https?:\/\//iu.test(ref??'')){frame.state='unavailable';record.unavailableImages+=1;}}const persisted=await within(track(checkpoint(scope).catch(error=>{record.persistenceError=error;throw error;})),deadline);input.assertActive();if(!persisted.ready)return resultFor(record);}
    let attempted=0;
    for (const frame of record.frames) {
      if (!['pending','failed'].includes(frame.state) || attempted >= frameLimit) continue;
      input.assertActive();attempted += 1;
      let notified=false,ackFlight=null,deliveryFlight=null,previous;
      const onAcknowledged=(acknowledgement,{onAccepted}={})=>{
        if(frame.state==='confirmed')return pendingAcks.get(frame);
        const ackId=acknowledgement?.messageId??acknowledgement?.message_id;
        if(durable(scope)&&!((typeof ackId==='string'&&ackId.trim())||(typeof ackId==='number'&&Number.isFinite(ackId))))throw new BridgeError('ONEBOT_ACTION_FAILED','平台缺少真实ACK标识，不能持久确认为送达');
        if(durable(scope)&&!journal.assertAcknowledgement(scope,frame,String(ackId),input.request)){
          frame.ackMessageId=String(ackId);frame.state='unknown';
          ackFlight=track(checkpoint(scope).catch(error=>{record.persistenceError=error;throw error;}).then(()=>{throw new BridgeError('ONEBOT_ACTION_FAILED','平台ACK与其他数据帧冲突，当前帧送达未确认，不能重复确认或删除载荷');}));
          return ackFlight;
        }
        if(ackId!==undefined)frame.ackMessageId=String(ackId);
        frame.state='confirmed';frame.bytes=0;delete frame.text;delete frame.image;onAccepted?.();
        ackFlight=track(checkpoint(scope).catch(error=>{record.persistenceError=error;throw error;}));
        const commit=ackFlight;pendingAcks.set(frame,commit);
        const settled=()=>{if(pendingAcks.get(frame)===commit)pendingAcks.delete(frame);};commit.then(settled,settled);
        return ackFlight;
      };
      const onDelivered=acknowledgement=>{
        try{deliveryFlight=track(Promise.resolve(onAcknowledged(acknowledgement)).then(()=>{if(!notified){notified=true;input.onDelivered?.(acknowledgement);}}));}
        catch(error){deliveryFlight=track(Promise.reject(error));}
        return deliveryFlight;
      };
      try{
        const frameInput={...input,send:packet=>{if(input.recoveryAnnouncement)input.recoveryAnnouncement.started=true;onAttempt();return input.send(packet);}};
        const outcome=await sendPaced(scope,frameInput,()=>({text:frame.text??'',images:frame.kind==='image'?[frame.image]:[],onAcknowledged,onDelivered,...(input.recoveryAnnouncement&&!input.recoveryAnnouncement.started?{noticePrefix:input.recoveryAnnouncement.text}:{})}),deadline,async()=>{
          previous=frame.state;frame.state='in-flight';try{await checkpoint(scope);}catch(error){frame.state=previous;throw error;}
        },async()=>{if(frame.state==='in-flight'){frame.state=previous;await checkpoint(scope);}});
        if(!outcome.ready)break;
        if(frame.state!=='confirmed'&&acknowledged(outcome.sent))onDelivered(outcome.sent);
        const acknowledgement=deliveryFlight??ackFlight;
        if(acknowledgement){const ready=await within(acknowledgement,deadline);if(!ready.ready)break;}
        if(frame.state!=='confirmed')throw new BridgeError('ONEBOT_ACTION_FAILED','平台发送缺少确认，不能当作已送达');
      } catch (error) {
        if (frame.state === 'in-flight'){frame.state = definitelyRejected(error) ? 'failed' : 'unknown';try{await checkpoint(scope);}catch{}}
        const err=toBridgeError(error);err.delivery=summary(record);
        if (!record.persistenceError&&!['AGENT_TOKEN_INVALID','PERMISSION_DENIED','BACKEND_DISABLED'].includes(err.code)) await notify(record,scope,input,deadline);
        err.message += `；${partialNote(record)}`;throw err;
      }
    }
    input.assertActive();
    if (!summary(record).complete && !record.empty) await notify(record,scope,input,deadline);
    return resultFor(record);
  }
  function prepare(input){
    input.assertActive();
    let scope,authorization;
    if(journal&&input.request){authorization=journal.assertOperation(input.request,input.command);scope=journal.scope(input.request);scope.durableJournal=journal;}
    else{scope=input.request&&requests.get(input.request);if(!scope)scope={operations:new Map()};}
    if(input.request)requests.set(input.request,scope);
    const assertActive=()=>{input.assertActive();if(durable(scope))journal.assertOperation(input.request,input.command);};
    return {scope,input:{...input,assertActive,resumeOnly:input.resumeOnly===true||authorization?.resumeOnly===true}};
  }
  function startRun(input){
    const prepared=prepare(input),scope=prepared.scope;input=prepared.input;const key=normalize(input.command);let record=scope.operations.get(key);
    if(!record){
      if(scope.operations.size>=maxOperations)return Promise.reject(new BridgeError('RATE_LIMITED','本请求的查询记录已达上限，不执行新的查询'));
      record={command:input.command,execution:'not-started',frames:[],unavailableImages:0,retained:true,empty:false,preview:'',lastNotice:null,running:null};scope.operations.set(key,record);
      // work commits in-flight before execute; a separate local-plan snapshot adds no external-effect boundary.
    }
    if(record.running&&record.runningRequest===input.request)return record.running;
    const deadline=Date.now()+callBudgetMs;
    const promise=Promise.resolve().then(()=>work(record,scope,input,deadline)).finally(()=>{if(record.running===promise){record.running=null;record.runningRequest=null;}});
    record.running=promise;record.runningRequest=input.request;return promise;
  }
  function run(input){try{if(closed)throw stopped();return track(startRun(input));}catch(error){return Promise.reject(error);}}
  async function resume(input){
    if(!journal||!input.request||!Array.isArray(input.commands)||!input.commands.length)throw new BridgeError('CONFIG_INVALID','缺少宿主原交付选择');
    const commands=[...input.commands];for(const command of commands){const authority=journal.assertOperation(input.request,command);if(!authority.resumeOnly)throw new BridgeError('CONFIG_INVALID','补送必须使用宿主私有恢复绑定');}
    const scope=journal.scope(input.request);scope.durableJournal=journal;
    const deadline=Math.min(input.deadline??Infinity,Date.now()+callBudgetMs),header=`补送原结果（${new Date(scope.createdAt).toISOString()}），不是重新查询。送达未确认的帧不重发，后台执行未确认时不重查。`;
    const prepared=prepare({...input,command:commands[0],resumeOnly:true}),noticeDelivered=()=>input.onNoticeDelivered?.();
    const announcement={text:header,started:false};

    let attempted=0;
    for(const command of commands){
      if(attempted>=maxFramesPerCall||Date.now()>=deadline)break;
      const page=prepare({...input,command,resumeOnly:true,recoveryAnnouncement:announcement,onDelivered:acknowledgement=>input.onDelivered?.(acknowledgement,command)}),record=scope.operations.get(normalize(command));
      if(!record)throw new BridgeError('PERMISSION_DENIED','原交付操作不存在');
      if(['not-started','unconfirmed'].includes(record.execution))continue;
      await work(record,scope,page.input,deadline,{frameLimit:maxFramesPerCall-attempted,onAttempt:()=>{attempted++;input.onAttempt?.();}});
    }
    if(!announcement.started)await sendPaced(scope,prepared.input,{text:header,images:[],onDelivered:noticeDelivered},deadline);
    const selected=commands.map(command=>scope.operations.get(normalize(command))),states=selected.map(summary),count=name=>states.reduce((n,s)=>n+(s[name]??0),0);
    const execution=['unconfirmed','in-flight','not-started'].find(state=>states.some(s=>s.execution===state))??'returned';
    const delivery={execution,total:count('total'),confirmed:count('confirmed'),pending:count('pending'),failed:count('failed'),unknown:count('unknown'),unavailable:count('unavailable'),unavailableImages:count('unavailableImages'),retained:states.every(s=>s.retained),complete:states.every(s=>s.complete)};
    const note=header+(execution==='unconfirmed'?' 原后台执行结果未确认，不会自动重查。':execution==='not-started'?' 原操作未确认执行，补送不会开始新的查询。':delivery.complete?' 原数据已确认送齐。':` 剩余${delivery.pending+delivery.failed}帧待发，${delivery.unknown}帧未确认，${delivery.unavailable}帧缓存不可恢复，${delivery.unavailableImages}张图片不可恢复；仅补送确定未发缓存，不重查后台。`);
    return {ok:true,verdict:delivery.complete?'answered':'partial',command:commands.length===1?commands[0]:null,imagesSent:selected.reduce((n,r)=>n+r.frames.filter(f=>f.kind==='image'&&f.state==='confirmed'&&!pendingAcks.has(f)).length,0),note,delivery,operations:selected.map(r=>({command:r.command,...summary(r)}))};
  }
  return {
    close,
    pace:(...args)=>closed?Promise.reject(stopped()):sendPaced(...args),
    run,
    resume(input){if(closed)return Promise.reject(stopped());const old=recovering.get(input.request);if(old)return old;const promise=track(resume(input).finally(()=>{if(recovering.get(input.request)===promise)recovering.delete(input.request);}));if(input.request)recovering.set(input.request,promise);return promise;},
    snapshot(request){const live=requests.get(request);if(live)return [...live.operations.values()].map(r=>({command:r.command,...summary(r)}));if(journal&&request){return journal.snapshot(request).operations.map(s=>({...s,complete:s.execution==='returned'&&s.total>0&&s.confirmed===s.total&&!s.unavailableImages}));}return [...(requests.get(request)?.operations.values()??[])].map(r=>({command:r.command,...summary(r)}));},
  };
}
