// One HTTP attempt only. Fetch may internally replay POST after HTTP421, obscuring acceptance.
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {promisify} from 'node:util';
import {gunzip,inflate,inflateRaw,brotliDecompress} from 'node:zlib';
const unzip=promisify(gunzip),unbr=promisify(brotliDecompress),undeflate=promisify(inflate),undeflateRaw=promisify(inflateRaw);

export function singleAttemptRpcHttp(url,{method='POST',headers={},body='',signal}={}){
  const target=new URL(url);
  const request=target.protocol==='http:'?httpRequest:target.protocol==='https:'?httpsRequest:null;
  if(!request)throw new TypeError('RPC requires HTTP or HTTPS');
  return new Promise((resolve,reject)=>{
    const req=request(target,{method,headers,signal},res=>{
      let error=null,content=null;
      res.on('error',err=>{error=err;});
      const read=()=>{
        if(content)return content;
        content=(async()=>{
          if(error)throw error;
          const chunks=[];
          for await(const chunk of res)chunks.push(Buffer.from(chunk));
          if(error)throw error;
          let bytes=Buffer.concat(chunks);
          const encodings=String(res.headers['content-encoding']??'identity').split(',').map(x=>x.trim().toLowerCase());
          for(const encoding of encodings.reverse()){
            if(encoding==='identity'||!encoding)continue;
            if(encoding==='gzip'||encoding==='x-gzip')bytes=await unzip(bytes);
            else if(encoding==='br')bytes=await unbr(bytes);
            else if(encoding==='deflate'||encoding==='x-deflate'){try{bytes=await undeflate(bytes);}catch{bytes=await undeflateRaw(bytes);}}
            else throw new TypeError('Unsupported RPC response encoding');
          }
          return bytes.toString('utf8');
        })();
        return content;
      };
      resolve({status:res.statusCode,ok:res.statusCode>=200&&res.statusCode<300,
        body:{cancel(){res.destroy();return Promise.resolve();}},
        text:read,json:async()=>JSON.parse(await read()),
      });
    });
    req.on('error',reject);
    req.end(body);
  });
}
