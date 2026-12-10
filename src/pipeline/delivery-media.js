// Cache existing backend media locally. URL forwarding never becomes an HTTP client.
import fs from 'node:fs';
import path from 'node:path';
import {BridgeError} from '../errors.js';
import {IMAGE_EXTENSIONS} from '../backend/paths.js';
const fail=()=>{throw new BridgeError('BACKEND_IMAGE_UNRESOLVED','原图片无法安全保留为独立交付缓存');};
const inside=(root,file)=>{const relative=path.relative(root,file);return relative===''||relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);};
export function snapshotDeliveryMedia(image,{allowedRoots=[],maxBytes=8388608,fsImpl=fs}={}){
 if(!Number.isSafeInteger(maxBytes)||maxBytes<1)fail();
 const data=typeof image==='string'?image:image?.data;
 const kind=typeof image==='string'?(image.startsWith('base64://')?'base64':/^https?:\/\//iu.test(image)?'url':null):image?.kind;
 if(typeof data!=='string'||!data)fail();
 if(kind==='url'){
  let url;try{url=new URL(data);}catch{fail();}if(!['http:','https:'].includes(url.protocol))fail();
  return {image:typeof image==='string'?image:{kind:'url',data},durable:false,resource:'reference'};
 }
 if(kind==='base64'){
  if(!data.startsWith('base64://'))fail();const raw=data.slice(9);if(!raw||!/^[A-Za-z0-9+/]*={0,2}$/u.test(raw)||raw.length%4===1||raw.length>Math.ceil(maxBytes/3)*4+4)fail();const bytes=Buffer.from(raw,'base64');if(!bytes.length||bytes.length>maxBytes)fail();
  return {image:typeof image==='string'?image:{kind:'base64',data},durable:true,resource:'inline'};
 }
 if(kind!=='file'||!path.isAbsolute(data)||!IMAGE_EXTENSIONS.includes(path.extname(data).toLowerCase()))fail();
 let fd;
 try{
  const stat=fsImpl.lstatSync(data);if(stat.isSymbolicLink()||!stat.isFile()||stat.nlink!==1)fail();
  const realpath=p=>fsImpl.realpathSync.native?fsImpl.realpathSync.native(p):fsImpl.realpathSync(p);
  const real=realpath(data),roots=allowedRoots.map(realpath);if(!roots.some(root=>inside(root,real)))fail();
  fd=fsImpl.openSync(data,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);const before=fsImpl.fstatSync(fd);if(!before.isFile()||before.nlink!==1||before.size>maxBytes)fail();
  const chunks=[];let total=0;
  while(total<=maxBytes){const buffer=Buffer.alloc(Math.min(65536,maxBytes+1-total)),read=fsImpl.readSync(fd,buffer,0,buffer.length,null);if(!read)break;total+=read;if(total>maxBytes)fail();chunks.push(buffer.subarray(0,read));}
  const after=fsImpl.fstatSync(fd);if(!total||before.dev!==after.dev||before.ino!==after.ino||before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs)fail();
  return {image:{kind:'base64',data:'base64://'+Buffer.concat(chunks,total).toString('base64')},durable:true,resource:'inline'};
 }catch(error){if(error instanceof BridgeError)throw error;fail();}
 finally{if(fd!==undefined)try{fsImpl.closeSync(fd);}catch{}}
}
