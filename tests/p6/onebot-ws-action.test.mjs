// P6-ONEBOT-WS-01：反向 WS 的**动作通道**（OneBot v11 标准语义）——
// 事件从 WS 上行、动作 {action,params,echo} 从同一连接下行、对端用 echo 回执。
// 这是官方 bot（AstrBot 传输插件）的生产链路：不需要 NapCat/HTTP 端口。
import { test, eq, ok, runAll } from '../harness.mjs';
import { createOneBotClient } from '../../src/onebot/client.js';
import { createWebSocketClient } from '../../src/dsh/ws-client.js';

const TOKEN = 'inbound-test-token-123456';

function baseConfig(over = {}) {
  return {
    onebot: {
      mode: 'reverse-ws', listenHost: '127.0.0.1', listenPort: 0,
      httpUrl: 'http://127.0.0.1:1', accessToken: 'x',
      inboundToken: TOKEN, selfId: '10001', actionMode: 'ws', actionTimeoutMs: 400,
      ...over,
    },
  };
}

/** 起桥接的 OneBot 客户端 + 一个"假对端"（模拟 AstrBot 插件/NapCat）。 */
async function setup(configOver = {}) {
  const events = [];
  const client = createOneBotClient({
    config: baseConfig(configOver),
    log: { info() {}, warn() {}, debug() {}, error() {} },
  });
  client.onEvent((e) => events.push(e));
  await client.start();
  const port = client.port; // start() 返回 {selfId}，实际端口从 getter 拿
  const peer = createWebSocketClient(`ws://127.0.0.1:${port}/onebot?token=${TOKEN}`);
  const frames = [];
  peer.addEventListener('message', (ev) => {
    try {
      frames.push(JSON.parse(ev.data));
    } catch {
      /* ignore */
    }
  });
  await new Promise((res, rej) => {
    peer.addEventListener('open', res);
    peer.addEventListener('error', (e) => rej(new Error(e.message)));
    setTimeout(() => rej(new Error('peer ws timeout')), 3000);
  });
  return { client, peer, events, frames, port };
}

test('ONEBOT-WS-01 事件上行 + sendGroupMsg 从同一连接下行（带 echo，按回执解析）', async () => {
  const { client, peer, events, frames } = await setup();
  peer.send(JSON.stringify({
    post_type: 'message', message_type: 'group', self_id: 10001, group_id: 20001, user_id: 30001,
    message_id: 9001, raw_message: '@机器人 你好',
    message: [{ type: 'at', data: { qq: 10001 } }, { type: 'text', data: { text: ' 你好' } }],
    sender: { nickname: '测试员' },
  }));
  await new Promise((r) => setTimeout(r, 80));
  eq(events.length, 1, '事件应被归一化并派发');
  eq(events[0].key, 'group:20001');

  const sending = client.api.sendGroupMsg('20001', [{ type: 'text', data: { text: '收到' } }]);
  await new Promise((r) => setTimeout(r, 80));
  const action = frames.find((f) => f.action === 'send_group_msg');
  ok(action, '对端应收到 send_group_msg 动作帧');
  eq(action.params.group_id, '20001');
  ok(typeof action.echo === 'string' && action.echo.length > 8, '动作必须带 echo');
  ok(!('status' in action), '下行是请求帧，不应带 status');
  peer.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 555 }, echo: action.echo }));
  const data = await sending;
  eq(data.message_id, 555);
  client.stop?.();
  peer.close();
});

test('ONEBOT-WS-02 对端回 retcode≠0 → ONEBOT_ACTION_FAILED（不重试、可见错误）', async () => {
  const { client, peer, frames } = await setup();
  const sending = client.api.sendGroupMsg('20001', [{ type: 'text', data: { text: 'x' } }]);
  await new Promise((r) => setTimeout(r, 80));
  const action = frames.find((f) => f.action === 'send_group_msg');
  peer.send(JSON.stringify({ status: 'failed', retcode: 100, wording: '权限不足', echo: action.echo }));
  let err = null;
  try {
    await sending;
  } catch (e) {
    err = e;
  }
  eq(err?.code, 'ONEBOT_ACTION_FAILED');
  ok(String(err?.message).includes('100'), '错误信息应带 retcode');
  client.stop?.();
  peer.close();
});

test('ONEBOT-WS-03 对端不回执 → 超时 ONEBOT_NOT_CONNECTED（连接级失败）', async () => {
  const { client, peer } = await setup();
  let err = null;
  try {
    await client.api.sendGroupMsg('20001', [{ type: 'text', data: { text: 'x' } }]);
  } catch (e) {
    err = e;
  }
  eq(err?.code, 'ONEBOT_NOT_CONNECTED');
  client.stop?.();
  peer.close();
});

test('ONEBOT-WS-04 对端未连接时动作立刻失败（不排队、不挂死）', async () => {
  const client = createOneBotClient({ config: baseConfig(), log: { info() {}, warn() {}, debug() {}, error() {} } });
  await client.start();
  let err = null;
  try {
    await client.api.sendGroupMsg('20001', [{ type: 'text', data: { text: 'x' } }]);
  } catch (e) {
    err = e;
  }
  eq(err?.code, 'ONEBOT_NOT_CONNECTED');
  await client.stop();
});

test('ONEBOT-WS-05 连接断开时在途动作被拒绝，不会永远 pending', async () => {
  const { client, peer } = await setup();
  const sending = client.api.sendGroupMsg('20001', [{ type: 'text', data: { text: 'x' } }]);
  await new Promise((r) => setTimeout(r, 60));
  peer.close();
  let err = null;
  try {
    await sending;
  } catch (e) {
    err = e;
  }
  eq(err?.code, 'ONEBOT_NOT_CONNECTED');
  await client.stop();
});

test('ONEBOT-WS-06 actionMode=http（默认）仍走 HTTP：无连接时动作报错而非发给 WS 对端', async () => {
  const { client, peer, frames } = await setup({ actionMode: 'http' });
  // 有 WS 对端连着，但 HTTP 不可达 → 动作应走 HTTP 并失败（不会伪装成 WS 动作发出去）
  let err = null;
  try {
    await client.api.sendGroupMsg('20001', [{ type: 'text', data: { text: 'x' } }]);
  } catch (e) {
    err = e;
  }
  ok(err && ['ONEBOT_NOT_CONNECTED', 'ONEBOT_ACTION_FAILED'].includes(err.code), `HTTP 模式应报错（实际 ${err?.code}）`);
  eq(frames.filter((f) => f.action).length, 0, 'HTTP 模式下不应有动作帧走 WS');
  client.stop?.();
  peer.close();
});

test('ONEBOT-WS-07 多连接：后来的连接断开后，动作自动回退到仍存活的连接', async () => {
  const { client, peer, frames } = await setup();
  // 第二个"探针"连接（模拟 AstrBot 插件 + 其它网关并存）
  const probe = createWebSocketClient(`ws://127.0.0.1:${client.port}/onebot?token=${TOKEN}`);
  const probeFrames = [];
  probe.addEventListener('message', (ev) => {
    try {
      probeFrames.push(JSON.parse(ev.data));
    } catch {
      /* ignore */
    }
  });
  await new Promise((res, rej) => {
    probe.addEventListener('open', res);
    probe.addEventListener('error', (e) => rej(new Error(e.message)));
    setTimeout(() => rej(new Error('probe ws timeout')), 3000);
  });
  // 关掉"最近"的 probe，动作应回退到最早的 peer，且不失败
  probe.close();
  await new Promise((r) => setTimeout(r, 120));
  const sending = client.api.sendGroupMsg('20001', [{ type: 'text', data: { text: 'x' } }]);
  await new Promise((r) => setTimeout(r, 80));
  const action = frames.find((f) => f.action === 'send_group_msg');
  ok(action, '动作应发到仍存活的 peer 连接上');
  peer.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 1 }, echo: action.echo }));
  const data = await sending;
  eq(data.message_id, 1);
  eq(probeFrames.filter((f) => f.action).length, 0, '已断开探针不应收到动作');
  await client.stop();
  peer.close();
});

await runAll();
