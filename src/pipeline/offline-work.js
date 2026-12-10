// Durable raw work belongs to host admission, never to model-selected identities.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {BridgeError} from '../errors.js';
import {createAtomicSnapshotWriter} from './atomic-snapshot-writer.js';
import {sniffImageMime} from '../dsh/attachments.js';
const DEFAULTS=Object.freeze({maxRecords:1024,maxPerKey:50,maxPending:500,maxTextChars:32768,maxBackground:40,maxDependencies:32,maxImages:8,maxImageBytes:8388608,maxRetainedBytes:67108864,maxStateBytes:100663296,queryTtlMs:86400000,chatTtlMs:300000,maxRevocations:1024});
const JOB_FIELDS=['actionId','key','userId','messageId','fingerprint','createdAt','seq','revision','state','message','images','unavailableImages','background','dependencies','interpretation','attempts','attemptsTotal','rejections','resultAction','lastCode'];
const MESSAGE_FIELDS=['text','userId','groupId','messageId','nickname','mentioned','mentionedOthers','replyTo','atList','forwardSource'];
const STATES=new Set(['ready','preparing','dispatching','accepted','unconfirmed','completed','cancelled','superseded','expired','failed']);
const ACTIVE=new Set(['ready','preparing','dispatching','accepted','unconfirmed']);
const ATTEMPTS=new Set(['preparing','dispatching','accepted','unknown','not-sent','rejected','removed']);
const KINDS=new Set(['query','clarify','chat','direct','external','unknown']);
const safe=v=>typeof v==='string'&&v.length>0&&v.length<=128&&v===v.trim();
const keyOK=v=>typeof v==='string'&&/^(?:group|private):(?:\d{5,12}|[a-fA-F0-9]{16,64})$/u.test(v);
const ownerOK=(key,user)=>keyOK(key)&&safe(user)&&(!key.startsWith('private:')||key.slice(8)===user);
const plain=v=>v!==null&&typeof v==='object'&&(Object.getPrototypeOf(v)===Object.prototype||Object.getPrototypeOf(v)===null);
const extra=(v,fields)=>Object.keys(v).some(k=>!fields.includes(k));
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const invalid=message=>{throw new BridgeError('CONFIG_INVALID',message);};
const limited=message=>{throw new BridgeError('RATE_LIMITED',message);};
function stopped(reason,job){const e=new BridgeError('PERMISSION_DENIED','原离线任务或来源已失效');e.requestBoundary=true;e.stopAction='request-cancelled';e.reason=reason;if(typeof job?.interpretation?.kind==='string')e.intentKind=job.interpretation.kind;throw e;}
export function createOfflineWork({file,identity,botUserId,now=()=>Date.now(),fsImpl=fs,secrets=[],limits={},verifyRemoval=()=>false}={}){
  if(typeof file!=='string'||!path.isAbsolute(file)||typeof identity!=='function'||!safe(botUserId)||typeof verifyRemoval!=='function'||!plain(limits)||extra(limits,Object.keys(DEFAULTS)))invalid('离线任务配置无效');
  const cap={...DEFAULTS,...limits};for(const n of Object.values(cap))if(!Number.isSafeInteger(n)||n<1)invalid('离线任务上限必须为正整数');
  const jobs=new Map(),revocations=new Map(),leases=new WeakMap(),handles=new WeakMap(),encodedJobs=new WeakMap(),retainedSizes=new WeakMap(),dispatchSessions=new WeakMap();let writable=true,pendingInterpretations=new Map(),asyncCapture=false,lastCommit=Promise.resolve(),expiryEvents=[];
  const writer=createAtomicSnapshotWriter({file,maxBytes:cap.maxStateBytes,fsImpl});
  const sensitive=s=>typeof s==='string'&&secrets.some(v=>typeof v==='string'&&v&&s.includes(v));
  const marker=d=>JSON.stringify([d.key,d.userId,d.messageId,d.kind==='reply']);
  const last=job=>job.attempts.at(-1);
  const invalidate=job=>{encodedJobs.delete(job);retainedSizes.delete(job);};
  function encodeJob(job){
    const cached=encodedJobs.get(job);if(cached!==undefined)return cached;
    const bytes=Buffer.from(JSON.stringify(job));
    // Large image jobs remain uncached; all writes still commit the full checked snapshot.
    if(bytes.length<=262144)encodedJobs.set(job,bytes);
    return bytes;
  }
  const statePrefix=Buffer.from('{"version":1,"jobs":['),comma=Buffer.from(',');
  function encodeState(assemble=true){
    const chunks=[statePrefix];let total=statePrefix.length,first=true;
    const add=bytes=>{total+=bytes.length;if(total>cap.maxStateBytes)limited('离线状态文件已满');chunks.push(bytes);};
    for(const job of jobs.values()){if(!first)add(comma);first=false;add(encodeJob(job));}
    add(Buffer.from('],"revocations":'+JSON.stringify([...revocations.values()])+'}'));
    return assemble?Buffer.concat(chunks,total):undefined;
  }
  const ttl=job=>['chat','direct'].includes(job.interpretation?.kind)?cap.chatTtlMs:cap.queryTtlMs;
  // TTL 清理（含分类后 TTL 变短的情形）必须与内存一致地落盘，且作为可审计的
  // “到期终止”事实交给宿主；否则磁盘会永远留着已删掉的 ready 幽灵，
  // 而宿主看不到这些任务为何消失。
  function prune(){
    let changed=false;
    for(const [id,r] of revocations)if(now()-r.at>=cap.queryTtlMs){revocations.delete(id);changed=true;}
    for(const [id,job] of jobs)if(now()-job.createdAt>=ttl(job)){
      const wasActive=ACTIVE.has(job.state);
      pendingInterpretations.delete(job);invalidate(job);job.state='expired';job.revision++;jobs.delete(id);changed=true;
      if(wasActive){expiryEvents.push({actionId:job.actionId,intentKind:typeof job.interpretation?.kind==='string'?job.interpretation.kind:null});if(expiryEvents.length>cap.maxRecords)expiryEvents.splice(0,expiryEvents.length-cap.maxRecords);}
    }
    // prune() 只由状态机边界调用；落盘失败会让 writable=false 并抛出（fail-closed）。
    if(changed&&writable)persist();
  }
  function leaseFor(job){const lease=Object.freeze({});leases.set(lease,{job,revision:job.revision});return lease;}
  function record(lease,{late=false,terminal=false}={}){
    if(!writable)invalid('离线任务持久化写入已失效');prune();const own=leases.get(lease);
    if(!own)invalid('不是宿主持有的离线任务租约');const job=own.job;
    if(jobs.get(job.actionId)!==job)stopped('expired',job);
    if(!late&&(job.revision!==own.revision||!terminal&&!ACTIVE.has(job.state)))stopped(job.state,job);
    if(!late&&revocations.size>=cap.maxRevocations)limited('撤回标记已满，暂不开始离线执行');invalidate(job);return job;
  }
  function inputMessage(raw,meta,{loaded=false}={}){
    if(!plain(raw)||loaded&&extra(raw,MESSAGE_FIELDS)||raw.userId!==meta.userId||String(raw.text??'')!==meta.text||(raw.messageId??null)!==meta.messageId||meta.key.startsWith('group:')&&raw.groupId!==meta.key.slice(6))invalid('离线原消息与准入身份不符');
    if(meta.text.length>cap.maxTextChars||sensitive(meta.text))invalid('原消息超限或含明确配置凭据，不能持久化');
    const message={text:meta.text,userId:meta.userId,messageId:meta.messageId};
    if(raw.forwardSource!==undefined) {
      const source=raw.forwardSource;
      if(!meta.key.startsWith('group:') || !plain(source) || extra(source,['userId','messageId']) || !safe(source.messageId) || sensitive(source.messageId) || (source.userId!==undefined&&(!safe(source.userId)||sensitive(source.userId))))invalid('离线转发来源无效');
      message.forwardSource={...source};
    }
    for(const name of ['groupId','nickname','replyTo'])if(raw[name]!==undefined&&raw[name]!==null){if(typeof raw[name]!=='string'||sensitive(raw[name])||raw[name].length>(name==='nickname'?80:128))invalid('离线消息字段无效');message[name]=raw[name];}
    for(const name of ['mentioned','mentionedOthers'])if(raw[name]!==undefined){if(typeof raw[name]!=='boolean')invalid('离线消息指向无效');message[name]=raw[name];}
    if(raw.atList!==undefined&&(!Array.isArray(raw.atList)||raw.atList.length>32||raw.atList.some(v=>!safe(v))))invalid('离线消息at列表无效');message.atList=[...(raw.atList??[])];return message;
  }
  function sourceList(meta,raw){
    if(!Array.isArray(raw)||raw.length>cap.maxDependencies)invalid('离线来源超过上限');const result=[];
    for(const d of raw){if(!plain(d)||extra(d,['kind','key','userId','messageId'])||!['message','reply'].includes(d.kind)||d.key!==meta.key||!safe(d.messageId)||(d.kind==='message'?d.userId!==meta.userId:d.userId!==botUserId))invalid('离线来源身份或类型无效');if(!result.some(s=>marker(s)===marker(d)))result.push({...d});}
    if(meta.messageId&&!result.some(d=>d.kind==='message'&&d.messageId===meta.messageId))result.unshift({kind:'message',key:meta.key,userId:meta.userId,messageId:meta.messageId});
    if(result.length>cap.maxDependencies)invalid('离线来源不能静默截断');return result;
  }
  function sourceConflicts(key,sources){
    const kinds=new Map();
    function add(d){let set=kinds.get(d.messageId);if(!set){set=new Set();kinds.set(d.messageId,set);}set.add(JSON.stringify([d.kind,d.userId]));}
    for(const other of jobs.values())if(other.key===key)for(const d of other.dependencies)add(d);
    for(const d of sources)add(d);
    return new Set(sources.filter(d=>kinds.get(d.messageId).size>1).map(d=>d.messageId));
  }
  function imagesOf(raw,{loaded=false}={}){
    if(!Array.isArray(raw)||raw.length>cap.maxImages)invalid('离线附图数量超限');
    return raw.map(image=>{
      if(!plain(image)||extra(image,['mime','data','name'])||!['image/png','image/jpeg','image/gif','image/webp'].includes(image.mime))invalid('离线附图格式无效');
      let bytes;if(loaded){if(typeof image.data!=='string'||!image.data||!/^[A-Za-z0-9+/]*={0,2}$/u.test(image.data))invalid('离线图片数据损坏');bytes=Buffer.from(image.data,'base64');if(bytes.toString('base64')!==image.data)invalid('离线图片编码损坏');}else{if(!Buffer.isBuffer(image.data)&&!(image.data instanceof Uint8Array))invalid('离线附图须为已解析字节');bytes=Buffer.from(image.data);}
      if(!bytes.length||bytes.length>cap.maxImageBytes||sniffImageMime(bytes)!==image.mime)invalid('离线附图字节超限或不符');
      if(image.name!==undefined&&(typeof image.name!=='string'||image.name.length>80||sensitive(image.name)))invalid('离线附图名称无效');return {mime:image.mime,data:bytes.toString('base64'),...(image.name?{name:image.name}:{})};
    });
  }
  function unavailableOf(raw){if(!Array.isArray(raw)||raw.length>cap.maxImages||raw.some(r=>!plain(r)||extra(r,['index','code'])||!Number.isSafeInteger(r.index)||r.index<0||r.index>=cap.maxImages||!['IMAGE_UNRESOLVED','IMAGE_TOO_LARGE','IMAGE_UNSUPPORTED'].includes(r.code)))invalid('离线附图不可用事实无效');return raw.map(r=>({...r}));}
  function backgroundOf(raw){
    if(!Array.isArray(raw)||raw.length>cap.maxBackground)invalid('离线背景超限');
    return raw.map(turn=>{if(!plain(turn)||extra(turn,['userId','text','messageId','isBot','nickname','replyTo','mentionedOthers','atList'])||typeof turn.text!=='string'||turn.text.length>200||sensitive(turn.text))invalid('离线背景无效');for(const name of ['userId','messageId','replyTo'])if(turn[name]!==undefined&&!safe(turn[name]))invalid('背景身份无效');if(turn.isBot!==undefined&&typeof turn.isBot!=='boolean'||turn.nickname!==undefined&&(typeof turn.nickname!=='string'||sensitive(turn.nickname)||turn.nickname.length>80)||turn.mentionedOthers!==undefined&&typeof turn.mentionedOthers!=='boolean'||turn.atList!==undefined&&(!Array.isArray(turn.atList)||turn.atList.length>32||turn.atList.some(id=>!safe(id))))invalid('离线背景字段无效');return structuredClone(turn);});
  }
  function capsule(raw){
    if(!plain(raw)||extra(raw,['kind','queryView','socialView'])||!KINDS.has(raw.kind))invalid('离线解释类型无效');let nodes=0;
    const walk=(v,depth=0)=>{if(++nodes>8192||depth>20)invalid('离线解释结构超限');if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return;if(typeof v==='string'){if(sensitive(v))invalid('离线解释含配置凭据');return;}if(Array.isArray(v)){for(const x of v)walk(x,depth+1);return;}if(!plain(v))invalid('离线解释须为纯JSON');for(const [k,x] of Object.entries(v)){if(/^(?:token|cookie|secret|password|prompt|authorization|accessToken|authToken|inboundToken|__proto__|prototype|constructor)$/iu.test(k))invalid('离线解释含凭据或运行字段');walk(x,depth+1);}};
    walk(raw);const text=JSON.stringify(raw);if(Buffer.byteLength(text)>262144)invalid('离线解释过大');return JSON.parse(text);
  }
  function retainedBytes(job){
    if(retainedSizes.has(job))return retainedSizes.get(job);
    const bytes=Buffer.byteLength(job.message.text)+job.images.reduce((n,i)=>n+Buffer.byteLength(i.data),0)+job.background.reduce((n,t)=>n+Buffer.byteLength(t.text),0)+(job.interpretation?Buffer.byteLength(JSON.stringify(job.interpretation)):0);
    retainedSizes.set(job,bytes);return bytes;
  }
  function checkCapacity(){
    const active=[...jobs.values()].filter(j=>ACTIVE.has(j.state));if(jobs.size>cap.maxRecords||active.length>cap.maxPending||[...new Set(active.map(j=>j.key))].some(key=>active.filter(j=>j.key===key).length>cap.maxPerKey)||[...jobs.values()].reduce((n,j)=>n+retainedBytes(j),0)>cap.maxRetainedBytes)limited('离线任务容量已满，不丢弃原任务');
  }
  function safeFile(){let st;try{st=fsImpl.lstatSync(file);}catch(e){if(e.code==='ENOENT')return false;throw e;}if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>cap.maxStateBytes)invalid('离线状态文件类型或大小不安全');return true;}
  function persist(){
    if(!writable)invalid('离线任务持久化已失效');checkCapacity();const bytes=encodeState();
    const failed=()=>{writable=false;invalid('离线任务写入失败，不能开始新副作用');};
    try{
      // Validate the target in the serialized writer, alongside its atomic rename.
      if(asyncCapture){
        const stages=[...pendingInterpretations];
        lastCommit=writer.write(bytes).then(()=>{
          for(const [job,token] of stages)if(pendingInterpretations.get(job)===token)pendingInterpretations.delete(job);
        }).catch(failed);
      }else{writer.writeSync(bytes);pendingInterpretations=new Map();}
    }catch{failed();}
  }
  function stageInterpret(lease,input,options={}){
    const job=record(lease);if(job.state!=='ready')invalid('不能改变已开始任务的解释');
    if(!plain(options)||extra(options,['dependencies']))invalid('离线解释来源配置无效');
    const value=capsule(input);
    if(job.interpretation&&JSON.stringify(job.interpretation)!==JSON.stringify(value))invalid('不能用新解释替换原核实来源');
    const additions=sourceList(job,options.dependencies??[]);
    const combined=[...new Map([...job.dependencies,...additions].map(d=>[marker(d),d])).values()];
    const dependencies=sourceList(job,combined);
    const conflicts=sourceConflicts(job.key,dependencies);
    if(conflicts.size){retireJobs([job,...[...jobs.values()].filter(other=>other.key===job.key&&other.dependencies.some(d=>conflicts.has(d.messageId)))],'cancelled');stopped('dependency-id-collision');}
    if(dependencies.some(d=>revocations.has(marker(d)))){retireJobs([job],'cancelled');stopped('source-recalled');}
    const previous={interpretation:job.interpretation,dependencies:job.dependencies};
    job.interpretation=value;job.dependencies=dependencies;
    try{checkCapacity();encodeState(false);}catch(error){if(writable){Object.assign(job,previous);invalidate(job);}throw error;}
    pendingInterpretations.set(job,{});
  }
  function validateJob(raw){
    if(!plain(raw)||extra(raw,JOB_FIELDS)||!safe(raw.actionId)||!ownerOK(raw.key,raw.userId)||raw.messageId!==null&&!safe(raw.messageId)||!Number.isSafeInteger(raw.createdAt)||Math.abs(raw.createdAt)>8640000000000000||raw.seq!==null&&(!Number.isSafeInteger(raw.seq)||raw.seq<0)||!Number.isSafeInteger(raw.revision)||raw.revision<1||!STATES.has(raw.state)||typeof raw.fingerprint!=='string'||!/^[a-f0-9]{64}$/u.test(raw.fingerprint)||raw.lastCode!==null&&(typeof raw.lastCode!=='string'||raw.lastCode.length>128||sensitive(raw.lastCode))||!Number.isSafeInteger(raw.rejections)||raw.rejections<0||raw.resultAction!==null&&(typeof raw.resultAction!=='string'||raw.resultAction.length>128)||!Array.isArray(raw.attempts)||raw.attempts.length>32||!Number.isSafeInteger(raw.attemptsTotal)||raw.attemptsTotal<raw.attempts.length)invalid('离线任务状态损坏');
    const message=inputMessage(raw.message,{...raw,text:raw.message?.text},{loaded:true}),job={...raw,message,images:imagesOf(raw.images,{loaded:true}),unavailableImages:unavailableOf(raw.unavailableImages),background:backgroundOf(raw.background),dependencies:sourceList(raw,raw.dependencies),interpretation:raw.interpretation===null?null:capsule(raw.interpretation),attempts:[]};
    if(hash([job.key,job.userId,job.messageId,job.message.text,job.message.replyTo??null,job.message.atList])!==job.fingerprint||job.images.length+job.unavailableImages.length>cap.maxImages)invalid('离线原输入指纹不符');
    for(const attempt of raw.attempts){if(!plain(attempt)||extra(attempt,['sessionId','requestId','state','startedAt','rpcId','code','removal'])||attempt.sessionId!==null&&!safe(attempt.sessionId)||!safe(attempt.requestId)||!ATTEMPTS.has(attempt.state)||!Number.isSafeInteger(attempt.startedAt)||attempt.rpcId!==undefined&&!safe(attempt.rpcId)||attempt.code!==undefined&&(typeof attempt.code!=='string'||sensitive(attempt.code)||attempt.code.length>128)||job.attempts.some(a=>a.requestId===attempt.requestId))invalid('离线尝试状态损坏');if(attempt.removal!==undefined&&(!plain(attempt.removal)||extra(attempt.removal,['itemId','confirmedAt'])||!safe(attempt.removal.itemId)||!Number.isSafeInteger(attempt.removal.confirmedAt)||attempt.state!=='removed'))invalid('离线移除证据无效');job.attempts.push({...attempt});}
    if(['preparing','dispatching','accepted','unconfirmed'].includes(job.state)&&!last(job))invalid('离线工作缺少尝试事实');
    const tail=last(job),safePast=new Set(['not-sent','rejected','removed']);
    if(job.attempts.slice(0,-1).some(a=>!safePast.has(a.state))||job.state==='ready'&&tail&&!safePast.has(tail.state)||job.state==='preparing'&&tail.state!=='preparing'||job.state==='dispatching'&&(tail.state!=='dispatching'||!tail.sessionId||!tail.rpcId)||job.state==='accepted'&&(tail.state!=='accepted'||!tail.sessionId||!tail.rpcId)||job.state==='unconfirmed'&&!['unknown','accepted'].includes(tail.state)||job.state==='failed'&&(tail?.state!=='rejected'||job.rejections<3))invalid('离线工作与尝试状态矛盾');return job;
  }
  try{
    if(safeFile()){
      const data=JSON.parse(fsImpl.readFileSync(file,'utf8'));if(!plain(data)||extra(data,['version','jobs','revocations'])||data.version!==1||!Array.isArray(data.jobs)||data.jobs.length>cap.maxRecords||!Array.isArray(data.revocations)||data.revocations.length>cap.maxRevocations)invalid('离线任务文件版本或形状无效');
      const requestIds=new Set(),sourceIds=new Set(),sourceKinds=new Map();for(const raw of data.jobs){const job=validateJob(raw);for(const d of job.dependencies){const id=JSON.stringify([d.key,d.messageId]),kind=JSON.stringify([d.kind,d.userId]);if(sourceKinds.has(id)&&sourceKinds.get(id)!==kind)invalid('离线来源身份或类型发生碰撞');sourceKinds.set(id,kind);}if(job.messageId){const id=JSON.stringify([job.key,job.messageId]);if(sourceIds.has(id))invalid('不同离线action共享原消息');sourceIds.add(id);}for(const a of job.attempts){if(requestIds.has(a.requestId))invalid('不同原任务共享尝试身份');requestIds.add(a.requestId);}if(jobs.has(job.actionId))invalid('离线action重复');if(job.state==='preparing'){job.state='ready';last(job).state='not-sent';}else if(['dispatching','accepted'].includes(job.state)){if(job.state==='dispatching')last(job).state='unknown';job.state='unconfirmed';}jobs.set(job.actionId,job);}
      for(const r of data.revocations){if(!plain(r)||extra(r,['kind','key','userId','messageId','at'])||!keyOK(r.key)||!safe(r.userId)||!safe(r.messageId)||!['message','reply'].includes(r.kind)||r.kind==='reply'&&r.userId!==botUserId||!Number.isSafeInteger(r.at))invalid('离线撤回标记损坏');const id=marker(r);if(revocations.has(id))invalid('离线撤回标记重复');revocations.set(id,{...r});}
      prune();for(const job of jobs.values())if(ACTIVE.has(job.state)&&job.dependencies.some(d=>revocations.has(marker(d)))){job.state='cancelled';job.revision++;}checkCapacity();fsImpl.chmodSync(file,0o600);
    }
  }catch(error){if(error instanceof BridgeError)throw error;invalid('离线状态无法读取，拒绝清空原任务');}
  function retireJobs(list,reason){const actionIds=[];for(const job of new Set(list))if(!['cancelled','superseded','expired'].includes(job.state)){invalidate(job);job.state=reason;job.revision++;actionIds.push(job.actionId);}if(actionIds.length)persist();return {actions:actionIds.length,actionIds};}
  const api={
    inspectAdmission(event){
      if(!ownerOK(event?.key,event.userId)||!safe(event.messageId)||typeof event.text!=='string')return {duplicate:false,collision:false,userIds:[],actionIds:[]};
      prune();const found=[...jobs.values()].filter(job=>job.key===event.key&&(job.messageId===event.messageId||job.dependencies.some(d=>d.messageId===event.messageId)));
      if(!found.length)return {duplicate:false,collision:false,userIds:[],actionIds:[]};
      const original=found.find(job=>job.messageId===event.messageId),fingerprint=hash([event.key,event.userId,event.messageId,event.text,event.replyTo??null,event.atList??[]]);
      if(original?.fingerprint===fingerprint&&original.userId===event.userId)return {duplicate:true,collision:false,userIds:[event.userId],actionIds:[]};
      const userIds=[...new Set(found.flatMap(job=>[job.userId,...job.dependencies.filter(d=>d.messageId===event.messageId).map(d=>d.userId)]))];
      return {duplicate:true,collision:true,userIds,...retireJobs(found,'cancelled')};
    },
    admit(work,{message,images=[],unavailableImages=[],background=[],dependencies=[]}={}){
      if(!writable)invalid('离线持久化已失效');prune();let meta;try{meta=identity(work);}catch{invalid('没有可信原工作身份');}
      if(!meta||!safe(meta.actionId)||!ownerOK(meta.key,meta.userId)||meta.messageId!==null&&!safe(meta.messageId)||typeof meta.text!=='string'||!Number.isSafeInteger(meta.admittedAt)||meta.admittedAt>now()||meta.seq!==undefined&&meta.seq!==null&&(!Number.isSafeInteger(meta.seq)||meta.seq<0))invalid('原离线准入身份无效');
      if(now()-meta.admittedAt>=cap.queryTtlMs)stopped('expired-admission');
      const owned=inputMessage(message,meta),fingerprint=hash([meta.key,meta.userId,meta.messageId,owned.text,owned.replyTo??null,owned.atList]);
      const existing=jobs.get(meta.actionId);if(existing){if(existing.fingerprint!==fingerprint||existing.key!==meta.key||existing.userId!==meta.userId)invalid('同一离线action身份发生变化');if(!ACTIVE.has(existing.state))stopped(existing.state);return leaseFor(existing);}
      const duplicates=meta.messageId?[...jobs.values()].filter(j=>j.key===meta.key&&j.messageId===meta.messageId):[];
      if(duplicates.length){if(duplicates.length===1&&duplicates[0].fingerprint===fingerprint&&duplicates[0].userId===meta.userId){if(!ACTIVE.has(duplicates[0].state))stopped(duplicates[0].state);return leaseFor(duplicates[0]);}retireJobs(duplicates,'cancelled');stopped('message-id-collision');}
      const claimed=meta.messageId?[...jobs.values()].filter(j=>j.key===meta.key&&j.dependencies.some(d=>d.messageId===meta.messageId)):[];if(claimed.length){retireJobs(claimed,'cancelled');stopped('dependency-id-collision');}
      const sources=sourceList(meta,dependencies),conflicts=sourceConflicts(meta.key,sources);if(conflicts.size){retireJobs([...jobs.values()].filter(other=>other.key===meta.key&&other.dependencies.some(d=>conflicts.has(d.messageId))),'cancelled');stopped('dependency-id-collision');}if(sources.some(d=>revocations.has(marker(d))))stopped('source-recalled');if(revocations.size>=cap.maxRevocations)limited('离线撤回标记已满');
      const job={actionId:meta.actionId,key:meta.key,userId:meta.userId,messageId:meta.messageId,fingerprint,createdAt:meta.admittedAt,seq:meta.seq??null,revision:1,state:'ready',message:owned,images:imagesOf(images),unavailableImages:unavailableOf(unavailableImages),background:backgroundOf(background),dependencies:sources,interpretation:null,attempts:[],attemptsTotal:0,rejections:0,resultAction:null,lastCode:null};
      if(job.images.length+job.unavailableImages.length>cap.maxImages)invalid('原附图数量超过上限');jobs.set(job.actionId,job);try{checkCapacity();persist();}catch(error){if(writable)jobs.delete(job.actionId);throw error;}return leaseFor(job);
    },
    stageInterpret,
    interpret(lease,input,options={}){stageInterpret(lease,input,options);persist();},
    flushInterpretation(lease){
      const own=leases.get(lease);if(!own)invalid('不是宿主持有的离线任务租约');
      if(!pendingInterpretations.has(own.job))return false;
      prune();if(!pendingInterpretations.has(own.job))return false;
      record(lease,{late:true,terminal:true});persist();return true;
    },
    startAttempt(lease,{sessionId,requestId}){
      const job=record(lease);if(!safe(requestId)||sessionId!==null&&!safe(sessionId))invalid('离线尝试身份无效');const previous=last(job);
      if(job.state==='preparing'&&previous?.requestId===requestId){const bound=dispatchSessions.get(previous);if(bound&&bound!==sessionId)invalid('不能更换已准备提交的会话');if(previous.sessionId===sessionId)return;if(previous.sessionId!==null||sessionId===null)invalid('不能更换本次尝试会话');previous.sessionId=sessionId;persist();return;}
      if(job.state!=='ready'||[...jobs.values()].some(j=>j.attempts.some(a=>a.requestId===requestId)))invalid('原任务尚未允许新尝试');job.lastCode=null;job.attemptsTotal++;job.attempts.push({sessionId,requestId,state:'preparing',startedAt:now()});if(job.attempts.length>32)job.attempts.shift();job.state='preparing';persist();
    },
    prepareDispatch(lease,{sessionId,requestId}){
      const job=record(lease);if(!safe(sessionId)||!safe(requestId))invalid('离线提交身份无效');
      if(job.state==='ready')this.startAttempt(lease,{sessionId,requestId});
      const attempt=last(job);
      if(job.state!=='preparing'||!attempt||attempt.requestId!==requestId||attempt.sessionId!==null&&attempt.sessionId!==sessionId)invalid('提交准备不属于原尝试');
      const bound=dispatchSessions.get(attempt);if(bound&&bound!==sessionId)invalid('不能更换已准备提交的会话');
      dispatchSessions.set(attempt,sessionId);
      return meta=>{
        const current=record(lease);
        if(current!==job||last(current)!==attempt||meta?.requestId!==requestId||meta?.sessionId!==sessionId)invalid('实际提交报文不属于原会话或尝试');
        this.dispatched(lease,meta);
      };
    },
    dispatched(lease,meta){
      const job=record(lease),attempt=last(job),sessionId=meta&&Object.hasOwn(meta,'sessionId')?meta.sessionId:attempt?.sessionId;
      const bound=attempt?.sessionId??(attempt?dispatchSessions.get(attempt):null);
      if(!attempt||!['preparing','dispatching'].includes(job.state)||meta?.endpoint!=='session/prompt'||meta.requestId!==attempt.requestId||!safe(meta.rpcId)||!safe(sessionId)||sessionId!==bound||attempt.rpcId!==undefined&&attempt.rpcId!==meta.rpcId)invalid('提交事实不属于本次原尝试');
      attempt.sessionId=sessionId;attempt.state='dispatching';attempt.rpcId=meta.rpcId;job.state='dispatching';persist();
    },
    settle(lease,{submission,requestId,code}={}){
      const job=record(lease,{late:true,terminal:true}),attempt=last(job);if(!attempt||!safe(requestId)||attempt.requestId!==requestId||!['not-sent','unknown','accepted','rejected'].includes(submission)||code!==undefined&&(typeof code!=='string'||sensitive(code)||code.length>128))invalid('返回事实不属于原尝试');
      if(attempt.state==='removed')invalid('原尝试已明确移除，不能重新接受迟到状态');
      if(['unknown','accepted'].includes(attempt.state)&&['not-sent','rejected'].includes(submission))invalid('不能把已接受或未知降级成未提交');if(submission==='accepted'&&!['dispatching','accepted','unknown'].includes(attempt.state))invalid('缺少已持久提交意图');
      if(attempt.state==='accepted'&&submission==='unknown'){if(ACTIVE.has(job.state))job.state='unconfirmed';persist();return;}
      attempt.state=submission;job.lastCode=code??null;if(code)attempt.code=code;
      if(ACTIVE.has(job.state)){if(submission==='accepted')job.state=job.state==='unconfirmed'?'unconfirmed':'accepted';else if(submission==='unknown')job.state='unconfirmed';else {if(submission==='rejected')job.rejections++;job.state=job.rejections>=3?'failed':'ready';}}
      persist();
    },
    confirmRemoved(lease,{requestId,proof,itemId}={}){const job=record(lease),attempt=last(job);if(job.state!=='unconfirmed'||!safe(attempt?.sessionId)||attempt?.requestId!==requestId||!['unknown','accepted'].includes(attempt.state)||!safe(itemId)||sensitive(itemId))invalid('原尝试没有可核实移除的未知状态');let valid=false;try{valid=verifyRemoval(proof,{sessionId:attempt.sessionId,requestId,itemId})===true;}catch{}if(!valid)stopped('unverified-removal');attempt.state='removed';attempt.removal={itemId,confirmedAt:now()};job.state='ready';persist();},
    complete(lease,{action}={}){const job=record(lease);if(!['ready','preparing','accepted'].includes(job.state)||typeof action!=='string'||!action||action.length>128||sensitive(action))invalid('离线任务完成事实无效');job.state='completed';job.resultAction=action;job.lastCode=null;persist();},
    defer(lease,{code,requestId}={}){const job=record(lease);if(!['ready','preparing'].includes(job.state)||job.state==='preparing'&&last(job)?.requestId!==requestId||code!==undefined&&(typeof code!=='string'||sensitive(code)||code.length>128))invalid('不能重置已提交或其他尝试');if(job.state==='preparing')last(job).state='not-sent';job.state='ready';job.lastCode=code??null;persist();},
    selectReady({key,limit=10}={}){prune();if(key!==undefined&&!keyOK(key)||!Number.isSafeInteger(limit)||limit<1||limit>1024)invalid('离线恢复选择无效');return [...jobs.values()].filter(j=>j.state==='ready'&&(key===undefined||j.key===key)).sort((a,b)=>a.createdAt-b.createdAt||(a.seq??0)-(b.seq??0)).slice(0,limit).map(leaseFor);},
    selectUnconfirmed({key,limit=10}={}){prune();if(key!==undefined&&!keyOK(key)||!Number.isSafeInteger(limit)||limit<1||limit>1024)invalid('离线核实选择无效');return [...jobs.values()].filter(j=>j.state==='unconfirmed'&&(key===undefined||j.key===key)).sort((a,b)=>a.createdAt-b.createdAt||(a.seq??0)-(b.seq??0)).slice(0,limit).map(leaseFor);},
    describe(lease){const job=record(lease,{terminal:true});return {...structuredClone(job),images:job.images.map(i=>({...i,data:Buffer.from(i.data,'base64')}))};},
    assert(lease){record(lease);return true;},
    wasRecalled:(key,userId,messageId)=>revocations.has(marker({key,userId,messageId,kind:'message'})),
    cancelSource({key,userId,messageId,isBot=false,remember=false,collision=false}={}){
      if(!keyOK(key)||!safe(userId)||!safe(messageId)||isBot&&userId!==botUserId)return {actions:0,actionIds:[]};prune();const source={kind:isBot?'reply':'message',key,userId,messageId};let added=false;
      if(remember&&!revocations.has(marker(source))){if(revocations.size>=cap.maxRevocations){retireJobs([...jobs.values()].filter(j=>ACTIVE.has(j.state)),'cancelled');limited('离线撤回标记已满，停止原任务');}revocations.set(marker(source),{...source,at:now()});added=true;}
      const affected=[...jobs.values()].filter(j=>j.key===key&&j.dependencies.some(d=>d.messageId===messageId&&(collision||d.kind===source.kind&&d.userId===userId)));const result=retireJobs(affected,'cancelled');if(added&&!result.actions)persist();return result;
    },
    controlCandidates(event){prune();if(!ownerOK(event?.key,event.userId))return {ambiguous:false,candidates:[]};const possible=[...jobs.values()].filter(j=>j.key===event.key&&(event.replyTo?j.messageId===event.replyTo||j.dependencies.some(d=>d.messageId===event.replyTo):ACTIVE.has(j.state)));if(event.replyTo&&new Set(possible.map(j=>j.userId)).size>1)return {ambiguous:true,candidates:[]};const candidates=possible.filter(j=>j.userId===event.userId&&!['cancelled','superseded','expired'].includes(j.state)).map(job=>{const handle=Object.freeze({});handles.set(handle,{job,revision:job.revision});return {actionId:job.actionId,messageId:job.messageId,state:job.state,handle,text:job.message.text,dependencies:structuredClone(job.dependencies),queryView:job.interpretation?.queryView?structuredClone(job.interpretation.queryView):null};});return {ambiguous:candidates.length>1,candidates};},
    retire(handle,reason){const own=handles.get(handle);prune();if(!own||!['cancelled','superseded'].includes(reason))invalid('不是私有离线控制选择');if(jobs.get(own.job.actionId)!==own.job||own.job.revision!==own.revision)stopped('changed-source');return retireJobs([own.job],reason);},
    snapshot({key,userId}={}){prune();return [...jobs.values()].filter(j=>(key===undefined||j.key===key)&&(userId===undefined||j.userId===userId)).map(j=>({actionId:j.actionId,key:j.key,userId:j.userId,messageId:j.messageId,state:j.state,revision:j.revision,createdAt:j.createdAt,kind:j.interpretation?.kind??null,attemptCount:j.attemptsTotal,lastCode:j.lastCode,imageCount:j.images.length,unavailableImageCount:j.unavailableImages.length}));},
    // Host-visible terminal facts for TTL expiry (bounded, structured, no text/prompt/token).
    pruneExpired(){prune();return expiryEvents.splice(0,expiryEvents.length);},
    isWritable:()=>writable,
    close(){writable=false;return writer.close();},
  };
  const mutations=['admit','interpret','flushInterpretation','startAttempt','settle','complete','defer','confirmRemoved'];
  api.async=Object.freeze(Object.fromEntries(mutations.map(name=>[name,async(...args)=>{
    if(!writable||asyncCapture)invalid('离线异步持久化入口已失效');
    let value,error;
    asyncCapture=true;
    try{value=api[name](...args);}catch(caught){error=caught;}finally{asyncCapture=false;}
    // Includes no-write duplicates and any invalidation committed before an error.
    await lastCommit;
    if(error)throw error;return value;
  }])));
  return api;
}
