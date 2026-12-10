// Host scheduler for original durable work. No serialized prompt or old token is replayed.
import {BridgeError, normalizeCode} from '../errors.js';
import {requestStopped} from './request-controls.js';

export function createOfflineCoordinator({store,admitRecovered,dispatch,reconcile=null,assertRecovery=()=>true}={}) {
  const required=['admit','interpret','startAttempt','dispatched','settle','complete','defer','selectReady','describe','assert','isWritable'];
  if(!store||required.some(name=>typeof store[name]!=='function')||typeof admitRecovered!=='function'||typeof dispatch!=='function') {
    throw new BridgeError('CONFIG_INVALID','离线恢复协调器配置无效');
  }
  if(typeof assertRecovery!=='function'||reconcile&&(['inspect','removeQueued'].some(k=>typeof reconcile[k]!=='function')||typeof store.selectUnconfirmed!=='function'))throw new BridgeError('CONFIG_INVALID','离线核实依赖无效');
  const originalLeases=new WeakMap(),pendingAdmissions=new WeakMap(),live=new Map();
  const controller=new AbortController();
  let closed=false,flight=null,reconciliationClock=0;
  const reconciledAt=new Map();
  function active(lease) {
    if(closed)throw requestStopped('shutdown');
    store.assert(lease);
  }
  function release(lease) {
    for(const [actionId,record] of live)if(record.lease===lease)live.delete(actionId);
  }
  // A callback may throw after the transport checkpoint. Preserve that uncertainty.
  function failedAttempt(lease,error) {
    if(!store.isWritable())return;
    let view;
    try {view=store.describe(lease);}catch{return;}
    const attempt=view.attempts.at(-1),code=normalizeCode(error?.code);
    if(view.state==='preparing')store.defer(lease,{requestId:attempt.requestId,code});
    else if(['dispatching','accepted'].includes(view.state))store.settle(lease,{submission:'unknown',requestId:attempt.requestId,code});
  }
  function matches(work,view) {
    return work&&work.id===view.actionId&&work.key===view.key&&work.userId===view.userId&&
      (work.messageId??null)===view.messageId&&work.text===view.message.text;
  }
  async function reconcileOriginal(lease,view) {
    const attempt=view.attempts.at(-1);
    if(!reconcile||!attempt?.sessionId)return 'unknown';
    const assertActive=()=>{active(lease);const current=store.describe(lease);if(current.state!=='unconfirmed'||current.attempts.at(-1)?.requestId!==attempt.requestId)throw requestStopped('changed-attempt');const result=assertRecovery(lease,current);if(result&&typeof result.then==='function'){Promise.resolve(result).catch(()=>{});throw new BridgeError('CONFIG_INVALID','核实守卫必须同步');}if(result!==true)throw requestStopped('reconciliation-denied');return true;};
    const identity={sessionId:attempt.sessionId,requestId:attempt.requestId,assertActive,signal:controller.signal};
    assertActive();const evidence=await reconcile.inspect(identity);assertActive();
    if(evidence.status==='accepted'){
      if(attempt.state!=='accepted')store.settle(lease,{requestId:attempt.requestId,submission:'accepted'});
      return 'accepted';
    }
    if(evidence.status!=='queued')return 'unknown';
    const removed=await reconcile.removeQueued({...identity,itemId:evidence.itemId});assertActive();
    if(removed.status!=='removed')return 'unknown';
    store.confirmRemoved(lease,{requestId:attempt.requestId,itemId:evidence.itemId,proof:removed.proof});return 'ready';
  }
  // Bounded terminal facts exposed by the store: TTL expiry must stay auditable by the host.
  function currentSummary(actionId) {
    if (typeof store.snapshot !== 'function') return { checked: false, found: true, kind: null };
    let snapshot;
    try { snapshot = store.snapshot(); } catch { return { checked: false, found: true, kind: null }; }
    if (!Array.isArray(snapshot)) return { checked: false, found: true, kind: null };
    const job = snapshot.find((item) => item.actionId === actionId);
    return { checked: true, found: Boolean(job), kind: typeof job?.kind === 'string' ? job.kind : null };
  }
  function expiredReports() {
    if (typeof store.pruneExpired !== 'function') return [];
    const events = store.pruneExpired();
    if (!Array.isArray(events)) return [];
    return events.flatMap((event) => {
      if (!event || typeof event.actionId !== 'string') return [];
      return [{ actionId: event.actionId, status: 'expired', ...(typeof event.intentKind === 'string' ? { intentKind: event.intentKind } : {}) }];
    });
  }
  async function runOne(lease, actionId) {
    let admission,report,wasUnconfirmed=false,intentKind=null;
    try {
      active(lease);
      const original=store.describe(lease);wasUnconfirmed=original.state==='unconfirmed';
      intentKind=typeof original.interpretation?.kind==='string'?original.interpretation.kind:null;
      const status=wasUnconfirmed?await reconcileOriginal(lease,original):'ready';
      if(status!=='ready')report={actionId,status:'held',submission:status,...(intentKind?{intentKind}:{})};
      else {
        active(lease);admission=await admitRecovered(lease,store.describe(lease),{signal:controller.signal});
        active(lease);
        if(!admission)report={actionId,status:'deferred',...(intentKind?{intentKind}:{})};
        else {
          const view=store.describe(lease);
          if(typeof admission.release!=='function'||!matches(admission.work,view))throw new BridgeError('CONFIG_INVALID','恢复工作与原身份不符');
          const outcome=await dispatch(lease,admission,view,{signal:controller.signal});
          // 无主回合可能让 TTL 在分类后回收原任务；"被移出存储"本身就是到期终止事实，
          // 必须返回结构化 outcome，而不是静默算作 handled。
          const current=currentSummary(actionId);
          const expired=outcome?.reason==='expired'||current.checked&&!current.found;
          // settleWork 把未派发/不可用工作放回 ready（queued）时，终点是 deferred，不是 handled。
          const deferred=outcome?.action==='queued';
          const kind=typeof outcome?.intentKind==='string'?outcome.intentKind:intentKind??current.kind;
          report={actionId,status:expired?'expired':deferred?'deferred':'handled',...(kind?{intentKind:kind}:{})};
        }
      }
    } catch(error) {
      try {failedAttempt(lease,error);}catch{/* Persistence failure remains fail-closed. */}
      report={actionId,status:closed?'stopped':error?.requestBoundary?'cancelled':'error',code:normalizeCode(error?.code),...(intentKind?{intentKind}:{})};
      if(wasUnconfirmed&&!closed)try{const current=store.describe(lease);if(current.state==='unconfirmed')report={actionId,status:'held',submission:current.attempts.at(-1)?.state==='accepted'?'accepted':'unknown',code:normalizeCode(error?.code),...(intentKind?{intentKind}:{})};}catch{/* A cancelled/expired source cannot be relabelled as live. */}
    } finally {
      try {if(typeof admission?.release==='function')await admission.release();}
      catch(error){report={actionId,status:'error',code:normalizeCode(error?.code),...(intentKind?{intentKind}:{})};}
      release(lease);
    }
    return report;
  }
  function flush() {
    if(flight)return flight;
    if(closed)return Promise.resolve([]);
    flight=Promise.resolve().then(async()=>{
      if(closed)return [];
      // Expired originals are terminal outcomes too: report them (bounded/structured) instead of
      // silently removing durable work the host can no longer see.
      const reports=expiredReports(),seen=new Set(reports.map(report=>report.actionId));
      const busyKeys=new Set([...live.values()].map(record=>record.key)),chosen=[];
      const candidates=[...store.selectReady({limit:1024}),...(reconcile?store.selectUnconfirmed({limit:1024}):[])].map(lease=>({lease,view:store.describe(lease)}));
      const heldIds=new Set(candidates.filter(c=>c.view.state==='unconfirmed').map(c=>c.view.actionId));
      for(const id of reconciledAt.keys())if(!heldIds.has(id))reconciledAt.delete(id);
      candidates.sort((a,b)=>(a.view.state==='ready'?0:1)-(b.view.state==='ready'?0:1)||(a.view.state==='unconfirmed'?(reconciledAt.get(a.view.actionId)??0)-(reconciledAt.get(b.view.actionId)??0):0)||a.view.createdAt-b.view.createdAt||(a.view.seq??0)-(b.view.seq??0));
      for(const {lease} of candidates) {
        active(lease);
        const view=store.describe(lease);
        if(live.has(view.actionId)||busyKeys.has(view.key))continue;
        busyKeys.add(view.key);live.set(view.actionId,{lease,key:view.key});chosen.push({lease,actionId:view.actionId});
        if(view.state==='unconfirmed')reconciledAt.set(view.actionId,++reconciliationClock);
        if(chosen.length===10)break;
      }
      const results=await Promise.all(chosen.map(({lease,actionId})=>runOne(lease,actionId)));
      for(const result of results){seen.add(result.actionId);reports.push(result);}
      // 选择与执行之间也可能到期：保留到期终止事实；若同一任务被记为 cancelled，则以到期为准。
      for(const late of expiredReports()){
        const index=reports.findIndex(report=>report.actionId===late.actionId);
        if(index<0){reports.push(late);seen.add(late.actionId);}
        else if(reports[index].status==='cancelled')reports[index]=late;
      }
      return reports;
    }).finally(()=>{flight=null;});
    return flight;
  }
  const callAsync=(name,...args)=>(store.async??store)[name](...args);
  async function normalAsync(name,lease,...args){active(lease);const result=await callAsync(name,lease,...args);active(lease);return result;}
  function admitAsync(work,input){
    if(pendingAdmissions.has(work))return pendingAdmissions.get(work);
    if(closed)return Promise.reject(requestStopped('shutdown'));
    let result;try{result=callAsync('admit',work,input);}catch(error){return Promise.reject(error);}
    const task=Promise.resolve(result).then(lease=>{
      active(lease);const view=store.describe(lease);
      if(view.actionId!==work.id)throw requestStopped('offline-duplicate');
      const original=originalLeases.get(work)??lease;active(original);
      originalLeases.set(work,original);live.set(view.actionId,{lease:original,key:view.key});return original;
    }).finally(()=>{if(pendingAdmissions.get(work)===task)pendingAdmissions.delete(work);});
    pendingAdmissions.set(work,task);return task;
  }
  const api={
    admit(work,input) {
      if(closed)throw requestStopped('shutdown');
      if(pendingAdmissions.has(work))throw new BridgeError('CONFIG_INVALID','原工作准入提交尚未完成');
      const previous=originalLeases.get(work);
      if(previous){active(previous);return previous;}
      const lease=store.admit(work,input),view=store.describe(lease);
      if(view.actionId!==work.id)throw requestStopped('offline-duplicate');
      originalLeases.set(work,lease);live.set(view.actionId,{lease,key:view.key});return lease;
    },
    isNextReady(lease){
      active(lease);const view=store.describe(lease),first=store.selectReady({key:view.key,limit:1})[0];
      return view.state==='ready'&&first!==undefined&&store.describe(first).actionId===view.actionId;
    },
    interpret(lease,input,options){active(lease);return store.interpret(lease,input,options);},
    stageInterpret(lease,input,options){active(lease);return typeof store.stageInterpret==='function'?store.stageInterpret(lease,input,options):store.interpret(lease,input,options);},
    flushInterpretation(lease){return typeof store.flushInterpretation==='function'?store.flushInterpretation(lease):false;},
    startAttempt(lease,input){active(lease);return store.startAttempt(lease,input);},
    beforeDispatch(lease,{sessionId,requestId}={}) {
      active(lease);
      if(typeof store.prepareDispatch==='function'){
        const prepared=store.prepareDispatch(lease,{sessionId,requestId});
        if(typeof prepared!=='function')throw new BridgeError('CONFIG_INVALID','提交准备未返回同步检查函数');
        return meta=>{active(lease);return prepared(meta);};
      }
      store.startAttempt(lease,{sessionId,requestId});
      return meta=>{
        active(lease);
        const attempt=store.describe(lease).attempts.at(-1);
        if(meta?.requestId!==requestId||attempt?.requestId!==requestId||attempt.sessionId!==sessionId||meta?.sessionId!==undefined&&meta.sessionId!==sessionId)throw new BridgeError('CONFIG_INVALID','提交检查点不属于原尝试');
        store.dispatched(lease,meta);
      };
    },
    // Late actual acceptance must still be recorded after scheduler shutdown.
    settle:(lease,result)=>store.settle(lease,result),
    complete:(lease,result)=>store.complete(lease,result),
    defer:(lease,result)=>{active(lease);return store.defer(lease,result);},
    release,flush,
    stop(){if(!closed){closed=true;controller.abort({reason:'shutdown'});}},
  };
  api.async=Object.freeze({admit:admitAsync,
    interpret:(lease,...args)=>normalAsync('interpret',lease,...args),
    flushInterpretation:async(...args)=>typeof (store.async??store).flushInterpretation==='function'?callAsync('flushInterpretation',...args):false,
    startAttempt:(lease,...args)=>normalAsync('startAttempt',lease,...args),
    settle:async(...args)=>callAsync('settle',...args),
    complete:async(...args)=>callAsync('complete',...args),
    defer:(lease,...args)=>normalAsync('defer',lease,...args),
    confirmRemoved:(lease,...args)=>normalAsync('confirmRemoved',lease,...args),
  });
  return api;
}
