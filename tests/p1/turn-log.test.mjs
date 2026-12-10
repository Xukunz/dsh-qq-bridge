// P1-TURNLOG-01：每轮思考记录——有界、落盘、字段截断、重启可读。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, runAll } from '../harness.mjs';
import { createTurnLog } from '../../src/pipeline/turn-log.js';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'turnlog-')), 'turns.json');
const log = { warn() {}, info() {} };

test('TURNLOG-01 记录字段齐全 + 列表新→旧', () => {
  const tl = createTurnLog({ file: tmpFile(), log, maxEntries: 5 });
  tl.record({ key: 'group:1', prompt: '你好', thinking: '先想一下', tools: [{ name: 'qq_send_message', args: '{}' }], usage: { total: 100 }, cost: 0.001, costTier: '空闲时段', model: 'flash', reply: '在的', durationMs: 1200, action: 'replied' });
  tl.record({ key: 'group:1', prompt: '第二条', thinking: '', tools: [], usage: { total: 50 }, cost: 0.0005, reply: '嗯' });
  const list = tl.list(10);
  eq(list.length, 2);
  eq(list[0].prompt, '第二条', '最新的在前');
  eq(list[1].thinking, '先想一下');
  eq(list[1].tools[0].name, 'qq_send_message');
  eq(tl.stats().totalTokens, 150);
  ok(tl.stats().totalCost > 0);
});

test('TURNLOG-02 有界：超过 maxEntries 丢最旧', () => {
  const tl = createTurnLog({ file: tmpFile(), log, maxEntries: 3 });
  for (let i = 0; i < 5; i += 1) tl.record({ key: 'k', prompt: `p${i}` });
  const list = tl.list(10);
  eq(list.length, 3);
  eq(list.map((e) => e.prompt), ['p4', 'p3', 'p2']);
});

test('TURNLOG-03 落盘 0600 + 重启可读 + 超长字段截断', () => {
  const file = tmpFile();
  const tl = createTurnLog({ file, log, maxEntries: 10 });
  tl.record({ key: 'k', prompt: 'x'.repeat(2000), thinking: 'y'.repeat(20000), reply: 'z'.repeat(5000) });
  eq(fs.statSync(file).mode & 0o777, 0o600);
  const tl2 = createTurnLog({ file, log });
  const e = tl2.list(1)[0];
  eq(e.prompt.length, 600);
  eq(e.thinking.length, 6000);
  eq(e.reply.length, 1200);
});

test('TURNLOG-04 request secrets are removed before truncation, persistence and reload', () => {
  const file = tmpFile();
  const tl = createTurnLog({ file, log });
  const secret = '1.opaque-test-request-token';
  tl.record({ key: 'group:20001', prompt: `key=group:20001 token=${secret}`, thinking: `seen ${secret}`, tools: [{name:'web_search',args:JSON.stringify({token:secret,command:'ww今汐面板'})}], reply: `reply ${secret}`, secrets: [secret] });
  const row = tl.list(1)[0];
  ok(!JSON.stringify(row).includes(secret), 'console list must not reveal request token');
  ok(!fs.readFileSync(file, 'utf8').includes(secret), 'persisted trace must not reveal request token');
  eq(row.prompt, 'key=group:20001 token=[REDACTED]');
  ok(row.tools[0].args.includes('ww今汐面板'), 'debuggable tool parameters stay available');
  ok(!JSON.stringify(createTurnLog({file,log}).list()).includes(secret));
});

await runAll();
