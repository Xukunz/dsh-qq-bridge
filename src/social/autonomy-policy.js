// Adapted mechanisms: emotional baseline recovery (Emotion Engine), habituation/think-only
// (Persisto Mate), deterministic rolling caps (Companion Emergence). See docs/autonomous-mood-reuse.md.
export const HOUR=3600000, DAY=24*HOUR;
export const MOOD_BASELINE=Object.freeze({joy:.12,amusement:.08,frustration:0,tiredness:.1,concern:.05});
export const AUTONOMY_DEFAULTS=Object.freeze({
 enabled:false,signatureEnabled:true,qzoneEnabled:true,timezone:'Asia/Shanghai',quietHours:[],
 reflectionIntervalMs:3*HOUR,reflectionMinGapMs:HOUR/2,reflectionsPerDay:8,
 dailyTokens:65536,callTokenReserve:8192,signaturePerDay:1,qzonePerDay:1,qzonePerWeek:3,actionGapMs:4*HOUR,
});
const bad=message=>{throw Object.assign(new Error(message),{code:'AUTONOMY_POLICY_INVALID'});};
export function validateAutonomyPatch(patch){
 if(!patch||typeof patch!=='object'||Array.isArray(patch))bad('自主设置必须是对象');
 const out={};
 for(const [key,value] of Object.entries(patch)){
  if(['resumeSignature','resumeQzone','enabled','signatureEnabled','qzoneEnabled'].includes(key)){
   if(typeof value!=='boolean')bad(`${key} 必须为布尔值`);out[key]=value;
  }else if(key==='timezone'){
   if(typeof value!=='string'||value.length>80)bad('时区无效');
   try{new Intl.DateTimeFormat('en',{timeZone:value}).format(0);}catch{bad('请输入有效的 IANA 时区');}out[key]=value;
  }else if(key==='quietHours'){
   if(!Array.isArray(value)||value.length>8||value.some(w=>!w||Object.keys(w).some(k=>!['start','end'].includes(k))||!/^([01]\d|2[0-3]):[0-5]\d$/.test(w.start)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(w.end)))bad('静默时段须为 HH:MM 起止时间');out[key]=value.map(w=>({start:w.start,end:w.end}));
  }else if(['reflectionsPerDay','signaturePerDay','qzonePerDay','qzonePerWeek'].includes(key)){
   if(!Number.isSafeInteger(value)||value<0||value>({reflectionsPerDay:8,signaturePerDay:1,qzonePerDay:1,qzonePerWeek:3}[key]))bad(`${key} 超出首版上限`);out[key]=value;
  }else if(key==='dailyTokens'){
   if(!Number.isSafeInteger(value)||value<0||value>1000000)bad('后台 token 预算范围为 0～1000000');out[key]=value;
  }else if(key==='reflectionIntervalMs'){
   if(!Number.isSafeInteger(value)||value<2*HOUR||value>24*HOUR)bad('空闲反思间隔范围为 2～24 小时');out[key]=value;
  }else bad('不支持的自主设置：'+key);
 }
 return out;
}
export function quietNow(policy,at){
 const parts=new Intl.DateTimeFormat('en-GB',{timeZone:policy.timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(at);
 const clock=parts.find(p=>p.type==='hour').value+':'+parts.find(p=>p.type==='minute').value;
 return policy.quietHours.some(w=>w.start===w.end|| (w.start<w.end?clock>=w.start&&clock<w.end:clock>=w.start||clock<w.end));
}
export function advanceMood(mood,lastAt,at){
 const elapsed=Math.max(0,at-lastAt),blend=Math.exp(-elapsed/(12*HOUR));
 return Object.fromEntries(Object.entries(MOOD_BASELINE).map(([key,base])=>[key,Math.max(0,Math.min(1,base+((mood[key]??base)-base)*blend))]));
}
export function actionAllowed(state,candidate,at){
 const p=state.policy,kind=candidate.action;
 if(!p.enabled||!['signature','qzone'].includes(kind)||!p[kind+'Enabled']||state.manual[kind]||quietNow(p,at))return 'disabled-or-quiet';
 const used=state.actions.filter(a=>a.status!=='cancelled');
 if(used.some(a=>at-a.at<p.actionGapMs))return 'action-gap';
 if(used.filter(a=>a.action===kind&&at-a.at<DAY).length>=p[kind+'PerDay'])return 'daily-limit';
 if(kind==='qzone'&&used.filter(a=>a.action===kind&&at-a.at<7*DAY).length>=p.qzonePerWeek)return 'weekly-limit';
 if(state.actions.some(a=>a.contentHash===candidate.contentHash&&at-a.at<7*DAY))return 'duplicate-content';
 if(state.topics.some(t=>t.topic===candidate.topic&&at-t.at<DAY))return 'topic-habituation';
 return null;
}
