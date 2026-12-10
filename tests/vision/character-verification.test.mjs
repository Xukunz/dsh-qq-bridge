import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyCharacterIdentity} from '../../integrations/codex-chat/character-verification.mjs';

const picture = {mime:'image/png',data:Buffer.from('sample')};
const refs = [{name:'达妮娅',work:'鸣潮',url:'https://example.org/denia',image:picture}];
const matched = {subject:'fictional',index:1,features:[
  {part:'headband',detail:'刘海上排列成一串手拉手的黑色小人'},
  {part:'side-accessory',detail:'鬓边有蓝色内芯与金色外框的发夹'},
]};

test('only a comparison with two distinct observable matches can label the image', async () => {
 const run = result => verifyCharacterIdentity({text:'这是谁',images:[picture],references:refs,judge:async()=>JSON.stringify(result)});
 assert.match((await run(matched)).text,/达妮娅/);
 assert.equal((await run(matched)).url,refs[0].url);
 for (const invalid of [
   {...matched,index:9,name:'风堇'},
   {...matched,features:[matched.features[0],matched.features[0]]},
   {...matched,features:[{part:'headband',detail:'粉发'},{part:'side-accessory',detail:'蓝瞳'}]},
   {...matched,contradiction:true},
   {index:null,clues:['额前有连续的剪纸人形'],name:'风堇'},
 ]) assert.doesNotMatch((await run(invalid)).text,/达妮娅|风堇/);
});

test('a search hit cannot establish a name without verified visual details quoted in the source', async () => {
 const body='达妮娅佩戴手拉手的黑色小人发带，并别着蓝金色的弯形发夹。';
 const sources=[{url:'https://wutheringwaves.kurogames.com/news',title:'鸣潮 达妮娅',status:'readable',body}];
 const run = result => verifyCharacterIdentity({text:'这是谁',images:[picture],references:[],lookup:async()=>sources,judge:async()=>JSON.stringify(result)});
 const match={subject:'fictional',index:null,source:1,name:'达妮娅',work:'鸣潮',features:[
   {...matched.features[0],quote:'手拉手的黑色小人发带'},
   {...matched.features[1],quote:'蓝金色的弯形发夹'},
 ]};
 assert.match((await run(match)).text,/达妮娅/);
 assert.doesNotMatch((await run({...match,name:'风堇'})).text,/风堇/);
 assert.doesNotMatch((await run({...match,features:[match.features[0],{...match.features[1],quote:'不存在的发夹'}]})).text,/达妮娅/);
});

test('missing image and real-person observations yield no lookup or guessed identity', async () => {
 const never = async () => assert.fail('identity processing must be skipped');
 assert.match((await verifyCharacterIdentity({text:'这是谁',images:[],references:refs,judge:never,lookup:never})).text,/原图/);
 assert.match((await verifyCharacterIdentity({text:'这是谁',images:[picture],references:refs,judge:async()=>JSON.stringify({subject:'real'}),lookup:never})).text,/真人/);
});

test('a photograph can verify the portrayed role without attributing the performer', async () => {
 const judge=async()=>JSON.stringify({...matched,subject:'cosplay'});
 const r=await verifyCharacterIdentity({text:'这是谁',images:[picture],references:refs,judge});
 assert.equal(r.status,'verified'); assert.match(r.text,/cos 的是《鸣潮》的达妮娅/);
 const who=await verifyCharacterIdentity({text:'这位coser本人叫什么',images:[picture],references:refs,judge});
 assert.doesNotMatch(who.text,/达妮娅/);
});

test('out-of-gallery candidates need an independent matching read to be suggested without a source', async () => {
 const proposal={subject:'cosplay',index:null,name:'候选甲',work:'虚构作品',features:matched.features,contradiction:false};
 const run=async second=>{
  let n=0;
  return verifyCharacterIdentity({text:'这套衣服cos的谁',images:[picture],references:refs,
   judge:async({input})=>{if(n++===0)return JSON.stringify(proposal);
    assert.doesNotMatch(input,/候选甲|虚构作品|达妮娅/); return JSON.stringify(second);},
   lookup:async()=>[]});
 };
 assert.equal((await run(proposal)).status,'likely');
 assert.equal((await run({...proposal,name:'另一个角色'})).status,'uncertain');
 assert.equal((await run({...proposal,features:[matched.features[0]]})).status,'uncertain');
});

test('originals are evaluated separately and a selected image gets only its own crops', async () => {
 const image=n=>({...picture,name:n});
 const reads=[];
 const args={text:'分别是谁',images:[image('source-1-full-original'),image('source-2-full-original'),
  image('source-1-detail-top-same-image-first-frame'),image('source-2-detail-top-same-image-first-frame')],
  references:refs,judge:async({images})=>{reads.push(images.filter(i=>i.name).map(i=>i.name));
   return JSON.stringify({...matched,subject:'cosplay'});}};
 assert.match((await verifyCharacterIdentity(args)).text,/第1张[\s\S]*第2张/);
 assert.equal(reads.length,2); assert.ok(reads.every(list=>new Set(list.map(n=>n.slice(0,8))).size===1));
 reads.length=0;
 await verifyCharacterIdentity({...args,text:'第二张是谁'}); assert.equal(reads.length,1);
 assert.ok(reads[0].every(name=>name.startsWith('source-2-')));
});

test('a gallery mismatch can reject every reference while supporting an outside character',async()=>{
 const independent={subject:'fictional',index:null,name:'皮卡丘',work:'宝可梦',features:[
  {part:'ears',detail:'耳尖为黑色的两只细长尖耳'}, {part:'tail',detail:'尾巴形状像闪电，尾根为褐色'}],contradiction:false};
 const run=async(candidateContradiction)=>{
  let calls=0;
  return verifyCharacterIdentity({text:'这是谁',images:[picture],references:refs,lookup:async()=>[],
   judge:async()=>JSON.stringify(calls++?independent:{...independent,contradiction:true,candidateContradiction})});
 };
 assert.equal((await run(false)).status,'likely');
 assert.equal((await run(true)).status,'uncertain');
});

test('answer the question first, show evidence or the verified link only when requested', async()=>{
 const run=(text,subject='fictional')=>verifyCharacterIdentity({text,images:[picture],references:refs,judge:async()=>JSON.stringify({...matched,subject})});
 assert.equal((await run('这是谁')).text,'《鸣潮》的达妮娅');
 assert.equal((await run('她cos的谁','cosplay')).text,'cos 的是《鸣潮》的达妮娅');
 assert.equal((await run('角色名就行')).text,'达妮娅');
 assert.doesNotMatch((await run('怎么看出来的')).text,/https?:/);
 assert.match((await run('怎么看出来的')).text,/小人/);
 assert.equal((await run('官方链接呢')).text,refs[0].url);
 assert.match((await run('这是谁，给个链接')).text,/达妮娅[\s\S]*https:/);
 assert.doesNotMatch((await run('这是谁，不用链接')).text,/https:/);
});

test('uncertainty is explicit even in a short identification',async()=>{
 const model={...matched,index:null,name:'皮卡丘',work:'宝可梦'};
 const run=text=>verifyCharacterIdentity({text,images:[picture],references:[],judge:async()=>JSON.stringify(model)});
 assert.match((await run('这是谁')).text,/像.*皮卡丘/);
 assert.doesNotMatch((await run('这是谁')).text,/查证|造型线索|出处/);
 assert.doesNotMatch((await run('给个出处')).text,/https?:/);
});
