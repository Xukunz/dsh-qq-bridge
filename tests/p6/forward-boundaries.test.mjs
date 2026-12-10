import test from 'node:test';
import assert from 'node:assert/strict';
import {createForwardRecords,extractForwardParts} from '../../src/onebot/forward-record.js';
const node=(text)=>({type:'node',data:{name:'甲',content:[{type:'text',data:{text}}]}});
test('cross-group platform replies are excluded and oversized records announce truncation',async()=>{
 const store=createForwardRecords({api:{call:async()=>({message_type:'group',group_id:'22222',message_id:'7',user_id:'33333',message:[]})},allowed:()=>true,masked:()=>false,recalled:()=>false});
 assert.deepEqual(await store.read('group:11111',{messageId:'7'},()=>{}),{unavailable:true});
 const parts=extractForwardParts([{type:'forward',data:{content:Array.from({length:80},()=>node('文本'))}}]);
 assert.equal(parts.items.length,64);assert.equal(parts.truncated,true);
});
test('revoked source stops a pending forward expansion',async()=>{
 let revoked=false;
 const store=createForwardRecords({api:{call:async()=>{revoked=true;return {messages:[node('原文')]};}},allowed:()=>true,masked:()=>false,recalled:()=>revoked});
 const event={kind:'group',key:'group:11111',userId:'33333',messageId:'7',forwardParts:extractForwardParts([{type:'forward',data:{id:'sample'}}])};
 store.observe(event);const source=store.select(event);
 const check=()=>{if(!store.available(event.key,source))throw Error('recall');};
 await assert.rejects(store.read(event.key,source,check),/recall/);
});
