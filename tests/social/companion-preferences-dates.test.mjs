import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test,eq,ok,includes,notIncludes,runAll} from '../harness.mjs';
import {createSocialMemory} from '../../src/social/memory.js';
import {createCompanionContinuity} from '../../src/social/companion-continuity.js';
import {createSocialRuntime} from '../../src/social/runtime.js';
import {reconcilePreferences} from '../../src/social/preference-policy.js';
const KEY='group:20001',USER='30001',DAY=86400000;
const tmp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'companion-preferences-'));
const src=(text,id='m1',extra={})=>({key:KEY,userId:USER,messageId:id,text,time:Date.parse('2026-10-31T12:00:00Z'),...extra});
function store(dir=tmp(),extra={}){return createSocialMemory({file:path.join(dir,'memory.json'),now:()=>Date.parse('2026-10-31T12:01:00Z'),...extra});}
const facts=s=>s.recall({key:KEY,userId:USER,includeUncertain:true});

test('PREFDATE-01 distinct ordinary preferences coexist; same-object polarity and exclusive values conflict',()=>{
 const s=store();s.capture({source:src('我喜欢战舰世界')});s.capture({source:src('我喜欢原神','m2')});
 eq(facts(s).facts.length,2);eq(facts(s).uncertain.length,0);
 s.capture({source:src('我不喜欢原神','m3')});
 eq(facts(s).facts.length,1);eq(facts(s).uncertain.length,2);includes(facts(s).facts[0].text,'战舰世界');
 const fav=store();fav.capture({source:src('我最喜欢战舰世界')});fav.capture({source:src('我喜欢原神','m2')});
 eq(facts(fav).facts.length,2,'ordinary liking does not contradict a favorite');
 fav.capture({source:src('我最喜欢原神','m3')});eq(facts(fav).uncertain.length,2,'two distinct favorites conflict');
 const named=store();named.capture({source:src('我叫小明')});named.capture({source:src('我叫小红','m2')});eq(facts(named).uncertain.length,2);
 const only=store();only.capture({source:src('我只喜欢红茶')});only.capture({source:src('我喜欢咖啡','m2')});eq(facts(only).uncertain.length,2);
});

test('PREFDATE-02 correcting one fact preserves unrelated multi values and ambiguous text correction changes nothing',()=>{
 const s=store();const a=s.capture({source:src('我喜欢红茶')}).accepted[0];s.capture({source:src('我喜欢咖啡','m2')});
 const corrected=s.correct({key:KEY,userId:USER,factId:a.factId,text:'我喜欢乌龙茶'});eq(corrected.status,'corrected');
 includes(JSON.stringify(facts(s).facts),'咖啡');includes(JSON.stringify(facts(s).facts),'乌龙茶');notIncludes(JSON.stringify(facts(s).facts),'红茶');
 const before=JSON.stringify(facts(s).facts);const ambiguous=s.capture({source:src('更正：我喜欢果汁','m3')});
 ok(ambiguous.rejected.some(r=>r.code==='CORRECTION_TARGET_REQUIRED'));eq(JSON.stringify(facts(s).facts),before);
 const reversed=s.correct({key:KEY,userId:USER,factId:corrected.fact.id,text:'我不喜欢乌龙茶'});
 eq(reversed.fact.aspect,'dislikes','an owner correction must retain the actual polarity');
});

test('PREFDATE-03 legacy false conflicts repair durably without reviving forgotten facts or summaries',()=>{
 const dir=tmp(),s=store(dir);s.capture({source:src('我喜欢红茶')});s.capture({source:src('我喜欢咖啡','m2')});
 const file=path.join(dir,'memory.json'),data=JSON.parse(fs.readFileSync(file));const pair=data.facts;
 for(const f of pair){f.validity='conflicted';f.conflictIds=pair.filter(g=>g.id!==f.id).map(g=>g.id);}
 data.derived.push({id:'old-summary',kind:'derived',key:KEY,memberId:USER,text:'旧误判摘要',derivedFrom:[pair[0].id],validity:'invalid-derived',observedAt:src('').time});
 fs.writeFileSync(file,JSON.stringify(data));
 const reopened=store(dir);eq(facts(reopened).facts.length,2);eq(facts(reopened).summaries.length,0);
 eq(JSON.parse(fs.readFileSync(file)).facts.filter(f=>f.validity==='active').length,2);
 const first=facts(reopened).facts[0];reopened.forget({key:KEY,userId:USER,factIds:[first.id]});
 eq(facts(store(dir)).facts.length,1);
});

test('PREFDATE-04 opaque legacy conflicts and failed repair writes remain conservative',()=>{
 const dir=tmp(),s=store(dir);s.capture({source:src('我喜欢红茶')});s.capture({source:src('我喜欢咖啡','m2')});
 const file=path.join(dir,'memory.json'),data=JSON.parse(fs.readFileSync(file));
 for(const f of data.facts){f.validity='conflicted';f.conflictIds=data.facts.filter(g=>g.id!==f.id).map(g=>g.id);}
 fs.writeFileSync(file,JSON.stringify(data));const bytes=fs.readFileSync(file);
 const fsImpl=new Proxy(fs,{get(target,prop){if(prop==='openSync')return ()=>{throw Error('repair write denied');};return Reflect.get(target,prop);}});
 const denied=store(dir,{fsImpl});eq(facts(denied).facts.length,0);eq(denied.stats().persistence.writable,false);eq(fs.readFileSync(file).toString(),bytes.toString());
 data.facts[0].conflictIds.push('missing-evidence');fs.writeFileSync(file,JSON.stringify(data));
 eq(facts(store(dir)).facts.length,0,'an opaque conflict component is never auto-promoted');
});

test('PREFDATE-05 real delivery dates use Shanghai midnight, retained scope, and invalidate with their sources',()=>{
 let at=Date.parse('2026-10-31T15:59:00Z');const c=createCompanionContinuity({file:path.join(tmp(),'episodes.json'),now:()=>at});
 c.record({source:src('昨天这套配装怎么样'),text:'主炮不错'});at+=120000;
 c.record({source:src('今天继续聊配装','m2'),text:'副炮也可以'});
 const lines=c.context({key:KEY,userId:USER}).join('\n');includes(lines,'【真实互动日期】');includes(lines,'2026-10-31');includes(lines,'2026-11-01');includes(lines,'"activeDays":2');includes(lines,'Asia/Shanghai');includes(lines,'保留窗口');
 notIncludes(c.context({key:'group:20002',userId:USER}).join('\n'),'【真实互动日期】');
 notIncludes(c.context({key:KEY,userId:'30002'}).join('\n'),'【真实互动日期】');
 c.invalidate({key:KEY,messageIds:['m1']});notIncludes(c.context({key:KEY,userId:USER}).find(l=>l.startsWith('【真实互动日期】')),'2026-10-31');
 at+=31*DAY;eq(c.context({key:KEY,userId:USER}).length,0);
});

test('PREFDATE-06 production runtime forwards factId and preserves corrected/new and unrelated prompt content',()=>{
 const rt=createSocialRuntime({config:{social:{enabled:true,stateDir:tmp(),analysis:{enabled:false}},dsh:{sessionCwd:tmp()}},now:()=>Date.parse('2026-10-31T12:01:00Z')});
 const a=rt.capture(rt.normalizeSource(src('我喜欢红茶'))).accepted[0];rt.capture(rt.normalizeSource(src('我喜欢咖啡','m2')));
 rt.afterDelivery({source:rt.normalizeSource(src('我喜欢红茶')),text:'旧的红茶偏好'});
 const fixed=rt.correct({key:KEY,userId:USER,factId:a.factId,text:'我喜欢乌龙茶'});eq(fixed.status,'corrected');
 const before=rt.beforePrompt({key:KEY,source:rt.normalizeSource(src('最近喜欢喝什么','new'))}).lines;
 const prompt=rt.maskLines(KEY,before).join('\n');includes(prompt,'乌龙茶');includes(prompt,'咖啡');notIncludes(prompt,'旧的红茶偏好');
 eq(rt.afterDelivery({source:rt.normalizeSource(src('乌龙茶今天喝到了','new2')),text:'这茶挺好'}).episodeRecorded,true);
 const same=rt.correct({key:KEY,userId:USER,text:'我喜欢乌龙茶'});eq(same.status,'corrected');
 includes(rt.maskLines(KEY,rt.beforePrompt({key:KEY,source:rt.normalizeSource(src('喝茶','next'))}).lines).join('\n'),'咖啡');
 eq(rt.afterDelivery({source:rt.normalizeSource(src('乌龙茶继续喝','new3')),text:'行'}).episodeRecorded,true);
});

test('PREFDATE-07 post-rename directory sync failure restores the original disk bytes',()=>{
 const dir=tmp(),s=store(dir);s.capture({source:src('我喜欢红茶')});s.capture({source:src('我喜欢咖啡','m2')});
 const file=path.join(dir,'memory.json'),data=JSON.parse(fs.readFileSync(file));
 for(const f of data.facts){f.validity='conflicted';f.conflictIds=data.facts.filter(g=>g.id!==f.id).map(g=>g.id);}
 fs.writeFileSync(file,JSON.stringify(data));const before=fs.readFileSync(file).toString(),dirs=new Set();
 const fsImpl=new Proxy(fs,{get(target,prop){
  if(prop==='openSync')return (file,flags,...args)=>{const fd=target.openSync(file,flags,...args);if(flags==='r'&&target.fstatSync(fd).isDirectory())dirs.add(fd);return fd;};
  if(prop==='fsyncSync')return fd=>{if(dirs.has(fd))throw Error('directory sync failed');return target.fsyncSync(fd);};
  if(prop==='closeSync')return fd=>{dirs.delete(fd);return target.closeSync(fd);};
  return Reflect.get(target,prop);
 }});
 const denied=store(dir,{fsImpl});eq(denied.stats().persistence.writable,false);eq(facts(denied).facts.length,0);
 eq(fs.readFileSync(file).toString(),before);
});

test('PREFDATE-08 opaque incoming edges and opaque evidence at the 64-ID cap never disappear',()=>{
 const f=(id,value,aspect='likes',text=`我只喜欢${value}`)=>({id,key:KEY,memberId:USER,category:'preference',aspect,value,text,truthKind:'self-report',validity:'conflicted',conflictIds:[]});
 const known=f('known','茶'),opaque=f('opaque','other','unknown');opaque.conflictIds=['known','missing'];
 eq(reconcilePreferences([known,opaque]).facts.find(f=>f.id==='known').validity,'conflicted');
 const root=f('root','茶');root.conflictIds=['zz-missing'];const peers=Array.from({length:64},(_,i)=>f(`a${String(i).padStart(2,'0')}`,`咖啡${i}`));
 const first=reconcilePreferences([root,...peers]).facts;includes(first.find(f=>f.id==='root').conflictIds.join(','),'zz-missing');
 for(const f of first)if(f.id!=='root')f.validity='superseded';
 eq(reconcilePreferences(first).facts.find(f=>f.id==='root').validity,'conflicted');
 const trad=store();trad.capture({source:src('我最喜歡红茶')});trad.capture({source:src('我最喜歡咖啡','m2')});eq(facts(trad).uncertain.length,2);
});
await runAll();
