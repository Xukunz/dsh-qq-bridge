// Self-account business actions only; no arbitrary OneBot method, target identity or filesystem input.
import {createHash} from 'node:crypto';
import {BridgeError} from '../errors.js';
import {createAccountActions,ACCOUNT_STATUS as STATUS,QZONE_VISIBILITY as VISIBILITY} from './account-actions.js';
const FIELDS={profile:[],profile_update:['nickname','sex'],signature_set:['signature'],avatar_set:['imageIndex'],online_status_set:['status'],group_card_set:['card'],qzone_publish:['content','visibility','imageIndices'],qzone_delete:['tid']};
const invalid=message=>{throw new BridgeError('CONFIG_INVALID',message);};
function text(value,max,{empty=false}={}){if(typeof value!=='string'||value.length>max||!empty&&!value.trim())invalid('账号操作文本为空或过长');return value;}
function profileView(data){return {nickname:String(data?.nickname??'').slice(0,100),signature:String(data?.long_nick??'').slice(0,500),sex:['male','female','unknown'].includes(data?.sex)?data.sex:'unknown',status:Number.isFinite(data?.status)?data.status:null};}
export function createAccountControl({api,platform,expectedSelfId,effects,resolveImage,log,autonomy=null,onManual=null,onAction=null}={}){
 let tail=Promise.resolve();const media=new WeakMap();
 const serial=fn=>{const next=tail.then(fn,fn);tail=next.catch(()=>{});return next;};
 const guard=fn=>{if(typeof fn!=='function'||fn()!==true)throw new BridgeError('PERMISSION_DENIED','当前账号操作没有有效来源');};
 async function identify(assertActive){guard(assertActive);if(platform!=='qq-account'||!/^\d{5,12}$/.test(String(expectedSelfId)))throw new BridgeError('PERMISSION_DENIED','当前接入不支持普通QQ账号操作');const info=await api.call('get_login_info',{});guard(assertActive);if(String(info?.user_id)!==String(expectedSelfId))throw new BridgeError('PERMISSION_DENIED','登录账号与绑定账号不一致，未执行操作');return String(expectedSelfId);}
 async function readProfile(accountId){return profileView(await api.call('get_stranger_info',{user_id:accountId,no_cache:true}));}
 async function image(request,index,assertActive){
  if(!Number.isInteger(index)||index<0||index>8||!request?.message?.images?.[index]||typeof resolveImage!=='function')invalid('请指定当前原消息中存在的图片索引');
  let cache=media.get(request);if(!cache){cache=new Map();media.set(request,cache);}if(!cache.has(index))cache.set(index,Promise.resolve().then(()=>resolveImage(request.message.images[index])));
  const resolved=await cache.get(index);guard(assertActive);if(!resolved?.data?.length||resolved.data.length>8388608||!['image/png','image/jpeg','image/gif','image/webp'].includes(resolved.mime))invalid('当前图片格式不支持或超过8MiB');return Buffer.from(resolved.data);
 }
 const nativePerform=createAccountActions({api,identify,readProfile,guard,log});
 const remember=event=>{try{onAction?.(event);}catch{log?.warn?.('account.self-memory-unavailable',{});}};
 async function perform(operation,input,bytes,assertActive,options={}){
  let started=false;
  try{
   const result=await nativePerform(operation,input,bytes,assertActive,{...options,beforeWrite:()=>{options.beforeWrite?.();started=true;}});
   if(started)remember({id:options.actionId,operation,input,result,status:result.verified?'confirmed':'accepted'});
   return result;
  }catch(error){if(started)remember({id:options.actionId,operation,input,accountId:String(expectedSelfId),status:'unknown'});throw error;}
 }
 return {async execute(input,{request,assertActive}={}){
  if(!input||typeof input!=='object'||Array.isArray(input)||!Object.hasOwn(FIELDS,input.operation)||Object.keys(input).some(k=>k!=='operation'&&!FIELDS[input.operation].includes(k)))invalid('账号操作或参数不受支持');
  const operation=input.operation,accountId=await identify(assertActive);if(!request?.message||!request.key)invalid('缺少原消息来源');
  if(operation==='profile')return {ok:true,operation,accountId,verified:true,details:await readProfile(accountId)};
  // Only an already-validated user-origin call can invalidate autonomous field ownership.
  try{onManual?.(operation);}catch{log?.warn?.('account.autonomy-manual-state-unwritable',{operation});}
  if(!effects)throw new BridgeError('CONFIG_INVALID','持久账号操作账本未启用，未执行写入');
  let normalized={};let bytes=[];
  switch(operation){
   case 'profile_update':if(input.nickname===undefined&&input.sex===undefined)invalid('至少提供昵称或性别');if(input.nickname!==undefined)normalized.nickname=text(input.nickname,64);if(input.sex!==undefined){if(![0,1,2].includes(input.sex))invalid('性别必须为0、1或2');normalized.sex=input.sex;}break;
   case 'signature_set':normalized.signature=text(input.signature,255,{empty:true});break;
   case 'avatar_set':normalized.imageIndex=input.imageIndex;bytes=[await image(request,input.imageIndex,assertActive)];break;
   case 'online_status_set':if(!Object.hasOwn(STATUS,input.status))invalid('不支持该在线状态');normalized.status=input.status;break;
   case 'group_card_set':if(!/^group:\d{5,12}$/.test(request.key))invalid('只能修改当前群中自己的名片');normalized.card=text(input.card,64,{empty:true});normalized.groupId=request.key.slice(6);break;
   case 'qzone_publish':normalized.content=text(input.content,2000,{empty:true});normalized.visibility=input.visibility??'friends';if(!Object.hasOwn(VISIBILITY,normalized.visibility))invalid('说说可见范围必须为public/friends/self');if(input.imageIndices!==undefined&&(!Array.isArray(input.imageIndices)||input.imageIndices.length>9||new Set(input.imageIndices).size!==input.imageIndices.length))invalid('说说图片索引无效');normalized.imageIndices=input.imageIndices??[];if(!normalized.content.trim()&&!normalized.imageIndices.length)invalid('说说正文与图片不能同时为空');for(const index of normalized.imageIndices)bytes.push(await image(request,index,assertActive));break;
   case 'qzone_delete':normalized.tid=text(input.tid,128);if(normalized.tid!==normalized.tid.trim()||!/^[-\w]+$/.test(normalized.tid))invalid('说说tid格式无效');break;
  }
  const hashes=bytes.map(b=>createHash('sha256').update(b).digest('hex'));
  try {
   return await effects.run(request,{kind:'account-control',input:{operation,accountId,...normalized,...(hashes.length?{imageHashes:hashes}:{})},assertActive,invoke:()=>serial(()=>perform(operation,normalized,bytes,assertActive))});
  } catch(error){
   if(error?.requestBoundary||error?.permissionBoundary||error?.intentGate)throw error;
   if(error?.effect?.state==='unconfirmed')throw new BridgeError('QQ_OPERATION_UNCONFIRMED','本次QQ操作可能已经执行，结果尚未确认；不要重复提交');
   if(error instanceof BridgeError)throw error;
   throw new BridgeError('ONEBOT_ACTION_FAILED','QQ账号接口暂不可用，未确认操作结果');
  }
 },async executeAutonomous(input,{grant,assertActive}={}){
  // This host-only entry point has no MCP/HTTP route and does not fabricate an inbound request.
  if(!autonomy||!input||!['signature_set','qzone_publish'].includes(input.operation))throw new BridgeError('PERMISSION_DENIED','自主动作未授权');
  const check=()=>{guard(assertActive);return autonomy.assertGrant(grant,input);};
  let started=false;
  try{
   check();
   const result=await serial(()=>perform(input.operation,input,[],check,{actionId:'autonomy:'+grant.id,skipUnchanged:true,beforeWrite:()=>{autonomy.startAction(grant,input);started=true;}}));
   autonomy.settleAction(grant.id,{status:result.details?.unchanged?'cancelled':result.verified?'confirmed':'accepted',verified:result.verified,tid:result.details?.tid,code:result.details?.unchanged?'unchanged':undefined});
   return result;
  }catch(error){
   try{autonomy.settleAction(grant?.id,{status:started?'unknown':'cancelled',code:started?'QQ_OPERATION_UNCONFIRMED':error?.code??'PERMISSION_DENIED'});}catch{/* durable pre-write reservation remains unknown on restart */}
   throw error;
  }
 }};
}
