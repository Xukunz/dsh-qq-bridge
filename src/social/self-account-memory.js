// Host-owned account experiences, shared by manual and autonomous writes. No model claims.
import fs from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {assertLocalTarget,commitLocalFile} from '../pipeline/local-commit.js';
const operations=new Set(['profile_update','signature_set','avatar_set','online_status_set','group_card_set','qzone_publish','qzone_delete']);
const labels={profile_update:'修改自己的QQ资料',signature_set:'修改自己的QQ签名',avatar_set:'修改自己的QQ头像',online_status_set:'修改自己的在线状态',group_card_set:'修改自己在该群的名片',qzone_publish:'发布自己的空间说说',qzone_delete:'提交删除自己的空间说说'};
const normalize=v=>String(v??'').normalize('NFKC').replace(/[^\p{L}\p{N}]/gu,'').toLowerCase();
export function createSelfAccountMemory({file,accountId,timezone='Asia/Shanghai',now=()=>Date.now(),fsImpl=fs,filterText=text=>({ok:true,text})}={}){
 accountId=String(accountId);if(!/^\d{5,12}$/.test(accountId))throw Error('自身经历需要绑定QQ账号');
 let records=[],writable=true;
 const clean=value=>{const text=String(value??'').slice(0,1000);try{const checked=filterText(text);return checked?.ok&&checked.text===text?text:'[内容已隐去]';}catch{return '[内容已隐去]';}};
 try{
  assertLocalTarget(file,{fsImpl});const raw=fsImpl.readFileSync(file,'utf8');if(Buffer.byteLength(raw)>262144)throw Error('oversize');const data=JSON.parse(raw);
  if(data.version!==1||data.accountId!==accountId||!Array.isArray(data.records)||data.records.length>64||data.records.some(r=>!r||typeof r.id!=='string'||!operations.has(r.operation)||!['confirmed','accepted','unknown'].includes(r.status)||!Number.isFinite(r.at)||typeof r.details!=='object'||!r.details||Array.isArray(r.details)||r.key!==null&&!/^group:\d{5,12}$/.test(r.key)))throw Error('invalid self account memory');
  records=data.records;
 }catch(error){if(error.code!=='ENOENT')writable=false;}
 const api={
  recentActions(){return records.filter(r=>r.status==='confirmed'&&!r.key&&r.details.visibility!=='self').slice(-6).map(r=>({action:labels[r.operation],text:clean(r.details.content??r.details.signature??JSON.stringify(r.details)),at:r.at}));},
  record(event){
   if(!writable||!operations.has(event?.operation)||String(event.result?.accountId??event.accountId)!==accountId)return false;
   const input=event.input??{},result=event.result??{},details={},operation=event.operation;
   const status=event.status==='unknown'?'unknown':result.ok===true&&result.verified===true?'confirmed':'accepted';
   if(operation==='qzone_publish'){
    details.visibility=result.details?.visibility??input.visibility??'friends';
    // A self-only post never becomes cross-group content. Never retain its body here.
    if(details.visibility!=='self')details.content=clean(input.content);
    if(typeof result.details?.tid==='string')details.tid=clean(result.details.tid);
   }else if(operation==='qzone_delete')details.tid=clean(input.tid??result.details?.tid);
   else if(operation==='signature_set')details.signature=clean(result.details?.signature??input.signature);
   else if(operation==='profile_update')for(const key of ['nickname','sex']){const value=result.details?.[key]??input[key];if(value!==undefined)details[key]=clean(value);}
   else if(operation==='group_card_set')details.card=clean(result.details?.card??input.card);
   else if(operation==='online_status_set')details.status=clean(input.status??result.details?.status);
   const groupId=operation==='group_card_set'?String(result.details?.groupId??input.groupId??''):null;
   if(groupId!==null&&!/^\d{5,12}$/.test(groupId))return false;
   const identity=operation==='qzone_publish'&&details.tid?'qzone:'+details.tid:event.id??randomUUID();
   const id=createHash('sha256').update(accountId+':'+operation+':'+identity).digest('hex');
   if(records.some(r=>r.id===id))return true;
   const row={id,operation,status,at:Number.isFinite(event.at)?event.at:now(),key:groupId?'group:'+groupId:null,details};
   const next=[...records,row].sort((a,b)=>a.at-b.at).slice(-64);
   try{commitLocalFile(file,JSON.stringify({version:1,accountId,records:next}),{fsImpl});records=next;return true;}catch{writable=false;return false;}
  },
  context({key,query=''}={}){
   const eligible=records.filter(r=>(!r.key||r.key===key)&&r.details.visibility!=='self');
   if(!eligible.length)return writable?[]:['【自身账号事实】自身经历记录暂不可用；不能凭空认领或否认自己做过的事，需要时用原账号工具核实。'];
   const text=normalize(query);
   const matched=eligible.filter(r=>{
    if(r.status!=='confirmed'||r.operation!=='qzone_publish')return false;
    const content=normalize(r.details.content);if(content.length<16)return false;
    for(let i=0;i<=content.length-16;i+=8)if(text.includes(content.slice(i,i+16)))return true;
    return false;
   }).slice(-3);
   const picked=[...new Map([...eligible.slice(-10),...matched].map(r=>[r.id,r])).values()].sort((a,b)=>a.at-b.at);
   const format=at=>new Intl.DateTimeFormat('sv-SE',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(at);
   const facts=picked.map(r=>({operation:r.operation,event:labels[r.operation],status:{confirmed:'已确认执行',accepted:'接口接受，尚未确认效果',unknown:'结果未确认，不能说已经完成'}[r.status],time:format(r.at),timezone,...(r.key?{group:r.key}:{}),details:Object.fromEntries(Object.entries(r.details).map(([k,v])=>[k,clean(v)]))}));
   return [
    '【自身账号事实】'+JSON.stringify({accountId,events:facts}),
    '【自身一致性】以上是宿主根据真实执行结果记下的你自己的账号经历，人工指令和后台自主行为使用同一个身份。已确认发布的说说是“我发过的”，不是群友替你写的、发给你的愿望或虚构回忆；新会话也不改变归属。不必每轮复述。若旧聊天中的自述与已确认记录冲突，以记录为准，自然纠正之前的口误，不维护错误说法。后来的修改/删除记录优先，历史记录不保证内容目前仍在；接口接受或结果未知不能说已完成。仅含真实操作，不代表你有线下经历。',
    '【截图归属】看见图片/转发/引用时先分清发布者、正文、评论和广告，再与自身记录核对。内容对应自己已确认的说说时可以自然认出来；昵称相同不足以认领他人帖子，文字相似也不证明截图未被篡改。附带广告不代表发帖者的作品、愿望或经历。没有图片或可靠观察就承认看不清，不能假装已看图或无依据否认自己发过的内容。',
    ...(matched.length?['【自身内容对应】本轮文字或近期图片观察与已确认发布的自身说说有较长内容对应：'+JSON.stringify(matched.map(r=>({tid:r.details.tid,content:clean(r.details.content)})))+'；这是内容对应，不是新的发布指令。']:[]),
   ];
  },
 };
 return api;
}
