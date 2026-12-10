// P1 复核整改回归用例（对应 docs/quality/phase-1-review.md 的 P1-1…P1-19）。
// 每个用例对应一个曾经的缺陷，失败即回归。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, rejects, waitFor, sleep, runAll } from '../harness.mjs';
import { createOneBotApi } from '../../src/onebot/api.js';
import { createOneBotClient } from '../../src/onebot/client.js';
import { createLogger } from '../../src/log.js';
import { loadConfig, validateStructure, warningsOf, DEFAULTS, ENV_SECRET_MAP } from '../../src/config.js';
import { createDedupe } from '../../src/pipeline/dedupe.js';
import { createQueue } from '../../src/pipeline/queue.js';
import { createWatermark } from '../../src/pipeline/watermark.js';
import { intake } from '../../src/pipeline/intake.js';
import { admit } from '../../src/pipeline/admit.js';
import { normalizeEvent } from '../../src/onebot/events.js';
import { ERRORS, ERROR_CODES, isRetriable, isRetriableForRead, isRetriableForSend } from '../../src/errors.js';
import { createWsServer } from '../../src/onebot/ws-server.js';
import { startMockOneBot, connectMockWs, connectRawWs } from '../mock/onebot-mock.js';
import { startMockDsh } from '../mock/dsh-mock.js';
import { createDshStream } from '../../src/dsh/stream.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const tmpDir = (p = 'x') => fs.mkdtempSync(path.join(os.tmpdir(), `dsh-${p}-`));

test('P1-1 超时覆盖响应体：头到齐但不写 body 也必须超时返回', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.flushHeaders();
    // 故意不写 body
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const api = createOneBotApi({ httpUrl: `http://127.0.0.1:${server.address().port}`, accessToken: 't', timeoutMs: 250 });
  const started = Date.now();
  const err = await rejects(() => api.sendGroupMsg('20001', []), 'ONEBOT_NOT_CONNECTED');
  const elapsed = Date.now() - started;
  ok(elapsed < 1500, `应在超时窗口内返回（实际 ${elapsed}ms）`);
  eq(err.detail.timeout, true);
  await new Promise((r) => server.close(r));
});

test('P1-2 64 位声明长度在头解析阶段就被拒（不缓冲、不 OOM）', async () => {
  const received = [];
  const closed = [];
  const ctx = createWsServer({
    host: '127.0.0.1', port: 0, token: 'tok', heartbeatMs: 0, maxMessageBytes: 4096,
    onText: (t) => received.push(t), onClose: (c, code) => closed.push(code),
    log: { warn() {}, info() {} },
  });
  const addr = await ctx.listen();
  const raw = connectRawWs({ port: addr.port, token: 'tok' });
  await raw.handshake();
  // 手写 14 字节头：FIN=0 + BIN + 声明 2^40 字节
  const header = Buffer.alloc(14);
  header[0] = 0x02;
  header[1] = 0x80 | 127;
  header.writeBigUInt64BE(1n << 40n, 2);
  header.writeUInt32BE(0, 10);
  raw.socket.write(header);
  await waitFor(() => closed.length === 1, { timeoutMs: 2000, message: '未因声明长度超限关闭' });
  eq(received.length, 0);
  const before = process.memoryUsage().rss;
  await sleep(50);
  ok(process.memoryUsage().rss - before < 50 * 1024 * 1024, '不应显著增长内存');
  raw.close();
  await ctx.server.close();
});

test('P1-3 异步监听器抛错被收敛（不产生 unhandledRejection）', async () => {
  const mock = await startMockOneBot();
  const seen = [];
  const onUnhandled = (err) => seen.push(String(err));
  process.on('unhandledRejection', onUnhandled);
  const config = {
    dsh: {}, onebot: { mode: 'http-push', listenHost: '127.0.0.1', listenPort: 0, httpUrl: mock.baseUrl, accessToken: mock.token, inboundToken: 'inbound-token-abcdef0123456789', selfId: '10001', actionTimeoutMs: 1000 },
    allow: { groups: ['20001'], private: [], denyGroups: [], denyPrivate: [], allowAllWhenEmpty: false, lurkGroups: [] },
    backend: { enabled: false }, send: { dedupeWindowMs: 1 },
  };
  const client = createOneBotClient({ config, log: { debug() {}, info() {}, warn() {}, error() {} }, onEvent: async () => { throw new Error('async-listener-boom'); } });
  await client.start();
  await fetch(`http://127.0.0.1:${client.port}/onebot/report`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer inbound-token-abcdef0123456789' },
    body: JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 10001, group_id: 20001, user_id: 2, message_id: 1, raw_message: 'x' }),
  });
  await sleep(100);
  process.off('unhandledRejection', onUnhandled);
  eq(seen, [], '异步监听器异常不得逃逸');
  await client.stop();
  await mock.close();
});

test('P1-4 hard disconnect：onClose 触发且 connections 归零，之后可重连', async () => {
  const closed = [];
  const received = [];
  const ctx = createWsServer({
    host: '127.0.0.1', port: 0, token: 'tok', heartbeatMs: 0,
    onText: (t) => received.push(t), onClose: (c, code) => closed.push(code),
    log: { warn() {}, info() {} },
  });
  const addr = await ctx.listen();
  const raw = connectRawWs({ port: addr.port, token: 'tok' });
  await raw.handshake();
  eq(ctx.connections.size, 1);
  raw.socket.destroy(); // 硬断（不发 close 帧）
  await waitFor(() => closed.length === 1, { timeoutMs: 2000, message: '硬断未触发 onClose' });
  await waitFor(() => ctx.connections.size === 0, { timeoutMs: 1000, message: '连接对象泄漏' });
  // 重连仍可用
  const second = connectMockWs({ port: addr.port, token: 'tok' });
  await second.open();
  second.send({ post_type: 'meta_event' });
  await waitFor(() => received.length === 1, { message: '重连后事件不可达' });
  second.close();
  await ctx.server.close();
});

test('P1-5/P1-13/P1-15 配置：非法类型/空白令牌/非数字 selfId 都报 CONFIG_INVALID，且不污染 DEFAULTS', () => {
  // 结构闸门直接可测
  ok(validateStructure({ backend: null }).some((e) => e.includes('backend 必须是对象')), 'backend=null 应被结构闸门拦下');
  ok(validateStructure({ backend: { pathMap: { '/x': 123 } } }).some((e) => e.includes('pathMap["/x"]')), 'pathMap 值类型应被拦下');
  ok(validateStructure({ allow: { groups: [1] } }).some((e) => e.includes('groups[0]')), '数组元素类型应被拦下');
  ok(validateStructure({ onebot: { listenPort: '3000' } }).some((e) => e.includes('listenPort')), '数字键类型应被拦下');

  const dir = tmpDir('cfg');
  const write = (obj, env = '') => {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(obj));
    if (env) fs.writeFileSync(path.join(dir, '.env'), env);
    return path.join(dir, 'config.json');
  };
  const base = { onebot: { accessToken: 'tok-1234567890', inboundToken: 'inb-1234567890', selfId: '10001' }, backend: { wsToken: 'wst-1234567890' } };

  // 空白令牌不算配置
  let threw = null;
  try {
    loadConfig({ configPath: write({ ...base, onebot: { ...base.onebot, accessToken: '   ' } }) });
  } catch (err) {
    threw = err;
  }
  ok(threw && threw.code === 'CONFIG_INVALID' && threw.detail.errors.some((e) => e.includes('onebot.accessToken')), '空白 token 应报 CONFIG_INVALID');

  // 非数字 selfId
  threw = null;
  try {
    loadConfig({ configPath: write({ ...base, onebot: { ...base.onebot, selfId: 'abc' } }) });
  } catch (err) {
    threw = err;
  }
  ok(threw && threw.detail.errors.some((e) => e.includes('selfId')), 'selfId=abc 应被拒');

  // .env 的空白值不得覆盖
  const cfgPath = write(base, 'QQ_BRIDGE_ONEBOT_TOKEN=   \n');
  const { config, meta } = loadConfig({ configPath: cfgPath });
  eq(config.onebot.accessToken, 'tok-1234567890', '空白 .env 不应覆盖');
  eq(meta.envApplied, [], '空白 .env 不应计入 envApplied');

  // DEFAULTS 不被别名污染（数组必须深拷贝）
  const before = JSON.stringify(DEFAULTS.backend.deny);
  config.backend.deny.push('__INJ__');
  config.allow.groups.push('__INJ__');
  eq(JSON.stringify(DEFAULTS.backend.deny), before, 'DEFAULTS.backend.deny 被别名污染');
  eq(DEFAULTS.allow.groups, [], 'DEFAULTS.allow.groups 被别名污染');

  // __proto__ 不被合并
  const { config: c2 } = loadConfig({ configPath: write({ ...base, __proto__: { polluted: true } }) });
  eq({}.polluted, undefined, '原型被污染');
  eq(c2.backend.deny.includes('__INJ__'), false);
});

test('P1-14 相对路径逃逸项目目录 → 给出显式告警（不静默）', () => {
  const dir = tmpDir('escape');
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    dsh: { sessionCwd: '../../../../tmp/evil' },
    onebot: { accessToken: 'tok-1234567890', inboundToken: 'inb-1234567890', selfId: '10001' },
    backend: { wsToken: 'wst-1234567890' },
  }));
  const { config, meta } = loadConfig({ configPath: cfgPath });
  const warnings = warningsOf(config, meta);
  ok(warnings.some((w) => w.includes('dsh.sessionCwd') && w.includes('项目目录之外')), `应给出逃逸告警，实际：${JSON.stringify(warnings)}`);
  // 刻意允许的键（人设主本在仓库根）不告警
  ok(!warnings.some((w) => w.includes('personaFallbackFile')), 'personaFallbackFile 属刻意逃逸，不应告警');
});

test('P1-6 预置 0644 的审计文件被纠正为 0600', async () => {
  const dir = tmpDir('perm');
  const auditPath = path.join(dir, 'audit.jsonl');
  fs.writeFileSync(auditPath, '', { mode: 0o644 });
  const log = createLogger({ auditPath, level: 'error' });
  log.audit('t', { a: 1 });
  eq(fs.statSync(auditPath).mode & 0o777, 0o600);
  await log.close();
});

test('P1-7 未知 message_type 一律忽略（不再当私聊）', () => {
  for (const type of ['discuss', 'guild', undefined]) {
    const ev = normalizeEvent({ post_type: 'message', message_type: type, self_id: 10001, user_id: 30001, group_id: 20001, message_id: 1, raw_message: 'x' }, { selfId: '10001' });
    eq(ev.kind, 'ignore', `message_type=${type} 应被忽略`);
  }
});

test('P1-8 队列全局溢出丢的是真正的全局最旧项', () => {
  const audits = [];
  const q = createQueue({ perKeyMax: 10, totalMax: 3, log: { audit: (e, f) => audits.push({ e, f }) } });
  q.push('A', 'a-old');
  q.push('B', 'b-new-1');
  eq(q.shift('A'), 'a-old');
  q.push('A', 'a-newest');
  q.push('B', 'b-new-2');
  const res = q.push('B', 'b-new-3'); // 触发全局溢出
  eq(res.dropped.map((d) => d.value), ['b-new-1'], '应丢最旧的 b-new-1');
  eq(q.size('A'), 1);
  eq(q.size(), 3);
  // shift 后空键被清理
  q.shift('A');
  eq(q.stats().conversations, 1);
  ok(audits.every((a) => a.e === 'queue.overflow'));
});

test('P1-10 去重：满员也不淘汰窗口内条目（保证不重复投递）', () => {
  let t = 0;
  const audits = [];
  const d = createDedupe({ windowMs: 100000, maxEntries: 3, hardMaxEntries: 100, now: () => t, log: { audit: (e) => audits.push(e), warn: () => {} } });
  for (const id of ['m1', 'm2', 'm3', 'm4']) d.firstTime(id);
  eq(d.firstTime('m1'), false, '窗口内重复不得重新投递');
  eq(d.size(), 4, '软阈值不应删除窗口内条目');
  // 硬阈值：显式降级 + 审计
  const hard = createDedupe({ windowMs: 100000, maxEntries: 3, hardMaxEntries: 4, now: () => t, log: { audit: (e) => audits.push(e), warn: () => {} } });
  for (const id of ['a', 'b', 'c', 'd', 'e']) hard.firstTime(id);
  ok(audits.includes('dedupe.hard-evict'), '超过硬阈值必须审计');
  eq(hard.stats().hardEvictions, 1);
  // 过窗后自然释放
  const soft = createDedupe({ windowMs: 10, maxEntries: 100, now: () => t });
  soft.firstTime('x');
  t += 20;
  eq(soft.size(), 1); // 计数在 prune 时更新
  eq(soft.firstTime('x'), true, '过窗后应放行');
});

test('P1-11 控制帧与分片校验（RFC6455 硬要求）', async () => {
  const closed = [];
  const received = [];
  const ctx = createWsServer({
    host: '127.0.0.1', port: 0, token: 'tok', heartbeatMs: 0,
    onText: (t) => received.push(t), onClose: (c, code) => closed.push(code), log: { warn() {}, info() {} },
  });
  const addr = await ctx.listen();

  // PING 载荷 >125 → 1002
  let raw = connectRawWs({ port: addr.port, token: 'tok' });
  await raw.handshake();
  raw.socket.write(Buffer.concat([Buffer.from([0x89, 0x80 | 126, 0x00, 0x7e]), Buffer.from([0, 0, 0, 0])]));
  await waitFor(() => closed.length === 1, { message: '超长控制帧未被拒' });
  raw.close();

  // PING(FIN=0) → 1002
  closed.length = 0;
  raw = connectRawWs({ port: addr.port, token: 'tok' });
  await raw.handshake();
  raw.rawFrame('ab', { opcode: 0x9, fin: false });
  await waitFor(() => closed.length === 1, { message: '分片控制帧未被拒' });
  raw.close();

  // 分片进行中再来 TEXT → 1002
  closed.length = 0;
  raw = connectRawWs({ port: addr.port, token: 'tok' });
  await raw.handshake();
  raw.rawFrame('aa', { opcode: 0x1, fin: false });
  raw.rawFrame('bb', { opcode: 0x1, fin: true });
  await waitFor(() => closed.length === 1, { message: '分片期间的新数据帧未被拒' });
  eq(received, []);
  raw.close();
  await ctx.server.close();
});

test('P1-12 close 回显对端状态码', async () => {
  const closed = [];
  const ctx = createWsServer({
    host: '127.0.0.1', port: 0, token: 'tok', heartbeatMs: 0,
    onText: () => {}, onClose: (c, code) => closed.push(code), log: { warn() {}, info() {} },
  });
  const addr = await ctx.listen();
  const raw = connectRawWs({ port: addr.port, token: 'tok' });
  await raw.handshake();
  raw.rawFrame(Buffer.from([0x0f, 0xa1]), { opcode: 0x8 }); // 4001
  await waitFor(() => closed.length === 1, { message: '未收到 close' });
  eq(closed[0], 4001, 'onClose 应拿到对端码');
  await waitFor(() => raw.state.received.length >= 2, { message: '未回 close 帧' });
  eq(raw.state.received.readUInt16BE(2), 4001, '应答 close 应回显对端码（跳过 2 字节帧头）');
  raw.close();
  await ctx.server.close();
});

test('P1-19b @别人 / 斜杠指令：不投递（不抢其它 bot 的活）', () => {
  const allow = { groups: ['20001'], private: [], denyGroups: [], denyPrivate: [], denyUsers: [], allowAllWhenEmpty: false, lurkGroups: [] };
  const dedupe = createDedupe({ windowMs: 5000 });
  const base = { kind: 'group', groupId: '20001', userId: '3', mentionedSelf: false };
  eq(intake({ ...base, messageId: 'a1', text: '@AXBot /战绩总览 北阳静', mentionedOthers: true },
    { allow, dedupe }).reason, 'at-others', '@ 别人时即使未点名也不投递');
  eq(intake({ ...base, messageId: 'a2', text: '/战绩总览 北阳静' }, { allow, dedupe }).reason,
    'other-plugin-command', '斜杠指令留给 AstrBot 其它插件');
  // @ 自己 + @ 别人 → 仍然处理（不是在抢别人）
  eq(intake({ ...base, messageId: 'a3', text: '帮我看看这个', mentionedSelf: true, mentionedOthers: true },
    { allow, dedupe }).accept, true);
});

test('P1-17 水位：形状非法降级只读；mark 拒绝强转值', () => {
  const dir = tmpDir('wm');
  const file = path.join(dir, 'watermark.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, seqs: [5, 6] }));
  const before = fs.readFileSync(file, 'utf8');
  const errors = [];
  const w = createWatermark({ filePath: file, log: { error: (e) => errors.push(e) } });
  eq(w.isWritable(), false, '形状非法必须降级只读');
  w.next('k');
  eq(fs.readFileSync(file, 'utf8'), before, '损坏文件不得被覆盖');
  ok(errors.includes('watermark.load-failed'));
  const ok2 = createWatermark({});
  eq(ok2.mark('k', true), false);
  eq(ok2.mark('k', '0x10'), false);
  eq(ok2.mark('k', 3), true);
});

test('P1-19 入站顺序：去重先于准入（被拒消息也占用去重窗）', () => {
  const allow = { groups: ['20001'], private: [], denyGroups: [], denyPrivate: [], allowAllWhenEmpty: false, lurkGroups: [] };
  const dedupe = createDedupe({ windowMs: 5000 });
  const group = (id, messageId) => ({ kind: 'group', groupId: id, userId: '3', messageId, mentionedSelf: true });
  eq(intake(group('20001', 'm1'), { allow, dedupe }), { accept: true, reason: 'accepted', seqEligible: true });
  eq(intake(group('20001', 'm1'), { allow, dedupe }).reason, 'duplicate');
  eq(intake(group('99999', 'm2'), { allow, dedupe }).reason, 'not-whitelisted');
  eq(intake(group('99999', 'm2'), { allow, dedupe }).reason, 'duplicate', '被拒消息同样占用去重窗（顺序契约）');
  const lurk = { kind: 'group', groupId: '20001', userId: '3', messageId: 'm3', mentionedSelf: false };
  eq(intake(lurk, { allow, dedupe }), { accept: false, reason: 'lurk-not-mentioned', seqEligible: true });
  // 未点名但就是只读命令（如「帮助」「ww今汐面板」）→ 按 allow.commandsWithoutMention 放行
  const isCommand = (t) => /^(ww|帮助)/.test(t);
  const cmd = { ...lurk, messageId: 'm4', text: '帮助' };
  eq(intake(cmd, { allow: { ...allow, commandsWithoutMention: true }, dedupe, isCommand }),
    { accept: true, reason: 'command-without-mention', seqEligible: true });
  eq(intake({ ...lurk, messageId: 'm5', text: '今天天气不错' }, { allow: { ...allow, commandsWithoutMention: true }, dedupe, isCommand }).reason,
    'lurk-not-mentioned', '闲聊不因放行规则而投递');
  eq(intake({ ...lurk, messageId: 'm6', text: '帮助' }, { allow: { ...allow, commandsWithoutMention: false }, dedupe, isCommand }).reason,
    'lurk-not-mentioned', '显式关闭该规则后命令也不放行');
  // 与 admit 的语义一致
  eq(admit(group('20001', 'x'), allow).accept, true);
});

test('STREAM 前置：mock DSH 的 remote.mux 可被客户端连上（P2 阻塞项）', async () => {
  const mock = await startMockDsh();
  const stream = createDshStream({
    baseUrl: mock.baseUrl,
    auth: { async authenticate() { return 'dsh-auth-mock=v1.a.b'; }, onUnauthorized() { return 'minted'; } },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    reconnect: { enabled: true, initialDelayMs: 20, maxDelayMs: 50 },
  });
  const events = [];
  stream.on('event', (e) => events.push(e));
  await stream.connect();
  stream.follow('s1');
  await waitFor(() => events.some((e) => e.value?.type === 'snapshot'), { timeoutMs: 3000, message: '未收到 snapshot' });
  stream.close();
  await mock.close();
});

await runAll();
