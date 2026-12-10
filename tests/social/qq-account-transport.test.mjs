// QQACCOUNT35 R1 transport：NapCat 4.18.37 真实 OneBot v11 入站形状 → normalizeEvent →
// 既有 createBridge 链路（合成 createBridge，仅本地夹具；无真实网络/QQ/后端调用）。
// R1 修正：marketFace 的 gif 视觉附件必须保留（imageFiles），metadata 只取有界 emoji 标识；
// 用假 fetch 证明合成图片字节经既有默认 turnRunner → sessions.deliver 到达模型投递点，
// 全程不访问真实 URL。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, waitFor, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';
import { normalizeEvent } from '../../src/onebot/events.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const SELF = '10001';
const GROUP = '20001';
const USER = '30001';
const latch = () => { let release; const promise = new Promise((r) => { release = r; }); return { promise, release }; };
const MARKET_URL = 'https://gchat.qpic.cn/gchatpic_new/r1-market-face/0';
const marketFaceData = (over = {}) => ({
  summary: '[小狗]',
  file: 'market-face-hash.gif',
  url: MARKET_URL,
  key: 'secret-market-key',
  emoji_id: 'emoji-178',
  emoji_package_id: '2603',
  ...over,
});

async function harness(turn, { defaultTurn = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-account-transport-'));
  const state = path.join(dir, 'state');
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, 'behavior.json'), JSON.stringify({ participation: 0, maxPerHour: 0, cooldownSec: 0, maxReplyMessages: 1 }));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    send: { gapMs: 1 },
    dsh: { sessionCwd: state, baseUrl: 'http://127.0.0.1:1' },
    onebot: { selfId: SELF, accessToken: 'test-qq-token', inboundToken: 'test-inbound-token', httpUrl: 'http://127.0.0.1:1' },
    backend: { enabled: true, wsToken: 'test-backend-token', baseUrl: 'http://127.0.0.1:1' },
    voice: { personaFile: path.join(ROOT, 'persona/鲸鱼娘/persona.md') },
    allow: { groups: [GROUP], private: [USER], commandsWithoutMention: true, denyUsers: [], allowAllWhenEmpty: false },
    stickers: { enabled: false, dir: path.join(dir, 'stickers') },
    log: { level: 'error', auditPath: path.join(dir, 'audit.log') },
  }));
  const failures = [], inputs = [], sent = [], queries = [], delivered = [];
  let h, replyKind = 'chat';
  const deps = { intentJudge: async () => JSON.stringify({ kind: replyKind }) };
  if (!defaultTurn) {
    deps.turnRunner = async (input) => {
      inputs.push(input);
      try { return { ...(await turn(input, h)), toolSent: bridge.requests.delivered(input.request) }; } catch (err) { failures.push(err); throw err; }
    };
  }
  const bridge = await createBridge({ configPath, env: {}, deps });
  bridge.sessions.ensure = async () => 'fixture-chat';
  bridge.sessions.retire = async () => ({ retired: true });
  bridge.sessions.dropPending = () => 0;
  bridge.backend.execute = async (data) => { queries.push(data); return { empty: false, text: 'fixture 结果', images: [], rejectedImages: [] }; };
  const send = async (target, message) => { const messageId = `ack-${sent.length + 1}`; sent.push({ target, message, messageId }); return { message_id: messageId }; };
  bridge.onebotApi.sendGroupMsg = send;
  bridge.onebotApi.sendPrivateMsg = send;
  await new Promise((r) => bridge.agentApiServer.listen(0, '127.0.0.1', r));
  if (defaultTurn) {
    bridge.sessions.deliver = async (key, prompt, options = {}) => {
      delivered.push({ key, prompt, images: options.images ?? [], options });
      return { ok: true, sessionId: 'fixture-chat' };
    };
    bridge.stream.awaitTurn = async () => ({ text: '<SILENCE>', usages: [], aborted: false });
  }
  h = {
    dir, state, bridge, inputs, sent, queries, delivered,
    setKind: (value) => { replyKind = value; },
    dispatch: (raw, opts = { selfId: SELF }) => {
      const event = normalizeEvent(raw, opts);
      return event.kind === 'ignore' ? { ignored: event } : bridge.onEvent(event);
    },
    call: async (input, command) => {
      const token = input.prompt.match(/token=(\S+)/)[1];
      const r = await fetch(`http://127.0.0.1:${bridge.agentApiServer.address().port}/agent/backend-query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agent-call': '1', 'x-agent-token': token },
        body: JSON.stringify({ key: input.key, command, topicId: 'forged', userId: '30099' }),
      });
      return { status: r.status, body: await r.json() };
    },
    close: async () => {
      bridge.agentApiServer.closeAllConnections();
      await bridge.stop();
      fs.rmSync(dir, { recursive: true, force: true });
      if (failures.length) throw failures[0];
    },
  };
  return h;
}

// 真实 NapCat 4.18.37 出站事件形状（本地构造，非真实抓包）。
const rawGroup = (over = {}) => ({
  post_type: 'message', message_type: 'group', sub_type: 'normal',
  self_id: 10001, group_id: 20001, user_id: 30001,
  message_id: 42001, time: 1700000100,
  message: [{ type: 'text', data: { text: 'hi' } }],
  raw_message: 'hi',
  sender: { nickname: '成员A', card: '成员A', role: 'member' },
  ...over,
});
const rawRecall = (over = {}) => ({
  post_type: 'notice', notice_type: 'group_recall',
  self_id: 10001, group_id: 20001, user_id: 30001, operator_id: 10002,
  message_id: 42001, time: 1700000102,
  ...over,
});

test('QQT-01 marketFace/aspect：真实形状 → 视觉附件保留，prompt 只含平台有界元数据', async () => {
  const h = await harness(async () => ({ text: '嗯' }));
  try {
    h.setKind('chat');
    await h.dispatch(rawGroup({
      message_id: 43001,
      message: [
        { type: 'at', data: { qq: 10001 } },
        { type: 'text', data: { text: '看这个' } },
        { type: 'image', data: marketFaceData() },
      ],
    }));
    eq(h.inputs.length, 1, `first dispatch did not reach turnRunner (got ${h.inputs.length})`);
    const input = h.inputs[0];

    eq(input.message.text, '看这个[表情]');
    eq(input.request.message.images, [MARKET_URL], '商城表情的 gif 视觉附件必须进入请求（不是 [])');
    ok(input.prompt.includes('【媒体元数据】'), '宿主应把实际平台 emoji 标识作为数据注入提示');
    ok(input.prompt.includes('mface') && input.prompt.includes('[小狗]') && input.prompt.includes('emoji-178'));
    ok(!input.prompt.includes('gchat.qpic.cn'), '提示词不得泄露原始图片 url');
    ok(!input.prompt.includes('secret-market-key'), '提示词不得泄露 opaque key');
    ok(!input.prompt.includes('market-face-hash.gif'), '提示词不得把文件名当语义');

    // 动图/普通数字 sub_type：保留引用，不虚构 mface。
    await h.dispatch(rawGroup({
      message_id: 43002,
      message: [
        { type: 'at', data: { qq: 10001 } },
        { type: 'text', data: { text: '动图' } },
        { type: 'image', data: { summary: '[动图]', file: 'anim-hash.gif', sub_type: 1, url: 'https://cdn.example.invalid/anim.gif', file_size: 900 } },
      ],
    }));
    eq(h.inputs.length, 2, `animated dispatch did not reach turnRunner (got ${h.inputs.length})`);

    eq(h.inputs[1].message.text, '动图[图片]');
    eq(h.inputs[1].request.message.images, ['https://cdn.example.invalid/anim.gif'], '动图视觉引用必须保留');
    ok(!h.inputs[1].prompt.includes('【媒体元数据】'), '无显式 emoji 标识时不得注入表情元数据');

    // 畸形 emoji 字段：unknown 保持 unknown，但视觉附件仍保留。
    await h.dispatch(rawGroup({
      message_id: 43003,
      message: [
        { type: 'at', data: { qq: 10001 } },
        { type: 'text', data: { text: '图' } },
        { type: 'image', data: { summary: '[图]', file: 'x.gif', url: 'https://cdn.example.invalid/x.gif', emoji_id: { bad: true }, emoji_package_id: ['bad'] } },
      ],
    }));
    eq(h.inputs.length, 3, `malformed dispatch did not reach turnRunner (got ${h.inputs.length})`);
    eq(h.inputs[2].message.text, '图[图片]');
    eq(h.inputs[2].request.message.images, ['https://cdn.example.invalid/x.gif']);
    ok(!h.inputs[2].prompt.includes('【媒体元数据】'));

    // 直接 mface 段携带可用引用：保留视觉附件 + 有界元数据。
    await h.dispatch(rawGroup({
      message_id: 43004,
      message: [
        { type: 'at', data: { qq: 10001 } },
        { type: 'text', data: { text: '直接' } },
        { type: 'mface', data: { summary: '[开心]', emoji_id: '178', url: 'https://cdn.example.invalid/mface.gif' } },
      ],
    }));
    eq(h.inputs.length, 4, `direct mface dispatch did not reach turnRunner (got ${h.inputs.length})`);
    eq(h.inputs[3].message.text, '直接[表情]');
    eq(h.inputs[3].request.message.images, ['https://cdn.example.invalid/mface.gif'], '直接 mface 的可用引用也要保留');
    ok(h.inputs[3].prompt.includes('【媒体元数据】') && h.inputs[3].prompt.includes('[开心]'));
    ok(!h.inputs[3].prompt.includes('cdn.example.invalid'));
  } finally { await h.close(); }
});

test('QQT-02 传输层自环/外来 self 丢弃：message_sent、自身 user_id、外来 self_id 都不进入主线', async () => {
  const h = await harness(async () => ({ text: '嗯' }));
  try {
    h.setKind('chat');
    eq(h.dispatch(rawGroup({ post_type: 'message_sent' })).ignored, { kind: 'ignore', reason: 'self-message' });
    eq(h.dispatch(rawGroup({ user_id: 10001 })).ignored, { kind: 'ignore', reason: 'self-message' });
    eq(h.dispatch(rawGroup({ user_id: '10001' })).ignored, { kind: 'ignore', reason: 'self-message' });
    eq(h.dispatch(rawGroup({ self_id: 99999 })).ignored, { kind: 'ignore', reason: 'foreign-self-id' });
    eq(h.dispatch({ post_type: 'notice', notice_type: 'group_recall', self_id: 99999, group_id: 20001, user_id: 30001, message_id: 1 }).ignored, { kind: 'ignore', reason: 'foreign-self-id' });
    await h.dispatch(rawGroup({ message_id: 42003, message: [{ type: 'at', data: { qq: 10001 } }, { type: 'text', data: { text: '正常消息' } }], raw_message: '正常消息' }));
    await waitFor(() => h.inputs.length === 1);
    eq(h.inputs.length, 1, '合法成员消息仍进入主线');
  } finally { await h.close(); }
});

test('QQT-03 既有来源撤回管线：真实 group_recall 形状经归一化后精确取消进行中的请求', async () => {
  const entered = latch();
  const gate = latch();
  let pending, statusAfterRecall;
  const h = await harness(async (input, hh) => {
    entered.release();
    await gate.promise;
    statusAfterRecall = (await hh.call(input, 'ww今汐面板')).status;
    return { text: '<SILENCE>' };
  });
  h.setKind('query');
  try {
    pending = h.dispatch(rawGroup({ message_id: 42100, message: [{ type: 'at', data: { qq: 10001 } }, { type: 'text', data: { text: 'ww今汐面板' } }], raw_message: 'ww今汐面板' }));
    await entered.promise;
    eq(h.dispatch(rawRecall({ self_id: 99999, message_id: 42100 })).ignored, { kind: 'ignore', reason: 'foreign-self-id' });
    eq((await h.dispatch(rawRecall({ user_id: '30002', message_id: 42100 }))).cancelled, 0, '他人撤回无效');
    const recall = await h.dispatch(rawRecall({ message_id: '42100' }));
    eq(recall.cancelled, 1, '真实 message_id 必须精确命中来源请求');
    gate.release();
    eq((await pending).action, 'request-cancelled');
    eq(statusAfterRecall, 401, '撤回后原请求令牌必须失效');
    eq(h.sent.length, 0, '撤回后不得发出原请求的任何帧');
  } finally {
    gate.release();
    await Promise.allSettled([pending]);
    await h.close();
  }
});

test('QQT-05 全桥合成附件字节投递：假 fetch 证明 gif 经既有默认 turnRunner 到达 sessions.deliver', async () => {
  const h = await harness(null, { defaultTurn: true });
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
  const originalFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url) => {
    fetched.push(String(url));
    const bytes = new Uint8Array(png);
    return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
  };
  try {
    h.setKind('chat');
    await h.dispatch(rawGroup({
      message_id: 43100,
      message: [
        { type: 'at', data: { qq: 10001 } },
        { type: 'text', data: { text: '看这个' } },
        { type: 'image', data: marketFaceData({ url: 'https://gchat.qpic.cn/gchatpic_new/synthetic-bytes-proof/0' }) },
      ],
    }));
    eq(h.inputs.length, 0, '默认 turnRunner 未注入，走既有生产路径');
    eq(fetched, ['https://gchat.qpic.cn/gchatpic_new/synthetic-bytes-proof/0'], '只对 imageFiles 中的引用做一次假下载');
    eq(h.delivered.length, 1, '既有 turnRunner 必须把图片交给 sessions.deliver');
    eq(h.delivered[0].images.length, 1);
    eq(h.delivered[0].images[0].mime, 'image/png');
    ok(Buffer.isBuffer(h.delivered[0].images[0].data) && Buffer.compare(h.delivered[0].images[0].data, png) === 0, '视觉字节必须原样到达投递点');
    const prompt = h.delivered[0].prompt;
    ok(prompt.includes('【媒体元数据】') && prompt.includes('mface') && prompt.includes('[小狗]'), 'metadata 随 prompt 一起交付');
    ok(!prompt.includes('synthetic-bytes-proof') && !prompt.includes('secret-market-key') && !prompt.includes('market-face-hash.gif'), 'prompt 文本不含 url/key/文件名');
  } finally {
    globalThis.fetch = originalFetch;
    await h.close();
  }
});

await runAll();
