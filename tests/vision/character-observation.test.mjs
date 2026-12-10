import test from 'node:test';import assert from 'node:assert/strict';
import {parseCharacterObservation,createVisualInspector,wantsCharacterIdentity} from '../../src/dsh/visual.js';
test('identity observations separate candidates from facts and never identify a real person',()=>{
 const raw={kind:'chat',visual:{status:'readable',subjectType:'fictional_character',description:'动漫人物，制服与星形发饰',visibleText:'',identities:[{name:'候选甲',work:'作品甲',confidence:'high',evidence:['蓝发'],alternatives:[]}],uncertainties:['来源未知']}};
 raw.visual.identities[0].evidence=['绿发','金瞳'];assert.equal(parseCharacterObservation(JSON.stringify(raw)).identities[0].confidence,'low');
 raw.visual.identities[0].evidence=['女性','二次元画风'];assert.equal(parseCharacterObservation(JSON.stringify(raw)).identities[0].confidence,'low');
 const out=parseCharacterObservation(JSON.stringify(raw));assert.equal(out.identities[0].confidence,'low');
 raw.visual.subjectType='real_person';assert.deepEqual(parseCharacterObservation(JSON.stringify(raw)).identities,[]);
 assert.throws(()=>parseCharacterObservation('{"kind":"chat","visual":{"status":"readable"}}'));
});
test('fresh image review is optional, bounded and produces explicitly uncertain prompt data',async()=>{
 let calls=0,retired=0;const inspect=createVisualInspector({judge:async()=>{calls++;return JSON.stringify({kind:'chat',visual:{status:'readable',subjectType:'fictional_character',description:'有独特徽章和服装的卡通角色',visibleText:'',identities:[{name:'候选甲',work:'作品甲',confidence:'medium',evidence:[{type:'symbol',detail:'独特徽章'},{type:'outfit',detail:'特殊服装剪裁'}],alternatives:['候选乙']}],uncertainties:['没有可读名字']}});},retire:async()=>{retired++;}});
 assert.equal(wantsCharacterIdentity('请识别图中的角色'),true);assert.equal(wantsCharacterIdentity('帮我认一下这个动漫角色'),true);assert.equal(wantsCharacterIdentity('这是什么动漫角色'),true);assert.equal(wantsCharacterIdentity('这股跌多少'),false);
 assert.equal(wantsCharacterIdentity('谁？'),true);assert.equal(wantsCharacterIdentity('图里的是风堇吗？'),true);
 const images=[{data:Buffer.from('image'),mime:'image/png'}];
 const skipped=await inspect.inspect({key:'group:12345',message:{text:'今天吃饭了吗'},images});assert.equal(skipped.status,'skipped');
 const out=await inspect.inspect({key:'group:12345',message:{text:'图中这个角色是谁',userId:'12345',messageId:'m1'},images});
 assert.equal(calls,1);assert.equal(retired,1);assert.match(out.prompt,/候选|不确定/);assert.equal(out.observation.identities[0].confidence,'medium');
});

test('an expired review keeps its scope busy until its own cleanup finishes',async()=>{
 let release,calls=0;const judge=()=>{calls++;return new Promise(resolve=>{release=resolve;});};
 const inspector=createVisualInspector({judge,timeoutMs:5});const input={key:'group:12345',message:{text:'角色是谁'},images:[{data:Buffer.from('x'),mime:'image/png'}]};
 const keep=setTimeout(()=>{},100);const first=await inspector.inspect(input);assert.equal(first.status,'unavailable');
 const second=await inspector.inspect(input);assert.equal(second.status,'unavailable');assert.equal(calls,1);
 release('{}');await new Promise(resolve=>setImmediate(resolve));await inspector.close();clearTimeout(keep);
});

test('costume and performer questions reach the right image task, object and OCR questions keep their paths',()=>{
 for(const q of ['她cos的是谁','这套cos还原的是哪个角色','这个造型在扮谁','这位coser本人叫什么','第二张是谁','分别是谁','图里的是风堇吗','who is she cosplaying?']) assert.ok(wantsCharacterIdentity(q),q);
 for(const q of ['这个手机是苹果的吗','这张图是什么字体','这角色的衣服怎么画','图片里写的是什么']) assert.equal(wantsCharacterIdentity(q),false,q);
});

test('an intent observation can mark a paraphrased role or a reading task',async()=>{
 const {parseIntent}=await import('../../src/pipeline/intent.js');
 const read=task=>parseIntent(JSON.stringify({kind:'query',visual:{status:'readable',summary:'可见服饰',task}})).visual;
 assert.equal(read('character')?.task,'character');
 assert.equal(read('read-text')?.task,'read-text');
 assert.equal(read('invented')?.task,undefined);
});

test('follow-up originals are tied to a live unique message and excluded from displayed history',async()=>{
 const {createContextStore}=await import('../../src/router/context.js');
 let now=1000;
 const ctx=createContextStore({now:()=>now}); const key='group:1';
 const message={userId:'p',messageId:'m'};
 const img={mime:'image/jpeg',data:Buffer.from('private pixels')};
 ctx.push({key,...message});ctx.annotateVisual({key,message,visual:{status:'readable',summary:'造型',task:'character'}});
 ctx.retainVisualImages(key,message,[img]);
 assert.equal(ctx.readVisualImages(key,message)[0].data,img.data);
 assert.ok(!JSON.stringify(ctx.snapshot(key)).includes('private pixels'));
 assert.equal(ctx.readVisualImages('group:2',message).length,0);
 ctx.revokeVisual(key,message);assert.equal(ctx.readVisualImages(key,message).length,0);
 ctx.push({key,...message,messageId:'n'});
 ctx.annotateVisual({key,message:{...message,messageId:'n'},visual:{status:'readable',summary:'其他'}});
 ctx.retainVisualImages(key,{...message,messageId:'n'},[img]);
 now+=300001;assert.equal(ctx.readVisualImages(key,{...message,messageId:'n'}).length,0);
});

test('detail follow-ups use acknowledged answers and stop at a topic change, recall or expiry',async()=>{
 const {createContextStore}=await import('../../src/router/context.js');
 let now=1000;const c=createContextStore({now:()=>now});const key='group:12345';
 const push=(messageId,userId='a',text='')=>c.push({key,messageId,userId,text});
 const source={messageId:'image',userId:'a'};
 const answer={status:'verified',name:'达妮娅',work:'鸣潮',features:[]};
 push('image');c.annotateVisual({key,message:source,visual:{status:'readable',summary:'一张图'}});
 c.retainVisualImages(key,source,[{mime:'image/png',data:Buffer.from('fixture')}]);
 c.push({key,messageId:'ack',isBot:true,text:'《鸣潮》的达妮娅',characterReply:{source,askedBy:'a',answer}});
 c.push({key,isBot:true,text:'《鸣潮》的达妮娅'});push('why');
 const read=(messageId,replyTo,userId='a')=>c.characterReply(key,{messageId,userId,replyTo});
 assert.equal(read('why').answer.name,'达妮娅');assert.equal(read('why','ack').answer.name,'达妮娅');
 assert.equal(read('why','image').answer.name,'达妮娅');assert.equal(read('why',undefined,'b'),null);
 push('unrelated');push('new');assert.equal(read('new'),null);assert.equal(read('new','unrelated'),null);
 assert.ok(!JSON.stringify(c.snapshot(key)).includes('"features"'));
 c.revokeVisual(key,{messageId:'ack',userId:'10001',isBot:true});assert.equal(read('new','ack'),null);
 c.push({key,messageId:'ack2',isBot:true,characterReply:{source,askedBy:'a',answer}});
 push('why2');now+=300001;assert.equal(read('why2','ack2'),null);
 now-=300001;c.revokeVisual(key,source);assert.equal(read('why2','ack2'),null);
});
