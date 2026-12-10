// FUNCTIONAL-RELEASE-24 Phase B — minimal REAL createBridge OFFLINE coexistence coverage.
//
// Candidate addition for Main promotion. Every intended flag is ON together:
//   social.enabled + social.analysis.enabled + social.initiative.enabled,
//   socialTopics.enabled, deliveryRecovery.enabled, offlineRecovery.enabled.
// Only injected fake external transport (DSH session seams, OneBot send, analyzer) and an
// ephemeral loopback agent-API server owned by this test are used: no real model/tool/
// platform/QQ/DSH/network call and no benchmark/capacity work.
//
// PB-COEX-1: a CONFIRMED query delivered as a tool result keeps its request ownership and
//            ACK attribution while social analysis/initiative are enabled, and the
//            discretionary affect/style/initiative hints never gate the query path.
// PB-COEX-2: a forgotten claim and a corrected claim are suppressed (masked) in prompts and
//            offline/recovery background, while another member's valid query is delivered
//            with its own owner/ACK and is not dropped.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, ok, eq, includes, notIncludes, waitFor, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';
import { normalizeEvent } from '../../src/onebot/events.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PERSONA_FILE = fs.existsSync(path.join(ROOT, 'persona/鲸鱼娘/persona.md'))
  ? path.join(ROOT, 'persona/鲸鱼娘/persona.md')
  : path.join(ROOT, '..', 'persona/鲸鱼娘/persona.md');
const G1 = '20001';
const K = `group:${G1}`;
const ASYNC_TIMEOUT = 5000;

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
    await Promise.all(servers.filter((server) => server.listening).map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

/** Real createBridge with ALL intended flags enabled; fake external transport only. */
async function makeHarness(dir) {
  const [onebotPort, agentPort] = await freePorts();
  const config = {
    dsh: { sessionCwd: path.join(dir, 'state'), turnTimeoutMs: 3000 },
    onebot: {
      accessToken: 'tok-1234567890', inboundToken: 'inb-1234567890', selfId: '10001',
      httpUrl: 'http://127.0.0.1:1', listenPort: onebotPort,
    },
    backend: { enabled: false, wsToken: 'wst-1234567890', baseUrl: 'http://127.0.0.1:1' },
    voice: { personaFile: PERSONA_FILE },
    agentApi: { host: '127.0.0.1', port: agentPort },
    allow: {
      groups: [G1], private: [], denyGroups: [], denyPrivate: [], denyUsers: [],
      allowAllWhenEmpty: false, lurkGroups: [], commandsWithoutMention: true,
    },
    knowledge: { enabled: true, file: path.join(dir, 'state', 'knowledge.json'), maxEntries: 100 },
    stickers: { enabled: true, dir: path.join(dir, 'stickers'), autoCollect: false, autoMaxBytes: 1048576 },
    socialTopics: { enabled: true },
    deliveryRecovery: { enabled: true },
    offlineRecovery: { enabled: true },
    social: {
      enabled: true,
      stateDir: path.join(dir, 'state', 'social'),
      analysis: { enabled: true, preset: 'qq-social', timeoutMs: 2000, maxRounds: 20 },
      initiative: { enabled: true, followupDelayMs: 1, followupTtlMs: 600000, maxPending: 8 },
      styleFeedback: { enabled: true },
      stickerConsent: { enabled: true },
      personaInterests: [{ topic: '战舰世界', weight: 0.6 }],
    },
  };
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state', 'behavior.json'), JSON.stringify({
    participation: 0, maxReplyMessages: 3, cooldownSec: 0, maxPerHour: 240,
    followCooldownSec: 0, engagementWindowSec: 0,
  }));
  fs.mkdirSync(path.join(dir, 'stickers'), { recursive: true });
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

  const calls = { turns: [], sent: [], retired: [], analyses: [] };
  const analyzer = {
    async analyze({ key, text }) {
      calls.analyses.push({ key, text });
      const like = /喜欢|爱/.test(String(text)) && !/忘/.test(String(text));
      return {
        ok: true,
        degraded: false,
        analysis: {
          facts: like ? [{ text: String(text).slice(0, 80), category: 'preference', truthKind: 'self-report' }] : [],
          emotion: null, topic: null, styleHints: ['短句'],
        },
      };
    },
    stats: () => ({ attempted: calls.analyses.length, completed: calls.analyses.length, failed: 0, invalid: 0 }),
    close: async () => {},
  };
  let turnImpl = async (input) => {
    calls.turns.push({ key: input.key, prompt: input.prompt, message: input.message, request: input.request });
    return { text: '好呀', toolSent: 0 };
  };
  const bridge = await createBridge({
    configPath,
    deps: {
      turnRunner: async (input) => turnImpl(input),
      intentJudge: async (input) => JSON.stringify({
        kind: /[？?]|查|面板|ww/i.test(String(input?.message?.text ?? '')) ? 'query' : 'chat',
      }),
      socialAnalyzer: analyzer,
      history: { list: async () => [], unread: async () => [], markRead: async () => 0 },
      health: async () => ({ ok: true }),
    },
  });
  // fake external transport only
  bridge.sessions.ensure = async (key) => `sess-${key}`;
  bridge.sessions.deliver = async () => ({ ok: true, submission: 'accepted' });
  bridge.sessions.retire = async (key, options) => { calls.retired.push({ key, options }); return { retired: true, reason: 'retired' }; };
  bridge.sessions.isolateForRecovery = () => true;
  bridge.sessions.dropPending = () => 0;
  bridge.stream.connect = async () => {};
  bridge.onebotApi.sendGroupMsg = async (groupId, message) => {
    calls.sent.push({ groupId, message });
    return { message_id: `ack-${calls.sent.length}` };
  };
  bridge.onebotApi.sendPrivateMsg = async (userId, message) => {
    calls.sent.push({ userId, message });
    return { message_id: `ack-${calls.sent.length}` };
  };
  return { bridge, calls, setTurn: (fn) => { turnImpl = fn; } };
}

const msg = (patch = {}) => {
  const { text, message, groupId, userId, messageId, ...rest } = patch;
  return {
    post_type: 'message', message_type: 'group', self_id: 10001, group_id: groupId ?? G1,
    user_id: userId ?? '30001', message_id: messageId ?? '1',
    message: message ?? [{ type: 'text', data: { text: text ?? '你好' } }],
    ...rest,
  };
};
const mention = (text) => [{ type: 'at', data: { qq: 10001 } }, { type: 'text', data: { text } }];
const drive = (bridge, raw) => bridge.onEvent(normalizeEvent(raw, { selfId: '10001' }));

test('PB-COEX-1 全开特征：已确认查询的工具结果保留发起人归属与 ACK，分析/主动不门控查询', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-coex1-'));
  const { bridge, calls, setTurn } = await makeHarness(dir);
  try {
    eq(bridge.social.enabled, true, 'social 必须启用');
    eq(bridge.social.diagnostics().analysis.enabled, true, '分析必须启用');
    eq(bridge.social.diagnostics().initiative.writable, true, '主动状态必须可写');
    ok(bridge.socialTopics && typeof bridge.socialTopics.assertAllowed === 'function', 'socialTopics 必须启用');
    ok(bridge.deliveryJournal && typeof bridge.deliveryJournal.hasAcknowledgement === 'function', 'deliveryRecovery 必须启用');
    ok(bridge.offlineWork, 'offlineRecovery 必须启用');

    // A pending claim makes the initiative layer produce a real source-backed followup proposal.
    await drive(bridge, msg({ message_id: 'pb1-seed', userId: '30001', text: '明天我要考试' }));
    await bridge.social.drain();
    ok(bridge.social.diagnostics().initiative.pending >= 1, '真实来源应产生有条件回访提议');

    await bridge.start();
    const agentPort = bridge.agentApiServer.address().port;
    const sentBefore = calls.sent.length;
    let capturedRequest = null;
    let toolResponse = null;
    setTurn(async (input) => {
      capturedRequest = input.request;
      calls.turns.push({ key: input.key, prompt: input.prompt, message: input.message, request: input.request });
      const res = await fetch(`http://127.0.0.1:${agentPort}/agent/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agent-call': '1', 'x-agent-token': input.request.token },
        body: JSON.stringify({ key: K, messages: ['今汐面板：攻击 1234，暴击 70%'] }),
      });
      toolResponse = { status: res.status, body: await res.json() };
      return { toolSent: 1, command: 'ww今汐面板' };
    });

    const result = await drive(bridge, msg({ message_id: 'pb1-query', userId: '30001', text: 'ww今汐面板' }));
    eq(result.action, 'tool-sent', '工具已发消息时应如实报告 tool-sent');
    ok(capturedRequest, '查询必须携带真实请求所有权');
    eq(capturedRequest.key, K);
    eq(capturedRequest.message.userId, '30001', '发起人归属保持');
    ok(Object.isFrozen(capturedRequest), '请求对象必须保持冻结');
    eq(toolResponse.status, 200, '工具发送应成功');
    eq(toolResponse.body.ok, true);
    const sentIds = Array.isArray(toolResponse.body.sent) ? toolResponse.body.sent : [];
    ok(sentIds.length >= 1, '工具结果必须取得平台 ACK');
    for (const ack of sentIds) ok(bridge.deliveryJournal.hasAcknowledgement(K, String(ack)), 'ACK 必须归属到原请求的消息账本');
    eq(calls.sent.length - sentBefore, sentIds.length, '工具结果只发送一次，社交层不得补发聊天文本');
    const queryPrompt = calls.turns.at(-1).prompt;
    notIncludes(queryPrompt, '【回访】', '查询不得注入回访提示');
    notIncludes(queryPrompt, '【情绪建议】', '查询不得被情绪门控');
    notIncludes(queryPrompt, '【风格建议】', '查询不得被风格门控');
    eq(bridge.requests.current(K), null, '回合结束后不得残留当前请求');
    const replay = await fetch(`http://127.0.0.1:${agentPort}/agent/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agent-call': '1', 'x-agent-token': capturedRequest.token },
      body: JSON.stringify({ key: K, messages: ['重复结果'] }),
    });
    const replayBody = await replay.json();
    eq(replay.status, 401, '已结束请求的令牌不得再授权发送');
    eq(replayBody?.error?.code, 'AGENT_TOKEN_INVALID');
    eq(calls.sent.length - sentBefore, sentIds.length, '过期令牌不得产生新的平台发送');
    ok(calls.analyses.length >= 1, '启用分析时真实分析传输应被调用（假传输）');
    ok(bridge.social.diagnostics().analysis.completed >= 1, '分析层在真实装配中应完成观察');
  } finally {
    await bridge.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PB-COEX-2 全开特征：遗忘/更正来源被屏蔽，另一成员的查询不被丢弃并保留自身 ACK', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-coex2-'));
  const { bridge, calls, setTurn } = await makeHarness(dir);
  try {
    eq(bridge.social.enabled, true);
    ok(bridge.offlineWork && bridge.deliveryJournal, '离线/恢复层必须同时启用');

    // A: pending claim (initiative proposal) + a fact + a fact that is later corrected.
    await drive(bridge, msg({ message_id: 'pb2-pending', userId: '30001', text: '明天我要考试' }));
    await drive(bridge, msg({ message_id: 'pb2-tea', userId: '30001', text: '我喜欢红茶' }));
    await drive(bridge, msg({ message_id: 'pb2-cam', userId: '30001', text: '我想买一台相机' }));
    await bridge.social.drain();
    await waitFor(() => bridge.social.diagnostics().initiative.pending >= 1, { timeoutMs: ASYNC_TIMEOUT });
    ok(bridge.social.diagnostics().analysis.completed >= 1, '分析层在真实装配中应完成观察');

    // A forgets the tea claim; the correction supersedes the pending purchase claim.
    await drive(bridge, msg({ message_id: 'pb2-forget', userId: '30001', text: '忘掉红茶' }));
    await drive(bridge, msg({ message_id: 'pb2-correct', userId: '30001', text: '我说错了，我想买一台镜头' }));
    await bridge.social.drain();
    await waitFor(() => bridge.social.sessionInvalidations({}).filter((s) => !s.consumed).length === 0, {
      timeoutMs: ASYNC_TIMEOUT, message: '更正/遗忘退役应确认',
    });

    // B (another member) still gets a real query through after the retirement.
    const sentBefore = calls.sent.length;
    let reqB = null;
    setTurn(async (input) => {
      reqB = input.request;
      calls.turns.push({ key: input.key, prompt: input.prompt, message: input.message, request: input.request });
      return { text: '今汐面板攻击 1234', toolSent: 0 };
    });
    const turnB = await drive(bridge, msg({ message_id: 'pb2-query', userId: '30002', text: '查一下今汐面板' }));
    eq(turnB.action, 'replied', '另一成员的有效查询必须被正常回复');
    ok(reqB && reqB.message.userId === '30002', '另一成员查询必须保留自己的发起人归属');
    eq(bridge.requests.delivered(reqB), 1, '另一成员查询必须取得唯一 ACK');
    eq(calls.sent.length - sentBefore, 1, '查询回复只发送一次');
    includes(JSON.stringify(calls.sent.at(-1).message), '今汐面板', '回复内容来自该成员自己的查询');

    // A's full prompt suppresses forgotten/corrected values, including offline/recovery background.
    const promptA = bridge.orchestrator.buildPrompt({
      key: K, token: 't', decision: { layer: 'L3', hint: '', candidates: [] },
      message: { text: '再查一下', userId: '30001', groupId: G1, messageId: 'pb2-a-new', images: [], atList: [] },
      intent: { kind: 'query' },
      offlineBackground: [
        { messageId: 'pb2-tea', userId: '30001', text: '我喜欢红茶', isBot: false },
        { messageId: 'pb2-cam', userId: '30001', text: '我想买一台相机', isBot: false },
      ],
    });
    notIncludes(promptA, '红茶', '被遗忘来源不得出现在完整提示/离线背景');
    notIncludes(promptA, '一台相机', '被更正来源的旧值不得出现在完整提示/离线背景');
    // B's own offline/recovery background is not over-masked by A's controls.
    const promptB = bridge.orchestrator.buildPrompt({
      key: K, token: 't', decision: { layer: 'L3', hint: '', candidates: [] },
      message: { text: '再查一下', userId: '30002', groupId: G1, messageId: 'pb2-b-new', images: [], atList: [] },
      intent: { kind: 'query' },
      offlineBackground: [{ messageId: 'pb2-query', userId: '30002', text: '查一下今汐面板', isBot: false }],
    });
    includes(promptB, '今汐', '另一成员自己的有效背景必须保留');
    // The real initiative proposal from A's pending claim survives unrelated forget/correction.
    ok(bridge.social.diagnostics().initiative.pending >= 1, '有真实来源的未结事项不得因无关遗忘/更正丢失');
  } finally {
    await bridge.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await runAll();
