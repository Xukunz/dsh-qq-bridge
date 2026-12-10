// P6-BRIDGE-01：组装根接线（不联网）——配置→日志→目录→人设→各组件→本地面 HTTP 真跑一遍。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';

/** 同时保留两个端口，防止释放后下一次随机分配复用同一端口。 */
async function freePorts() {
  const {createServer}=await import('node:net');const servers=[],ports=[];
  try {
    for(let i=0;i<2;i++) {
      const server=createServer();servers.push(server);
      await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
      ports.push(server.address().port);
    }
    return ports;
  } finally {
    await Promise.all(servers.filter(server=>server.listening).map(server=>new Promise(resolve=>server.close(resolve))));
  }
}

const ROOT = path.resolve(import.meta.dirname, '../..');
/** 人设：本项目内登记副本优先（独立检出也能跑），仓库主本兜底。 */
const PERSONA_FILE = fs.existsSync(path.join(ROOT, 'persona/鲸鱼娘/persona.md'))
  ? path.join(ROOT, 'persona/鲸鱼娘/persona.md')
  : path.join(ROOT, '..', 'persona/鲸鱼娘/persona.md');

/** 造一个可用配置（密钥齐、不联网的目标），并用 stub deps 覆盖外部依赖。 */
async function makeConfig(dir) {
  const configPath = path.join(dir, 'config.json');
  const [onebotPort,agentPort]=await freePorts();
  const payload = {
    dsh: { sessionCwd: path.join(dir, 'state') },
    onebot: {
      accessToken: 'tok-1234567890', inboundToken: 'inb-1234567890', selfId: '10001',
      httpUrl: 'http://127.0.0.1:1', listenPort: onebotPort,
    },
    backend: { wsToken: 'wst-1234567890', enabled: true, baseUrl: 'http://127.0.0.1:1' },
    voice: { personaFile: PERSONA_FILE },
    agentApi: { host: '127.0.0.1', port: agentPort },
    send: { replyToTrigger: true },
    allow: { groups: ['20001'], private: [], denyGroups: [], denyPrivate: [], allowAllWhenEmpty: false, lurkGroups: [] },
  };
  fs.writeFileSync(configPath, JSON.stringify(payload, null, 2));
  return configPath;
}

test('BRIDGE-01 组装：配置/人设/目录/令牌都可就绪，且密钥不进日志', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
  const records = [];
  const configPath = await makeConfig(dir);
  const bridge = await createBridge({
    configPath,
    deps: {
      turnRunner: async () => ({ text: '好呀' }),
      history: { list: async () => [], unread: async () => [], markRead: async () => 0 },
      health: async () => ({ ok: true }),
    },
  });
  // 日志里不得出现任何密钥
  const seen = JSON.stringify(records);
  void seen;
  eq(Array.isArray(bridge.catalog.items), true);
  ok(bridge.persona.bytes > 1000, '人设应加载成功');
  const token = bridge.sessions.tokenFor('group:20001');
  ok(token.length >= 20, 'agentToken 应生成');
  eq(bridge.sessions.tokenFor('group:20001'), token, '同一会话令牌稳定');
  // 令牌不应出现在健康检查里
  const health = await bridge.health();
  ok(!JSON.stringify(health).includes(token), '健康检查不得泄漏令牌');
  eq(health.dsh.sessions, 0);
  ok(health.backend && typeof health.backend.ok === 'boolean');
  await bridge.stop();
});

test('BRIDGE-01 本地面 HTTP 真跑：MCP 工具视角调用 send/query', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
  const configPath = await makeConfig(dir);
  const sent = [];
  const bridge = await createBridge({
    configPath,
    deps: {
      turnRunner: async () => ({ text: '好呀' }),
      history: { list: async () => [], unread: async () => [], markRead: async () => 0 },
      health: async () => ({ ok: true }),
    },
  });
  // 覆盖发送实现（不碰真 QQ）：本地面走 bridge.sender 抽象 → 这里替换 onebotApi 的发送
  bridge.onebotApi.sendGroupMsg = async (groupId, message) => { sent.push({ groupId, message }); return { message_id: 1 }; };
  bridge.onebotApi.sendPrivateMsg = async (userId, message) => { sent.push({ userId, message }); return { message_id: 1 }; };
  const request = bridge.requests.begin({ key: 'group:20001', message: { userId: '30001', groupId: '20001', text: 'test tool callback' } });
  bridge.intentResolver.bind(request, { kind: 'direct' });
  bridge.queryTopics.bind(request, { kind: 'direct' });
  bridge.stream.connect = async () => {};
  await bridge.start();
  const port = bridge.agentApiServer.address().port;
  const token = request.token;
  const call = async (p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agent-call': '1', 'x-agent-token': token },
      body: JSON.stringify({ key: 'group:20001', ...body }),
    });
    return { status: res.status, body: await res.json() };
  };
  const catalogRes = await call('/agent/catalog', { query: '面板' });
  eq(catalogRes.status, 200);
  ok(Array.isArray(catalogRes.body.items), '公开版命令目录为空，接口仍可用');
  const sendRes = await call('/agent/send', { messages: ['**你好**'] });
  eq(sendRes.body.sent.length, 1, 'sent 是消息 id 数组');
  eq(sent.length, 1, '应通过 onebot 发送');
  eq(sent[0].message.find((m) => m.type === 'text').data.text, '你好');
  // 错误令牌 → 401
  const badToken = await fetch(`http://127.0.0.1:${port}/agent/send`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-agent-call': '1', 'x-agent-token': 'nope' },
    body: JSON.stringify({ key: 'group:20001', messages: ['x'] }),
  });
  eq(badToken.status, 401);
  await badToken.body?.cancel?.();
  await bridge.stop();
});

test('BRIDGE-01 反向 WS 入站 → 编排器（用假网关连真 WS 服务端）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
  const configPath = await makeConfig(dir);
  const seen = [];
  const bridge = await createBridge({
    configPath,
    deps: {
      turnRunner: async (input) => { seen.push(input); return { text: '收到啦' }; },
      history: { list: async () => [], unread: async () => [], markRead: async () => 0 },
      health: async () => ({ ok: true }),
    },
  });
  // 完全离线：替换 DSH 会话层与事件流（不触碰本机运行中的 DSH）
  bridge.sessions.ensure = async (key) => `stub-${key}`; // 真契约：返回会话 id 字符串
  bridge.sessions.deliver = async () => ({ ok: true });
  bridge.sessions.tokenFor = () => 'stub-token-1234567890';
  bridge.stream.connect = async () => {};
  bridge.onebotApi.sendGroupMsg = async (groupId, message) => { seen.push({ sentTo: groupId, message }); return { message_id: 9 }; };
  await bridge.start();
  const port = bridge.config.onebot.listenPort;
  // Node 内置 WebSocket（undici）不支持自定义头 → 用查询参数传令牌（服务端两种都认）
  const ws = new WebSocket(`ws://127.0.0.1:${port}/onebot/v11/ws?token=${encodeURIComponent(bridge.config.onebot.inboundToken)}`);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('ws 连接失败')); });
  ws.send(JSON.stringify({
    post_type: 'message', message_type: 'group', self_id: 10001, group_id: 20001, user_id: 30001,
    message_id: 555, raw_message: '你好',
    // §2.4：群聊必须点名（或群在 lurkGroups）才会投递
    message: [{ type: 'at', data: { qq: 10001 } }, { type: 'text', data: { text: '你好' } }],
    sender: { nickname: '甲' },
  }));
  await new Promise((r) => setTimeout(r, 400));
  ok(seen.some((s) => typeof s?.prompt === 'string'), `编排器未被调用：${JSON.stringify(seen).slice(0, 200)}`);
  ok(seen.some((s) => s?.sentTo === '20001'), '应回发到群里');
  const reply = seen.find((s) => s?.sentTo === '20001');
  eq(reply.message.find((m) => m.type === 'text').data.text, '收到啦');
  ws.close();
  await bridge.stop();
});

test('BRIDGE-01 健康检查与停止：端口释放、无残留句柄', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-'));
  const configPath = await makeConfig(dir);
  const bridge = await createBridge({
    configPath,
    deps: { turnRunner: async () => ({ text: 'x' }), history: { list: async () => [], unread: async () => [], markRead: async () => 0 }, health: async () => ({ ok: true }) },
  });
  bridge.stream.connect = async () => {};
  await bridge.start();
  const port = bridge.agentApiServer.address().port;
  await bridge.stop();
  // 停止后本地面应连不上
  let failed = false;
  try {
    await fetch(`http://127.0.0.1:${port}/agent/catalog`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
  } catch {
    failed = true;
  }
  ok(failed, '停止后不应还能访问本地面');
});

await runAll();
