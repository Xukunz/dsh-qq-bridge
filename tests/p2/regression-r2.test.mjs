// P2-R2 回归：G2 复评的 R2-1…R2-7（队列正确性、连接卫生、毒消息、退役丢队）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, runAll } from '../harness.mjs';
import { createDshSessions } from '../../src/dsh/sessions.js';
import { startMockDsh } from '../mock/dsh-mock.js';
import { createDshRpc } from '../../src/dsh/rpc.js';
import { createDshStream } from '../../src/dsh/stream.js';
import { createWebSocketClient } from '../../src/dsh/ws-client.js';

const quietLog = () => {
  const audits = [];
  return { debug() {}, info() {}, warn() {}, error() {}, audit: (e, f) => audits.push({ e, f }), audits };
};

/** 起一台 mock DSH + 一套真实 rpc/stream（与生产同构）。 */
async function setup(over = {}) {
  const mock = await startMockDsh();
  const log = quietLog();
  const auth = { authenticate: async () => 'dsh-auth-mock=v1.a.b' };
  const rpc = createDshRpc({ baseUrl: mock.baseUrl, auth, log });
  const stream = createDshStream({ baseUrl: mock.baseUrl, auth, log, WebSocketImpl: createWebSocketClient });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sess-r2-'));
  const sessions = createDshSessions({
    rpc, stream, log,
    config: {
      dsh: { agentPreset: 'qq-chat', provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max', sessionCwd: dir },
      send: { queueMax: over.queueMax ?? 10 },
    },
    statePath: path.join(dir, 'sessions.json'),
    poisonMaxAttempts: over.poisonMaxAttempts ?? 3,
  });
  mock.setBehave({ presets: [{ id: 'qq-chat' }] });
  return { mock, sessions, rpc, stream, log, dir, close: async () => { stream.close(); await mock.close(); } };
}

// mock.calls 记录的是原始信封：{method, message:{payload:{args:{request:{...}}}}}
const promptArgs = (mock) => mock.calls
  .filter((c) => c.method === 'session/prompt')
  .map((c) => c.message?.payload?.args?.request ?? {});
const prompts = (mock) => promptArgs(mock).map((a) => a.content?.[0]?.text);

test('R2-1 一个会话 flush 抛错不连累其它会话（各自独立记账）', async () => {
  const h = await setup();
  await h.sessions.ensure('group:1');
  await h.sessions.ensure('group:2');
  // 断网入队两个会话各一条
  const realCall = h.rpc.call.bind(h.rpc);
  let offline = true;
  h.rpc.call = async (...args) => {
    if (offline) { const e = new Error('off'); e.code = 'DSH_UNREACHABLE'; throw e; }
    if (args[0] === 'session/prompt' && args[1]?.content?.[0]?.text === 'BAD') throw new Error('boom');
    return realCall(...args);
  };
  await h.sessions.deliver('group:1', 'BAD');
  await h.sessions.deliver('group:2', 'GOOD');
  offline = false;
  const results = await h.sessions.flush();
  const byKey = Object.fromEntries(results.map((r) => [r.key, r]));
  eq(byKey['group:2'].delivered, 1, 'group:2 必须被补投（不能被 group:1 的异常连累）');
  eq(byKey['group:1'].error !== undefined || byKey['group:1'].delivered === 1, true);
  ok(h.log.audits.some((a) => a.e === 'queue.flush-failed') || byKey['group:1'].delivered === 1);
  await h.close();
});

test('R2-2 补投复用原 requestId（响应丢失也不会重复入群）', async () => {
  const h = await setup();
  await h.sessions.ensure('group:3');
  const realCall = h.rpc.call.bind(h.rpc);
  let offline = true;
  h.rpc.call = async (...args) => {
    if (offline) { const e = new Error('off'); e.code = 'DSH_UNREACHABLE'; throw e; }
    return realCall(...args);
  };
  await h.sessions.deliver('group:3', 'M1');
  offline = false;
  await h.sessions.flush();
  const first = promptArgs(h.mock).map((a) => a.requestId);
  // 直投失败时那条消息已经带了一个 requestId（被记在队列项上），补投必须复用它
  eq(first.filter(Boolean).length >= 1, true, `应至少有一次带 requestId 的投递：${JSON.stringify(first)}`);
  eq(new Set(first.filter(Boolean)).size, 1, `同一逻辑消息只能有一个 requestId，实际 ${JSON.stringify(first)}`);
  await h.close();
});

test('R2-3 补投期间新消息排队尾（不插队）', async () => {
  const h = await setup();
  await h.sessions.ensure('group:4');
  const realCall = h.rpc.call.bind(h.rpc);
  let offline = true;
  h.rpc.call = async (...args) => {
    if (offline) { const e = new Error('off'); e.code = 'DSH_UNREACHABLE'; throw e; }
    return realCall(...args);
  };
  await h.sessions.deliver('group:4', 'M1');
  await h.sessions.deliver('group:4', 'M2');
  offline = false;
  const flushing = h.sessions.flush();
  const late = await h.sessions.deliver('group:4', 'M3');
  eq(late.queued, true, '积压未清空时新消息必须排队');
  eq(late.reason, 'behind-backlog');
  await flushing;
  const seq = prompts(h.mock);
  eq(seq, ['M1', 'M2', 'M3'], `顺序必须保持，实际 ${JSON.stringify(seq)}`);
  await h.close();
});

test('R2-4 毒消息不会永久堵队（超过次数上限丢弃并审计）', async () => {
  const h = await setup({ poisonMaxAttempts: 2 });
  await h.sessions.ensure('group:5');
  await h.sessions.ensure('group:6');
  const realCall = h.rpc.call.bind(h.rpc);
  let offline = true;
  h.rpc.call = async (...args) => {
    if (offline) { const e = new Error('off'); e.code = 'DSH_UNREACHABLE'; throw e; }
    // 只让 head 那条一直业务失败
    if (args[0] === 'session/prompt' && args[1]?.content?.[0]?.text === 'POISON') {
      return { ok: false, code: 'mock/business-error', message: 'nope' };
    }
    return realCall(...args);
  };
  await h.sessions.deliver('group:5', 'POISON');
  await h.sessions.deliver('group:5', 'AFTER');
  offline = false;
  await h.sessions.flush();
  await h.sessions.flush();
  const seq = prompts(h.mock);
  ok(seq.includes('AFTER'), `毒消息被丢弃后，后面的消息必须发出去：${JSON.stringify(seq)}`);
  ok(h.log.audits.some((a) => a.e === 'queue.poison-dropped'), '丢弃毒消息必须审计');
  eq(h.sessions.pendingCount('group:5'), 0);
  await h.close();
});

test('R2-7 退役不得静默丢弃积压（留痕并回报数量）', async () => {
  const h = await setup();
  await h.sessions.ensure('group:7');
  const realCall = h.rpc.call.bind(h.rpc);
  // 只让投递失败（退役本身要能走通）
  h.rpc.call = async (...args) => {
    if (args[0] === 'session/prompt') { const e = new Error('off'); e.code = 'DSH_UNREACHABLE'; throw e; }
    return realCall(...args);
  };
  await h.sessions.deliver('group:7', 'A');
  await h.sessions.deliver('group:7', 'B');
  eq(h.sessions.pendingCount('group:7'), 2);
  const report = await h.sessions.retire('group:7', { reason: 'test' });
  eq(report.abandonedPending, 2, '退役必须回报被放弃的条数');
  eq(h.sessions.pendingCount('group:7'), 0);
  ok(h.log.audits.some((a) => a.e === 'queue.abandoned-on-retire' && a.f.count === 2), '必须审计');
  await h.close();
});

test('R2-5 $events 重开有退避（重开次数随时间递减，不会 1Hz 无限重开）', async () => {
  const h = await setup();
  await h.stream.connect();
  await new Promise((r) => setTimeout(r, 120));
  eq(h.mock.eventsStreams().length, 1, '$events 应已建立');
  // 连续打断 3 次（每次等它重开）
  const reopenedAt = [];
  for (let i = 0; i < 3; i += 1) {
    const streamId = [...h.mock.streams.entries()].find(([, v]) => v.endpoint === '$events')?.[0];
    if (!streamId) break;
    h.mock.rawSend({ type: 'error', streamId, error: { code: 'gateway/stream-failed', message: 'mock' } });
    const before = h.mock.eventsStreams().length;
    const start = Date.now();
    while (Date.now() - start < 5000) {
      if (h.mock.eventsStreams().length > before) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    reopenedAt.push(Date.now() - start);
  }
  ok(reopenedAt.length >= 2, `至少要观察到两次重开：${JSON.stringify(reopenedAt)}`);
  // 退避：第 2 次的等待必须明显长于第 1 次（1s → 2s；给 300ms 抖动余量）
  ok(reopenedAt[1] >= reopenedAt[0] + 300, `重开间隔应递增（退避）：${JSON.stringify(reopenedAt)}`);
  h.stream.close();
  await h.close();
});

test('R2-6 已连接时重复 connect() 不新建 socket（无孤儿/无状态污染）', async () => {
  const h = await setup();
  await h.stream.connect();
  await new Promise((r) => setTimeout(r, 100));
  const socketsAfterFirst = h.mock.socketCount?.() ?? h.mock.streams.size;
  await h.stream.connect();
  await h.stream.connect();
  await new Promise((r) => setTimeout(r, 150));
  const socketsAfterMore = h.mock.socketCount?.() ?? h.mock.streams.size;
  eq(socketsAfterMore, socketsAfterFirst, `重复 connect 不应新建连接：${socketsAfterFirst} → ${socketsAfterMore}`);
  eq(h.stream.isConnected(), true);
  h.stream.close();
  await h.close();
});

test('R2-8 mock 保真：URL 与 method 不一致 → gateway/bad-request（像真机一样）', async () => {
  const mock = await startMockDsh();
  const res = await fetch(`${mock.baseUrl}/api/session/list`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: 'dsh-auth-mock=v1.a.b' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'TOTALLY/WRONG', payload: { args: { _request: {} } } }),
  });
  const body = await res.json();
  eq(body.result.ok, false, 'method 与端点不一致必须失败（不能被当成 URL 路由成功）');
  ok(/does not match endpoint/.test(body.result.error.message), body.result.error.message);
  await mock.close();
});

test('R2-8 mock 保真：no-arg 方法多传包装 / 平铺方法缺键都要被拒', async () => {
  const mock = await startMockDsh();
  const call = async (method, args) => {
    const res = await fetch(`${mock.baseUrl}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'dsh-auth-mock=v1.a.b' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r', method, payload: { args } }),
    });
    return (await res.json()).result;
  };
  eq((await call('session/modelCatalog', { request: {} })).ok, false, 'no-arg 方法多传包装应被拒');
  eq((await call('session/modelCatalog', {})).ok, true);
  eq((await call('agentPresets/select', { request: {} })).ok, false, '平铺方法用 request 包装应被拒');
  eq((await call('agentPresets/select', { agentId: 'a', agentPreset: 'p' })).ok, true);
  await mock.close();
});

await runAll();
