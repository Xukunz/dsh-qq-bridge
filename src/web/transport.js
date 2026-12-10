// Public-only HTTP transport. Study reference: @deepseek-ai/dsh-web-fetch-http (MIT),
// resolvePublicAddresses/createPinnedLookup: validate one DNS set and pin socket lookup.
import dns from 'node:dns/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import {gunzip,inflate,brotliDecompress} from 'node:zlib';
import {promisify} from 'node:util';
export const MAX_BYTES=1024*1024;
export const UA='Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36';
const error=(code,message)=>Object.assign(new Error(message),{code});
export function isPrivateIp(ip){
 if(net.isIPv4(ip)){
  const [a,b,c]=ip.split('.').map(Number);
  return a===0||a===10||a===127||a>=224||(a===100&&b>=64&&b<=127)||(a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&(b===0||b===168||(b===88&&c===99)))||(a===198&&(b===18||b===19||(b===51&&c===100)))||(a===203&&b===0&&c===113);
 }
 // Conservatively refuse IPv6/translation addresses. IPv4 DNS answers remain usable;
 // no NAT64, mapped-IPv4 or transition prefix can reach an unvalidated destination.
 return true;
}
export function withSignal(promise,signal){
 if(!signal)return promise;
 // 已取消时也要接住原 promise：否则它稍后（如浏览器关闭时）reject 成未处理异常，会让整个进程崩溃。
 if(signal.aborted){Promise.resolve(promise).catch(()=>{});return Promise.reject(error('WEB_ABORTED','读取已取消或超时'));}
 return new Promise((resolve,reject)=>{const abort=()=>reject(error('WEB_ABORTED','读取已取消或超时'));signal.addEventListener('abort',abort,{once:true});Promise.resolve(promise).then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));});
}
export async function resolveSafeUrl(raw,{lookup=dns.lookup,signal}={}){
 let url;try{url=new URL(String(raw));}catch{throw error('WEB_BAD_URL','URL 不合法');}
 if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw error('WEB_BAD_URL','仅允许无凭据的公开 HTTP(S) URL');
 const host=url.hostname.replace(/^\[|\]$/g,'').toLowerCase();
 if(host==='localhost'||host.endsWith('.localhost')||host.endsWith('.local')||host.endsWith('.internal'))throw error('WEB_SSRF_BLOCKED','拒绝本机或内网');
 let addresses;try{addresses=net.isIP(host)?[{address:host,family:net.isIP(host)}]:await withSignal(lookup(host,{all:true,family:4}),signal);}catch(e){if(e.code==='WEB_ABORTED')throw e;throw error('WEB_DNS_FAILED','域名解析失败');}
 if(!Array.isArray(addresses)||!addresses.length||addresses.some(a=>net.isIP(a.address)!==a.family||isPrivateIp(a.address)))throw error('WEB_SSRF_BLOCKED','拒绝非公开地址（包括 IPv6/转换地址）');
 return {url,addresses};
}
export async function assertSafeUrl(raw,options){return (await resolveSafeUrl(raw,options)).url;}
export function createPublicTransport({lookup=dns.lookup,fetchImpl,maxBytes=MAX_BYTES,allowScripts=false,requestImpl}={}){
 async function consume(stream,signal){
  const chunks=[];let size=0;
  try{for await(const chunk of stream){signal?.throwIfAborted();const bytes=Buffer.from(chunk);size+=bytes.length;if(size>maxBytes)throw error('WEB_TOO_LARGE','页面超过字节上限');chunks.push(bytes);}}finally{stream.destroy?.();}
  return Buffer.concat(chunks,size);
 }
 return async function fetchPage(raw,{signal,method='GET'}={}){
  if(!['GET','HEAD'].includes(method))throw error('WEB_BAD_METHOD','仅允许 GET/HEAD');
  const {url,addresses}=await resolveSafeUrl(raw,{lookup,signal});
  let status,headers,buffer;
  if(fetchImpl){
   // Explicit injection is a trusted fixture transport. Production always uses pinned sockets.
   const res=await withSignal(fetchImpl(url.href,{method,headers:{'user-agent':UA,accept:'text/html,application/xhtml+xml,text/plain,application/json','accept-encoding':'identity'},redirect:'manual',signal}),signal);
   status=res.status;headers=res.headers;
   if(res.url&&new URL(res.url).href!==url.href){await res.body?.cancel?.();throw error('WEB_UNSAFE_TRANSPORT','传输提前跟随了重定向');}
   if(Number(headers.get('content-length'))>maxBytes){await res.body?.cancel?.();throw error('WEB_TOO_LARGE','页面超过字节上限');}
   if([301,302,303,307,308].includes(status)){await res.body?.cancel?.();return {url:url.href,status,headers,html:''};}
   if(res.body){const reader=res.body.getReader();let size=0;const chunks=[];try{while(true){const part=await withSignal(reader.read(),signal);if(part.done)break;size+=part.value.byteLength;if(size>maxBytes)throw error('WEB_TOO_LARGE','页面超过字节上限');chunks.push(Buffer.from(part.value));}buffer=Buffer.concat(chunks,size);}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}}
   else {buffer=Buffer.from(await withSignal(res.arrayBuffer(),signal));if(buffer.length>maxBytes)throw error('WEB_TOO_LARGE','页面超过字节上限');}
  }else{
   const request=requestImpl??(url.protocol==='https:'?https.request:http.request);
   const res=await withSignal(new Promise((resolve,reject)=>{
    const req=request(url,{method,agent:false,signal,headers:{'user-agent':UA,accept:'text/html,application/xhtml+xml,text/plain,application/json','accept-encoding':'identity'},lookup:(_host,options,callback)=>{const chosen=addresses[0];callback(null,options?.all?addresses:chosen.address,...(options?.all?[]:[chosen.family]));}},resolve);req.on('error',reject);req.end();
   }),signal);
   status=res.statusCode;headers=new Headers(Object.entries(res.headers).filter(([,v])=>v!==undefined).map(([k,v])=>[k,Array.isArray(v)?v.join(', '):String(v)]));
   if([301,302,303,307,308].includes(status)){res.destroy();return {url:url.href,status,headers,html:''};}
   if(Number(headers.get('content-length'))>maxBytes){res.destroy();throw error('WEB_TOO_LARGE','页面超过字节上限');}
   buffer=await withSignal(consume(res,signal),signal);
  }
  const encoding=String(headers.get('content-encoding')??'identity').toLowerCase();
  if(!fetchImpl&&encoding!=='identity'){
   const decode={gzip:gunzip,deflate:inflate,br:brotliDecompress}[encoding];
   if(!decode)throw error('WEB_BAD_CONTENT','不支持的压缩格式');
   try{buffer=await withSignal(promisify(decode)(buffer,{maxOutputLength:maxBytes}),signal);}catch(e){if(e.code==='ERR_BUFFER_TOO_LARGE')throw error('WEB_TOO_LARGE','解压页面超过字节上限');throw e;}
  }
  const type=String(headers.get('content-type')??'text/html');
  if(!/^(?:text\/|application\/(?:xhtml\+xml|json))/i.test(type)&&!(allowScripts&&/^application\/(?:javascript|ecmascript|x-javascript)(?:;|$)/i.test(type)))throw error('WEB_BAD_CONTENT','不支持的内容类型');
  const charset=/charset\s*=\s*["']?([\w-]+)/i.exec(type)?.[1]??/<meta\b[^>]*charset\s*=\s*["']?([\w-]+)/i.exec(buffer.subarray(0,4096).toString('latin1'))?.[1]??'utf-8';
  let html;try{html=new TextDecoder(charset).decode(buffer);}catch{throw error('WEB_BAD_CHARSET','不支持的页面字符集');}
  return {url:url.href,status,headers,html,type,byteLength:buffer.length};
 };
}
