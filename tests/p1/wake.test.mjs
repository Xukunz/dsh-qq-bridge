// P1-WAKE-01：名字唤醒——只剥开头名字，且名字后必须有连接词/动词，避免误伤日常话。
import { test, eq, ok, runAll } from '../harness.mjs';
import { stripWake, normalizeBotNames } from '../../src/pipeline/wake.js';

test('WAKE-01 名字+命令：剥名字并标记 addressed', () => {
  for (const [raw, expectText] of [
    ['大肥鱼查爱弥斯面板', '查爱弥斯面板'],
    ['大肥鱼 查一下今汐面板', '查一下今汐面板'],
    ['肥鱼在吗', '在吗'],
    ['大肥鱼：ww帮助', 'ww帮助'],
  ]) {
    const r = stripWake(raw, { botNames: ['大肥鱼', '肥鱼'] });
    eq(r.addressed, true, raw);
    eq(r.text, expectText, raw);
  }
});

test('WAKE-02 不带连接词的名字不算唤醒（大肥鱼真好吃）', () => {
  const r = stripWake('大肥鱼真好吃呀', { botNames: ['大肥鱼'] });
  eq(r.addressed, false);
  eq(r.text, '大肥鱼真好吃呀');
});

test('WAKE-03 没有名字 / 空文本原样返回', () => {
  eq(stripWake('ww帮助', { botNames: ['大肥鱼'] }), { text: 'ww帮助', addressed: false, matched: null });
  eq(stripWake('', { botNames: ['大肥鱼'] }).addressed, false);
});

test('WAKE-04 连续多个名字前缀也能剥（大肥鱼大肥鱼查面板）', () => {
  const r = stripWake('大肥鱼大肥鱼查面板', { botNames: ['大肥鱼'] });
  eq(r.addressed, true);
  eq(r.text, '查面板');
});

test('WAKE-05 normalizeBotNames：去重/去空/限长/类型校验', () => {
  eq(normalizeBotNames([' 大肥鱼 ', '大肥鱼', '', '肥鱼']), ['大肥鱼', '肥鱼']);
  let err = null;
  try { normalizeBotNames('大肥鱼'); } catch (e) { err = e; }
  ok(err && err.code === 'CONFIG_INVALID');
});

await runAll();
