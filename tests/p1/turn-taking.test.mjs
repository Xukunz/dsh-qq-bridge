import test from 'node:test';
import assert from 'node:assert/strict';
import { isInterjection, looksUnfinished } from '../../src/pipeline/turn-taking.js';
import { stripReasoningPreamble } from '../../src/pipeline/reply-guard.js';

// 线上 2026-11-26：5🐔 先发「byd」，机器人立刻回「骂谁呢」，他 40 秒后才接着说完。
test('lone interjections are recognised; real sentences are not', () => {
  for (const t of ['byd', 'BYD', 'bydd', 'wc', 'woc！', '卧槽', '草草', '绷', '难绷', '离谱', '666', 'hyw', '好家伙…', 'hyw啊', 'byd呀', '离谱了吧']) assert.equal(isInterjection(t), true, t);
  for (const t of ['byd这船好丑', '什么神秘f', '卧槽这也行', '6', '这迷彩还挺顺眼', '']) assert.equal(isInterjection(t), false, t);
});

test('unfinished tails are recognised; complete sentences are not', () => {
  for (const t of ['我觉得这船，', '然后', '他说要是', '主要是因为', '等下我说', '这个…', '结论就是：', '我感觉']) assert.equal(looksUnfinished(t), true, t);
  for (const t of ['这迷彩还挺顺眼', '下次还是直接点拿铁了', '什么神秘f？', 'ap攒条打he', '好的']) assert.equal(looksUnfinished(t), false, t);
});

// 线上 2026-11-25：「ʼ�37 for 麻辣烫 counted as hot pot base. Reply short.」+ 空行 + 真回复被一起发出。
test('leading reasoning paragraphs and garbled characters are stripped, the real reply kept', () => {
  assert.deepEqual(stripReasoningPreamble('ʼ�37 for 麻辣烫 counted as hot pot base. Reply short.\n\n37？锅底是金子做的吧\n你夹了多少肉'), {text: '37？锅底是金子做的吧\n你夹了多少肉', stripped: true});
  assert.equal(stripReasoningPreamble('州 You are the group chat persona. Reply to "10.5暴击19爆伤" — an obvious low roll.\n\n这词条也太歪了').text, '这词条也太歪了');
  assert.equal(stripReasoningPreamble('ⓘ5🐔 said "wc". Could reply or silence.\n\nAvoid emoji. I\'ll go with a short line.').text, '', 'all reasoning: nothing left, caller regenerates');
  for (const t of ['？wc啥\n说了别惹鱼', "You're absolutely right——咳，你说得对", 'GG, well played\n\n下把再来', '英战又出新船了\n这迷彩还挺顺眼']) {
    assert.deepEqual(stripReasoningPreamble(t), {text: t, stripped: false}, t);
  }
});
