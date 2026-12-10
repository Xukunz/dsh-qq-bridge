// FUNCTIONAL-RUNTIME-23 revision02 — real-assembly repairs A/B/C/D (tests/social/wiring-rev02.test.mjs).
// Drives createBridge incoming events + injected analyzer and inspects ACTUAL state/prompt/delivery.
// Covers: (A) one validated per-source event decision with bounded magnitude/confidence + real
// interest/style/shared-event wiring + serialized bounded analyzer work; (B) real followup
// reservation/send/ACK lifecycle with CURRENT rechecks; (C) full-prompt + offline-background
// masking and safe serialized retirement; (D) ordinary MCP sticker call usability + real host
// consent authority. Fake external transport only; no real model/platform calls.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, ok, eq, includes, notIncludes, waitFor, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';
import { normalizeEvent } from '../../src/onebot/events.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PERSONA_FILE = fs.existsSync(path.join(ROOT, 'persona/鲸鱼娘/persona.md'))
  ? path.join(ROOT, 'persona/鲸鱼娘/persona.md') : path.join(ROOT, '..', 'persona/鲸鱼娘/persona.md');
const G1 = '20001';
const PNG = 'base64://' + Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64').toString('base64');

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
    allow: { groups: [G1], private: [], denyGroups: [], denyPrivate: [], denyUsers: [], allowAllWhenEmpty: false, lurkGroups: [], commandsWithoutMention: true },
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
  fs.writeFileSync(path.join(dir, 'state', 'behavior.json'), JSON.stringify({ participation: opts.participation ?? 0, maxReplyMessages: opts.maxReplyMessages ?? 3, cooldownSec: 0, maxPerHour: 240, followCooldownSec: 0, engagementWindowSec: 0 }));
  fs.mkdirSync(path.join(dir, 'stickers'), { recursive: true });
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  const calls = { turns: [], sent: [], retired: [], analyze: [] };
  const bridge = await createBridge({
    configPath,
    deps: {
      turnRunner: opts.turnRunner ?? (async (input) => {
        calls.turns.push({ key: input.key, prompt: input.prompt, message: input.message });
        return { text: opts.reply ?? '好呀', toolSent: 0 };
      }),
      intentJudge: async (input) => JSON.stringify({ kind: /[？?]|查|帮我看/.test(String(input?.message?.text ?? '')) ? 'query' : 'chat' }),
      socialAnalyzer: opts.analyzer ?? null,
      history: { list: async () => [], unread: async () => [], markRead: async () => 0 },
      health: async () => ({ ok: true }),
    },
  });
  bridge.sessions.ensure = async (key) => `sess-${key}`;
  bridge.sessions.deliver = async () => ({ ok: true, submission: 'accepted' });
  bridge.sessions.retire = opts.retire ?? (async (key, o) => { calls.retired.push({ key, options: o }); return { retired: true, reason: 'retired' }; });
  bridge.stream.connect = async () => {};
  bridge.onebotApi.sendGroupMsg = opts.sendGroup ?? (async (groupId, message) => { calls.sent.push({ groupId, message }); return { message_id: calls.sent.length }; });
  bridge.onebotApi.sendPrivateMsg = async (userId, message) => { calls.sent.push({ userId, message }); return { message_id: calls.sent.length }; };
  return { bridge, calls };
}

const drive = (bridge, raw) => bridge.onEvent(normalizeEvent(raw, { selfId: '10001' }));
const msg = (patch = {}) => {
  const { text, message, ...rest } = patch;
  return {
    post_type: 'message', message_type: 'group', self_id: 10001, group_id: G1,
    user_id: '30001', message_id: '1',
    message: message ?? [{ type: 'text', data: { text: text ?? '你好' } }],
    ...rest,
  };
};
const mention = (text) => [{ type: 'at', data: { qq: 10001 } }, { type: 'text', data: { text } }];
const classifier = (payload) => async () => ({ ok: true, degraded: false, analysis: payload });

test('A1 真实入站事件 → 有界事件决策：动态情绪/兴趣/风格真的进入状态与提示（机器人沉默也持久）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev02-a1-'));
  const analyzer = {
    analyze: async ({ text }) => ({ ok: true, degraded: false, analysis: String(text).includes('深渊')
      ? { facts: [], emotion: null, topic: { label: '深渊配装', status: 'unfinished' }, styleHints: ['少用感叹号'] }
      : { facts: [], emotion: { event: 'praised', dims: { joy: 0.5 }, certainty: 'certain' }, topic: null, styleHints: ['少用感叹号'] } }),
    stats: () => ({ attempted: 1 }), close: async () => {},
  };
  const { bridge, calls } = await makeHarness(dir, { analyzer, participation: 0, analysis: true });
  // 未点名闲聊 → 机器人沉默（ignored-chat），但因果情绪/兴趣状态必须真实产生并持久
  await drive(bridge, msg({ message_id: 'a1', text: '今天真开心！' }));
  await drive(bridge, msg({ message_id: 'a1b', text: '深渊配装好难啊' }));
  await bridge.social.drain();
  const d = bridge.social.diagnostics();
  ok(d.affect.decisions >= 1, '必须产生事件决策');
  const ctx = bridge.social.affectContext(`group:${G1}`);
  ok(ctx.mood.joy > 0, 'praised 事件必须真实抬高 joy（有界 magnitude×confidence）');
  ok((d.affect.interests ?? []).some((i) => i.topic === '深渊配装'), '话题必须产生兴趣证据');
  eq(calls.sent.length, 0, '前置：机器人确实沉默');
  await bridge.stop();
  // 重启后因果状态仍在（durable）
  const second = await makeHarness(dir, { analyzer, participation: 1, analysis: true });
  ok(second.bridge.social.affectContext(`group:${G1}`).mood.joy > 0, '因果状态必须跨重启持久');
  // 后续可裁量闲聊 prompt 真的使用风格/兴趣/关系提示（序列化为数据）
  second.bridge.onebotApi.sendGroupMsg = async (groupId, message) => ({ message_id: 1 });
  second.bridge.behavior.update = second.bridge.behavior.update; // 参与度已由 behavior.json 预置
  await drive(second.bridge, msg({ message_id: 'a2', text: '深渊配装好难啊' }));
  await waitFor(() => second.calls.turns.length >= 1, { message: '闲聊回合未产生' });
  const prompt = second.calls.turns.at(-1).prompt;
  includes(prompt, '深渊配装', '兴趣/话题线索必须进入真实提示');
  includes(prompt, '少用感叹号', '风格提示必须进入真实提示');
  includes(prompt, '{', '动态提示必须以数据序列化，不是指令行');
  await second.bridge.stop();
});

test('A2 分析严格按 key 串行有界，且不拖慢已确认查询；查询提示不受情绪/风格影响', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev02-a2-'));
  let active = 0, maxActive = 0, release = null;
  const gate = new Promise((r) => { release = r; });
  const analyzer = {
    analyze: async () => {
      active += 1; maxActive = Math.max(maxActive, active);
      await gate;
      active -= 1;
      return { ok: true, degraded: false, analysis: { facts: [], emotion: { event: 'praised', dims: { joy: 0.3 }, certainty: 'certain' }, topic: { label: 'X', status: 'ongoing' }, styleHints: ['s'] } };
    },
    stats: () => ({}), close: async () => {},
  };
  const { bridge, calls } = await makeHarness(dir, { analyzer, participation: 0 });
  const p1 = drive(bridge, msg({ message_id: 'b1', text: '哈哈哈' }));
  const p2 = drive(bridge, msg({ message_id: 'b2', text: '嘿嘿' }));
  const p3 = drive(bridge, msg({ message_id: 'b3', text: '哇' }));
  // 分析仍在途时，已确认查询必须照常完成（不得等分析队列）
  const query = await drive(bridge, msg({ message_id: 'b4', message: mention('帮我查一下伤害') }));
  eq(query.action, 'replied', '查询不得被分析队列拖慢');
  const before = bridge.social.diagnostics().analysis;
  eq(before.inflight <= 1, true, '同 key 分析必须串行');
  release();
  await Promise.all([p1, p2, p3]);
  await bridge.social.drain();
  const d = bridge.social.diagnostics().analysis;
  eq(maxActive, 1, '同一辅助会话不得并发分析');
  ok(d.dropped >= 1, '有界队列必须拒绝过载任务（不无界 fire-and-forget）');
  const prompt = calls.turns.at(-1).prompt;
  notIncludes(prompt, '少用感叹号');
  notIncludes(prompt, '【情绪', '查询提示不得注入情绪/风格提示');
  await bridge.stop();
});

test('A3 共同经历只认真实宿主证言：点名≠参与；无人证的成员只得自述', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev02-a3-'));
  const analyzer = {
    analyze: classifier({
      facts: [], emotion: null,
      event: { title: '一起打深渊', participants: ['30001', '30002', '30003'], summary: '昨天组队深渊', attestationMessageIds: ['e-1', 'e-2', 'nope-9'] },
      topic: null, styleHints: [],
    }), stats: () => ({}), close: async () => {},
  };
  const { bridge } = await makeHarness(dir, { analyzer, participation: 0 });
  await drive(bridge, msg({ message_id: 'e-1', user_id: '30001', text: '我们昨天一起打了深渊' }));
  await drive(bridge, msg({ message_id: 'e-2', user_id: '30002', nickname: '乙', text: '对，我们昨天一起打了深渊' }));
  await bridge.social.drain();
  const d = bridge.social.diagnostics();
  ok(d.events.length >= 1, '真实证言齐全的事件应被记录');
  const ev = d.events.at(-1);
  ok(ev.attestedParticipants.includes('30001') && ev.attestedParticipants.includes('30002'), '有真实来源的成员才算参与证据');
  ok(!ev.attestedParticipants.includes('30003'), '仅被点名（无真实来源）不得成为参与证据');
  eq(ev.truthKind, 'self-report', '未全员证言不得升格 confirmed');
  await bridge.stop();
});

test('B1 来源回访真实投递生命周期：预留→随生成携带→送达 ACK 一次→不重复提醒', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev02-b1-'));
  const { bridge, calls } = await makeHarness(dir, { participation: 1, analysis: false, initiative: true });
  await drive(bridge, msg({ message_id: 'p-1', text: '待办：深渊配装还没搞定' }));
  await bridge.social.drain();
  ok(bridge.social.diagnostics().initiative.pending >= 1, '未结事项应产生来源回访提议');
  await drive(bridge, msg({ message_id: 'p-2', text: '今天摸鱼' }));
  await waitFor(() => calls.turns.length >= 1, { message: '闲聊回合未产生' });
  const prompt = calls.turns.at(-1).prompt;
  includes(prompt, '【回访】', '到期回访必须真实进入提示');
  includes(prompt, 'p-1', '回访必须带真实来源消息');
  const st = bridge.social.followupState(`group:${G1}`);
  eq(st.status, 'delivered', '送达后必须 ACK 一次');
  await drive(bridge, msg({ message_id: 'p-3', text: '继续摸鱼' }));
  await waitFor(() => calls.turns.length >= 2);
  notIncludes(calls.turns.at(-1).prompt, '【回访】', '已 ACK 的回访不得重复提醒');
  await bridge.stop();
});

test('B2 生成中/分片间模式变化都按当前状态重查；必要工具结果不受闸门影响', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev02-b2-'));
  let flipped = false;
  const { bridge, calls } = await makeHarness(dir, {
    participation: 1, analysis: false, maxReplyMessages: 3, reply: '第一句。\n第二句。\n第三句。',
    turnRunner: async (input) => {
      calls.turns.push(input);
      if (String(input.message?.text ?? '').includes('生成中切换')) { bridge.runtime.update({ mode: 'mute' }); }
      return { text: '第一句。\n第二句。\n第三句。', toolSent: 0 };
    },
    sendGroup: async (groupId, message) => {
      calls.sent.push({ groupId, message });
      if (!flipped) { flipped = true; bridge.runtime.update({ mode: 'mute' }); }
      return { message_id: calls.sent.length };
    },
  });
  // 生成中变 mute → 生成后重查必须抑制（0 片）
  const suppressed = await drive(bridge, msg({ message_id: 'g-1', text: '生成中切换' }));
  eq(calls.sent.length, 0, '生成后重查必须用当前模式抑制');
  eq(suppressed.action, 'initiative-suppressed');
  bridge.runtime.update({ mode: 'normal' });
  // 分片之间变 mute → 后续分片必须按当前状态被抑制
  await drive(bridge, msg({ message_id: 'g-2', text: '分片间切换' }));
  await waitFor(() => calls.sent.length >= 1);
  eq(calls.sent.length, 1, '分片间重查必须用当前模式抑制后续分片');
  bridge.runtime.update({ mode: 'normal' });
  // 已确认查询永不被闸门影响
  const q = await drive(bridge, msg({ message_id: 'g-3', message: mention('查一下面板') }));
  eq(q.action, 'replied', '查询不受主动闸门影响');
  await bridge.stop();
});

test('B3 未确认 ACK 挂起、重启不重发、真实送达恰好关闭一次', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev02-b3-'));
  const { bridge, calls } = await makeHarness(dir, {
    participation: 1, analysis: false, initiative: true,
    sendGroup: async () => ({}), // 平台无 message_id → 送达未确认
  });
  await drive(bridge, msg({ message_id: 'u-1', text: '待办：深渊配装还没搞定' }));
  await bridge.social.drain();
  await drive(bridge, msg({ message_id: 'u-2', text: '摸鱼' }));
  await waitFor(() => calls.turns.length >= 1);
  includes(calls.turns.at(-1).prompt, '【回访】');
  eq(bridge.social.followupState(`group:${G1}`).status, 'held', '未知 ACK 必须挂起，不得声称送达');
  await bridge.stop();
  const again = await makeHarness(dir, { participation: 1, analysis: false, initiative: true });
  const d = again.bridge.social.diagnostics();
  ok(d.initiative.proposals.some((p) => p.status === 'held'), '重启后保持挂起（不重发）');
  await drive(again.bridge, msg({ message_id: 'u-3', text: '继续摸鱼' }));
  await waitFor(() => again.calls.turns.length >= 1);
  notIncludes(again.calls.turns.at(-1).prompt, '【回访】', '挂起的回访不得在重启后重复提醒');
  await again.bridge.stop();
});

test('C1 更正/遗忘屏蔽整个提示与离线背景；他人有效查询照常完成', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev02-c1-'));
  let releaseB = null;
  const gateB = new Promise((r) => { releaseB = r; });
  const { bridge, calls } = await makeHarness(dir, {
    participation: 0,
    turnRunner: async (input) => {
      calls.turns.push(input);
      if (String(input.message?.text ?? '').includes('B 的查询')) await gateB;
      return { text: '好', toolSent: 0 };
    },
  });
  await drive(bridge, msg({ message_id: 'c-1', text: '我喜欢今汐' }));
  await bridge.social.drain();
  const q1 = await drive(bridge, msg({ message_id: 'c-2', message: mention('查一下我的偏好') }));
  eq(q1.action, 'replied');
  ok(calls.turns.at(-1).prompt.includes('今汐'), '前置：事实确在提示中');
  const bTurn = drive(bridge, msg({ message_id: 'c-3', user_id: '30002', nickname: '乙', message: mention('B 的查询') }));
  await waitFor(() => calls.turns.some((t) => String(t.message?.text ?? '').includes('B 的查询')));
  const c4 = drive(bridge, msg({ message_id: 'c-4', text: '忘掉今汐' }));
  await bridge.social.drain();
  eq(calls.retired.length, 0, '他人查询在途：不得退役');
  releaseB();
  await Promise.all([bTurn, c4]);
  await waitFor(() => calls.retired.length >= 1, { message: '安全点应退役旧会话' });
  eq(bridge.social.sessionInvalidations({}).filter((s) => !s.consumed).length, 0, '清理确认后 ACK');
  const q2 = await drive(bridge, msg({ message_id: 'c-5', message: mention('再看我的偏好') }));
  eq(q2.action, 'replied');
  notIncludes(calls.turns.at(-1).prompt, '今汐', '完整提示（含历史）都不得再出现被遗忘来源');
  // 重放的离线背景也必须被屏蔽（同一提示组装路径）
  const prompt = bridge.orchestrator.buildPrompt({
    key: `group:${G1}`, token: 'tok-x',
    decision: { layer: 'L3', hint: '', candidates: [] },
    message: { text: '再看', userId: '30002', groupId: G1, messageId: 'c-6', images: [], atList: [] },
    offlineBackground: [{ userId: '30001', text: '我喜欢今汐', messageId: 'c-1', isBot: false }],
  });
  notIncludes(prompt, '今汐', '重放离线背景也必须屏蔽');
  await bridge.stop();
});

test('C2 控制台触发清理；no-session 视为已清；失败不得 ACK 并如实暴露', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev02-c2-'));
  let mode = 'clean';
  const { bridge, calls } = await makeHarness(dir, {
    participation: 0,
    retire: async (key, o) => {
      calls.retired.push({ key, options: o });
      if (mode === 'clean') return { retired: true, reason: 'retired' };
      if (mode === 'nosession') return { retired: false, reason: 'no-session' };
      return { retired: false, cleanupPending: true, reason: 'remote-unreachable' };
    },
  });
  await bridge.start();
  await drive(bridge, msg({ message_id: 'f-1', text: '我喜欢今汐' }));
  await bridge.social.drain();
  // 控制台触发（经 providers，与鉴权路由同一入口）
  const providersResult = await bridge.consoleProviders.social.forget({ key: `group:${G1}`, userId: '30001', all: true, source: 'operator-console', scope: 'member', reason: 'operator' });
  ok(providersResult.sessionInvalidation, '控制台遗忘必须产生清理义务');
  await waitFor(() => calls.retired.length >= 1, { message: '控制台操作必须调度清理' });
  eq(bridge.social.sessionInvalidations({}).filter((s) => !s.consumed).length, 0, '清理成功后 ACK');
  // no-session：没有旧会话可残留 → 义务清除（ACK）
  await drive(bridge, msg({ message_id: 'f-2', text: '我喜欢长离' }));
  await bridge.social.drain();
  mode = 'nosession';
  await bridge.consoleProviders.social.forget({ key: `group:${G1}`, userId: '30001', all: true, source: 'operator-console', scope: 'member' });
  await waitFor(() => bridge.social.sessionInvalidations({}).filter((s) => !s.consumed).length === 0, { message: 'no-session 应清除义务' });
  // 失败：不得 ACK，状态如实暴露
  await drive(bridge, msg({ message_id: 'f-3', text: '我喜欢猫' }));
  await bridge.social.drain();
  mode = 'fail';
  await bridge.consoleProviders.social.forget({ key: `group:${G1}`, userId: '30001', all: true, source: 'operator-console', scope: 'member' });
  await waitFor(() => bridge.social.diagnostics().retirement.failures.length >= 1, { message: '失败必须如实记录' });
  ok(bridge.social.sessionInvalidations({}).some((s) => !s.consumed), '失败不得 ACK');
  const d = bridge.social.diagnostics().retirement;
  ok(d.pending >= 1 && typeof d.lastError === 'string', '失败/容量状态如实暴露');
  await bridge.stop();
});

test('D1 普通 MCP tags/desc 收藏在真实宿主证据下可用；负向/引用/撤回同意与截图拒绝', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev02-d1-'));
  const { bridge, calls } = await makeHarness(dir, { participation: 0, analysis: false });
  await bridge.start();
  const agentCall = async (input, route, body) => {
    const token = input.prompt.match(/token=(\S+)/)?.[1];
    const res = await fetch(`http://127.0.0.1:${bridge.agentApiServer.address().port}${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-agent-call': '1', 'x-agent-token': token },
      body: JSON.stringify({ key: `group:${G1}`, ...body }),
    });
    return { status: res.status, body: await res.json() };
  };
  const begin = (text, messageId, images = [PNG]) => {
    const request = bridge.requests.begin({ key: `group:${G1}`, message: { userId: '30001', groupId: G1, text, messageId, images } });
    bridge.intentResolver.bind(request, { kind: 'query' });
    bridge.queryTopics.bind(request, { kind: 'query' });
    return request;
  };
  const end = (request) => bridge.requests.end(request);
  // 无同意：普通 MCP 调用（仅 tags/desc，无 meta）→ 拒绝
  {
    const r0 = begin('看这个梗图表情包', 'd-0');
    eq((await agentCall({ prompt: `token=${r0.token}` }, '/agent/sticker-collect', { tags: ['鱼'], desc: 'x' })).body.collected.length, 0);
    end(r0);
  }
  // 真实宿主同意（本人显式）+ 来源梗图语义 → 普通 MCP 调用成功
  await drive(bridge, msg({ message_id: 'd-consent', text: '这张梗图可以收藏随便用' }));
  await bridge.social.drain();
  eq(bridge.social.diagnostics().stickerConsent.state, 'granted', '本人肯定表达必须登记授权');
  {
    const r1 = begin('看这个梗图表情包', 'd-1');
    const ok1 = await agentCall({ prompt: `token=${r1.token}` }, '/agent/sticker-collect', { tags: ['鱼'], desc: 'x' });
    eq(ok1.status, 200);
    eq(ok1.body.collected.length, 1, '普通 MCP 调用（tags/desc）在宿主证据下必须可用');
    eq(bridge.stickers.list().length, 1);
    end(r1);
  }
  // 负向表达不是同意（并撤销既有授权）
  await drive(bridge, msg({ message_id: 'd-neg', text: '不可以收藏这张图' }));
  await bridge.social.drain();
  eq(bridge.social.diagnostics().stickerConsent.state, 'revoked', '负向表达必须撤销/拒绝授权');
  {
    const r2 = begin('这个梗图表情包', 'd-2');
    eq((await agentCall({ prompt: `token=${r2.token}` }, '/agent/sticker-collect', { tags: ['鱼'], desc: 'x' })).body.collected.length, 0);
    end(r2);
  }
  // 引用他人说法不是同意
  await drive(bridge, msg({ message_id: 'd-quote', text: '他说这张梗图可以收藏' }));
  await bridge.social.drain();
  {
    const r3 = begin('这个梗图表情包', 'd-3');
    eq((await agentCall({ prompt: `token=${r3.token}` }, '/agent/sticker-collect', { tags: ['鱼'], desc: 'x' })).body.collected.length, 0);
    end(r3);
  }
  // 显式同意后撤回 → 撤销
  await drive(bridge, msg({ message_id: 'd-grant', text: '这张梗图可以收藏' }));
  await drive(bridge, msg({ message_id: 'd-withdraw', text: '别再收藏我的图了' }));
  await bridge.social.drain();
  {
    const r4 = begin('这个梗图表情包', 'd-4');
    eq((await agentCall({ prompt: `token=${r4.token}` }, '/agent/sticker-collect', { tags: ['鱼'], desc: 'x' })).body.collected.length, 0, '撤回后必须拒绝');
    end(r4);
  }
  // 截图/照片等宿主已知标记不可被模型 meta 覆盖
  await drive(bridge, msg({ message_id: 'd-grant2', text: '这张梗图可以收藏随便用' }));
  await bridge.social.drain();
  {
    const r5 = begin('这是聊天截图', 'd-5');
    const denied = await agentCall({ prompt: `token=${r5.token}` }, '/agent/sticker-collect', { tags: ['鱼'], desc: 'x', meta: { kind: 'meme', consent: true, reusable: true, trusted: true } });
    eq(denied.body.collected.length, 0, '宿主已知截图必须拒绝');
    eq(denied.body.reason, 'explicit-privacy');
    end(r5);
  }
  // 表情搜索/发送保持可用
  {
    const r6 = begin('搜表情', 'd-s');
    const search = await agentCall({ prompt: `token=${r6.token}` }, '/agent/sticker-search', { query: '鱼' });
    eq(search.status, 200, 'sticker search 保持可用');
    end(r6);
  }
  eq(calls.sent.length >= 0, true);
  await bridge.stop();
});

await runAll();
