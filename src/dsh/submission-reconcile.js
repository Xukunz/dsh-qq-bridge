// Positive evidence for one host-owned prompt. Queue absence is never nonacceptance.
import {BridgeError} from '../errors.js';
const plain=v=>v!==null&&typeof v==='object'&&(Object.getPrototypeOf(v)===Object.prototype||Object.getPrototypeOf(v)===null);
const safe=v=>typeof v==='string'&&v.length>0&&v.length<=128&&v===v.trim();
const unknown=()=>({status:'unknown'});
function invalid(){throw new BridgeError('CONFIG_INVALID','远端提交核实参数无效');}
function stopped(){const e=new BridgeError('PERMISSION_DENIED','原任务已停止，不能继续远端核实');e.requestBoundary=true;throw e;}
export function createSubmissionReconciler({rpc,log}={}) {
  if(typeof rpc?.call!=='function')invalid();
  const proofs=new WeakMap();
  function owned({sessionId,requestId,assertActive,signal}={}) {
    if(!safe(sessionId)||!safe(requestId)||typeof assertActive!=='function')invalid();
    const guard=()=>{
      if(signal?.aborted)stopped();
      const result=assertActive();
      if(result&&typeof result.then==='function'){Promise.resolve(result).catch(()=>{});invalid();}
      if(result!==true)stopped();
    };
    guard();return {sessionId,requestId,assertActive,signal,guard};
  }
  async function call(own,method,payload) {
    own.guard();let result;
    try {result=await rpc.call(method,payload,{signal:own.signal,beforeDispatch:own.guard});}
    catch(error){if(error?.requestBoundary)throw error;own.guard();return null;}
    own.guard();return result?.ok===true?result.value:null;
  }
  function inbox(value,requestId) {
    if(!plain(value)||!Number.isSafeInteger(value.asOfSeq)||value.asOfSeq< -1||!plain(value.values)||!plain(value.values.inbox))return null;
    const queue=value.values.inbox,ids=new Set(),matches=[];let count=0;
    for(const boundary of ['next-turn','next-step']) {
      if(!Array.isArray(queue[boundary]))return null;
      for(const message of queue[boundary]) {
        if(++count>1024||!plain(message)||!safe(message.id)||ids.has(message.id)||message.role!=='user'||!plain(message.source)||!safe(message.source.kind)||message.source.rpcId!==undefined&&!safe(message.source.rpcId))return null;
        ids.add(message.id);
        if(message.source.kind==='user'&&message.source.rpcId===requestId)matches.push(message.id);
      }
    }
    if(matches.length>1||value.asOfSeq===-1&&count)return null;
    return {throughSeq:value.asOfSeq,matches};
  }
  async function inspectOwned(own) {
    const projected=inbox(await call(own,'session/projections',{sessionId:own.sessionId}),own.requestId);
    if(!projected||projected.throughSeq===-1)return unknown();
    let beforeSeq,expectedLast=projected.throughSeq,matched=0;
    for(let number=0;number<5;number++) {
      const page=await call(own,'session/page',{address:{kind:'session',sessionId:own.sessionId},throughSeq:projected.throughSeq,...(beforeSeq===undefined?{}:{beforeSeq}),maxMessages:200});
      if(!plain(page)||!Array.isArray(page.records)||!page.records.length||page.records.length>200||typeof page.hasMore!=='boolean')return unknown();
      let first,previous;
      for(const record of page.records) {
        const event=record?.event;
        if(!plain(record)||record.type!=='event'||!plain(event)||!Number.isSafeInteger(event.seq)||event.seq<0||event.seq>projected.throughSeq||!safe(event.type)||!Number.isFinite(event.time)||!Object.hasOwn(event,'data')||previous!==undefined&&event.seq!==previous+1)return unknown();
        if(first===undefined)first=event.seq;previous=event.seq;
        if(event.type==='user/message') {
          const source=event.data?.source;
          if(!plain(event.data)||!plain(source)||!safe(source.kind)||source.rpcId!==undefined&&!safe(source.rpcId))return unknown();
          if(source.kind==='user'&&source.rpcId===own.requestId)matched++;
          if(matched>1)return unknown();
        }
      }
      if(previous!==expectedLast||page.hasMore!== (first>0))return unknown();
      if(!page.hasMore) {
        if(matched===1&&projected.matches.length===0)return {status:'accepted'};
        if(matched===0&&projected.matches.length===1)return {status:'queued',itemId:projected.matches[0]};
        return unknown();
      }
      beforeSeq=first;expectedLast=first-1;
    }
    return unknown();
  }
  return {
    inspect:args=>inspectOwned(owned(args)),
    async removeQueued(args={}) {
      const own=owned(args);if(!safe(args.itemId))invalid();const itemId=args.itemId;
      const current=await inspectOwned(own);
      if(current.status!=='queued'||current.itemId!==itemId)return unknown();
      const value=await call(own,'session/updateQueue',{sessionId:own.sessionId,itemId,action:{kind:'remove'}});
      if(!plain(value)||value.accepted!==true)return unknown();
      const proof=Object.freeze({});proofs.set(proof,{sessionId:own.sessionId,requestId:own.requestId,itemId});
      log?.audit?.('offline.queue-removal-confirmed',{sessionId:own.sessionId,requestId:own.requestId,itemId});
      return {status:'removed',proof};
    },
    verifyRemoved(proof,expected={}) {
      const fact=proofs.get(proof);
      return Boolean(fact&&plain(expected)&&fact.sessionId===expected.sessionId&&fact.requestId===expected.requestId&&fact.itemId===expected.itemId);
    },
  };
}
