// Additional self-account tools share the existing authenticated bridge transport.
export function createAccountTools({agent,keySchema,tokenSchema}) {
 const str=(max,description)=>({type:'string',maxLength:max,description});
 const index={type:'integer',minimum:0,maximum:8,description:'当前原消息附图的0起始索引；不能指定文件路径或任意URL'};
 const specs=[
  ['qq_get_self_profile','profile','读取大肥鱼自己的QQ昵称、签名、性别和在线状态；不读取Cookie或他人资料。',{},[]],
  ['qq_update_profile','profile_update','修改大肥鱼自己的QQ昵称或性别；未提供的资料保持原样。游戏后台绑定/签到等写操作仍不允许。',{nickname:str(64,'新的QQ昵称'),sex:{type:'integer',enum:[0,1,2],description:'0未知、1男、2女'}},[]],
  ['qq_set_signature','signature_set','修改大肥鱼自己的QQ个性签名，空串表示清空。',{signature:str(255,'签名正文')},['signature']],
  ['qq_set_avatar','avatar_set','使用当前原消息中明确选定的图片修改大肥鱼自己的QQ头像。',{imageIndex:index},['imageIndex']],
  ['qq_set_online_status','online_status_set','设置大肥鱼自己的在线状态；不注销QQ账号。',{status:{type:'string',enum:['online','away','busy','do_not_disturb','invisible','qme']}},['status']],
  ['qq_set_group_card','group_card_set','修改当前群中大肥鱼自己的群名片；不能改其他成员或别的群。空串恢复默认。',{card:str(64,'新群名片')},['card']],
  ['qq_publish_qzone','qzone_publish','发布大肥鱼自己的QQ空间说说，可纯文字或配当前消息中明确同意使用的图片。默认好友可见；内容不要泄露群聊隐私。结果不明确时不要重复发布。',{content:str(2000,'说说正文，有图片时可为空'),visibility:{type:'string',enum:['public','friends','self'],description:'所有人/好友/仅自己，默认friends'},imageIndices:{type:'array',items:index,maxItems:9,uniqueItems:true,description:'只选用户明确同意用于说说的当前消息附图；不能自动转载群聊私人图片'}},['content']],
  ['qq_delete_qzone','qzone_delete','按真实tid删除大肥鱼自己空间的说说，仅在明确要求删除该条时使用；不能猜tid。',{tid:str(128,'发布返回的原始字符串tid，不是QQ消息ID')},['tid']],
 ];
 return specs.map(([name,operation,description,properties,required])=>({name,description,inputSchema:{type:'object',properties:{key:keySchema,token:tokenSchema,...properties},required:['key','token',...required],additionalProperties:false},handler:async({key,token,...body})=>({text:JSON.stringify(await agent.account({key,token,body:{operation,...body}}))})}));
}
