import {test,eq,ok,runAll} from '../harness.mjs';
import {PassThrough} from 'node:stream';
import {EventEmitter} from 'node:events';
import {createPublicTransport} from '../../src/web/transport.js';
import {createWebTools} from '../../src/mcp/tools-web.js';
const module=await import('../../src/web/public-reader.js').catch(()=>({}));
const createReader=module.createPublicReader??(()=>async()=>({status:'unavailable',text:'',reason:'not implemented'}));
const lookup=async()=>[{address:'93.184.216.34',family:4}];
const response=(html,status=200,headers={})=>new Response(html,{status,headers:{'content-type':'text/html; charset=utf-8',...headers}});
const fixture=pages=>{const calls=[];return {calls,read:createReader({lookup,fetchImpl:async(url,options)=>{calls.push(String(url));eq(options.redirect,'manual');return pages[String(url)]();}})};};
test('PUBLIC-01 known share JS wrapper reaches readable product metadata without running scripts',async()=>{
 const h=fixture({'https://m.tb.cn/demo':()=>response(`<script>var url='https://shop.example/item?id=1';</script><script>window.location.replace(url);</script>`),'https://shop.example/item?id=1':()=>response(`<title>商品详情</title><script type="application/ld+json">{"@type":"Product","name":"测试镜头","description":"九成新镜头","offers":{"price":"125","priceCurrency":"CNY"}}</script><main>镜头外观完好，附原装包装。</main>`)});
 const r=await h.read('https://m.tb.cn/demo');eq(r.status,'readable');eq(r.url,'https://shop.example/item?id=1');ok(r.text.includes('测试镜头'));ok(r.text.includes('125'));eq(h.calls.length,2);
});
test('PUBLIC-02 app and login shells do not masquerade as readable item content',async()=>{for(const [html,status] of [['<title>闲鱼宝贝详情</title><div id="root"></div><script src="detail.js"></script>','unavailable'],['<title>登录</title><main>请先登录后查看商品</main>','login-required'],['<title>闲鱼 - 闲不住？上闲鱼！</title><meta name="description" content="闲鱼是二手交易平台"><div id="ice-container">登录 搜索 手机 数码 电脑 猜你喜欢</div>','unavailable']]){const h=fixture({'https://shop.example/item':()=>response(html)});const r=await h.read('https://shop.example/item');eq(r.status,status);ok(!r.text.includes('price'));}});
test('PUBLIC-03 every redirect is checked before access including meta and static JS',async()=>{for(const body of ['http','<meta http-equiv="refresh" content="0;url=http://127.0.0.1/admin">','<script>window.location.href="http://[::ffff:7f00:1]/admin";</script>']){const h=fixture({'https://shop.example/item':()=>body==='http'?response('',302,{location:'http://10.0.0.1/secret'}):response(body)});const r=await h.read('https://shop.example/item');eq(r.status,'unavailable');ok(r.reason.includes('WEB_SSRF_BLOCKED'));eq(h.calls.length,1);}});
test('PUBLIC-04 streamed byte limit stops oversized responses before complete consumption',async()=>{let pulled=0;const read=createReader({lookup,maxBytes:64,fetchImpl:async()=>new Response(new ReadableStream({pull(c){pulled++;c.enqueue(new Uint8Array(40));if(pulled===50)c.close();}}),{headers:{'content-type':'text/html'}})});const r=await read('https://shop.example/item');eq(r.status,'unavailable');ok(r.reason.includes('WEB_TOO_LARGE'));ok(pulled<50);});
test('PUBLIC-05 partial metadata and clipped body are labelled honestly',async()=>{const h=fixture({'https://shop.example/item':()=>response('<title>镜头</title><meta property="og:description" content="九成新镜头，仅展示摘要">'),'https://shop.example/article':()=>response('<article>'+ '详细资料'.repeat(100)+'</article>')});eq((await h.read('https://shop.example/item')).status,'partial');const clipped=await h.read('https://shop.example/article',{maxChars:50});eq(clipped.text.length,50);eq(clipped.truncated,true);eq(clipped.status,'partial');});
test('PUBLIC-06 web_fetch uses injectable shared reader while retaining schema',async()=>{let seen;const tools=createWebTools({readPage:async(url,options)=>{seen=[url,options.maxChars];return {requestedUrl:url,url,title:'共享读取',text:'正文',status:'partial',source:'http',truncated:false};}});const tool=tools.find(t=>t.name==='web_fetch');const r=JSON.parse((await tool.handler({url:'https://example.com/a',maxChars:400})).text);eq(r.status,'partial');eq(seen,['https://example.com/a',400]);eq(tool.inputSchema.required,['url']);});
test('PUBLIC-07 charset and cancellation are bounded',async()=>{const read=createReader({lookup,fetchImpl:async()=>new Response(Uint8Array.from([0x63,0x61,0x66,0xe9]),{headers:{'content-type':'text/plain; charset=windows-1252'}})});ok((await read('https://example.com/a')).text.includes('café'));const c=new AbortController();c.abort();eq((await read('https://example.com/a',{signal:c.signal})).status,'unavailable');});
test('PUBLIC-08 native transport pins validated DNS answers and keeps HTTP host',async()=>{
 let lookups=0,pinned,hostname;
 const transport=createPublicTransport({lookup:async()=>{lookups++;return [{address:'93.184.216.34',family:4}];},requestImpl:(url,options,onResponse)=>{
  hostname=url.hostname;options.lookup(hostname,{all:false},(err,address,family)=>{eq(err,null);pinned=[address,family];});
  const req=new EventEmitter();req.end=()=>{const res=new PassThrough();res.statusCode=200;res.headers={'content-type':'text/plain'};onResponse(res);res.end('公开正文');};return req;
 }});
 const page=await transport('https://shop.example/a');eq(lookups,1);eq(hostname,'shop.example');eq(pinned,['93.184.216.34',4]);eq(page.html,'公开正文');
});
test('PUBLIC-09 total deadline covers an unresponsive DNS lookup',async()=>{const read=createReader({lookup:()=>new Promise(()=>{})});const keepAlive=setInterval(()=>{},50);try{const r=await read('https://shop.example/a',{timeoutMs:20});eq(r.status,'unavailable');ok(r.reason.includes('WEB_ABORTED'));}finally{clearInterval(keepAlive);}});
test('PUBLIC-10 readable articles do not execute dormant login redirects',async()=>{
 for(const script of ["function login(){window.location.href='https://shop.example/login';}","button.onclick=()=>{location.replace('https://shop.example/login');}"]){
  const h=fixture({'https://shop.example/article':()=>response(`<title>公开文章</title><article>这篇公开文章介绍镜头焦距和光圈。</article><script>${script}</script>`)});
  const r=await h.read('https://shop.example/article');eq(r.status,'readable');ok(r.text.includes('镜头焦距'));eq(h.calls,['https://shop.example/article']);
 }
 const h=fixture({'https://shop.example/empty':()=>response(`<script>function login(){window.location.href='https://shop.example/login';}</script>`)});
 eq((await h.read('https://shop.example/empty')).status,'unavailable');eq(h.calls,['https://shop.example/empty']);
});
test('PUBLIC-11 loading text in an arbitrary-title app root is unavailable rather than page contents',async()=>{
 const h=fixture({'https://shop.example/item':()=>response('<title>我的动态资料页</title><div id="root">正在加载，请稍候...</div>')});
 const r=await h.read('https://shop.example/item');eq(r.status,'unavailable');eq(r.text,'');
});
await runAll();
