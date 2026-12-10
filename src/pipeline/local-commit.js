// A successful required local mutation includes file and directory persistence.
import fs from 'node:fs';import path from 'node:path';import {randomUUID} from 'node:crypto';
import {BridgeError} from '../errors.js';
const failed=()=>{throw new BridgeError('CONFIG_INVALID','本地持久提交失败，结果未确认');};
export function assertLocalTarget(file,{fsImpl=fs}={}){
 if(typeof file!=='string'||!path.isAbsolute(file))failed();
 try{const stat=fsImpl.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)failed();}
 catch(error){if(error.code!=='ENOENT')throw error;}
}
export function commitLocalFile(file,data,{fsImpl=fs}={}){
 let temp,fd,dirFd;
 try{
  fsImpl.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});assertLocalTarget(file,{fsImpl});
  temp=file+'.tmp-'+randomUUID();fd=fsImpl.openSync(temp,'wx',0o600);fsImpl.writeFileSync(fd,data);fsImpl.fsyncSync(fd);fsImpl.closeSync(fd);fd=undefined;
  fsImpl.renameSync(temp,file);temp=undefined;fsImpl.chmodSync(file,0o600);dirFd=fsImpl.openSync(path.dirname(file),'r');fsImpl.fsyncSync(dirFd);fsImpl.closeSync(dirFd);dirFd=undefined;
 }catch{failed();}
 finally{if(fd!==undefined)try{fsImpl.closeSync(fd);}catch{}if(dirFd!==undefined)try{fsImpl.closeSync(dirFd);}catch{}if(temp)try{fsImpl.unlinkSync(temp);}catch{}}
}
