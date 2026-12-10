// Optional anonymous renderer. All page HTTP is fulfilled by the pinned Node transport.
// Playwright routing/offline contracts: https://playwright.dev/docs/api/class-browsercontext
import {access} from 'node:fs/promises';
import {constants} from 'node:fs';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {MAX_BYTES,resolveSafeUrl,withSignal} from './transport.js';
// 可选依赖：通过环境变量指定 playwright-core 入口与 Chromium headless shell 可执行文件；
// 未安装时渲染器返回 WEB_RENDER_UNAVAILABLE，只保留 HTTP 抓取结果。
const PLAYWRIGHT=process.env.PLAYWRIGHT_CORE_PATH||'playwright-core';
const CHROMIUM=process.env.CHROMIUM_PATH||'';
const OUTER_SANDBOX=fileURLToPath(new URL('./browser-sandbox.sh',import.meta.url));
const MAX_REQUESTS=40,MAX_TOTAL_BYTES=8*MAX_BYTES;
let rendering=false,sandboxFailure=null;
const failure=(code,message)=>({reason:`${code}：${message}`});
export function createSafeRenderer({fetchPage,lookup,playwrightPath=PLAYWRIGHT,chromiumPath=CHROMIUM}={}){
 return async function render(url,{signal,initialPage}={}){
  if(sandboxFailure)return sandboxFailure;
  if(rendering)return failure('WEB_RENDER_BUSY','已有一个渲染任务，未并行启动浏览器');
  rendering=true;let browser,context,page,aborted=false,requests=0,upstreamRequests=0,totalBytes=0,mainUrl=url,limited=false;
  let tail=Promise.resolve(),initialUsed=false;
  const stop=()=>{aborted=true;void context?.close().catch(()=>{});void browser?.close().catch(()=>{});};
  signal?.addEventListener('abort',stop,{once:true});
  const remaining=()=>signal?.aborted?1:6500;
  try{
   signal?.throwIfAborted();await resolveSafeUrl(url,{lookup,signal});
   let chromium;try{({chromium}=await import(playwrightPath));}catch{return failure('WEB_RENDER_UNAVAILABLE','本机未安装可选 Playwright，保留 HTTP 结果');}
   let outerSandbox=false;try{await access('/usr/bin/bwrap',constants.X_OK);await access(OUTER_SANDBOX,constants.X_OK);outerSandbox=true;}catch{}
   try{
    // Chromium's internal sandbox may be unavailable under host AppArmor. Only
    // this fixed launcher may disable it: bwrap first creates isolated user, PID,
    // mount and network namespaces with no host credentials or network devices.
    browser=await chromium.launch({executablePath:outerSandbox?OUTER_SANDBOX:(chromiumPath||undefined),env:outerSandbox?{PUBLIC_READER_CHROMIUM_BUNDLE:dirname(chromiumPath)}:undefined,headless:true,chromiumSandbox:!outerSandbox,timeout:Math.min(3000,remaining()),args:['--disable-background-networking','--js-flags=--max-old-space-size=128','--host-resolver-rules=MAP * ~NOTFOUND','--force-webrtc-ip-handling-policy=disable_non_proxied_udp','--disable-quic','--disable-features=WebTransport'],ignoreDefaultArgs:['--enable-unsafe-swiftshader']});
   }catch(err){
    if(/sandbox|Operation not permitted/i.test(String(err?.message))){sandboxFailure=failure('WEB_RENDER_SANDBOX_UNAVAILABLE','宿主无法建立浏览器隔离空间；未执行无外层隔离的浏览器');return sandboxFailure;}
    return failure('WEB_RENDER_UNAVAILABLE','匿名浏览器无法安全启动；保留 HTTP 结果');
   }
   if(aborted||signal?.aborted)return failure('WEB_ABORTED','渲染已取消或超时');
   context=await browser.newContext({offline:true,serviceWorkers:'block',acceptDownloads:false,permissions:[],javaScriptEnabled:true});
   await context.setOffline(true);
   // Offline does not stop WebRTC. Remove non-HTTP networking and worker APIs in
   // every fresh realm as additional protection, and prohibit WebSocket routing.
   await context.addInitScript(()=>{
    for(const name of ['RTCPeerConnection','webkitRTCPeerConnection','WebSocket','WebTransport','Worker','SharedWorker']){
     try{Object.defineProperty(globalThis,name,{value:undefined,writable:false,configurable:false});}catch{}
    }
    try{Object.defineProperty(navigator,'sendBeacon',{value:()=>false,writable:false,configurable:false});}catch{}
    addEventListener('submit',event=>event.preventDefault(),true);
   });
   if(typeof context.routeWebSocket!=='function')return failure('WEB_RENDER_UNAVAILABLE','浏览器版本不能明确封锁 WebSocket');
   await context.routeWebSocket('**/*',socket=>socket.close());
   await context.route('**/*',async route=>{
    const request=route.request();
    const abort=()=>route.abort('blockedbyclient').catch(()=>{});
    try{
     if(aborted||signal?.aborted||++requests>MAX_REQUESTS){limited=true;return await abort();}
     if(!['GET','HEAD'].includes(request.method())||!['document','script','stylesheet','xhr','fetch'].includes(request.resourceType()))return await abort();
     // No popups/frames/workers; only the original page can request resources.
     if(!page||request.frame().page()!==page||request.frame()!==page.mainFrame())return await abort();
     let current=request.url();await resolveSafeUrl(current,{lookup,signal});
     const navigation=request.isNavigationRequest();
     const task=tail.then(async()=>{
      for(let hop=0;hop<=3;hop++){
       signal?.throwIfAborted();
       if(/(?:^|[/.])(?:login|signin)(?:[/.]|$)/i.test(new URL(current).hostname+new URL(current).pathname))throw new Error('login destination');
       if(totalBytes+MAX_BYTES>MAX_TOTAL_BYTES){limited=true;throw new Error('aggregate byte limit');}
       let response;
       if(!initialUsed&&current===url&&navigation){initialUsed=true;response=initialPage;}
       else {if(++upstreamRequests>MAX_REQUESTS){limited=true;throw new Error('upstream request limit');}response=await fetchPage(current,{signal,method:request.method()});}
       totalBytes+=response.byteLength??Buffer.byteLength(response.html??'');
       if(totalBytes>MAX_TOTAL_BYTES){limited=true;throw new Error('aggregate byte limit');}
       if([301,302,303,307,308].includes(response.status)){
        const target=response.headers.get('location');if(!target)throw new Error('redirect without location');
        current=new URL(target,current).href;await resolveSafeUrl(current,{lookup,signal});continue;
       }
       if(response.status<200||response.status>=300)throw new Error('restricted/unavailable upstream');
       if(navigation)mainUrl=current;
       let body=response.html;
       // Never send a 3xx Location to Chromium: fulfilled redirects can bypass
       // route interception. Node follows and validates every hop instead.
       if(navigation&&current!==request.url())body=body.replace(/<head\b[^>]*>/i,match=>`${match}<base href="${current.replace(/&/g,'&amp;').replace(/"/g,'&quot;')}">`);
       const mime=String(response.type??'text/html').split(';')[0];
       return {status:200,headers:{'content-type':`${mime}; charset=utf-8`,'access-control-allow-origin':'*','cache-control':'no-store'},body:request.method()==='HEAD'?'':body};
      }
      throw new Error('redirect limit');
     });
     tail=task.catch(()=>{});
     const result=await withSignal(task,signal);
     // No cookies, authorization, Set-Cookie, Location or browser headers cross
     // the transport boundary. No route.continue()/route.fetch() path exists.
     await route.fulfill(result);
    }catch{await abort();}
   });
   page=await context.newPage();
   context.on('page',other=>{if(other!==page)void other.close().catch(()=>{});});
   page.on('dialog',dialog=>void dialog.dismiss().catch(()=>{}));
   page.on('download',download=>void download.cancel().catch(()=>{}));
   await withSignal(page.goto(url,{waitUntil:'domcontentloaded',timeout:Math.min(3000,remaining())}),signal);
   await withSignal(page.waitForFunction(()=>document.body?.innerText.trim().length>0,{},{timeout:Math.min(2500,remaining())}),signal).catch(()=>{});
   await withSignal(page.waitForLoadState('networkidle',{timeout:1000}),signal).catch(()=>{});
   signal?.throwIfAborted();
   const html=await withSignal(page.evaluate(limit=>{const value=document.documentElement.outerHTML;return value.length>limit?null:value;},MAX_BYTES),signal);
   if(html===null||Buffer.byteLength(html)>MAX_BYTES)return failure('WEB_RENDER_TOO_LARGE','渲染后的页面超过正文解析上限');
   const visibleText=await withSignal(page.evaluate(limit=>(document.body?.innerText??'').slice(0,limit),MAX_BYTES),signal);
   return {html,url:mainUrl,visibleText,limited,requests:upstreamRequests,totalBytes};
  }catch(err){return failure(signal?.aborted?'WEB_ABORTED':'WEB_RENDER_UNAVAILABLE',signal?.aborted?'渲染取消或超过总时限':'安全离线渲染未取得页面正文');}
  finally{
   signal?.removeEventListener('abort',stop);
   try{await context?.close();}catch{}
   try{await browser?.close();}catch{}
   rendering=false;
  }
 };
}
