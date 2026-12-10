import {test,eq,ok,runAll} from '../harness.mjs';
import {createPublicTransport} from '../../src/web/transport.js';
import {createPublicReader} from '../../src/web/public-reader.js';
test('RENDER-01 offline fulfilled JavaScript reads public DOM with private and POST blocked, or reports unavailable sandbox',async()=>{
 const scriptTransport=createPublicTransport({allowScripts:true,lookup:async()=>[{address:'93.184.216.34',family:4}],fetchImpl:async()=>new Response('document.title="dynamic"',{headers:{'content-type':'application/javascript'}})});
 eq((await scriptTransport('https://fixture.example/app.js')).type,'application/javascript');
 const fetched=[];
 const read=createPublicReader({renderEnabled:true,lookup:async()=>[{address:'93.184.216.34',family:4}],fetchImpl:async(url,options)=>{
  fetched.push([String(url),options.method]);
  if(String(url)==='https://fixture.example/item')return new Response('<html><head><title>闲鱼宝贝详情</title></head><body><div id="root">正在加载，请稍候...</div><script src="/app.js"></script></body></html>',{headers:{'content-type':'text/html'}});
  if(String(url)==='https://fixture.example/app.js')return new Response(`Promise.allSettled([fetch('http://127.0.0.1/private'),fetch('/write',{method:'POST',body:'blocked'})]).then(()=>{document.querySelector('#root').innerHTML='<div>动态公开镜头资料，实际价格 125 元。</div>';});`,{headers:{'content-type':'application/javascript'}});
  throw new Error('Unexpected upstream request '+url);
 }});
 const result=await read('https://fixture.example/item',{timeoutMs:10000});
 if(process.env.PUBLIC_READER_REQUIRE_RENDER==='1')eq(result.source,'rendered',result.reason);
 if(result.source==='rendered'){
  eq(result.status,'readable');eq(result.title,'闲鱼宝贝详情');ok(result.text.includes('实际价格 125 元'));ok(!result.text.includes('正在加载'));eq(fetched,[['https://fixture.example/item','GET'],['https://fixture.example/app.js','GET']]);console.log('RENDER_EVIDENCE: offline route.fulfill + public DOM + private/POST rejection verified');
 }else{
  eq(result.status,'unavailable');ok(/WEB_RENDER_(?:SANDBOX_UNAVAILABLE|UNAVAILABLE)/.test(result.reason),result.reason);eq(fetched,[['https://fixture.example/item','GET']]);console.log('RENDER_EVIDENCE: sandbox unavailable; no unsandboxed retry and no browser page fetched');
 }
});
await runAll();
