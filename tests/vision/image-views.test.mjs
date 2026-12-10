import test from 'node:test';import assert from 'node:assert/strict';import {execFileSync} from 'node:child_process';
import {prepareImageViews} from '../../src/dsh/image-views.js';
test('detail views preserve original, bounded count, source identity and real crop bytes',async()=>{
 const data=execFileSync('python3',['-c','from PIL import Image;import sys;im=Image.new("RGB",(1800,1600),"blue");im.save(sys.stdout.buffer,"PNG")']);
 const original={data,mime:'image/png'};const views=await prepareImageViews([original],{detail:true,maxImages:4});
 assert.equal(views[0].data,data);assert.equal(views.length,4);assert.match(views[1].name,/source-1/);assert.equal(views[1].mime,'image/jpeg');assert.equal(views[1].data[0],255);assert.ok(views.every(i=>i.data.length<=8*1024*1024));
 const basic=await prepareImageViews([original],{detail:false});assert.equal(basic.length,1);
 const fallback=await prepareImageViews([{data:Buffer.from('bad'),mime:'image/png'}],{detail:true});assert.equal(fallback.length,1);
});
