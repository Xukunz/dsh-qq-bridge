import { test, eq, ok, runAll } from '../harness.mjs';
import { sanitize } from '../../src/render/format.js';
const { splitToolText }=await import('../../src/render/tool-result.js').catch(()=>({}));
test('TOOLTEXT-01 long necessary data preserves all sanitized characters beyond three chat messages',()=>{
 const text=Array.from({length:120},(_,i)=>`第${i}行 攻击=${2000+i} 暴伤=${180+i}%`).join('\n');const pieces=splitToolText(text);ok(pieces.length>3);eq(pieces.join(''),sanitize(text));ok(pieces.every(p=>p.length<=450));
});
test('TOOLTEXT-02 hard cuts never split surrogate pairs, including very small frames',()=>{
 const text='甲'.repeat(449)+'🐟'+'乙'.repeat(450)+'🐟';const pieces=splitToolText(text);eq(pieces.join(''),text);ok(pieces.every(p=>p.length<=450&&!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(p)));eq(splitToolText('🐟🐟',{maxLength:2}),['🐟','🐟']);
});
test('TOOLTEXT-03 sanitization still prevents CQ injection and preserves required table values',()=>{
 const text='# 查询结果\n|属性|数值|\n|攻击|2345|\n[CQ:at,qq=all]';eq(splitToolText(text).join(''),sanitize(text));eq(splitToolText(''),[]);eq(splitToolText('<SILENCE>'),['<SILENCE>']);
});
await runAll();
