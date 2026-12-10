// FUNCTIONAL-RUNTIME-23 revision04 — actual cross-layer coverage for the two Main final defects:
// (1) acknowledged forget + reopen must sanitize SERIALIZED query provenance/derived fields before
//     they reach prompts, while another member's valid references/history stay intact;
// (2) mere existing participant message IDs are not event-specific attestation — only genuine own
//     affirmative event assertions can establish confirmed shared experience (via the REAL analyzer
//     transport, not just an already-structured direct fake).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, ok, eq, includes, notIncludes, waitFor, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';
import { createSocialRuntime } from '../../src/social/runtime.js';
import { createDshSocialAnalyzer } from '../../src/dsh/social.js';
import { normalizeEvent } from '../../src/onebot/events.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PERSONA_FILE = path.join(ROOT, 'persona/鲸鱼娘/persona.md');
const G1 = '20001', K = `group:${G1}`;

async function freePorts(n = 2) {
  const { createServer } = await import('node:net');
  const servers = [], ports = [];
  try {
    for (let i = 0; i < n; i += 1) {
      const s = createServer(); servers.push(s);
      await new Promise((res, rej) => { s.once('error', rej); s.listen(0, '127.0.0.1', res); });
      ports.push(s.address().port);
    }
    return ports;
  } finally {
    await Promise.all(servers.filter((s) => s.listening).map((s) => new Promise((r) => s.close(r))));
  }
}

async function makeHarness(dir, opts = {}) {
  const [onebotPort, agentPort] = await freePorts();
  const config = {
    dsh: { sessionCwd: path.join(dir, 'state'), turnTimeoutMs: 3000 },
    onebot: { accessToken: 'tok-1234567890', inboundToken: 'inb-1234567890', selfId: '10001', httpUrl: 'http://127.0.0.1:1', listenPort: onebotPort },
    backend: { enabled: false, wsToken: 'wst-1234567890', baseUrl: 'http://127.0.0.1:1' },
    voice: { personaFile: PERSONA_FILE },
    agentApi: { host: '127.0.0.1', port: agentPort },
    allow: { groups: [G1], private: [], denyGroups: [], denyPrivate: [], denyUsers: [], allowAllWhenEmpty: false, lurkGroups: [], commandsWithoutMention: true },
    stickers: { enabled: true, dir: path.join(dir, 'stickers'), autoCollect: false, autoMaxBytes: 1048576 },
    socialTopics: { enabled: false }, deliveryRecovery: { enabled: false }, offlineRecovery: { enabled: false },
    social: {
      enabled: true, stateDir: path.join(dir, 'state', 'social'),
      analysis: { enabled: false, preset: 'qq-social', timeoutMs: 2000, maxRounds: 20 },
      initiative: { enabled: false }, styleFeedback: { enabled: true }, stickerConsent: { enabled: true }, personaInterests: [],
    },
    ...(opts.config ?? {}),
  };
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state', 'behavior.json'), JSON.stringify({ participation: 0, maxReplyMessages: 3, cooldownSec: 0, maxPerHour: 240, followCooldownSec: 0, engagementWindowSec: 0 }));
  fs.mkdirSync(path.join(dir, 'stickers'), { recursive: true });
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  const calls = { turns: [], sent: [], retired: [] };
  const bridge = await createBridge({
    configPath,
    deps: {
      turnRunner: async (input) => { calls.turns.push({ key: input.key, prompt: input.prompt, message: input.message }); return { text: '好呀', toolSent: 0 }; },
      intentJudge: async (input) => JSON.stringify({ kind: /[？?]|查|面板/.test(String(input?.message?.text ?? '')) ? 'query' : 'chat' }),
      socialAnalyzer: opts.analyzer ?? null,
      history: { list: async () => [], unread: async () => [], markRead: async () => 0 },
      health: async () => ({ ok: true }),
    },
  });
  bridge.sessions.ensure = async (key) => `sess-${key}`;
  bridge.sessions.deliver = async () => ({ ok: true, submission: 'accepted' });
  bridge.sessions.retire = async (key, o) => { calls.retired.push({ key, options: o }); return { retired: true, reason: 'retired' }; };
  bridge.stream.connect = async () => {};
  bridge.onebotApi.sendGroupMsg = async (groupId, message) => { calls.sent.push({ groupId, message }); return { message_id: calls.sent.length }; };
  bridge.onebotApi.sendPrivateMsg = async (userId, message) => { calls.sent.push({ userId, message }); return { message_id: calls.sent.length }; };
  return { bridge, calls };
}

const drive = (bridge, raw) => bridge.onEvent(normalizeEvent(raw, { selfId: '10001' }));
const msg = (patch = {}) => {
  const { text, message, groupId, ...rest } = patch;
  return {
    post_type: 'message', message_type: 'group', self_id: 10001, group_id: groupId ?? G1,
    user_id: '30001', message_id: '1',
    message: message ?? [{ type: 'text', data: { text: text ?? '你好' } }],
    ...rest,
  };
};
const mention = (text) => [{ type: 'at', data: { qq: 10001 } }, { type: 'text', data: { text } }];

test('R4-CL1 真实装配：遗忘+清理后完整提示不泄漏；另一成员自己的历史/查询内容保留', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev04-cl1-'));
  const { bridge, calls } = await makeHarness(dir);
  // A 的事实 + A 的查询（真实 context 历史）
  await drive(bridge, msg({ message_id: 'a-fact', text: '我喜欢红茶' }));
  await bridge.social.drain();
  await drive(bridge, msg({ message_id: 'a-q1', message: mention('查一下面板') }));
  await waitFor(() => calls.turns.length >= 1);
  includes(calls.turns.at(-1).prompt, '红茶', '前置：事实确在完整提示中');
  // B 自己的历史（与 A 无关）
  await drive(bridge, msg({ message_id: 'b-own', user_id: '30002', text: '我在打今汐' }));
  await bridge.social.drain();
  // A 遗忘 + 清理确认
  await drive(bridge, msg({ message_id: 'a-forget', text: '忘掉红茶' }));
  await waitFor(() => bridge.social.sessionInvalidations({}).filter((s) => !s.consumed).length === 0, { message: '清理应确认' });
  // A 的完整提示（真实 context snapshot）不再含被遗忘内容
  const aPrompt = bridge.orchestrator.buildPrompt({
    key: K, token: 't', decision: { layer: 'L3', hint: '', candidates: [] },
    message: { text: '再查一下', userId: '30001', groupId: G1, messageId: 'a-q2', images: [], atList: [] },
    intent: { kind: 'query' },
  });
  notIncludes(aPrompt, '红茶', '完整提示不得再泄漏被遗忘来源');
  // B 的提示保留 B 自己的历史（不整片删除无关成员内容）
  const contextTurn = bridge.context.snapshot(K, { userId: '30002' });
  ok(JSON.stringify(contextTurn.recentTurns ?? []).includes('我在打今汐'), '前置：B 的历史仍在 context');
  await bridge.stop();
});

test('R4-CL2 序列化查询引用在 ACK+reopen 后仍被过滤；另一成员的有效引用/命令保留', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev04-cl2-'));
  const { bridge } = await makeHarness(dir);
  await drive(bridge, msg({ message_id: 'm-original', text: '记住，我喜欢红茶' }));
  await bridge.social.drain();
  await drive(bridge, msg({ message_id: 'm-forget', text: '忘掉红茶' }));
  await waitFor(() => bridge.social.sessionInvalidations({}).filter((s) => !s.consumed).length === 0);
  await bridge.stop();
  // reopen：持久隐私义务 + 序列化查询状态过滤（真实 orchestrator+facade 路径）
  const reopened = await makeHarness(dir);
  const retainedMine = {
    recentTurns: [{ messageId: 'm-original', userId: '30001', text: '我喜欢红茶' }],
    lastDomain: 'ww', lastCommand: 'ww面板', subject: { role: '红茶' }, roles: ['红茶'], servers: ['红茶'],
    pendingClarify: '你提到红茶，是这个意思吗',
    pendingQuestions: [{ id: 'q-红茶', text: '红茶?' }],
    queryTopic: {
      status: 'awaiting', inputSources: [{ key: K, userId: '30001', kind: 'message', messageId: 'm-original', text: '我喜欢红茶' }],
      question: '关于红茶的问题', pendingClarify: '红茶吗',
    },
  };
  const promptFor = (view, messageId, userId = '30001') => reopened.bridge.orchestrator.buildPrompt({
    key: K, token: 't', decision: { layer: 'L3', hint: '', candidates: [] },
    message: { text: '再查一下', userId, groupId: G1, messageId, images: [], atList: [] },
    intent: { kind: 'query' },
    request: { key: K, message: { userId } },
    ...(view ? { offlineBackground: view.recentTurns } : {}),
  });
  const origSnapshot = reopened.bridge.queryTopics.snapshot;
  let minePrompt;
  try {
    reopened.bridge.queryTopics.snapshot = () => retainedMine;
    minePrompt = promptFor(null, 'a-new');
  } finally {
    reopened.bridge.queryTopics.snapshot = origSnapshot;
  }
  notIncludes(minePrompt, '红茶', 'reopen 后序列化 queryTopic/inputSources/question/pendingClarify 不得再泄漏');
  // 另一成员自己的有效引用/命令不被误删
  const retainedOther = {
    recentTurns: [],
    lastDomain: 'ww', lastCommand: 'ww面板', subject: { role: '今汐' },
    queryTopic: { status: 'awaiting', inputSources: [{ key: K, userId: '30002', kind: 'message', messageId: 'b-source', text: '查今汐面板' }], question: '查询今汐面板' },
  };
  let otherPrompt;
  try {
    reopened.bridge.queryTopics.snapshot = () => retainedOther;
    otherPrompt = promptFor(null, 'b-new', '30002');
  } finally {
    reopened.bridge.queryTopics.snapshot = origSnapshot;
  }
  includes(otherPrompt, '今汐'); // 另一成员的有效查询内容保留
  await reopened.bridge.stop();
});

test('R4-CL3 真实分析传输：任意真实消息 ID 不构成事件证言；真实肯定自述仍可 confirmed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev04-cl3-'));
  const judge = async () => JSON.stringify({
    facts: [], emotion: null, topic: null, styleHints: [],
    event: { title: '一起打深渊', participants: ['30001', '30002'], attestationMessageIds: ['real-a', 'real-b'] },
  });
  const analyzer = createDshSocialAnalyzer({ judge, log: { info() {}, warn() {}, debug() {}, audit() {} } });
  const makeRuntime = (stateDir) => createSocialRuntime({
    config: { social: { enabled: true, stateDir, analysis: { enabled: true, preset: 'qq-social', timeoutMs: 2000 }, initiative: { enabled: false }, styleFeedback: { enabled: true }, stickerConsent: { enabled: true }, personaInterests: [] }, dsh: { sessionCwd: dir }, allow: { denyUsers: [] } },
    log: { info() {}, warn() {}, debug() {}, audit() {} }, botUserId: '10001', analyzer,
  });
  const ev = (id, uid, text) => ({ key: K, userId: uid, groupId: G1, messageId: id, text, time: null });
  // 否定/无关消息：不得制造 confirmed 或 sharedEvents
  const r1 = makeRuntime(path.join(dir, 'neg-social'));
  r1.observe(ev('real-a', '30001', '我今天一直在睡觉'), { eligible: true });
  r1.observe(ev('real-b', '30002', '我没有打游戏，也没参加深渊'), { eligible: true });
  await r1.drain();
  ok(!r1.diagnostics().events.some((v) => v.truthKind === 'confirmed'), '任意真实消息 ID 不得制造 confirmed 经历');
  for (const uid of ['30001', '30002']) eq(r1.relationshipView(K, uid).familiarity.evidence.sharedEvents, 0, '无关消息不得计入共同经历证据');
  // 真实肯定自述：confirmed + 共享经历证据
  const r2 = makeRuntime(path.join(dir, 'pos-social'));
  r2.observe(ev('real-a', '30001', '我们昨天一起打了深渊'), { eligible: true });
  r2.observe(ev('real-b', '30002', '对，我们昨天一起打了深渊'), { eligible: true });
  await r2.drain();
  ok(r2.diagnostics().events.some((v) => v.truthKind === 'confirmed'), '真实肯定自述必须能建立 confirmed 共同经历');
  for (const uid of ['30001', '30002']) ok(r2.relationshipView(K, uid).familiarity.evidence.sharedEvents > 0, '真实证言应计入共享经历');
});

await runAll();
