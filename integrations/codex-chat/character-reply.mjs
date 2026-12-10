// Format only facts already accepted by the verifier. Follow-ups can reuse the same evidence.
const reason = /怎么(?:看|认|辨|判断|确定|知道)|咋(?:看|认|判断)|如何(?:看出|辨认|判断)|从哪(?:儿|里|点)看|为什么|为啥|哪(?:些|个)特征|依据|证据|理由|细说|详细(?:说|解释|讲)/iu;
const source = /(?:链接|出处|来源|官网(?:地址|页面)?|官方原文|参考页面)/u;
const noSource = /(?:不用|不要|不需要|别|无需|无须)\s*(?:再)?(?:给我)?(?:给|发|贴|附|带|放|加|说|写|提供)?(?:上|个|一下)?(?:官方|参考)?(?:链接|出处|来源|官网)/u;
const noReason = /(?:不(?:用|要|需(?:要)?)|别|无须)\s*(?:说|讲|给|附|写|再|看|解释|分析)*(?:理由|依据|证据|解释|分析|展开|细说)/u;
const justName = /(?:只(?:要|说|告诉我|给)|就说)(?:角色)?(?:名字?|姓名)|(?:角色名|名字|姓名)(?:就行|就好|即可)/u;
// Match standalone follow-ups only. “为什么下雨” and “官网打不开” start new topics.
const asksWork = /哪(?:个|部|款)(?:作品|游戏|动漫|动画|番)|出自哪(?:里|部|个)/u;
const followup = /^(?:怎么(?:看|认|辨|判断|确定|知道)(?:出|出来)?|咋(?:看|认|判断|知道)(?:出|出来)?|从哪(?:里|儿|点)看出来|如何(?:判断|辨认)|为啥|为什么|(?:你判断的)?依据|证据|理由|哪些特征|细说|哪(?:个|部|款)(?:作品|游戏|动漫|动画|番)|出自哪里|(?:官方|原文|参考)?(?:出处|来源|链接|原文|官网)(?:链接|地址)?)(?:是[她他它])?(?:的)?$/u;

export function isCharacterFollowup(text) {
  const q=String(text??'').trim();
  if (!q || q.length>48) return false;
  const core=q.replace(/[?!！？。~～\s]+$/u,'')
    .replace(/^(?:所以|那)?(?:你是|你|是)?(?:能不能|可以|能)?(?:给我|发我|给个|给|发个|来个|贴个|有没有|有)?(?:一个|个)?/u,'')
    .replace(/(?:给我看看|在哪里|在哪儿|在哪|是什么|是啥|有吗|看看|一下)?[呢吗么嘛呀啊呗吧]*$/u,'');
  return followup.test(core);
}

export function renderCharacterReply(result, question='') {
  if (result.status==='multiple') {
    return result.items.map((item,i)=>'第'+(i+1)+'张：'+renderCharacterReply(item,question)).join('\n');
  }
  if (!['verified','likely'].includes(result.status)) return result.text;
  const askingSource=source.test(question) && !noSource.test(question);
  const askingWhy=reason.test(question) && !noReason.test(question);
  const followOnly=isCharacterFollowup(question);
  if (followOnly && asksWork.test(question)) return (result.status==='likely'?'应该是':'')+'《'+result.work+'》';
  const tentative=result.status==='likely';
  const nameOnly=justName.test(question);
  const title=nameOnly?result.name:'《'+result.work+'》的'+result.name;
  let intro=title;
  if (tentative) intro='看着像'+title;
  else if (!nameOnly && result.subject==='cosplay') intro='cos 的是'+title;
  const parts=[];
  if (!followOnly || !askingSource && !askingWhy) parts.push(intro);
  if (askingWhy) {
    const count=/详细|哪些|细说|分别|证据都/u.test(question)?2:1;
    const details=result.features.slice(0,count).map(f=>f.detail.replace(/[。；，]+$/u,''));
    parts.push((tentative?'我主要看的是':'')+details.join('，还有')+'。');
  }
  if (askingSource) parts.push(result.url || '我手上没找到能确认的出处');
  return parts.join('\n');
}
