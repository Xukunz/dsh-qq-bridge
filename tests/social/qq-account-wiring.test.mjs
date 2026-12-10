// QQ-ACCOUNT Task1 — REAL createBridge wiring tests (qq-account platform).
// Fake external transport only (OneBot send + DSH session seams + injected judge); every assertion
// goes through the real assembly, social runtime, initiative persistence and dispatcher start/stop.
// Proves: sourced followup fires on a timer without any new inbound event, officially-default
// bridges keep the old behavior, stop suppresses the dispatcher, restart does not duplicate.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, ok, eq, includes, notIncludes, waitFor, sleep, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';
import { normalizeEvent } from '../../src/onebot/events.js';
import { createSocialTopics } from '../../src/pipeline/social-topics.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PERSONA_FILE = fs.existsSync(path.join(ROOT, 'persona/鲸鱼娘/persona.md'))
  ? path.join(ROOT, 'persona/鲸鱼娘/persona.md')
  : path.join(ROOT, '..', 'persona/鲸鱼娘/persona.md');
const G1 = '900000001';
const USER = '30001';
const BOT = '1000000001';
const CONTENT = '之前那个配装问题后来怎么样了';

async function freePorts(n = 2) {
  const { createServer } = await import('node:net');
  const servers = [], ports = [];
  try {
    for (let i = 0; i < n; i += 1) {
      const server = createServer();
      servers.push(server);
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      ports.push(server.address().port);
    }
    return ports;
  } finally {
    await Promise.all(servers.filter((s) => s.listening).map((s) => new Promise((r) => s.close(r))));
  }
}

async function makeHarness(dir, opts = {}) {
  const [onebotPort, agentPort] = await freePorts();
  const platform = opts.platform ?? 'qq-account';
  const config = {
    dsh: { sessionCwd: path.join(dir, 'state'), turnTimeoutMs: 3000 },
    onebot: {
      platform, selfId: BOT, accessToken: 'tok-1234567890', inboundToken: 'inb-1234567890',
      httpUrl: 'http://127.0.0.1:1', listenPort: onebotPort,
    },
    backend: { enabled: false, wsToken: 'wst-1234567890', baseUrl: 'http://127.0.0.1:1' },
    voice: { personaFile: PERSONA_FILE, ...(opts.voice ?? {}) },
    agentApi: { host: '127.0.0.1', port: agentPort },
    allow: {
      groups: [G1], private: [], denyGroups: [], denyPrivate: [], denyUsers: [],
      allowAllWhenEmpty: false, lurkGroups: [], commandsWithoutMention: true,
      ...(opts.allow ?? {}),
    },
    socialTopics: { enabled: opts.socialTopics === true },
    ...(opts.config ?? {}),
    deliveryRecovery: { enabled: false },
    offlineRecovery: { enabled: false },
    social: {
      enabled: true,
      stateDir: path.join(dir, 'state', 'social'),
      analysis: { enabled: false, preset: 'qq-social', timeoutMs: 2000, maxRounds: 20 },
      initiative: {
        enabled: true, followupDelayMs: 1, followupTtlMs: 600000, maxPending: 8,
        dispatchIntervalMs: opts.dispatchIntervalMs ?? 100,
        dispatchCooldownMs: opts.dispatchCooldownMs ?? 600000,
      },
      styleFeedback: { enabled: true },
      stickerConsent: { enabled: true },
      personaInterests: [],
    },
  };
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state', 'behavior.json'), JSON.stringify({
    participation: opts.participation ?? 0, maxReplyMessages: 3, cooldownSec: 0,
    maxPerHour: opts.maxPerHour ?? 240, followCooldownSec: 0, engagementWindowSec: 0,
  }));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  const calls = { turns: [], sent: [], retired: [], judge: [] };
  const bridge = await createBridge({
    configPath,
    deps: {
      turnRunner: async (input) => {
        calls.turns.push({ key: input.key, prompt: input.prompt, message: input.message });
        return { text: opts.reply ?? '查询结果在这里', toolSent: 0 };
      },
      intentJudge: async (input) => {
        calls.judge.push(input);
        const text = String(input?.message?.text ?? '');
        return JSON.stringify({ kind: /[？?]|查|帮我看/.test(text) ? 'query' : 'chat' });
      },
      history: { list: async () => [], unread: async () => [], markRead: async () => 0 },
      health: async () => ({ ok: true }),
    },
  });
  bridge.sessions.ensure = async (key) => `sess-${key}`;
  bridge.sessions.deliver = async () => ({ ok: true, submission: 'accepted' });
  bridge.sessions.retire = async (key, o) => { calls.retired.push({ key, options: o }); return { retired: true, reason: 'retired' }; };
  bridge.sessions.isolateForRecovery = () => true;
  bridge.sessions.dropPending = () => 0;
  bridge.stream.connect = async () => {};
  bridge.onebotApi.sendGroupMsg = async (groupId, message) => {
    calls.sent.push({ groupId: String(groupId), message });
    return { message_id: calls.sent.length };
  };
  bridge.onebotApi.sendPrivateMsg = async (userId, message) => {
    calls.sent.push({ userId: String(userId), message });
    return { message_id: calls.sent.length };
  };
  return { bridge, calls, configPath };
}

function socialEvent(patch = {}) {
  return {
    kind: 'group', key: `group:${G1}`, userId: USER, groupId: G1,
    text: '我那个配装问题还没解决', messageId: 'm-15', nickname: '甲',
    time: null, mentionedSelf: true, mentionedOthers: false, atList: [], imageFiles: [],
    ...patch,
  };
}

function seedDueProposal(bridge, patch = {}) {
  const ev = socialEvent(patch);
  bridge.social.observe(ev, { eligible: true });
  const source = bridge.social.normalizeSource(ev);
  const proposal = bridge.social.proposeFollowup({
    source,
    content: patch.content ?? CONTENT,
    kind: 'followup',
    dueAt: Date.now() - 1,
    expiresAt: Date.now() + 600000,
    reason: 'source-backed-unfinished-discussion',
  });
  eq(proposal.accepted, true, `due proposal must be accepted: ${JSON.stringify(proposal)}`);
  return proposal;
}

const plainText = (message) => (Array.isArray(message) ? message.filter((s) => s.type === 'text').map((s) => s.data.text).join('') : '');

function rawGroup(patch = {}) {
  return {
    post_type: 'message', message_type: 'group', self_id: Number(BOT),
    group_id: Number(G1), user_id: Number(USER), message_id: 'x-1',
    message: [{ type: 'text', data: { text: '你好' } }],
    time: 1730000000, ...patch,
  };
}
const drive = (bridge, raw) => bridge.onEvent(normalizeEvent(raw, { selfId: BOT }));
const mentionText = (text) => [{ type: 'at', data: { qq: Number(BOT) } }, { type: 'text', data: { text } }];

test('QQWIRE-01 官方缺省通道保持原行为：不创建调度器、不发送 sourced 回访', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const { bridge, calls } = await makeHarness(dir, { platform: 'qq-official', participation: 1 });
  eq(bridge.initiativeDispatcher, null, 'official platform must not instantiate the ordinary-account dispatcher');
  seedDueProposal(bridge);
  try {
    await bridge.start();
    await sleep(400);
    eq(calls.sent.length, 0, 'official channel keeps the passive-window-only behavior');
    const d = bridge.social.diagnostics();
    eq(d.platform.proactivePush, 'unsupported-qq-official');
    eq(d.platform.arbitraryColdPush, false);
    eq(d.platform.passiveWindowFollowup, 'supported-inside-eligible-new-message');
  } finally {
    await bridge.stop();
  }
});

test('QQWIRE-02 qq-account 真实 start/stop 调度：无新入站也按真实来源发出有界文本，平台 ID 为真实 ACK', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const { bridge, calls } = await makeHarness(dir, { participation: 1 });
  seedDueProposal(bridge);
  try {
    await bridge.start();
    await waitFor(() => calls.sent.length === 1, { timeoutMs: 4000, message: 'bounded dispatcher should send the sourced due followup' });
    eq(calls.sent.length, 1);
    eq(calls.sent[0].groupId, G1);
    const message = calls.sent[0].message;
    eq(Array.isArray(message) && message.length, 1, 'text-only bounded send, no extra segments');
    eq(message[0], { type: 'text', data: { text: CONTENT } });
    notIncludes(JSON.stringify(message), 'm-15', 'raw source id must never be sent');
    notIncludes(JSON.stringify(message), '我那个配装问题还没解决', 'raw source text must never be sent');
    eq(calls.turns.length, 0, 'dispatcher must not create a model turn / replay an old query');
    eq(calls.judge.length, 0, 'dispatcher must not call the intent/backend/tool path');
    const stats = bridge.initiativeDispatcher.stats();
    eq(stats.delivered, 1);
    eq(stats.lastMessageId, '1', 'dispatcher returns the real platform message id');
    const d = bridge.social.diagnostics();
    eq(d.platform.platform, 'qq-account');
    eq(d.platform.proactivePush, 'supported-qq-account');
    eq(d.platform.passiveWindowFollowup, 'supported-sourced-due-followup');
    eq(d.platform.sourcedProactive, true);
  } finally {
    await bridge.stop();
  }
});

test('QQWIRE-03 两次 tick/重启不重复：已 ACK 送达的提议不会再发', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const first = await makeHarness(dir, { participation: 1 });
  seedDueProposal(first.bridge);
  await first.bridge.start();
  try {
    await waitFor(() => first.calls.sent.length === 1, { timeoutMs: 4000, message: 'first send' });
    await sleep(400);
    eq(first.calls.sent.length, 1, 'repeated ticks must not resend a delivered proposal');
  } finally {
    await first.bridge.stop();
  }
  const second = await makeHarness(dir, { participation: 1 });
  eq(second.bridge.social.initiative.history().length, 1, 'delivered history must survive restart');
  await second.bridge.start();
  try {
    await sleep(500);
    eq(second.calls.sent.length, 0, 'restart must not duplicate an already delivered followup');
    eq(second.calls.turns.length, 0);
  } finally {
    await second.bridge.stop();
  }
});

test('QQWIRE-04 stop 抑制：start 后立即 stop，到期的真实来源提议不会发送', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const { bridge, calls } = await makeHarness(dir, { dispatchIntervalMs: 300, participation: 1 });
  seedDueProposal(bridge);
  await bridge.start();
  await bridge.stop();
  await sleep(600);
  eq(calls.sent.length, 0, 'stopped bridge must not dispatch after stop');
  eq(bridge.initiativeDispatcher.stats().timerActive, false);
});

test('QQWIRE-05 静默模式闸门真实接线：mute 期间不发，恢复 normal 后才发', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const { bridge, calls } = await makeHarness(dir, { participation: 1 });
  seedDueProposal(bridge);
  bridge.runtime.update({ mode: 'mute' });
  await bridge.start();
  try {
    await sleep(400);
    eq(calls.sent.length, 0, 'mute mode must block discretionary proactive sends');
    bridge.runtime.update({ mode: 'normal' });
    await waitFor(() => calls.sent.length === 1, { timeoutMs: 4000, message: 'normal mode should allow the sourced due followup' });
    eq(plainText(calls.sent[0].message), CONTENT);
  } finally {
    await bridge.stop();
  }
});

test('QQWIRE-06 必要查询/直接互动不被可裁量路径阻断：mention 查询仍走模型并正常回复', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const { bridge, calls } = await makeHarness(dir, { participation: 1 });
  await bridge.start();
  try {
    bridge.runtime.update({ mode: 'queries-only' });
    const raw = {
      post_type: 'message', message_type: 'group', self_id: Number(BOT),
      group_id: Number(G1), user_id: Number(USER), message_id: 'q-1',
      message: [{ type: 'at', data: { qq: Number(BOT) } }, { type: 'text', data: { text: '帮我查一下今汐面板' } }],
      time: 1730000000,
    };
    const result = await bridge.onEvent(normalizeEvent(raw, { selfId: BOT }));
    ok(result && result.action !== 'dropped', `query must be admitted, got ${JSON.stringify(result?.action ?? result?.reason)}`);
    await waitFor(() => calls.turns.length === 1, { timeoutMs: 4000, message: 'query turn must execute' });
    await waitFor(() => calls.sent.length >= 1, { timeoutMs: 4000, message: 'query reply must be delivered' });
    eq(calls.sent.length >= 1, true);
    eq(bridge.initiativeDispatcher.stats().delivered, 0, 'query path must not be turned into a proactive send');
  } finally {
    await bridge.stop();
  }
});

test('QQWIRE-07 普通账号下的普通闲聊路径继续工作（不被主动回访调度器取代或阻断）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const { bridge, calls } = await makeHarness(dir, { participation: 1 });
  await bridge.start();
  try {
    const raw = {
      post_type: 'message', message_type: 'group', self_id: Number(BOT),
      group_id: Number(G1), user_id: Number(USER), message_id: 'c-1',
      message: [{ type: 'text', data: { text: '今天打了三把都输了' } }],
      time: 1730000000,
    };
    const result = await bridge.onEvent(normalizeEvent(raw, { selfId: BOT }));
    ok(result && result.action !== 'dropped', `ambient chat must be admitted, got ${JSON.stringify(result?.action ?? result?.reason)}`);
    await waitFor(() => calls.turns.length === 1, { timeoutMs: 4000, message: 'ambient chat turn must execute' });
    await waitFor(() => calls.sent.length >= 1, { timeoutMs: 4000, message: 'ambient chat reply must be delivered' });
    eq(bridge.initiativeDispatcher.stats().delivered, 0, 'normal chat must not be turned into a proactive followup');
  } finally {
    await bridge.stop();
  }
});

test('QQWIRE-08 宿主真实边界接线：deny 群拒绝；lurkGroups 是旁观放行语义，不得反向禁用 sourced 回访', async () => {
  const deniedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const denied = await makeHarness(deniedDir, { participation: 1, allow: { groups: [], denyGroups: [G1] } });
  seedDueProposal(denied.bridge);
  await denied.bridge.start();
  try {
    await sleep(400);
    eq(denied.calls.sent.length, 0, 'denied group must not receive sourced proactive sends');
    eq(denied.bridge.initiativeDispatcher.stats().lastSkip, 'scope-denied');
  } finally {
    await denied.bridge.stop();
  }

  // lurkGroups = 未点名消息也投递的“旁观放行”，不是静默频道。允许的群必须照常收到 sourced 到期回访。
  const lurkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const lurk = await makeHarness(lurkDir, { participation: 1, allow: { groups: [G1], lurkGroups: [G1] } });
  seedDueProposal(lurk.bridge);
  await lurk.bridge.start();
  try {
    await waitFor(() => lurk.calls.sent.length === 1, { timeoutMs: 4000, message: 'ambient-enabled (lurkGroups) group must still receive the sourced followup' });
    eq(plainText(lurk.calls.sent[0].message), CONTENT);
  } finally {
    await lurk.bridge.stop();
  }
});

test('QQWIRE-09 真实 socialTopics 关闭讨论后：owner 正确关联，sourced 回访不发送', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const { bridge, calls } = await makeHarness(dir, { participation: 1, socialTopics: true });
  const key = `group:${G1}`;
  await bridge.start();
  try {
    // 1) 真实聊天回合 + 真实交付 => socialTopics 建立包含本条人类来源的话题
    const chat = await drive(bridge, rawGroup({ message_id: 'm-1', message: mentionText('我们来聊聊配装问题') }));
    ok(chat && chat.action !== 'dropped', `chat must be admitted: ${JSON.stringify(chat?.action ?? chat?.reason)}`);
    await waitFor(() => calls.turns.length === 1, { timeoutMs: 4000, message: 'topic-establishing chat turn' });
    await waitFor(() => calls.sent.length >= 1, { timeoutMs: 4000, message: 'topic-establishing reply' });
    const opened = bridge.socialTopics.snapshot(key, { userId: USER });
    eq(opened.topics.length >= 1, true, 'real bridge delivery must commit a social topic');

    // 2) 真实 bridge 事件关闭该讨论（引用原人类来源；控制事件不经模型）
    const closed = await drive(bridge, rawGroup({
      message_id: 'm-close',
      message: [{ type: 'reply', data: { id: 'm-1' } }, { type: 'text', data: { text: '这个话题到此为止' } }],
    }));
    eq(closed?.action, 'interaction-silence', `close-topic control must persist through the real bridge: ${JSON.stringify(closed)}`);
    const snapshot = bridge.socialTopics.snapshot(key, { userId: USER });
    eq(snapshot.topics.some((t) => t.closed === true), true, 'closed topic is visible with the correct owner');

    // 3) 已有真实到期来源的 sourced 回访：关闭后不得发送（旧代码 owner 传错 -> 永远看不到 closed）
    bridge.social.observe(socialEvent({ messageId: 'm-1', text: '我们来聊聊配装问题' }), { eligible: true });
    const source = bridge.social.normalizeSource(socialEvent({ messageId: 'm-1', text: '我们来聊聊配装问题' }));
    const proposal = bridge.social.proposeFollowup({
      source, content: CONTENT, kind: 'followup', dueAt: Date.now() - 1, expiresAt: Date.now() + 600000,
    });
    eq(proposal.accepted, true);
    await sleep(600);
    eq(calls.sent.filter((m) => plainText(m.message) === CONTENT).length, 0, 'closed discussion must block the sourced followup');
    eq(bridge.initiativeDispatcher.stats().lastSkip, 'topic-closed');
  } finally {
    await bridge.stop();
  }
});

test('QQWIRE-10 行为闸门真实接线：participation=0 不进行任何 sourced 主动发送', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const { bridge, calls } = await makeHarness(dir, { participation: 0 });
  seedDueProposal(bridge);
  await bridge.start();
  try {
    await sleep(500);
    eq(calls.sent.length, 0, 'participation=0 must prevent cold sourced followups');
    eq(bridge.initiativeDispatcher.stats().lastSkip, 'participation-0');
  } finally {
    await bridge.stop();
  }
});

test('QQWIRE-11 行为闸门真实接线：maxPerHour=0 保持零上限而非被钳成 1', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const { bridge, calls } = await makeHarness(dir, { participation: 1, maxPerHour: 0 });
  seedDueProposal(bridge);
  await bridge.start();
  try {
    await sleep(500);
    eq(calls.sent.length, 0, 'maxPerHour=0 must prevent cold sourced followups');
    eq(bridge.initiativeDispatcher.stats().lastSkip, 'hourly-cap');
  } finally {
    await bridge.stop();
  }
});

test('QQWIRE-12 共享预算：已发送的普通闲聊 markSpoke 到达小时上限后，冷启动回访被阻止', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const { bridge, calls } = await makeHarness(dir, { participation: 1, maxPerHour: 1 });
  await bridge.start();
  try {
    const ambient = await drive(bridge, rawGroup({ message_id: 'c-1', message: [{ type: 'text', data: { text: '今天打了三把都输了' } }] }));
    ok(ambient && ambient.action !== 'dropped', `ambient chat must be admitted: ${JSON.stringify(ambient?.action ?? ambient?.reason)}`);
    await waitFor(() => calls.turns.length === 1, { timeoutMs: 4000, message: 'ambient chat turn' });
    await waitFor(() => calls.sent.length === 1, { timeoutMs: 4000, message: 'ambient chat reply' });
    seedDueProposal(bridge);
    await sleep(600);
    eq(calls.sent.length, 1, 'ambient reply already consumed the hourly proactive budget');
    eq(calls.sent.filter((m) => plainText(m.message) === CONTENT).length, 0, 'cold followup blocked by shared hourly budget');
    eq(bridge.initiativeDispatcher.stats().lastSkip, 'hourly-cap');
  } finally {
    await bridge.stop();
  }
});

test('QQWIRE-13 冷启动 ACK 计入共享行为计数：随后的普通闲聊预算如实反映', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const { bridge, calls } = await makeHarness(dir, { participation: 1, maxPerHour: 1 });
  seedDueProposal(bridge);
  await bridge.start();
  try {
    await waitFor(() => calls.sent.length === 1, { timeoutMs: 4000, message: 'cold sourced followup' });
    eq(plainText(calls.sent[0].message), CONTENT);
    const ambient = await drive(bridge, rawGroup({ message_id: 'c-2', message: [{ type: 'text', data: { text: '今天打了三把都输了' } }] }));
    ok(ambient && ambient.action !== 'dropped', 'ambient message still admitted/observed');
    await sleep(400);
    eq(calls.turns.length, 0, 'ambient reply must respect the budget already consumed by the cold ACK');
    eq(calls.sent.length, 1, 'no extra ambient reply was delivered');
  } finally {
    await bridge.stop();
  }
});


// ── R2: outbound policy/formatting + post-ACK linkage ─────────────────────────────
function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function botSources(bridge, key, userId) {
  return bridge.socialTopics.snapshot(key, { userId }).topics.flatMap((t) => t.sources).filter((s) => s.kind === 'bot');
}
async function establishTopic(bridge, calls, messageId = 'm-1', text = '我们来聊聊配装问题') {
  const chat = await drive(bridge, rawGroup({ message_id: messageId, message: mentionText(text) }));
  ok(chat && chat.action !== 'dropped', `topic chat must be admitted: ${JSON.stringify(chat?.action ?? chat?.reason)}`);
  await waitFor(() => calls.turns.length >= 1, { timeoutMs: 4000, message: 'topic chat turn' });
  await waitFor(() => calls.sent.length >= 1, { timeoutMs: 4000, message: 'topic chat reply' });
  return { replyId: String(calls.sent.length), text };
}
function seedFromSource(bridge, messageId, text, content = CONTENT) {
  bridge.social.observe(socialEvent({ messageId, text }), { eligible: true });
  const source = bridge.social.normalizeSource(socialEvent({ messageId, text }));
  const proposal = bridge.social.proposeFollowup({
    source, content, kind: 'followup', dueAt: Date.now() - 1, expiresAt: Date.now() + 600000,
  });
  eq(proposal.accepted, true, `cold proposal accepted: ${JSON.stringify(proposal)}`);
  return proposal;
}
const initiativeStatus = (bridge, id) => bridge.social.initiative.get(id)?.status ?? 'missing';

test('QQWIRE-14 冷发 ACK 链接：context/recent 记录实际 ACK+清洗文本，社交链绑定真实来源与 owner', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const { bridge, calls } = await makeHarness(dir, { participation: 1, socialTopics: true });
  const key = `group:${G1}`;
  await bridge.start();
  try {
    await establishTopic(bridge, calls, 'm-1');
    const proposal = seedFromSource(bridge, 'm-1', '我们来聊聊配装问题');
    await waitFor(() => calls.sent.some((m) => plainText(m.message) === CONTENT), { timeoutMs: 4000, message: 'cold ACKed followup' });
    const coldIndex = calls.sent.findIndex((m) => plainText(m.message) === CONTENT);
    const ackId = String(coldIndex + 1);
    await waitFor(() => {
      const d = bridge.social.diagnostics();
      return d.initiative && bridge.initiativeDispatcher.stats().delivered === 1;
    }, { timeoutMs: 4000, message: 'cold ACK settled' });

    const ctx = bridge.context.snapshot(key, { userId: USER });
    const botTurn = ctx.recentTurns.find((t) => t.isBot && t.messageId === ackId && t.text === CONTENT);
    ok(botTurn, 'context must record the actual ACK id and actual sent text');
    const recentRows = bridge.recent.list(key, { limit: 20 });
    ok(recentRows.some((r) => r.dir === 'out' && r.text === CONTENT), 'recent out must record the actual sent text');
    const ownedSources = bridge.socialTopics.snapshot(key, { userId: USER }).topics.flatMap((t) => t.sources);
    const linked = ownedSources.find((s) => s.kind === 'bot' && s.messageId === ackId);
    ok(linked, 'social reference chain must contain the cold ACK');
    eq(linked.sourceMessageId, 'm-1', 'cold ACK must link to the genuine human source');
    eq(initiativeStatus(bridge, proposal.id), 'delivered');

    const foreign = bridge.socialTopics.recordBotReference({ key, userId: '40002', sourceMessageId: 'm-1', messageId: 'ack-foreign', text: 'x' });
    eq(foreign.ok, false, 'foreign owner cannot borrow the source');
    ok(['source-unknown', 'foreign-source'].includes(foreign.reason), `foreign owner reason: ${foreign.reason}`);
    eq(bridge.socialTopics.snapshot(key, { userId: '40002' }).topics.length, 0, 'owner scopes stay separate');

    const judgeBefore = calls.judge.length;
    const reply = await drive(bridge, rawGroup({
      message_id: 'r-1',
      message: [{ type: 'reply', data: { id: ackId } }, { type: 'text', data: { text: '继续聊配装' } }],
    }));
    ok(reply && reply.action !== 'dropped', `reply to the cold ACK must be admitted: ${JSON.stringify(reply?.action ?? reply?.reason)}`);
    await sleep(300);
    eq(calls.judge.length, judgeBefore + 1, 'reply gets its own intent pass, no old query replay');
    ok(bridge.context.snapshot(key, { userId: USER }).recentTurns.some((t) => t.replyTo === ackId), 'native reply-to ACK attribution is preserved');
    eq(bridge.initiativeDispatcher.stats().delivered, 1, 'no cold replay after the reply');
  } finally {
    await bridge.stop();
  }
});

test('QQWIRE-15 发送在途失效：撤回/关闭不会复活旧来源；真实发送仍作为 bot 输出记录', async () => {
  const recallDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const recallH = await makeHarness(recallDir, { participation: 1, socialTopics: true });
  await recallH.bridge.start();
  try {
    await establishTopic(recallH.bridge, recallH.calls, 'm-1');
    seedFromSource(recallH.bridge, 'm-1', '我们来聊聊配装问题');
    const pending = deferred();
    let inFlight = false;
    recallH.bridge.onebotApi.sendGroupMsg = async (groupId, message) => {
      recallH.calls.sent.push({ groupId: String(groupId), message });
      inFlight = true;
      return pending.promise;
    };
    await waitFor(() => inFlight, { timeoutMs: 4000, message: 'cold send in flight' });
    await recallH.bridge.onEvent(normalizeEvent({
      post_type: 'notice', notice_type: 'group_recall', group_id: Number(G1),
      user_id: Number(USER), message_id: 'm-1', self_id: Number(BOT),
    }, { selfId: BOT }));
    pending.resolve({ message_id: '9' });
    await waitFor(() => recallH.bridge.initiativeDispatcher.stats().delivered === 1, { timeoutMs: 4000, message: 'post-recall ACK settled' });
    const key = `group:${G1}`;
    ok(recallH.bridge.context.snapshot(key, { userId: USER }).recentTurns.some((t) => t.isBot && t.messageId === '9' && t.text === CONTENT), 'actual send remains recorded as bot output');
    eq(botSources(recallH.bridge, key, USER).some((s) => s.messageId === '9'), false, 'recalled source must not be resurrected as a verified reference');
    eq(recallH.bridge.social.diagnostics().initiative.proposals.find((p) => p.id === 'init-1')?.source?.recalled, true);
  } finally {
    await recallH.bridge.stop();
  }

  const closeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const closeH = await makeHarness(closeDir, { participation: 1, socialTopics: true });
  const key = `group:${G1}`;
  await closeH.bridge.start();
  try {
    await establishTopic(closeH.bridge, closeH.calls, 'm-1');
    seedFromSource(closeH.bridge, 'm-1', '我们来聊聊配装问题');
    const pending = deferred();
    let inFlight = false;
    closeH.bridge.onebotApi.sendGroupMsg = async (groupId, message) => {
      closeH.calls.sent.push({ groupId: String(groupId), message });
      inFlight = true;
      return pending.promise;
    };
    await waitFor(() => inFlight, { timeoutMs: 4000, message: 'cold send in flight' });
    const closed = await drive(closeH.bridge, rawGroup({
      message_id: 'm-close2',
      message: [{ type: 'reply', data: { id: 'm-1' } }, { type: 'text', data: { text: '这个话题到此为止' } }],
    }));
    eq(closed?.action, 'interaction-silence', 'close control persists while the send is in flight');
    pending.resolve({ message_id: '10' });
    await waitFor(() => closeH.bridge.initiativeDispatcher.stats().delivered === 1, { timeoutMs: 4000, message: 'post-close ACK settled' });
    const snapshot = closeH.bridge.socialTopics.snapshot(key, { userId: USER });
    eq(snapshot.topics.some((t) => t.closed === true), true, 'closed topic stays closed');
    eq(botSources(closeH.bridge, key, USER).some((s) => s.messageId === '10'), false, 'closed topic must not be reopened or given a verified ACK source');
    ok(closeH.bridge.context.snapshot(key, { userId: USER }).recentTurns.some((t) => t.isBot && t.messageId === '10' && t.text === CONTENT), 'actual send remains recorded as bot output');
  } finally {
    await closeH.bridge.stop();
  }
});

test('QQWIRE-16 未知 ACK：不产生上下文/引用，不重试', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const { bridge, calls } = await makeHarness(dir, { participation: 1, socialTopics: true });
  const key = `group:${G1}`;
  await bridge.start();
  try {
    await establishTopic(bridge, calls, 'm-1');
    const proposal = seedFromSource(bridge, 'm-1', '我们来聊聊配装问题');
    const botBefore = botSources(bridge, key, USER).length;
    let attempts = 0;
    bridge.onebotApi.sendGroupMsg = async (groupId, message) => {
      attempts += 1;
      calls.sent.push({ groupId: String(groupId), message });
      return {};
    };
    await waitFor(() => initiativeStatus(bridge, proposal.id) === 'held', { timeoutMs: 4000, message: 'unknown ACK persisted as held' });
    await sleep(400);
    eq(attempts, 1, 'unknown ACK must never be retried');
    eq(bridge.context.snapshot(key, { userId: USER }).recentTurns.some((t) => t.isBot && t.text === CONTENT), false, 'no phantom conversation output');
    eq(botSources(bridge, key, USER).length, botBefore, 'no verified reference from unknown ACK');
    eq(initiativeStatus(bridge, proposal.id), 'held');
  } finally {
    await bridge.stop();
  }
});

test('QQWIRE-17 冷发出站策略：敏感词/配置密钥/CQ 控制符清洗；被拒绝不触达 transport 且终态', async () => {
  const sensitiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const sensitiveH = await makeHarness(sensitiveDir, { participation: 1, voice: { sensitivePatterns: ['机密词'] } });
  const sensitiveProposal = seedDueProposal(sensitiveH.bridge, { content: '回访 机密词 内容' });
  await sensitiveH.bridge.start();
  try {
    await waitFor(() => initiativeStatus(sensitiveH.bridge, sensitiveProposal.id) === 'rejected', { timeoutMs: 4000, message: 'sensitive content rejected' });
    await sleep(400);
    eq(sensitiveH.calls.sent.length, 0, 'sensitive content must never call the transport');
    eq(sensitiveH.bridge.initiativeDispatcher.stats().rejected, 1);
    eq(sensitiveH.bridge.initiativeDispatcher.stats().failed, 0, 'policy rejection is terminal, not a retry loop');
  } finally {
    await sensitiveH.bridge.stop();
  }

  const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const secretH = await makeHarness(secretDir, { participation: 1 });
  const secretProposal = seedDueProposal(secretH.bridge, { content: '回访 凭证 tok-1234567890 结束' });
  await secretH.bridge.start();
  try {
    await waitFor(() => initiativeStatus(secretH.bridge, secretProposal.id) === 'rejected', { timeoutMs: 4000, message: 'configured secret rejected' });
    await sleep(300);
    eq(secretH.calls.sent.length, 0, 'configured bridge secrets must never be sent');
  } finally {
    await secretH.bridge.stop();
  }

  const cleanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const cleanH = await makeHarness(cleanDir, { participation: 1 });
  seedDueProposal(cleanH.bridge, { content: '之前**那个**配装问题[CQ:face,id=1]后来\u0007怎么样了' });
  await cleanH.bridge.start();
  try {
    await waitFor(() => cleanH.calls.sent.length === 1, { timeoutMs: 4000, message: 'sanitized cold send' });
    const message = cleanH.calls.sent[0].message;
    eq(message.length, 1, 'one bounded message only');
    eq(message[0].type, 'text');
    eq(message[0].data.text, '之前那个配装问题后来怎么样了', 'CQ/control/Markdown stripped while meaning is retained');
    const key = `group:${G1}`;
    ok(cleanH.bridge.context.snapshot(key, { userId: USER }).recentTurns.some((t) => t.isBot && t.text === '之前那个配装问题后来怎么样了'), 'context stores the actual sanitized sent text');
  } finally {
    await cleanH.bridge.stop();
  }

  const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqwire-'));
  const plainH = await makeHarness(plainDir, { participation: 1 });
  seedDueProposal(plainH.bridge);
  await plainH.bridge.start();
  try {
    await waitFor(() => plainH.calls.sent.length === 1, { timeoutMs: 4000, message: 'plain cold send' });
    eq(plainText(plainH.calls.sent[0].message), CONTENT, 'allsafe normal text is delivered unchanged');
  } finally {
    await plainH.bridge.stop();
  }
});

test('QQWIRE-18 引用记录持久化失败如实暴露，且碰撞/缺失来源 fail-closed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-ref-'));
  const failingFs = Object.create(fs);
  failingFs.writeFileSync = () => { throw new Error('disk full'); };
  const topics = createSocialTopics({ file: path.join(dir, 'social-topics.json'), fsImpl: failingFs, botUserId: BOT });
  const key = `group:${G1}`;
  topics.observe({ kind: 'group', key, userId: USER, groupId: G1, messageId: 'm-77', text: '真实来源', time: Date.now(), mentionedSelf: true, mentionedOthers: false, atList: [], imageFiles: [] }, { eligible: true });
  const r = topics.recordBotReference({ key, userId: USER, sourceMessageId: 'm-77', messageId: 'ack-77', text: 'bot text' });
  eq(r.ok, true, 'in-memory reference attaches');
  eq(r.persisted, false, 'persistence failure is reported honestly, not claimed durable');
  topics.observe({ kind: 'group', key, userId: USER, groupId: G1, messageId: 'm-78', text: '另一个来源', time: Date.now(), mentionedSelf: true, mentionedOthers: false, atList: [], imageFiles: [] }, { eligible: true });
  const collision = topics.recordBotReference({ key, userId: USER, sourceMessageId: 'm-78', messageId: 'ack-77', text: 'bot text' });
  eq(collision.ok, false);
  eq(collision.reason, 'ack-collision');
  const missing = topics.recordBotReference({ key, userId: USER, sourceMessageId: 'm-99', messageId: 'ack-99', text: 'bot text' });
  eq(missing.ok, false);
  eq(missing.reason, 'source-unknown');
});

await runAll();
