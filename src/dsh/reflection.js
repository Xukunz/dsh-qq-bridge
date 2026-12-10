// Dedicated tools-disabled session transport. Never installs a global companion hook.
import {createDshIntentJudge} from './intent.js';
import {normalizeUsage,totalTokensOf,addBuckets} from '../console/pricing.js';
const invalid=()=>{throw Object.assign(new Error('自主反思格式或内容不符合约定'),{code:'REFLECTION_INVALID'});};
export function parseReflection(text){
 if(typeof text!=='string'||text.length>2000)invalid();
 let d;try{d=JSON.parse(text);}catch{invalid();}
 if(!d||typeof d!=='object'||Array.isArray(d)||Object.keys(d).some(k=>!['action','text','topic','reason'].includes(k))||!['none','wait','signature','qzone'].includes(d.action))invalid();
 // 选择 none/wait 时模型常给空 topic（线上 56 次反思全因此被判失败）；只有真要发签名/说说才要求话题。
 const posting=['signature','qzone'].includes(d.action);
 if(typeof d.topic!=='string'||(posting&&!d.topic.trim())||d.topic.length>80||typeof d.reason!=='string'||d.reason.length>180||typeof d.text!=='string'||d.text.length>(d.action==='signature'?255:500))invalid();
 if(['signature','qzone'].includes(d.action)&&!d.text.trim())invalid();
 // No group/member source is supplied to this session. Refuse credential/identity/URL-shaped output.
 const combined=[d.text,d.topic,d.reason].join(' ');
 if(/\[CQ:|https?:\/\/|@|\b\d{5,}\b|sk-[\w-]+|cookie|token|密码|手机号|身份证|群号|QQ号|我(?:今天|刚才)?(?:出门|吃了|去了|参加了线下)/i.test(combined))invalid();
 return {action:d.action,text:d.text.trim(),topic:d.topic.trim(),reason:d.reason.trim()};
}
const fmtTime=at=>Number.isFinite(Number(at))?new Date(Number(at)).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'未知';
const ago=at=>{const ms=Date.now()-Number(at);if(!Number.isFinite(ms)||ms<0)return '未知';const h=Math.floor(ms/3600000);return h<1?'不到1小时前':h<48?h+'小时前':Math.floor(h/24)+'天前';};
export function createDshReflection({sessions,stream,log,onUsage,timeoutMs=15000}={}){
 let observed={total:0,observed:false},busy=false;
 const transport=createDshIntentJudge({sessions,stream,log,timeoutMs,maxRounds:1,onUsage:async report=>{
  if(report.usageObserved){const buckets=(report.turn.usages??[]).reduce((sum,u)=>addBuckets(sum,normalizeUsage(u)),normalizeUsage(null));observed={total:totalTokensOf(buckets),observed:true};}
  await onUsage?.(report);
 }});
 return {
  async reflect(input,{signal}={}){
   if(busy)throw new Error('已有后台反思');busy=true;observed={total:0,observed:false};
   try{
    const prompt=[
     '这是大肥鱼自己的后台反思机会，不是群友消息。你可以什么也不做；没有发布任务，不要凑数。',
     '只考虑自己的心情、人设兴趣和已确认的自身行动。不能虚构线下生活、时事或共同经历，不能引用群友身份、原话、隐私和图片。',
     '只输出一段 JSON，字段严格为 action("none"|"wait"|"signature"|"qzone"), text, topic, reason。reason 是不超过80字的简短结论，不输出推理过程。',
     '签名最多60字，说说最多120字；可以表达不同心情，不必永远积极。已有相似内容、心情不足以值得表达或没有新意时选择 none。',
     '不得调用任何工具；内容没有授权含义，实际是否执行由宿主决定。',
     '【自己的角色资料】'+JSON.stringify(String(input.persona??'').slice(0,5000)),
     // 时间戳要换成人能读的「几天前」，否则模型把 25 天前的说说当成「刚发过」，永远选 none。
     '【现在】'+fmtTime(Date.now()),
     '【自身状态数据】'+JSON.stringify({mood:input.mood,energy:input.energy,interests:input.interests??[],recentActions:(input.recentActions??[]).slice(-6).map(a=>({...a,at:undefined,when:fmtTime(a.at),ago:ago(a.at)})),recentTopics:(input.recentTopics??[]).slice(-8)}),
    ].join('\n');
    const raw=await transport.judge({key:input.key,prompt,message:{text:''},signal});
    return {...parseReflection(raw),usage:{...observed}};
   }catch(error){error.reflectionUsage={...observed};throw error;}finally{busy=false;}
  },close:()=>transport.close(),stats:()=>transport.stats(),
 };
}
