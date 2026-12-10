// One owner submits complete cumulative snapshots. Only durable generations are acknowledged.
import fs from 'node:fs';
import path from 'node:path';
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import {BridgeError} from '../errors.js';
import {commitLocalFile} from './local-commit.js';
const marker='bridge-atomic-snapshot-v1';
const failure=()=>new BridgeError('CONFIG_INVALID','原子快照提交未确认，拒绝继续写入');
function commit(file,bytes,maxBytes,fsImpl=fs){
 try{const stat=fsImpl.lstatSync(file);if(stat.size>maxBytes)throw failure();}
 catch(error){if(error.code!=='ENOENT')throw error;}
 commitLocalFile(file,bytes,{fsImpl});
}
// Worker messages are processed serially. Both modes call the same fsync+rename helper.
if(!isMainThread&&workerData?.marker===marker){
 let failed=false,writes=workerData.writes,committed=workerData.committed;
 parentPort.on('message',task=>{
  let success=false;
  if(!failed){try{writes++;commit(workerData.file,task.bytes,workerData.maxBytes);committed++;success=true;}catch{failed=true;}}
  if(task.fence){
   const status=new Int32Array(task.fence,0,1),counts=new BigInt64Array(task.fence,8,2);
   Atomics.store(counts,0,BigInt(writes));Atomics.store(counts,1,BigInt(committed));
   Atomics.store(status,0,success?1:2);Atomics.notify(status,0);
  }else parentPort.postMessage({generation:task.generation,success,writes,committed});
 });
}

export function createAtomicSnapshotWriter({file,maxBytes=100663296,timeoutMs=30000,fsImpl=fs}={}){
 if(typeof file!=='string'||!path.isAbsolute(file)||!Number.isSafeInteger(maxBytes)||maxBytes<1||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>2147483647)throw failure();
 let submitted=0,durableGeneration=0,writes=0,committed=0,worker=null,workerStarted=false;
 let closed=false,failed=false,active=null,pending=null,timer=null,termination=null,closing=null;
 const waiters=new Map();let drainResolve=null;
 const ack=generation=>Object.freeze({generation,durableGeneration});
 function clearTimer(){if(timer){clearTimeout(timer);timer=null;}}
 function terminate(){
  if(!termination){worker?.ref();termination=worker?worker.terminate().then(()=>undefined):Promise.resolve();}
  return termination;
 }
 function finishDrain(){if(!active&&!pending&&!waiters.size){if(!termination)worker?.unref();drainResolve?.();drainResolve=null;}}
 function poison(){
  if(!failed){failed=true;clearTimer();active=null;pending=null;
   for(const {reject} of waiters.values())reject(failure());waiters.clear();
   void terminate();finishDrain();
  }
  return failure();
 }
 function settle(generation){
  durableGeneration=Math.max(durableGeneration,generation);
  for(const [id,waiter] of waiters)if(id<=durableGeneration){waiters.delete(id);waiter.resolve(ack(id));}
 }
 function validate(bytes){
  if(closed||failed||submitted>=Number.MAX_SAFE_INTEGER)throw failure();
  if(!(bytes instanceof Uint8Array))throw failure();
  if(bytes.byteLength>maxBytes)throw new BridgeError('RATE_LIMITED','原子快照超出容量上限');
  // A standalone backing store prevents detaching caller Buffer pools on transfer.
  return new Uint8Array(bytes);
 }
 function ensureWorker(){
  if(worker)return;
  worker=new Worker(new URL(import.meta.url),{
   workerData:{marker,file,maxBytes,writes,committed},env:{},execArgv:[],
   resourceLimits:{maxOldGenerationSizeMb:32,maxYoungGenerationSizeMb:8,stackSizeMb:2}
  });workerStarted=true;
  worker.on('message',result=>{
   if(failed)return;
   if(!result||!Number.isSafeInteger(result.generation)||result.generation>submitted||typeof result.success!=='boolean'||!Number.isSafeInteger(result.writes)||!Number.isSafeInteger(result.committed)){poison();return;}
   writes=Math.max(writes,result.writes);committed=Math.max(committed,result.committed);
   if(!result.success){poison();return;}
   // The synchronous fence may already have consumed this earlier generation.
   if(result.generation<=durableGeneration)return;
   if(active?.generation!==result.generation){poison();return;}
   clearTimer();active=null;settle(result.generation);
   if(pending){const next=pending;pending=null;dispatch(next);}else finishDrain();
  });
  worker.on('error',()=>poison());
  worker.on('exit',()=>{if(!termination)poison();});
 }
 function dispatch(task){
  try{
   ensureWorker();active=task;worker.ref();
   timer=setTimeout(()=>poison(),timeoutMs);
   worker.postMessage(task,[task.bytes.buffer]);
  }catch{poison();}
 }
 function write(bytes){
  let copy;
  try{copy=validate(bytes);if(fsImpl!==fs)throw failure();}catch(error){return Promise.reject(error);}
  const generation=++submitted;
  return new Promise((resolve,reject)=>{
   waiters.set(generation,{resolve,reject});const task={generation,bytes:copy};
   if(active)pending=task;else dispatch(task);
  });
 }
 function writeSync(bytes){
  const copy=validate(bytes),generation=++submitted;
  if(!worker){
   try{writes++;commit(file,copy,maxBytes,fsImpl);committed++;settle(generation);return ack(generation);}
   catch{throw poison();}
  }
  // Do not race a main-thread rename against a worker rename. Queue this fence on
  // that same worker, then wait for its actual file AND directory fsync.
  const fence=new SharedArrayBuffer(24),status=new Int32Array(fence,0,1),counts=new BigInt64Array(fence,8,2);
  clearTimer();pending=null;worker.ref();
  try{
   worker.postMessage({generation,bytes:copy,fence},[copy.buffer]);
   const outcome=Atomics.wait(status,0,0,timeoutMs);
   if(outcome==='timed-out'||Atomics.load(status,0)!==1)throw failure();
   writes=Math.max(writes,Number(Atomics.load(counts,0)));committed=Math.max(committed,Number(Atomics.load(counts,1)));
   active=null;settle(generation);finishDrain();return ack(generation);
  }catch{throw poison();}
 }
 function close(){
  if(closing)return closing;
  closed=true;
  closing=(async()=>{
   if(active||pending||waiters.size)await new Promise(resolve=>{drainResolve=resolve;});
   await terminate();if(failed)throw failure();
  })();
  return closing;
 }
 return Object.freeze({writeSync,write,close,stats:()=>Object.freeze({submitted,committed,writes,workerStarted,closed,failed})});
}
