// P1-CLIENT-01：OneBot 客户端两种入站模式的端到端（mock HTTP API + 真实 WS/HTTP 入站）。
import { test, eq, ok, waitFor, runAll } from '../harness.mjs';
import { createOneBotClient } from '../../src/onebot/client.js';
import { startMockOneBot, connectMockWs } from '../mock/onebot-mock.js';
import { createLogger } from '../../src/log.js';

function baseConfig(mock, over = {}) {
  return {
    dsh: { baseUrl: 'http://127.0.0.1:1', authToken: '', provider: 'x', model: 'x', reasoningEffort: 'max', agentPreset: 'qq-chat', workspaceTitle: 'x', sessionCwd: '/tmp' },
    onebot: {
      mode: 'reverse-ws',
      listenHost: '127.0.0.1',
      listenPort: 0,
      httpUrl: mock.baseUrl,
      accessToken: mock.token,
      inboundToken: 'inbound-token-abcdef0123456789',
      selfId: '',
      actionTimeoutMs: 2000,
      ...over,
    },
    allow: { groups: ['20001'], private: [], denyGroups: [], denyPrivate: [], allowAllWhenEmpty: false, lurkGroups: [] },
    backend: { enabled: false, baseUrl: '', wsToken: '', botId: 'x', botSelfId: '', timeoutMs: 1000, readonlyAllow: [], deny: ['x'], pathMap: {} },
    router: { high: 0.85, mid: 0.55, marginMin: 0.15, contextBoost: 0.08, ambiguityPenalty: 0.1, maxCandidates: 5, fastPath: false },
    voice: { mode: 'auto', personaFile: '', personaFallbackFile: '', softLimit: 60, hardLimit: 150 },
    send: { gapMs: 0, maxChars: 500, replyToTrigger: true, dedupeWindowMs: 5000, queueMax: 50, queueMaxTotal: 500, imageMaxBytes: 1024 },
    agentApi: { host: '127.0.0.1', port: 0 },
  };
}

test('CLIENT-01 reverse-ws：selfId 自动探测 + 事件回调（含 message_sent 忽略）', async () => {
  const mock = await startMockOneBot({ selfId: '10001' });
  const events = [];
  const log = createLogger({ level: 'error' });
  const client = createOneBotClient({ config: baseConfig(mock), log, onEvent: (e) => events.push(e) });
  const started = await client.start();
  eq(started.selfId, '10001');
  // 取自实际监听端口：health 不含 port，用 config 里写回的地址不方便 → 通过 server 内部暴露
  const realPort = client.port;
  ok(realPort !== null, '需要暴露实际监听端口用于测试');
  const ws = connectMockWs({ port: realPort, token: 'inbound-token-abcdef0123456789' });
  await ws.open();
  ws.send({ post_type: 'message', message_type: 'group', self_id: 10001, group_id: 20001, user_id: 30001, message_id: 1, raw_message: '你好' });
  ws.send({ post_type: 'message_sent', message_type: 'group', self_id: 10001, group_id: 20001, user_id: 30001, message_id: 2, raw_message: '自己的' });
  await waitFor(() => events.length === 1, { message: '未收到事件' });
  eq(events[0].kind, 'group');
  eq(events[0].key, 'group:20001');
  eq(client.health().selfId, '10001');
  ws.close();
  await client.stop();
  await mock.close();
});

test('CLIENT-01 http-push：POST 上报 → 回调；错误令牌 401', async () => {
  const mock = await startMockOneBot({ selfId: '10001' });
  const events = [];
  const log = createLogger({ level: 'error' });
  const config = baseConfig(mock, { mode: 'http-push', listenPort: 0, inboundToken: 'inbound-token-abcdef0123456789' });
  const client = createOneBotClient({ config, log, onEvent: (e) => events.push(e) });
  await client.start();
  const port = client.port;
  const url = `http://127.0.0.1:${port}/onebot/report`;
  const body = JSON.stringify({ post_type: 'message', message_type: 'private', self_id: 10001, user_id: 30001, message_id: 3, raw_message: 'hi' });

  const bad = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' }, body });
  eq(bad.status, 401);
  eq(events.length, 0, '未鉴权的上报不得进入业务');

  const good = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer inbound-token-abcdef0123456789' }, body });
  eq(good.status, 200);
  eq((await good.json()).retcode, 0);
  await waitFor(() => events.length === 1, { message: '未收到上报事件' });
  eq(events[0].key, 'private:30001');
  await client.stop();
  await mock.close();
});

test('CLIENT-01 selfId 探测失败 → 抛 CONFIG_INVALID（不猜）', async () => {
  const mock = await startMockOneBot({ selfId: '' });
  const client = createOneBotClient({ config: baseConfig(mock), log: createLogger({ level: 'error' }) });
  let code = null;
  try {
    await client.start();
  } catch (err) {
    code = err.code;
  }
  eq(code, 'CONFIG_INVALID');
  await mock.close();
});

test('CLIENT-01 监听失败（端口占用）→ 抛出且不静默', async () => {
  const mock = await startMockOneBot();
  const log = createLogger({ level: 'error' });
  const first = createOneBotClient({ config: baseConfig(mock), log });
  await first.start();
  const port = first.port;
  const second = createOneBotClient({ config: baseConfig(mock, { listenPort: port }), log });
  let failed = false;
  try {
    await second.start();
  } catch {
    failed = true;
  }
  ok(failed, '端口冲突必须抛错');
  await first.stop();
  await mock.close();
});

await runAll();
