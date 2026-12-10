import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const script=fileURLToPath(new URL('./image-views.py',import.meta.url));
function crop(image,count,signal) {
 return new Promise(resolve=>{
  if(signal?.aborted||image.data.length>8*1024*1024)return resolve([]);
  let child,done=false,size=0,chunks=[];
  const finish=value=>{if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',stop);child?.kill('SIGKILL');resolve(value);};
  const stop=()=>finish([]);const timer=setTimeout(stop,3000);timer.unref?.();
  try {
   child=spawn('python3',[script],{stdio:['pipe','pipe','ignore'],windowsHide:true});
   child.on('error',stop);child.stdin.on('error',stop);signal?.addEventListener('abort',stop,{once:true});
   child.stdout.on('data',part=>{size+=part.length;if(size>12*1024*1024)stop();else chunks.push(part);});
   child.on('close',()=>{try{const result=JSON.parse(Buffer.concat(chunks).toString('utf8'));finish(Array.isArray(result)?result.slice(0,count):[]);}catch{finish([]);}});
   child.stdin.end(JSON.stringify({data:image.data.toString('base64'),count}));
  } catch {stop();}
 });
}
export async function prepareImageViews(images,{detail=false,signal,maxImages=8}={}) {
 const originals=images.map((image,index)=>({...image,name:`source-${index+1}-full-original`}));
 if(!detail||signal?.aborted)return originals;
 const extras=[];let remaining=Math.max(0,Math.min(4,maxImages-originals.length));
 for(let index=0;index<Math.min(2,images.length)&&remaining>0&&!signal?.aborted;index++){
  const views=await crop(images[index],Math.ceil(remaining/Math.min(2-index,images.length-index)),signal);
  for(const view of views){
   if(!view||!/^[-a-z]+$/.test(view.region)||typeof view.data!=='string')continue;
   const data=Buffer.from(view.data,'base64');if(!data.length||data.length>2*1024*1024)continue;
   extras.push({mime:'image/jpeg',data,name:`source-${index+1}-detail-${view.region}-same-image-first-frame`});remaining--;
  }
 }
 return [...originals,...extras];
}
