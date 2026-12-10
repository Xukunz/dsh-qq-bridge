// P1-RECENT-01：最近消息环缓冲——有界、落盘、重启可读、不存敏感字段。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, runAll } from '../harness.mjs';
import { createRecentStore } from '../../src/pipeline/recent.js';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'recent-'));
const log = { info() {}, warn() {}, debug() {}, error() {} };

test('RECENT-01 每会话有界：超过 maxPerKey 丢最旧', () => {
  const file = path.join(tmpDir(), 'recent.json');
  const store = createRecentStore({ file, maxPerKey: 3, maxTotal: 100, debounceMs: 10, log });
  for (let i = 0; i < 5; i += 1) store.push({ key: 'group:1', dir: 'in', text: `m${i}` });
  const list = store.list('group:1', 10);
  eq(list.length, 3);
  eq(list.map((m) => m.text), ['m2', 'm3', 'm4']);
  eq(store.count(), 3);
  store.close();
});

test('RECENT-02 全局有界：total 超限时丢最旧会话的最旧消息', () => {
  const file = path.join(tmpDir(), 'recent.json');
  const store = createRecentStore({ file, maxPerKey: 10, maxTotal: 4, debounceMs: 10, log });
  store.push({ key: 'group:1', dir: 'in', text: 'a1' });
  store.push({ key: 'group:1', dir: 'in', text: 'a2' });
  store.push({ key: 'group:2', dir: 'in', text: 'b1' });
  store.push({ key: 'group:2', dir: 'in', text: 'b2' });
  store.push({ key: 'group:2', dir: 'in', text: 'b3' });
  eq(store.count(), 4);
  eq(store.list('group:1', 10).map((m) => m.text), ['a2'], '最旧会话的最旧一条先丢');
  store.close();
});

test('RECENT-03 落盘 + 重启后能读回（0600），且只存白名单字段', () => {
  const file = path.join(tmpDir(), 'recent.json');
  const s1 = createRecentStore({ file, maxPerKey: 10, maxTotal: 100, debounceMs: 5, log });
  s1.push({ key: 'group:1', dir: 'in', text: '你好', userId: 'u1', nickname: '甲', secretToken: 'SHOULD_NOT_PERSIST' });
  s1.push({ key: 'group:1', dir: 'out', text: '在的' });
  s1.flush();
  eq(fs.statSync(file).mode & 0o777, 0o600, '文件必须是 0600');
  const raw = fs.readFileSync(file, 'utf8');
  ok(!raw.includes('SHOULD_NOT_PERSIST'), '未声明字段不得落盘');
  const s2 = createRecentStore({ file, maxPerKey: 10, maxTotal: 100, log });
  const list = s2.list('group:1', 10);
  eq(list.length, 2);
  eq(list[1].dir, 'out');
  eq(list[0].nickname, '甲');
  s2.close();
});

test('RECENT-04 空文本/空 key 被忽略；snapshot 按会话聚合', () => {
  const file = path.join(tmpDir(), 'recent.json');
  const store = createRecentStore({ file, debounceMs: 5, log });
  eq(store.push({ key: '', text: 'x' }), false);
  eq(store.push({ key: 'group:1', text: '   ' }), false);
  store.push({ key: 'group:1', dir: 'in', text: 'a' });
  store.push({ key: 'group:2', dir: 'in', text: 'b' });
  const snap = store.snapshot(5);
  eq(snap.length, 2);
  ok(snap.every((s) => s.messages.length === 1));
  store.close();
});

await runAll();
