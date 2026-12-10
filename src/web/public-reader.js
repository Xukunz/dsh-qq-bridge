import {createPublicTransport,withSignal} from './transport.js';
import {createSafeRenderer} from './render.js';
import {extractPage,findHandoff} from './extract.js';
export function createPublicReader(deps={}){
 const fetchPage=createPublicTransport(deps);
 const render=createSafeRenderer({...deps,fetchPage:createPublicTransport({...deps,allowScripts:true})});
 return async function read(requestedUrl,{signal,timeoutMs=12000,maxChars=8000}={}){
  requestedUrl=String(requestedUrl);let url=requestedUrl;
  const timeout=AbortSignal.timeout(Math.max(1,Math.min(Number(timeoutMs)||12000,30000)));
  const combined=signal?AbortSignal.any([signal,timeout]):timeout;
  const base=()=>({requestedUrl,url,title:'',text:'',status:'unavailable',source:'http',truncated:false});
  try{
   const visited=new Set();
   for(let hop=0;hop<=5;hop++){
    combined.throwIfAborted();const normalized=new URL(url);normalized.hash='';url=normalized.href;
    if(visited.has(url))throw Object.assign(new Error('重定向循环'),{code:'WEB_REDIRECT_LIMIT'});visited.add(url);
    const page=await withSignal(fetchPage(url,{signal:combined}),combined);
    if([301,302,303,307,308].includes(page.status)){const location=page.headers.get('location');if(!location)throw Object.assign(new Error('重定向缺少目标'),{code:'WEB_BAD_URL'});url=new URL(location,url).href;continue;}
    if(page.status===401||page.status===403)return {...base(),status:page.status===401?'login-required':'unavailable',reason:`HTTP ${page.status}：公开访问受到限制，未取得页面正文`};
    if(page.status<200||page.status>=300)return {...base(),reason:`HTTP ${page.status}：未取得页面正文`};
    const handoff=/html|xhtml/i.test(page.type??'')?findHandoff(page.html,url):null;
    if(handoff){url=handoff;continue;}
    let extracted=extractPage(page.html,{type:page.type,url}),source='http';
    if(deps.renderEnabled!==false&&['unavailable','partial'].includes(extracted.status)&&/html|xhtml/i.test(page.type??'')&&/<script\b[^>]*src\s*=|id\s*=\s*["'](?:root|app|ice-container|__next)["']/i.test(page.html)){
     const renderSignal=AbortSignal.any([combined,AbortSignal.timeout(6500)]);
     const rendered=await withSignal(render(url,{signal:renderSignal,initialPage:page}),combined);
     if(rendered.html){
      url=rendered.url;extracted=extractPage(rendered.html,{type:page.type,url});source='rendered';
      if(rendered.limited&&extracted.status==='readable')extracted={...extracted,status:'partial',reason:'动态读取达到请求或字节上限'};
      if(!rendered.visibleText.trim()&&extracted.status==='readable')extracted={...extracted,status:'partial',reason:'仅取得动态页面元数据，正文不可见'};
     }else if(rendered.reason)extracted={...extracted,reason:rendered.reason};
    }
    const limit=Math.max(1,Math.min(Number(maxChars)||8000,8000));const truncated=extracted.text.length>limit;
    return {...base(),...extracted,source,text:extracted.text.slice(0,limit),status:truncated&&extracted.status==='readable'?'partial':extracted.status,truncated,...(truncated?{reason:extracted.reason??'正文达到输出长度上限'}:{})};
   }
   return {...base(),reason:'WEB_REDIRECT_LIMIT：跳转次数超过上限'};
  }catch(err){return {...base(),reason:`${combined.aborted?'WEB_ABORTED':err?.code??'WEB_ERROR'}：${combined.aborted?'读取取消或超过总时限':String(err?.message??err).slice(0,140)}`};}
 };
}
