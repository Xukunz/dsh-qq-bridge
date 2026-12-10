// Host-only invocation coordination; model parameters never choose an action or lease.
import {BridgeError} from '../errors.js';
import {effectKey} from './tool-effect-records.js';
export function createToolEffects({journal}={}){
 if(!journal||['reserveEffect','describeEffect','startEffect','settleEffect','scope','isWritable'].some(k=>typeof journal[k]!=='function'))throw new BridgeError('CONFIG_INVALID','副作用协调器缺少持久账本');
 const flights=new WeakMap();
 const annotate=(error,kind,state)=>{if(error&&typeof error==='object'&&!error.requestBoundary&&!error.permissionBoundary)error.effect={kind,state};return error;};
 function check(assertActive){
  if(typeof assertActive!=='function')throw new BridgeError('CONFIG_INVALID','副作用缺少来源守卫');
  const result=assertActive();if(result&&typeof result.then==='function'){Promise.resolve(result).catch(()=>{});throw new BridgeError('CONFIG_INVALID','副作用守卫必须同步');}
  if(result!==true)throw new BridgeError('PERMISSION_DENIED','原动作来源当前无效');
 }
 return {async run(request,{kind,input,assertActive,invoke}={}){
  check(assertActive);if(typeof invoke!=='function')throw new BridgeError('CONFIG_INVALID','副作用缺少宿主执行');
  let lease;try{lease=journal.reserveEffect(request,{kind,input});}catch(error){throw annotate(error,kind,'not-started');}
  const scope=journal.scope(request),key=effectKey(kind,input),state=journal.describeEffect(lease);
  if(state.state==='returned'){check(assertActive);return state.result;}
  let lane=flights.get(scope);const running=lane?.get(key);
  if(running){await running;check(assertActive);return journal.describeEffect(lease).result;}
  if(state.state!=='not-started')throw annotate(new BridgeError('CONFIG_INVALID','原动作结果未确认，未重复执行'),kind,'unconfirmed');
  if(!lane){lane=new Map();flights.set(scope,lane);}
  let started=false,confirmed=false;
  const promise=(async()=>{
   try{check(assertActive);journal.startEffect(lease);started=true;const result=await invoke();journal.settleEffect(lease,{state:'returned',result});confirmed=true;check(assertActive);return journal.describeEffect(lease).result;}
   catch(error){if(started&&!confirmed&&journal.isWritable())try{journal.settleEffect(lease,{state:'unconfirmed'});}catch{/* Never hide the original fault or replay an occurrence. */}throw annotate(error,kind,started&&!confirmed?'unconfirmed':'not-started');}
  })();
  lane.set(key,promise);const cleanup=()=>{if(lane.get(key)===promise)lane.delete(key);if(!lane.size)flights.delete(scope);};promise.then(cleanup,cleanup);
  return promise;
 }};
}
