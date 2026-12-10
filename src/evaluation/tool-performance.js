// Deterministic evidence aggregation only; callers must verify actual request outputs.
import {createHash} from 'node:crypto';
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
const id=v=>typeof v==='string'&&/^[a-z][a-z0-9-]{0,47}$/u.test(v);
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const invalid=()=>{throw Object.assign(new Error('Invalid performance protocol or request observation'),{code:'INVALID_PERFORMANCE_OBSERVATION'});};
function validate(protocol,arm){
 if(!protocol||protocol.version!==1||!id(protocol.id)||protocol.p90MaxIncrease!==0.2||!integer(protocol.replicates,1,10)||!integer(protocol.warmupRounds,0,10000)||!integer(protocol.measuredRounds,1,10000)||!Array.isArray(protocol.cases)||!protocol.cases.length||protocol.cases.length>32)invalid();
 const cases=new Set();for(const c of protocol.cases){if(!c||!id(c.id)||cases.has(c.id)||!integer(c.groups,1,4)||!integer(c.prefill,0,1024)||!integer(c.images,0,256))invalid();cases.add(c.id);}
 if(!arm||!Array.isArray(arm.records)||arm.records.length>12800000)invalid();
 const seen=new Set();for(const r of arm.records){
  if(!r||typeof r.sampleId!=='string'||r.sampleId.length>100||!cases.has(r.caseId)||!new RegExp(`^${r.caseId}:r[0-9]+:n[0-9]+:g[0-9]+$`,'u').test(r.sampleId)||seen.has(r.sampleId)||r.phase!=='measure'||typeof r.durationMs!=='number'||!Number.isFinite(r.durationMs)||r.durationMs<0||typeof r.verified!=='boolean'||(r.verified?r.failureCode!==undefined:typeof r.failureCode!=='string'||!/^[A-Z][A-Z0-9_-]{0,79}$/u.test(r.failureCode)))invalid();
  seen.add(r.sampleId);
 }
}
function stats(rows){const sorted=rows.map(r=>r.durationMs).sort((a,b)=>a-b),n=sorted.length;return {samples:n,medianMs:n?(n%2?sorted[(n-1)/2]:(sorted[n/2-1]+sorted[n/2])/2):null,p90Ms:n?sorted[Math.ceil(n*0.9)-1]:null};}
export function summarizeToolPerformance({protocol,baseline,candidate}={}){
 validate(protocol,baseline);validate(protocol,candidate);
 const protocolHash=createHash('sha256').update(JSON.stringify(protocol)).digest('hex'),failures=[];
 const comparable=hash(baseline.sourceHash)&&hash(candidate.sourceHash)&&baseline.protocolHash===protocolHash&&candidate.protocolHash===protocolHash&&hash(baseline.workloadHash)&&baseline.workloadHash===candidate.workloadHash;
 if(!comparable)failures.push({code:'INCOMPARABLE_INPUT'});
 const cases=protocol.cases.map(c=>{
  const rows={baseline:baseline.records.filter(r=>r.caseId===c.id),candidate:candidate.records.filter(r=>r.caseId===c.id)},expected=new Set();
  for(let rep=0;rep<protocol.replicates;rep++)for(let n=0;n<protocol.measuredRounds;n++)for(let g=0;g<c.groups;g++)expected.add(`${c.id}:r${rep}:n${n}:g${g}`);
  let complete=true;
  for(const [arm,items] of Object.entries(rows)){
   if(items.length!==expected.size||items.some(r=>!expected.has(r.sampleId))){complete=false;failures.push({caseId:c.id,arm,code:'SAMPLE_SET_MISMATCH'});}
   for(const r of items)if(!r.verified)failures.push({caseId:c.id,arm,sampleId:r.sampleId,code:r.failureCode});
  }
  const b=stats(rows.baseline),a=stats(rows.candidate),p90Increase=b.p90Ms>0&&a.p90Ms!==null?a.p90Ms/b.p90Ms-1:null;
  let status;
  if(!comparable||!complete)status='unverified';
  else if([...rows.baseline,...rows.candidate].some(r=>!r.verified))status='failed';
  else if(b.p90Ms===0){status='unverified';failures.push({caseId:c.id,code:'ZERO_REFERENCE_P90'});}
  // Permit only machine-rounding error at the exact mathematical20% boundary.
  else if(p90Increase>protocol.p90MaxIncrease+4*Number.EPSILON){status='failed';failures.push({caseId:c.id,code:'P90_REGRESSION'});}
  else status='passed';
  return {id:c.id,status,baseline:b,candidate:a,p90Increase};
 });
 return {scope:'D1-deterministic-only',status:cases.some(c=>c.status==='failed')?'failed':cases.some(c=>c.status==='unverified')?'unverified':'passed',cases,failures};
}
