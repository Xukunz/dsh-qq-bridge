// FUNCTIONAL-RUNTIME-23 revision03 — cross-layer regressions for review02 seams R2/S1/S2/S3/S4
// (tests/social/revision03-seams.test.mjs). Real createBridge / real transport paths; runtime fakes only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, ok, eq, includes, notIncludes, waitFor, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';
import { createDshSocialAnalyzer } from '../../src/dsh/social.js';
import { createSocialRuntime } from '../../src/social/runtime.js';
import { normalizeEvent } from '../../src/onebot/events.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PERSONA_FILE = path.join(ROOT, 'persona/鲸鱼娘/persona.md');
const G1 = '20001', G2 = '20002', K = `group:${G1}`;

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
    // 必须指向无效地址：不写 baseUrl 会落到默认 3080（用户真实的 DSH 工作台），每跑一次就登记一批 state 工作区。
    dsh: { baseUrl: 'http://127.0.0.1:1', sessionCwd: path.join(dir, 'state'), turnTimeoutMs: 3000 },
    onebot: { accessToken: 'tok-1234567890', inboundToken: 'inb-1234567890', selfId: '10001', httpUrl: 'http://127.0.0.1:1', listenPort: onebotPort },
    backend: { enabled: false, wsToken: 'wst-1234567890', baseUrl: 'http://127.0.0.1:1' },
    voice: { personaFile: PERSONA_FILE },
    agentApi: { host: '127.0.0.1', port: agentPort },
    allow: { groups: [G1, G2], private: [], denyGroups: [], denyPrivate: [], denyUsers: [], allowAllWhenEmpty: false, lurkGroups: [], commandsWithoutMention: true },
    stickers: { enabled: true, dir: path.join(dir, 'stickers'), autoCollect: false, autoMaxBytes: 1048576 },
    socialTopics: { enabled: false }, deliveryRecovery: { enabled: false }, offlineRecovery: { enabled: false },
    social: {
      enabled: true, stateDir: path.join(dir, 'state', 'social'),
      analysis: { enabled: opts.analysis !== false, preset: 'qq-social', timeoutMs: 2000, maxRounds: 20 },
      initiative: { enabled: opts.initiative !== false, followupDelayMs: 1, followupTtlMs: 600000, maxPending: 8 },
      styleFeedback: { enabled: true }, stickerConsent: { enabled: true }, personaInterests: [],
    },
    ...(opts.config ?? {}),
  };
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state', 'behavior.json'), JSON.stringify({ participation: opts.participation ?? 0, maxReplyMessages: 3, cooldownSec: 0, maxPerHour: 240, followCooldownSec: 0, engagementWindowSec: 0 }));
  fs.mkdirSync(path.join(dir, 'stickers'), { recursive: true });
  if (opts.seedKnowledge) fs.writeFileSync(path.join(dir, 'state', 'knowledge.json'), JSON.stringify({ version: 1, entries: opts.seedKnowledge }));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  const calls = { turns: [], sent: [], retired: [], ensure: [], order: [], analyze: [] };
  const bridge = await createBridge({
    configPath,
    deps: {
      turnRunner: opts.turnRunner ?? (async (input) => { calls.turns.push({ key: input.key, prompt: input.prompt, message: input.message }); return { text: opts.reply ?? '好呀', toolSent: 0 }; }),
      intentJudge: async (input) => JSON.stringify({ kind: /[？?]|查|帮我看|面板/.test(String(input?.message?.text ?? '')) ? 'query' : 'chat' }),
      socialAnalyzer: opts.analyzer ?? null,
      history: { list: async () => [], unread: async () => [], markRead: async () => 0 },
      health: async () => ({ ok: true }),
    },
  });
  bridge.sessions.ensure = async (key) => { calls.ensure.push(key); calls.order.push(`ensure:${key}`); return `sess-${key}`; };
  bridge.sessions.deliver = async () => ({ ok: true, submission: 'accepted' });
  bridge.sessions.retire = opts.retire ?? (async (key, o) => { calls.retired.push({ key, options: o }); calls.order.push(`retire:${key}`); return { retired: true, reason: 'retired' }; });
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

test('S1 退役屏障：后续查询不得复用已失效会话；无关成员在途查询照常完成；cleanupPending 不算已清', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev03-s1-'));
  let releaseB = null;
  const gateB = new Promise((r) => { releaseB = r; });
  let retireFail = true;
  const { bridge, calls } = await makeHarness(dir, {
    participation: 0,
    turnRunner: async (input) => {
      calls.turns.push({ key: input.key, prompt: input.prompt, message: input.message });
      if (String(input.message?.text ?? '').includes('B 的查询')) await gateB;
      return { text: '好', toolSent: 0 };
    },
    retire: async (key, o) => {
      calls.retired.push({ key, options: o });
      calls.order.push(`retire:${key}`);
      if (retireFail) return { retired: true, cleanupPending: true, tolerations: [] };
      return { retired: true, reason: 'retired' };
    },
  });
  await drive(bridge, msg({ message_id: 's1-1', text: '我喜欢红茶' }));
  await bridge.social.drain();
  // 先制造一次"清理失败"：忘记产生义务，B 的查询在途 → 挂起
  const bTurn = drive(bridge, msg({ message_id: 's1-2', user_id: '30002', message: mention('B 的查询') }));
  await waitFor(() => calls.turns.some((t) => String(t.message?.text ?? '').includes('B 的查询')));
  const forget = drive(bridge, msg({ message_id: 's1-3', text: '忘掉红茶' }));
  await bridge.social.drain();
  eq(calls.retired.length, 0, '无关成员在途时不得退役');
  releaseB();
  await Promise.all([bTurn, forget]);
  await waitFor(() => calls.retired.length >= 1, { message: '查询结束后应尝试清理' });
  eq(bridge.social.sessionInvalidations({}).filter((s) => !s.consumed).length, 1, 'cleanupPending 不得 ACK');
  // 下一条查询：beforeMain 必须在本请求复用会话前重试清理并成功，不得复用失效会话
  retireFail = false;
  calls.order.length = 0;
  const next = await drive(bridge, msg({ message_id: 's1-4', message: mention('查一下面板') }));
  eq(next.action, 'replied', '确认查询不得静默丢失');
  const retireIdx = calls.order.findIndex((e) => e.startsWith('retire:'));
  const ensureIdx = calls.order.findIndex((e) => e.startsWith('ensure:'));
  ok(retireIdx >= 0, '新 prompt 前必须重试清理');
  ok(ensureIdx > retireIdx, `清理必须先于会话复用（order=${JSON.stringify(calls.order)}）`);
  eq(bridge.social.sessionInvalidations({}).filter((s) => !s.consumed).length, 0, '真实清理确认后才 ACK');
  await bridge.stop();
});

test('S1b 迟到分析不得重新引入已遗忘来源的事实/风格提示/事件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev03-s1b-'));
  let release = null;
  const gate = new Promise((r) => { release = r; });
  const analyzer = {
    analyze: async () => {
      await gate;
      return { ok: true, degraded: false, analysis: {
        facts: [{ text: '喜欢红茶', category: 'preference', aspect: 'likes', value: '红茶', truthKind: 'self-report' }],
        emotion: { event: 'praised', dims: { joy: 0.4 }, certainty: 'certain' },
        topic: null,
        event: { title: '一起喝茶', participants: ['30001'], attestationMessageIds: ['late-1'] },
        styleHints: ['迟到的风格提示'],
      } };
    },
    stats: () => ({}), close: async () => {},
  };
  const { bridge, calls } = await makeHarness(dir, { analyzer, participation: 0, analysis: true });
  await drive(bridge, msg({ message_id: 'late-1', text: '记住，我喜欢红茶' }));
  await drive(bridge, msg({ message_id: 'late-2', text: '忘掉红茶' }));
  await waitFor(() => bridge.social.sessionInvalidations({}).filter((s) => !s.consumed).length === 0, { message: '遗忘清理应完成' });
  release();
  await bridge.social.drain();
  const d = bridge.social.diagnostics();
  const recap = bridge.social.beforePrompt({ key: K, source: bridge.social.normalizeSource({ key: K, userId: '30001', messageId: 'late-3', text: '在吗', time: null }), kind: 'chat' });
  const text = recap.lines.join('\n');
  notIncludes(text, '红茶', '迟到分析不得把已遗忘事实重新注入');
  notIncludes(text, '迟到的风格提示', '迟到分析不得注入风格提示');
  eq((d.events ?? []).length, 0, '迟到分析不得补记事件');
  eq(calls.sent.length, 0, '静默前置');
  await bridge.stop();
});

test('S2 生产路径：style.build/classify/humorPolicy 与 affect.evaluateParticipation 真实生效（查询绕过）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev03-s2-'));
  const conflictAnalyzer = {
    analyze: async () => ({ ok: true, degraded: false, analysis: {
      facts: [], emotion: { event: 'conflict', dims: { frustration: 0.9 }, certainty: 'certain' }, topic: null, styleHints: [],
    } }),
    stats: () => ({}), close: async () => {},
  };
  const { bridge, calls } = await makeHarness(dir, { analyzer: conflictAnalyzer, participation: 1, analysis: true });
  // 正常闲聊 prompt 必须使用 accepted style.build 的情境输出
  await drive(bridge, msg({ message_id: 's2-1', text: '今天好开心呀' }));
  await waitFor(() => calls.turns.length >= 1);
  const prompt = calls.turns.at(-1).prompt;
  includes(prompt, '【情境】', '可裁量闲聊必须使用 style.build 情境输出');
  includes(prompt, '"situation"');
  includes(prompt, '"humor"', 'humorPolicy 必须真实使用');
  // 强冲突事件压低 willingness → 可裁量闲聊被 affect.evaluateParticipation 压掉
  for (let i = 0; i < 4; i += 1) await drive(bridge, msg({ message_id: `s2-neg-${i}`, text: '好烦' }));
  await bridge.social.drain();
  const before = calls.turns.length;
  const chat = await drive(bridge, msg({ message_id: 's2-2', text: '随便聊聊' }));
  eq(chat.action, 'ignored-chat', `低意愿时闲聊应被评估压掉（实际 ${JSON.stringify(chat)}）`);
  eq(calls.turns.length, before, '被压掉的闲聊不得进入生成');
  // 已确认查询不受情绪/意愿影响
  const query = await drive(bridge, msg({ message_id: 's2-3', message: mention('帮我查一下面板') }));
  eq(query.action, 'replied', '查询必须绕过情绪/意愿闸门');
  await bridge.stop();
});

test('S3 真实分析传输：prompt 含事件 schema/精确宿主上下文；解析结果经宿主核验落库', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev03-s3-'));
  let captured = null;
  const fakeJudge = async ({ prompt }) => {
    captured = prompt;
    return JSON.stringify({
      facts: [], emotion: null, topic: null, styleHints: [],
      event: { title: '一起打深渊', participants: ['30001', '30002'], attestationMessageIds: ['src-a', 'src-b'] },
    });
  };
  const analyzer = createDshSocialAnalyzer({ judge: fakeJudge, log: { info() {}, warn() {}, debug() {}, audit() {} } });
  const social = createSocialRuntime({
    config: {
      social: { enabled: true, stateDir: path.join(dir, 'social'), analysis: { enabled: true, preset: 'qq-social', timeoutMs: 2000 }, initiative: { enabled: false }, styleFeedback: { enabled: true }, stickerConsent: { enabled: true }, personaInterests: [] },
      dsh: { sessionCwd: dir }, allow: { denyUsers: [] },
    },
    log: { info() {}, warn() {}, debug() {}, audit() {} },
    botUserId: '10001', analyzer,
  });
  const ev = (id, uid, text) => ({ key: K, userId: uid, groupId: G1, messageId: id, text, time: null });
  social.observe(ev('src-a', '30001', '我们昨天一起打了深渊'), { eligible: true });
  const obs = social.observe(ev('src-b', '30002', '对，我们昨天一起打了深渊'), { eligible: true });
  await obs.decision;
  includes(captured, 'attestationMessageIds', '分析 prompt 必须描述事件/证言 schema');
  includes(captured, 'participants');
  includes(captured, '宿主上下文数据', '必须提供有界宿主上下文');
  includes(captured, '"senderUserId":"30002"', '必须提供真实发送者标识');
  includes(captured, '"messageId":"src-a"', '必须提供真实范围内来源标识');
  includes(captured, '"sourceMessageId":"src-b"');
  const d = social.diagnostics();
  ok(d.events.length >= 1, '宿主核验真实证言后应落库');
  const ev0 = d.events.at(-1);
  eq(ev0.truthKind, 'confirmed', '全员真实证言齐全时才可 confirmed（宿主核验）');
  ok(ev0.attestedParticipants.includes('30001') && ev0.attestedParticipants.includes('30002'), '真实证言成员计入参与证据');
});

test('S4 真实提示携带平台表情元数据（JSON 数据；未知字段不猜）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev03-s4-'));
  const { bridge, calls } = await makeHarness(dir, { participation: 0 });
  await drive(bridge, msg({ message_id: 's4-1', message: [
    { type: 'face', data: { id: 178, name: '贴纸', emoji: '(贴纸)' } },
    { type: 'at', data: { qq: 10001 } },
    { type: 'text', data: { text: '查一下' } },
  ] }));
  await waitFor(() => calls.turns.length >= 1);
  const prompt = calls.turns.at(-1).prompt;
  includes(prompt, '【媒体元数据】');
  includes(prompt, '"kind":"face"');
  includes(prompt, '"id":"178"');
  includes(prompt, '"name":"贴纸"');
  includes(prompt, '"certainty":"known-platform-metadata"');
  const json = prompt.slice(prompt.indexOf('【媒体元数据】') + '【媒体元数据】'.length).split('\n')[0];
  const parsed = JSON.parse(json);
  eq(parsed.items[0].kind, 'face');
  notIncludes(prompt, '猜出', '不得虚构平台语义');
  // 未知字段：只在确实没有时标注 unknown
  await drive(bridge, msg({ message_id: 's4-2', message: [
    { type: 'face', data: {} }, { type: 'at', data: { qq: 10001 } }, { type: 'text', data: { text: '再查' } },
  ] }));
  await waitFor(() => calls.turns.length >= 2);
  includes(calls.turns.at(-1).prompt, '"certainty":"unknown-fields-absent"');
  await bridge.stop();
});

test('R2+ 完整提示与重放离线背景在 ACK 后与 reopen 后仍屏蔽；文化行 JSON 完整（≤3 条）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev03-r2-'));
  const seedKnowledge = Array.from({ length: 6 }, (_, i) => ({
    id: `k${i}`, term: '暗号', definition: `定义-${i}`, scope: { type: 'group', id: G1 },
    source: { type: 'user' }, certainty: 'unverified', sense: `s${i}`,
  }));
  const { bridge, calls } = await makeHarness(dir, { participation: 0, seedKnowledge });
  await drive(bridge, msg({ message_id: 'm-remember', text: '我喜欢红茶' }));
  await bridge.social.drain();
  const q1 = await drive(bridge, msg({ message_id: 'q1', message: mention('查一下面板') }));
  eq(q1.action, 'replied');
  includes(calls.turns.at(-1).prompt, '红茶', '前置：事实应在提示中');
  // 文化行最多 3 条且 JSON 不被截断
  const cultureLine = calls.turns.at(-1).prompt.split('\n').find((l) => l.includes('[群文化与词义参考]'));
  if (cultureLine) {
    const jsonText = cultureLine.slice(cultureLine.indexOf('{'), cultureLine.lastIndexOf('}') + 1);
    const parsed = JSON.parse(jsonText);
    ok(parsed.senses.length <= 3, '文化 senses 必须有安全上限');
  }
  // 遗忘 → 清理确认 ACK → 完整提示与离线背景仍屏蔽
  await drive(bridge, msg({ message_id: 'm-forget', text: '忘掉红茶' }));
  await waitFor(() => bridge.social.sessionInvalidations({}).filter((s) => !s.consumed).length === 0, { message: '清理应确认' });
  const q2 = await drive(bridge, msg({ message_id: 'q2', message: mention('再看一次') }));
  eq(q2.action, 'replied');
  notIncludes(calls.turns.at(-1).prompt, '红茶', '完整提示不得再出现被遗忘来源');
  const offlinePrompt = bridge.orchestrator.buildPrompt({
    key: K, token: 't',
    decision: { layer: 'L3', hint: '', candidates: [] },
    message: { text: '再看', userId: '30002', groupId: G1, messageId: 'q3', images: [], atList: [] },
    offlineBackground: [{ userId: '30001', text: '我喜欢红茶', messageId: 'm-remember', isBot: false }],
  });
  notIncludes(offlinePrompt, '红茶', '重放离线背景必须屏蔽');
  await bridge.stop();
  // reopen：持久隐私义务恢复
  const second = await makeHarness(dir, { participation: 0 });
  const turn = { messageId: 'm-remember', userId: '30001', text: '我喜欢红茶' };
  notIncludes(second.bridge.social.maskTurns(K, [turn])[0].text, '红茶', 'reopen 后必须恢复屏蔽义务');
  const reopenedPrompt = second.bridge.orchestrator.buildPrompt({
    key: K, token: 't',
    decision: { layer: 'L3', hint: '', candidates: [] },
    message: { text: '再看', userId: '30002', groupId: G1, messageId: 'q4', images: [], atList: [] },
    offlineBackground: [turn],
  });
  notIncludes(reopenedPrompt, '红茶', 'reopen 后完整提示/离线背景仍屏蔽');
  await second.bridge.stop();
});

await runAll();
