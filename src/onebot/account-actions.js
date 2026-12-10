// Shared native account action implementation. Caller owns provenance, serial lane and journaling.
import {BridgeError} from '../errors.js';
export const ACCOUNT_STATUS=Object.freeze({online:10,away:30,busy:50,do_not_disturb:70,invisible:40,qme:60});
export const QZONE_VISIBILITY=Object.freeze({public:1,friends:4,self:64});
export function createAccountActions({api,identify,readProfile,guard,log}){
 return async function perform(operation,input,bytes,assertActive,{beforeWrite,skipUnchanged=false}={}){
  const accountId=await identify(assertActive);let action,params,expected=null;
  switch(operation){
   case 'profile_update':{
    const before=await readProfile(accountId);guard(assertActive);
    params={nickname:input.nickname??before.nickname,...(input.sex!==undefined?{sex:input.sex}:{})};
    if(!params.nickname)throw new BridgeError('CONFIG_INVALID','无法取得原昵称，未修改资料');
    action='set_qq_profile';expected={nickname:params.nickname,...(input.sex!==undefined?{sex:{0:'unknown',1:'male',2:'female'}[input.sex]}:{})};break;
   }
   case 'signature_set':{
    if(skipUnchanged){const before=await readProfile(accountId);guard(assertActive);if(before.signature===input.signature)return {ok:true,operation,accountId,verified:true,details:{signature:input.signature,unchanged:true}};}
    action='set_self_longnick';params={longNick:input.signature};expected={signature:input.signature};break;
   }
   case 'avatar_set':action='set_qq_avatar';params={file:'base64://'+bytes[0].toString('base64')};break;
   case 'online_status_set':action='set_online_status';params={status:ACCOUNT_STATUS[input.status],ext_status:0,battery_status:0};expected={status:params.status};break;
   case 'group_card_set':action='set_group_card';params={group_id:input.groupId,user_id:accountId,card:input.card};break;
   case 'qzone_publish':action='send_qzone_msg';params={content:input.content,ugc_right:QZONE_VISIBILITY[input.visibility],...(bytes.length?{images:bytes.map(b=>'base64://'+b.toString('base64'))}:{})};break;
   case 'qzone_delete':action='delete_qzone_msg';params={tid:input.tid};break;
   default:throw new BridgeError('CONFIG_INVALID','不支持的账号操作');
  }
  guard(assertActive);beforeWrite?.();guard(assertActive);
  const raw=await api.call(action,params);
  if(raw&&typeof raw.result==='number'&&raw.result!==0)throw new BridgeError('ONEBOT_ACTION_FAILED','QQ接口未接受本次修改');
  let verified=false,details={accepted:true};
  if(operation==='qzone_publish'){
   if(typeof raw?.tid!=='string'||!raw.tid||raw.tid.length>128)throw new BridgeError('ONEBOT_ACTION_FAILED','空间已提交但没有返回可核查的说说ID');
   details={tid:raw.tid,visibility:input.visibility,imageCount:bytes.length};verified=true;
  }else if(operation==='qzone_delete')details={tid:input.tid,accepted:true};
  else if(operation==='group_card_set'){
   try{const current=await api.call('get_group_member_info',{group_id:input.groupId,user_id:accountId,no_cache:true});verified=current?.card===input.card;details={card:input.card,groupId:input.groupId,accepted:true};}catch{/* no readback claim */}
  }else if(expected){
   try{const current=await readProfile(accountId);verified=Object.entries(expected).every(([k,v])=>current[k]===v);details={...expected,accepted:true};}catch{/* accepted without independent verification */}
  }
  log?.audit?.('account.action',{operation,accountId,verified});return {ok:true,operation,accountId,verified,details};
 };
}
