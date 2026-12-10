import test from 'node:test';import assert from 'node:assert/strict';
import {extractMessageLinks,buildLinkContext} from '../../src/pipeline/link-context.js';
test('only current links are bounded and source text never becomes fetched product facts',async()=>{
 const text='【闲鱼】https://m.tb.cn/h.test?tk=public 「快来捡漏【vivo X Fold3，16+512G】」 https://m.tb.cn/h.test?tk=public https://example.com/a。 https://example.com/b';
 assert.equal(extractMessageLinks(text).length,2);assert.equal(extractMessageLinks(text)[1],'https://example.com/a');
 const seen=[];const out=await buildLinkContext({message:{text},readPage:async url=>{seen.push(url);return {url,title:'闲鱼宝贝详情',text:'',status:'login-required',source:'http',reason:'登录后才能查看'};}});
 assert.equal(seen.length,2);assert.match(out,/sender-text/);assert.match(out,/login-required/);assert.match(out,/不能.*价格|不得.*价格/);assert.doesNotMatch(out,/已读取商品详情/);
 const ctrl=new AbortController();ctrl.abort();assert.equal(await buildLinkContext({message:{text},readPage:()=>{throw Error('must not run');},signal:ctrl.signal}),'');
});

test('a slow second link never erases a completed first result',async()=>{
 const keep=setTimeout(()=>{},100);
 const out=await buildLinkContext({message:{text:'https://example.com/ok https://example.com/slow'},timeoutMs:5,readPage:async url=>url.endsWith('/ok')?{url,status:'readable',text:'真实已经读到的正文',title:'完成',source:'http'}:new Promise(()=>{})});
 clearTimeout(keep);assert.match(out,/真实已经读到的正文/);assert.match(out,/WEB_TIMEOUT/);
});
