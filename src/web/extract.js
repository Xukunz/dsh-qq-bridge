export function decodeEntities(value){return String(value??'').replace(/&(?:amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi,entity=>{const names={'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'",'&nbsp;':' '};if(names[entity.toLowerCase()])return names[entity.toLowerCase()];const n=entity[2].toLowerCase()==='x'?parseInt(entity.slice(3,-1),16):Number(entity.slice(2,-1));return n>0&&n<=0x10ffff?String.fromCodePoint(n):'�';});}
export function stripTags(html){return decodeEntities(String(html).replace(/<!--[\s\S]*?-->/g,' ').replace(/<(script|style|noscript|template|nav|footer|header)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,' ').replace(/<[^>]+>/g,' ')).replace(/\s+/g,' ').trim();}
function attributes(tag){const out={};for(const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g))out[m[1].toLowerCase()]=decodeEntities(m[2]??m[3]??m[4]);return out;}
function literal(value){return value.replace(/\\(?:u([\da-f]{4})|x([\da-f]{2})|([\\/'"]))/gi,(_,u,x,c)=>u||x?String.fromCodePoint(parseInt(u??x,16)):c);}
function documentBody(html){
 const clean=html.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi,' ').replace(/<title\b[^>]*>[\s\S]*?<\/title\s*>/gi,' ');
 return /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(clean)?.[1]??clean;
}
function placeholderBody(body){
 return Boolean(body)&&!body.replace(/正在加载|加载中|正在跳转|即将跳转|跳转中|请稍候|请稍等|请等待|loading|redirecting|please\s+wait/gi,'').replace(/[\s.。…,!，！:：;；-]/g,'');
}
const NAV_WORDS=new Set('登录 搜索 消息 手机 数码 电脑 服饰 箱包 运动 技能 卡券 潮玩 母婴 美妆 个护 家具 家电 家装 文玩 珠宝 礼品 食品 宠物 花卉 图书 游戏 音像 汽车 电动车 租房 五金 设备 农牧 Banner横幅 衣橱捡漏 二次元 手机数码 省钱卡券 猜你喜欢 BJD娃娃 垂钓 吉他乐器 台球 摄影摄像 钱币收藏 女装穿搭 居家好物 大牌美妆 机车'.split(' '));
function navigationOnly(body){return Boolean(body)&&body.split(/\s+/).every(word=>NAV_WORDS.has(word));}
export function findHandoff(html,url){
 // Handoffs describe an empty/loading wrapper, not links hidden in page handlers.
 const body=stripTags(documentBody(html));
 if(body&&!placeholderBody(body))return null;
 for(const tag of html.match(/<meta\b[^>]*>/gi)??[]){const a=attributes(tag);if(a['http-equiv']?.toLowerCase()==='refresh'){const target=/^\s*\d+(?:\.\d+)?\s*;\s*url\s*=\s*['"]?([^'"\s]+)['"]?\s*$/i.exec(a.content??'')?.[1];if(target)return new URL(target,url).href;}}
 for(const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)){
  const script=match[1];
  // Accept only a complete, unconditional inline statement. Matching arbitrary
  // substrings would execute dormant functions, click handlers or quoted examples.
  const direct=/^\s*(?:window\.|top\.|self\.)?location(?:\.href)?\s*=\s*(['"])((?:\\.|(?!\1)[^\\\r\n])*)\1\s*;?\s*$/i.exec(script)
   ??/^\s*(?:window\.|top\.|self\.)?location\.(?:replace|assign)\s*\(\s*(['"])((?:\\.|(?!\1)[^\\\r\n])*)\1\s*\)\s*;?\s*$/i.exec(script);
  if(direct)return new URL(literal(direct[2]),url).href;
 }
 // The captured m.tb.cn wrapper declares the literal in one inline script and
 // performs location.replace(url) in a later script. No JavaScript is evaluated.
 if(new URL(url).hostname==='m.tb.cn'){
  const scripts=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)].map(m=>m[1]).join('\n');
  if(/(?:window\.)?location\.replace\(\s*url\s*\)/.test(scripts)){
   const values=[...scripts.matchAll(/\b(?:var|let|const)\s+url\s*=\s*(['"])((?:\\.|(?!\1)[^\\\r\n])*)\1\s*;/gi)];
   if(values.length===1)return new URL(literal(values[0][2]),url).href;
  }
 }

 return null;
}
export function extractPage(html,{type='text/html',url}={}){
 if(!/html|xhtml/i.test(type))return {title:'',text:String(html).trim(),status:String(html).trim()?'readable':'unavailable'};
 const meta={};for(const tag of html.match(/<meta\b[^>]*>/gi)??[]){const a=attributes(tag);if(a.property||a.name)meta[(a.property??a.name).toLowerCase()]=a.content??'';}
 const title=stripTags(meta['og:title']||/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]||'').slice(0,200);
 const descriptions=[meta['og:description'],meta.description].filter(Boolean).map(stripTags);
 const metadata=[];let structured=false;let visited=0;
 function walk(value,depth=0){if(depth>8||visited++>200||!value||typeof value!=='object')return;if(Array.isArray(value)){for(const child of value.slice(0,30))walk(child,depth+1);return;}
  if([value['@type']].flat().some(t=>['Product','Article','NewsArticle','BlogPosting'].includes(t))){structured=true;for(const name of ['name','headline','description','articleBody','brand'])if(typeof value[name]==='string')metadata.push(stripTags(value[name]));for(const offer of [value.offers].flat().slice(0,10))if(offer&&typeof offer==='object'&&['string','number'].includes(typeof offer.price))metadata.push(`标价：${String(offer.price)} ${typeof offer.priceCurrency==='string'?offer.priceCurrency:''}`);}
  if(value['@graph'])walk(value['@graph'],depth+1);
 }
 for(const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)){if(attributes(m[1]).type?.toLowerCase()!=='application/ld+json')continue;try{walk(JSON.parse(m[2]));}catch{/* Invalid page metadata is not evidence. */}}
 const clean=documentBody(html);
 const main=/<(?:main|article)\b[^>]*>([\s\S]*?)<\/(?:main|article)\s*>/i.exec(clean)?.[1];
 const body=stripTags(main??clean);
 const login=/请先登录|登录后(?:查看|访问|继续)|登录才能|sign in to (?:continue|view)|log in to (?:continue|view)/i.test(body)||/^(?:登录|用户登录|登录页面|login|sign in)$/i.test(title)||(()=>{try{return /(?:^|[/.])(?:login|signin)(?:[/.]|$)/i.test(new URL(url).hostname+new URL(url).pathname);}catch{return false;}})();
 if(login)return {title,text:body.slice(0,1000),status:'login-required',reason:'公开访问要求登录；未使用任何账号凭据'};
 // A generic storefront description or app root is not item evidence.
 const generic=/^(?:闲鱼(?:宝贝详情|\s*[-—].*)?|淘宝网.*|商品详情|首页|home)$/i.test(title);
 const appRoot=/<(?:div|main)\b[^>]*id\s*=\s*["'](?:root|app|ice-container|__next)["']/i.test(clean);
 if(!structured&&((!body&&(appRoot||generic))||(appRoot&&placeholderBody(body))||(appRoot&&generic&&!main&&navigationOnly(body))))return {title,text:'',status:'unavailable',reason:'仅取得网站/应用空壳；商品正文需要脚本或登录，未取得商品内容'};
 const text=[...new Set([...metadata,...descriptions,body].filter(Boolean))].join('\n');
 if(!text)return {title,text:'',status:'unavailable',reason:'页面没有可读取正文；可能需要脚本或应用'};
 return {title,text,status:body||structured?'readable':'partial',...(!body&&!structured?{reason:'仅取得公开摘要，未取得完整正文'}:{})};
}
