// P1-WM-01：水位自增、持久化、只前进、读坏降级为只读。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, runAll } from '../harness.mjs';
import { createWatermark } from '../../src/pipeline/watermark.js';

const tmpFile = (name = 'watermark.json') => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wm-')), name);

test('WM-01 按会话自增且互不影响', () => {
  const w = createWatermark({});
  eq(w.next('group:1'), 1);
  eq(w.next('group:1'), 2);
  eq(w.next('group:2'), 1);
  eq(w.get('group:1'), 2);
  eq(w.get('group:3'), 0);
});

test('WM-01 持久化后可重新加载', () => {
  const filePath = tmpFile();
  const w1 = createWatermark({ filePath });
  w1.next('group:1');
  w1.next('group:1');
  w1.next('private:9');
  eq(fs.statSync(filePath).mode & 0o777, 0o600, '水位文件必须是 0600');
  const w2 = createWatermark({ filePath });
  eq(w2.get('group:1'), 2);
  eq(w2.get('private:9'), 1);
  eq(w2.next('group:1'), 3, '应在已有水位上继续');
});

test('WM-01 mark 只前进不回退，非法值被拒', () => {
  const w = createWatermark({});
  eq(w.mark('group:1', 5), true);
  eq(w.mark('group:1', 3), false, '不允许回退');
  eq(w.get('group:1'), 5);
  eq(w.mark('group:1', -1), false);
  eq(w.mark('group:1', 'abc'), false);
});

test('WM-01 文件损坏 → 降级只读，不覆盖原文件（防截断丢历史）', () => {
  const filePath = tmpFile();
  fs.writeFileSync(filePath, '{ this is not json');
  const before = fs.readFileSync(filePath, 'utf8');
  const errors = [];
  const w = createWatermark({ filePath, log: { error: (e, f) => errors.push({ e, f }) } });
  eq(w.isWritable(), false);
  eq(w.next('group:1'), 1, '内存里仍可继续计数');
  eq(fs.readFileSync(filePath, 'utf8'), before, '损坏文件不得被覆盖');
  ok(errors.some((x) => x.e === 'watermark.load-failed'), '应记录降级原因');
});

test('WM-01 无文件路径时不落盘也不报错', () => {
  const w = createWatermark({});
  w.next('k');
  eq(w.isWritable(), true);
  eq(w.snapshot(), { k: 1 });
});

await runAll();
