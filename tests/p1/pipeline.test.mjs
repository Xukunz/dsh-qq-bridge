// P1-DED-01 / P1-QUE-01：去重窗口与内存队列（含溢出与串行语义）。
import { test, eq, ok, runAll } from '../harness.mjs';
import { createDedupe } from '../../src/pipeline/dedupe.js';
import { createQueue } from '../../src/pipeline/queue.js';
import { sleep } from '../harness.mjs';

test('DED-01 窗口内重复只算一次', () => {
  let t = 1000;
  const d = createDedupe({ windowMs: 5000, now: () => t });
  eq(d.firstTime('m1'), true);
  eq(d.firstTime('m1'), false);
  t += 4999;
  eq(d.firstTime('m1'), false);
  t += 2;
  eq(d.firstTime('m1'), true, '超窗后应重新放行');
  eq(d.firstTime(null), true, '无 id 不参与去重');
});

test('DED-01 条目数有界（不无界增长）', () => {
  let t = 0;
  const d = createDedupe({ windowMs: 10, maxEntries: 5, now: () => t });
  for (let i = 0; i < 100; i += 1) {
    t += 100; // 每次都超窗
    d.firstTime(`m${i}`);
  }
  ok(d.size() <= 5, `size=${d.size()} 应 <= 5`);
});

test('QUE-01 每会话上界：超限丢最旧并记审计', () => {
  const audits = [];
  const q = createQueue({ perKeyMax: 3, totalMax: 100, log: { audit: (e, f) => audits.push({ e, f }) } });
  for (let i = 1; i <= 5; i += 1) q.push('group:1', { i });
  eq(q.size('group:1'), 3);
  eq(q.shift('group:1'), { i: 3 }, '应保留最新的 3 条（丢 1、2）');
  eq(audits.filter((a) => a.e === 'queue.overflow').length, 2, '每次丢弃都要审计');
});

test('QUE-01 全局上界：跨会话丢最旧', () => {
  const audits = [];
  const q = createQueue({ perKeyMax: 10, totalMax: 4, log: { audit: (e, f) => audits.push({ e, f }) } });
  q.push('group:1', { id: 1 });
  q.push('group:2', { id: 2 });
  q.push('group:3', { id: 3 });
  q.push('group:4', { id: 4 });
  q.push('group:5', { id: 5 });
  eq(q.stats().total, 4);
  eq(q.size('group:1'), 0, '最旧的应被全局溢出丢掉');
  eq(audits.filter((a) => a.f.scope === 'global').length, 1);
});

test('QUE-01 runSerial：同会话串行、不同会话并行', async () => {
  const q = createQueue({ perKeyMax: 10, totalMax: 10 });
  const order = [];
  const slow = async (tag, ms) => {
    order.push(`start:${tag}`);
    await sleep(ms);
    order.push(`end:${tag}`);
  };
  await Promise.all([
    q.runSerial('group:1', () => slow('a1', 40)),
    q.runSerial('group:1', () => slow('a2', 5)),
    q.runSerial('group:2', () => slow('b1', 5)),
  ]);
  eq(order[0], 'start:a1');
  eq(order[1], 'start:b1', '不同会话应并行（b1 先于 a1 结束）');
  const a2Start = order.indexOf('start:a2');
  ok(order.indexOf('end:a1') < a2Start, '同会话必须等前一个结束');
});

test('QUE-01 runSerial：前一个失败不阻塞后续', async () => {
  const q = createQueue({ perKeyMax: 10, totalMax: 10 });
  const seen = [];
  await q.runSerial('k', async () => {
    throw new Error('boom');
  }).catch(() => seen.push('caught'));
  const value = await q.runSerial('k', async () => 'ok');
  eq(value, 'ok');
  eq(seen, ['caught']);
});

await runAll();
