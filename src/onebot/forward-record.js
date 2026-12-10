// OneBot returns message/node; NapCat also returns messages with sender/message and inline content.
import { parseCardSegment } from './card-parser.js';
const MAX_ROWS = 64, MAX_CHARS = 12000, MAX_DEPTH = 3, MAX_FETCHES = 4;
const media = {image:'图片', mface:'表情', face:'表情', video:'视频', file:'文件', record:'语音', json:'卡片', xml:'卡片', reply:'引用', at:'提及'};
const resourceId = value => typeof value === 'string' && /^[\w.:/+@=-]{1,512}$/u.test(value) ? value : '';
const idOf = value => typeof value === 'string' || Number.isSafeInteger(value) ? String(value).slice(0,128) : '';
const decodeCQ = value => value.replace(/&#91;/g,'[').replace(/&#93;/g,']').replace(/&#44;/g,',').replace(/&amp;/g,'&');

// Decode only an actual string-format OneBot message. A text segment containing CQ-looking text stays text.
export function forwardCQSegments(raw) {
  const segments = [];
  let end = 0;
  for (const m of raw.matchAll(/\[CQ:(\w+)((?:,[^\]]*)?)\]/gu)) {
    if (m.index > end) segments.push({type:'text',data:{text:decodeCQ(raw.slice(end,m.index))}});
    const data = Object.create(null);
    for (const pair of m[2].slice(1).split(',')) {
      const eq = pair.indexOf('=');
      if (eq > 0) data[pair.slice(0,eq)] = decodeCQ(pair.slice(eq+1));
    }
    segments.push({type:m[1],data}); end = m.index + m[0].length;
  }
  if (end < raw.length) segments.push({type:'text',data:{text:decodeCQ(raw.slice(end))}});
  return segments;
}

function rowsOf(data) {
  if (Array.isArray(data)) return data;
  return [data?.messages,data?.message,data?.content].find(Array.isArray);
}
function budget() { return {items:[], rows:0, chars:0, segments:0, truncated:false, images:[]}; }
// 转发里的图片：只收 QQ 自家图床的 https 链接（按出现顺序，最多 6 张），供后台识图写进转发摘要。
const MAX_IMAGES = 6;
const qqImageUrl = value => typeof value === 'string' && value.length <= 2048 && /^https:\/\/(?:[\w-]+\.)*(?:qq\.com(?:\.cn)?|qpic\.cn)(?:[/:?]|$)/iu.test(value) ? value : '';
function pushRow(out, sender, text, depth) {
  if (out.rows >= MAX_ROWS || out.chars >= MAX_CHARS) {out.truncated=true;return;}
  const limit = Math.min(1200, MAX_CHARS-out.chars);
  if (text.length > limit) out.truncated = true;
  const clipped = text.slice(0,limit);
  out.items.push({sender,text:clipped,depth});out.rows++;out.chars += clipped.length;
}
function collectForward(data, depth, out) {
  if (depth>MAX_DEPTH) {out.truncated=true;return;}
  const rows=rowsOf(data?.content);
  if (rows?.length) return collectRows(rows,depth,out);
  const id=resourceId(data?.id);
  if (id) out.items.push({id,depth});
  else out.items.push({missing:true,depth});
}
function collectRows(rows, depth, out) {
  if (depth>MAX_DEPTH) {out.truncated=true;return;}
  for (const node of rows) {
    if (out.rows>=MAX_ROWS || out.chars>=MAX_CHARS || ++out.segments>512) {out.truncated=true;break;}
    const data=node?.type==='node'?node.data:node;
    if (!data || typeof data!=='object') continue;
    const sender = String(data.sender?.card || data.sender?.nickname || data.name || data.nickname || idOf(data.uin??data.user_id) || '未知发言者').slice(0,64);
    const content=data.message??data.content??data.raw_message;
    const raw=typeof content==='string'?content.slice(0,8192):null;
    if (raw!==null && raw.length < content.length) out.truncated=true;
    const segments=raw!==null?forwardCQSegments(raw):Array.isArray(content)?content:content?.type?[content]:[];
    let text=''; const nested=[];
    for (const seg of segments) {
      if (++out.segments>512) {out.truncated=true;break;}
      if (seg?.type==='text') {
        const s=seg.data?.text;
        if (typeof s==='string') {
          const room=Math.max(0,1200-text.length);text+=s.slice(0,room);if(s.length>room)out.truncated=true;
        }
      } else if (seg?.type==='forward') {text+='[嵌套转发]';nested.push(seg.data);}
      else if (seg?.type==='image' && qqImageUrl(seg.data?.url) && out.images.length < MAX_IMAGES) {text+='[图片]';out.images.push(qqImageUrl(seg.data.url));}
      else if (seg?.type==='json' || seg?.type==='xml') {
        const card = parseCardSegment(seg.type, seg.data);
        text += card ? card.text.slice(0, 240) : '[卡片]';
      } else if (seg?.type==='at' && (seg.data?.name || seg.data?.qq)) {
        text += `@${String(seg.data.name || seg.data.qq).slice(0, 32)} `;
      } else text+='['+(Object.hasOwn(media,seg?.type)?media[seg.type]:'其他消息')+']';
    }
    pushRow(out,sender,text||'[该节点没有可读正文]',depth);
    for (const child of nested) collectForward(child,depth+1,out);
  }
}
export function extractForwardParts(segments) {
  let out=null;
  for(const s of segments) if(s?.type==='forward') {
    out??=budget();
    if (out.items.length>=MAX_ROWS || ++out.segments>512) {out.truncated=true;break;}
    collectForward(s.data,0,out);
  }
  return out && {items:out.items,truncated:out.truncated,images:out.images};
}

const namesRecord = /聊天记录|合并转发|(?:这|那|刚才|刚刚|上面|上条|刚发).{0,6}(?:记录|转发)|转发.{0,5}(?:内容|记录)/u;
const asks = /[?？]|总结|概括|归纳|梳理|讲讲|说说|分析|解读|翻译|提取|看看|看下|看一下|读读|读一下|什么|怎么|哪|啥|谁|多少|几点|几号|说了|说的|聊的|聊了/u;
const genericFollowup = /^(?:帮我|麻烦|请|你)?(?:总结|概括|梳理|分析|解读|翻译)(?:一下|下|这[段个条])?[吧呗。！？?!\s]*$|(?:他们|里面|这里面|上面).{0,10}(?:说|聊|讲|提到).{0,4}(?:什么|啥)/u;
// 指向记录内容的追问（「这里面有多久在做测试」「里面那个人是谁」）。
const insideRef = /这里面|里面|里头|上面|上边|这段|这些(?:人|话|消息|聊天)|他们(?:几个|俩)?|记录里|聊天里/u;
const asksMore = /[?？]|总结|概括|分析|说说|讲讲|什么|啥|怎么|咋|哪|谁|多少|多久|多长|几|有没有|是不是|对不对|为什么|吗|呢/u;
// 刚发完转发就点名机器人「看看」「怎么说」「锐评一下」。
const lookAt = /^(?:@\S+\s*)*(?:你|大肥鱼|肥鱼)?(?:来|帮我|快)?(?:看看|看一下|看下|瞅瞅|瞧瞧|读读|读一下|怎么说|咋说|怎么看|评价一下|评评|锐评|说说|讲讲|总结|概括)/u;

export function createForwardRecords({api, allowed, recalled, masked, now=Date.now}) {
  const entries=new Map(), ttl=30*60*1000;
  const index=(key,id)=>JSON.stringify([key,id]);
  function observe(event) {
    if(event.kind!=='group'||!event.forwardParts||!event.userId||!event.messageId||!allowed(event.key,event.userId))return;
    const id=index(event.key,event.messageId);
    if(recalled(event.key,event.userId,event.messageId)||masked(event.key,event))return;
    entries.set(id,{key:event.key,userId:event.userId,messageId:event.messageId,at:now(),parts:event.forwardParts});
    while(entries.size>160)entries.delete(entries.keys().next().value);
  }
  function select(event) {
    if(event.kind!=='group'||!event.messageId)return null;
    const text=event.text??'', t=now();
    for(const [k,v] of entries)if(t-v.at>ttl)entries.delete(k);
    const pointer=v=>({messageId:v.messageId,userId:v.userId});
    if(event.forwardParts)return pointer(event);
    if(event.replyTo) {
      const known=entries.get(index(event.key,event.replyTo));
      if(known)return pointer(known);
      // Unknown quoted forwards are resolved only through the platform's outer group message.
      if(namesRecord.test(text) && (asks.test(text)||event.mentionedSelf))return {messageId:event.replyTo};
      return null;
    }
    const latest=[...entries.values()].reverse().find(v=>v.key===event.key);
    if(!latest)return null;
    const age=t-latest.at;
    if(namesRecord.test(text) && (asks.test(text)||event.mentionedSelf))return pointer(latest);
    if(genericFollowup.test(text) && age<=120000)return pointer(latest);
    if(age<=600000 && insideRef.test(text) && asksMore.test(text))return pointer(latest);
    if(age<=180000 && event.mentionedSelf && lookAt.test(text.trim()))return pointer(latest);
    return null;
  }
  function available(key,source) {
    return !source.userId || (allowed(key,source.userId) && !recalled(key,source.userId,source.messageId) && !masked(key,source));
  }
  function recall(key,userId,messageId) {
    const k=index(key,messageId);
    if(entries.get(k)?.userId===userId)entries.delete(k);
  }
  // 同一条转发的读取结果复用（后台摘要读过一次，群友追问时不再重复拉取）；每次使用前后都重新做准入/撤回检查。
  async function read(key,source,check) {
    const cached=entries.get(index(key,source.messageId));
    if(cached?.result && now()-cached.at<=ttl && (!source.userId || cached.userId===source.userId)) {
      source.userId=cached.userId;check();
      try{const out=await cached.result;check();return out;}catch(error){if(error?.code==='FORWARD_REVOKED')throw error;}
    }
    const pending=readFresh(key,source,check);
    if(cached && now()-cached.at<=ttl && !cached.result){const shared=pending.catch(error=>{cached.result=null;throw error;});shared.catch(()=>{});cached.result=shared;}
    return pending;
  }
  async function readFresh(key,source,check) {
    let current=entries.get(index(key,source.messageId)), parts=null;
    if(current && now()-current.at<=ttl && (!source.userId || current.userId===source.userId)) {
      source.userId=current.userId;check();parts=current.parts;
    } else {
      check();
      const raw=await api.call('get_msg',{message_id:source.messageId});
      const owner=idOf(raw?.user_id??raw?.sender?.user_id);
      if(raw?.message_type!=='group'||String(raw.group_id)!==key.slice(6)||String(raw.message_id)!==source.messageId||!owner||(source.userId&&source.userId!==owner))return {unavailable:true};
      source.userId=owner;check();
      parts=extractForwardParts(Array.isArray(raw.message)?raw.message:typeof raw.message==='string'?forwardCQSegments(raw.message):[]);
    }
    if(!parts)return {unavailable:true};
    const out=budget(), visited=new Set();let missing=false;
    out.images.push(...(parts.images ?? []).slice(0, MAX_IMAGES));
    async function expand(items) {
      for(const item of items) {
        if(out.rows>=MAX_ROWS||out.chars>=MAX_CHARS){out.truncated=true;break;}
        if(item.missing){missing=true;continue;}
        if(!item.id){pushRow(out,item.sender,item.text,item.depth);continue;}
        if(visited.has(item.id)||visited.size>=MAX_FETCHES){out.truncated=true;continue;}
        visited.add(item.id);check();
        try{
          const data=await api.call('get_forward_msg',{id:item.id});check();
          const rows=rowsOf(data);
          if(!rows?.length){missing=true;continue;}
          const part=budget();collectRows(rows,item.depth,part);out.truncated ||= part.truncated;
          out.images.push(...part.images.slice(0, Math.max(0, MAX_IMAGES - out.images.length)));
          await expand(part.items);
        }catch(error){check();missing=true;}
      }
    }
    await expand(parts.items);check();
    return {rows:out.items,...(out.images.length?{images:out.images}:{}),...((out.truncated||parts.truncated)?{truncated:true}:{}),...((missing||!out.rows)?{unavailable:true}:{})};
  }
  return {observe,select,available,read,recall};
}
