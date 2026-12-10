// P1-SILENCE-01：静默协议——<SILENCE> 是控制标记，不能发进群里。
import { test, eq, ok, runAll } from '../harness.mjs';
import { isSilenceOnly, applySilence } from '../../src/render/silence.js';

test('SILENCE-01 纯标记（含大小写/全角/代码块/引号）判定为静默', () => {
  for (const t of ['<SILENCE>', ' <silence> ', '`<SILENCE>`', '【SILENCE】', '[SILENCE]', '<SILENCE>。', '"<SILENCE>"']) {
    eq(isSilenceOnly(t), true, t);
    eq(applySilence(t).silent, true, t);
  }
});

test('SILENCE-02 标记混在正文里：剥掉标记后正常发送', () => {
  const r = applySilence('好的呀 <SILENCE> 那我不说了');
  eq(r.silent, false);
  eq(r.text, '好的呀 那我不说了');
});

test('SILENCE-03 普通文本不受影响（含类似但非标记的文字）', () => {
  eq(applySilence('今天天气不错').silent, false);
  eq(applySilence('今天天气不错').text, '今天天气不错');
  eq(applySilence('SILENCE 是一种协议').silent, false);
  eq(applySilence('').silent, false, '空串交给上层按 empty 处理');
});

await runAll();
