// Sparse heartbeat -> bounded thought -> host-gated action. Inspired by the pinned reuse references.
import {parseReflection} from '../dsh/reflection.js';
export function createAutonomy({state,reflect,accountControl,getHost,assertHost=()=>true,persona=()=>'',interests=()=>[],ownActions=null,filterText=text=>({ok:true,text}),now=()=>Date.now(),log}={}){
 let stopped=false,timer=null,inflight=null,controller=null;
 const stats={ticks:0,reflections:0,actions:0,failed:0,lastTickAt:null};
 const hostOK=()=>!stopped&&assertHost()===true;
 async function run(){
  stats.ticks++;stats.lastTickAt=now();
  const initial=state.snapshot();if(!initial.policy.enabled||!initial.writable)return;
  if(!hostOK()){state.gate('host-busy-or-unavailable');return;}
  const host=await getHost();if(!host?.ready||!hostOK()){state.gate(host?.reason??'host-unavailable');return;}
  const ticket=state.beginReflection({forceEvent:true});if(!ticket)return;
  stats.reflections++;controller=new AbortController();const current=controller;
  let result,valid;
  try{
   const view=state.snapshot();
   result=await reflect({key:'private:'+view.accountId,persona:persona(),mood:view.mood,energy:view.energy,interests:interests(),recentActions:ownActions?ownActions():view.actions.filter(a=>a.status==='confirmed').slice(-6).map(a=>({action:a.action,text:a.text,at:a.at})),recentTopics:view.topics.slice(-8).map(t=>t.topic)},{signal:current.signal});
   // An injected transport still has to obey the same schema as a real model turn.
   const {usage,...raw}=result;result={...parseReflection(JSON.stringify(raw)),usage};
   if(current.signal.aborted){state.finishReflection(ticket,{cancelled:true},result.usage);return;}
   for(const field of ['text','topic','reason']){
    if(!result[field])continue;const filtered=filterText(result[field]);
    if(!filtered?.ok||filtered.text!==result[field]){
     state.finishReflection(ticket,{failed:true,action:'none',reason:'内容检查未通过'},result.usage);state.gate('outbound-content-rejected');return;
    }
   }
   valid=state.finishReflection(ticket,result,result.usage);
   if(!valid||current.signal.aborted||!hostOK()||!['signature','qzone'].includes(result.action))return;
   const latest=await getHost();if(!latest?.ready||!hostOK()){state.gate('host-changed');return;}
   const grant=state.reserveAction(result);if(!grant)return;
   const input=result.action==='signature'?{operation:'signature_set',signature:result.text}:{operation:'qzone_publish',content:result.text,visibility:'friends'};
   await accountControl.executeAutonomous(input,{grant,assertActive:()=>!current.signal.aborted&&hostOK()});stats.actions++;
  }catch(error){
   stats.failed++;state.finishReflection(ticket,{failed:true,action:'none',reason:'后台步骤未完成'},error?.reflectionUsage??result?.usage);
   log?.warn?.('autonomy.step-failed',{code:error?.code??'AUTONOMY_UNAVAILABLE'});
  }finally{if(controller===current)controller=null;}
 }
 return {
  observe:event=>state.observe(event),
  tick(){if(stopped||inflight)return inflight??Promise.resolve();const pending=run().catch(error=>{stats.failed++;state.gate('host-unavailable');log?.warn?.('autonomy.tick-failed',{code:error?.code??'AUTONOMY_UNAVAILABLE'});});inflight=pending;return pending.finally(()=>{if(inflight===pending)inflight=null;});},
  start(){if(timer||stopped)return;timer=setInterval(()=>{this.tick().catch(()=>{});},60000);timer.unref?.();},
  async stop(){stopped=true;if(timer)clearInterval(timer);timer=null;controller?.abort();await inflight;},
  snapshot:()=>({...state.snapshot(),runtime:{...stats,running:Boolean(inflight),timerActive:Boolean(timer)}}),
  update(patch){controller?.abort();return state.update(patch);},
  interrupt(){controller?.abort();},
  invalidateSources(){controller?.abort();state.invalidateSources();},
  manualOverride:operation=>state.manualOverride(operation),
  context(){const s=state.snapshot();return {label:s.label,mood:s.mood,energy:s.energy,actions:s.actions.filter(a=>a.status==='confirmed').slice(-3).map(a=>({action:a.action,text:a.text,at:a.at}))};},
 };
}
