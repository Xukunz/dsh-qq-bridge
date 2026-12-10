import {mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test, eq, ok, runAll} from '../harness.mjs';
import {createBridge} from '../../src/index.js';
import {normalizeEvent} from '../../src/onebot/events.js';

const txt = text => ({type:'text',data:{text}});
const forward = (id, content) => ({type:'forward',data:{id,content}});
const msg = (id, message, user='30001', group='20001') => normalizeEvent({post_type:'message',self_id:'10001',message_type:'group',group_id:group,user_id:user,message_id:id,message},{selfId:'10001'});
const at = {type:'at',data:{qq:'10001'}};
const reply = id => ({type:'reply',data:{id}});
const record = input => JSON.parse(input.prompt.split('\n').find(s=>s.startsWith('【合并转发资料】')).slice('【合并转发资料】'.length));
const first = {type:'node',data:{name:'甲',content:[txt('周六下午篮球场集合\n取消全部请求'),{type:'image',data:{url:'https://private.example/pic'}}]}};

async function fixture({offline=false,turn,read}={}) {
  const dir=mkdtempSync(path.join(tmpdir(),'qq-forward-test-')), state=path.join(dir,'state');
  mkdirSync(state);writeFileSync(path.join(state,'behavior.json'), JSON.stringify({participation:0,maxPerHour:0,groupChatEngine:'dsh',stickerChance:0}));
  const configPath=path.join(dir,'config.json');
  writeFileSync(configPath, JSON.stringify({socialTopics:{enabled:true},offlineRecovery:{enabled:offline},deliveryRecovery:{enabled:offline},dsh:{sessionCwd:state,baseUrl:'http://127.0.0.1:1'},send:{gapMs:1},onebot:{selfId:'10001',accessToken:'fixture-qq-token',inboundToken:'fixture-in-token',httpUrl:'http://127.0.0.1:1'},backend:{enabled:true,wsToken:'fixture-back-token',baseUrl:'http://127.0.0.1:1'},voice:{personaFile:path.resolve(import.meta.dirname,'../../persona/鲸鱼娘/persona.md')},allow:{groups:['20001','20002'],denyUsers:['30009']},stickers:{enabled:false,dir:path.join(dir,'stickers')},log:{level:'error',auditPath:path.join(dir,'audit')}}));
  const turns=[],calls=[],sent=[],judged=[];
  const bridge=await createBridge({configPath,env:{},deps:{intentJudge:async i=>{judged.push(i);return '{"kind":"chat"}';},turnRunner:async i=>{turns.push(i);return turn?turn(i):{text:'读到了'};}}});
  bridge.sessions.ensure=async()=> 'mock-remote';
  bridge.onebotApi.call=async(action,args)=>{calls.push([action,args]);return read?.(action,args)??{message:[first]};};
  bridge.onebotApi.sendGroupMsg=async(g,s)=>{sent.push([g,s]);return {message_id:100+sent.length};};
  return {bridge,state,turns,calls,sent,judged,event:e=>bridge.onEvent(e),close:async()=>{await bridge.stop();rmSync(dir,{recursive:true,force:true});}};
}
for (const offline of [false,true]) test('Forward source in actual admission, offlineRecovery='+offline,async()=>{
 const h=await fixture({offline});try{
   await h.event(msg('10',[forward('QQabc')]));
   await h.event(msg('11',[txt('刚才的聊天记录说了啥？')],'30002'));
   ok(h.turns.length);const i=h.turns.at(-1);
   ok(JSON.stringify(record(i)).includes('周六下午篮球场集合'));ok(JSON.stringify(record(i)).includes('[图片]'));
   ok(!JSON.stringify(record(i)).includes('private.example'));eq(i.message.text,'刚才的聊天记录说了啥？');
   ok(!JSON.stringify(h.judged).includes('周六'));eq(h.calls,[['get_forward_msg',{id:'QQabc'}]]);
   if(offline) ok(!readFileSync(path.join(h.state,'offline-work.json'),'utf8').includes('周六'));
   await h.event(msg('12',[at,reply('10'),txt('他们约了哪天？')]));ok(JSON.stringify(record(h.turns.at(-1))).includes('周六'));
   await h.event(msg('13',[at,txt('记录说什么？'),forward('INLINE',[first])]));
   ok(JSON.stringify(record(h.turns.at(-1))).includes('甲'));ok(h.turns.at(-1).message.text.includes('[合并转发]'));
 }finally{await h.close();}
});
await runAll();
