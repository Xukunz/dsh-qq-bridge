// FUNCTIONAL-RUNTIME-23 Phase A — REAL createBridge assembly with social features ON (tests/social/wiring*.test.mjs).
// Fake external transport only (OneBot send + DSH session RPC seams + injected judge/analyzer);
// every assertion goes through the real intake/admission → orchestrator → delivery path.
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

const G1 = '20001';
const G2 = '20002';

async function makeHarness(dir, opts = {}) {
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
      groups: [G1, G2], private: [], denyGroups: [], denyPrivate: [], denyUsers: [],
      allowAllWhenEmpty: false, lurkGroups: [], commandsWithoutMention: true,
    },
    knowledge: { enabled: true, file: path.join(dir, 'state', 'knowledge.json'), maxEntries: 100 },
    stickers: { enabled: true, dir: path.join(dir, 'stickers'), autoCollect: true, autoMaxBytes: 1048576 },
    socialTopics: { enabled: opts.socialTopics === false ? false : true },
    deliveryRecovery: { enabled: opts.deliveryRecovery === false ? false : true },
    offlineRecovery: { enabled: opts.offlineRecovery === true },
    ...(opts.offlineRecovery === true ? {} : {}),
    social: {
      enabled: true,
      stateDir: path.join(dir, 'state', 'social'),
      analysis: { enabled: opts.analysis === true, preset: 'qq-social', timeoutMs: 3000, maxRounds: 20 },
      initiative: { enabled: true, followupDelayMs: 1, followupTtlMs: 600000, maxPending: 8 },
      styleFeedback: { enabled: true },
      stickerConsent: { enabled: true },
      personaInterests: [{ topic: '战舰世界', weight: 0.6 }],
    },
    ...(opts.config ?? {}),
  };
  if (opts.seedBehavior) {
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', 'behavior.json'), JSON.stringify(opts.seedBehavior));
  }
  if (opts.seedKnowledge) {
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', 'knowledge.json'), JSON.stringify({ version: 1, entries: opts.seedKnowledge }));
  }
  fs.mkdirSync(path.join(dir, 'stickers'), { recursive: true });
  const calls = { turns: [], sent: [], retired: [], judge: [] };
  const bridge = await createBridge({
    configPath: (() => {
      const p = path.join(dir, 'config.json');
      fs.writeFileSync(p, JSON.stringify(config, null, 2));
      return p;
    })(),
    deps: {
      turnRunner: opts.turnRunner ?? (async (input) => {
        calls.turns.push({ key: input.key, prompt: input.prompt, message: input.message, request: input.request });
        return { text: opts.reply ?? '好呀', toolSent: 0 };
      }),
      intentJudge: opts.intentJudge ?? (async (input) => {
        calls.judge.push(input);
        const text = String(input?.message?.text ?? '');
        return JSON.stringify({ kind: /[？?]|查|帮我看/.test(text) ? 'query' : 'chat' });
      }),
      socialAnalyzer: opts.socialAnalyzer,
      history: { list: async () => [], unread: async () => [], markRead: async () => 0 },
      health: async () => ({ ok: true }),
    },
  });
  // fake external transport only
  bridge.sessions.ensure = async (key) => `sess-${key}`;
  bridge.sessions.deliver = async () => ({ ok: true, submission: 'accepted' });
  bridge.sessions.retire = async (key, o) => { calls.retired.push({ key, options: o }); return { retired: true, reason: 'retired' }; };
  bridge.sessions.isolateForRecovery = () => true;
  bridge.sessions.dropPending = () => 0;
  bridge.stream.connect = async () => {};
  bridge.onebotApi.sendGroupMsg = async (groupId, message) => {
    calls.sent.push({ groupId, message });
    return { message_id: calls.sent.length };
  };
  bridge.onebotApi.sendPrivateMsg = async (userId, message) => {
    calls.sent.push({ userId, message });
    return { message_id: calls.sent.length };
  };
  return { bridge, calls };
}

const rawGroup = (patch = {}) => ({
  post_type: 'message', message_type: 'group', self_id: 10001,
  group_id: G1, user_id: '30001', message_id: '1',
  message: [{ type: 'text', data: { text: '你好' } }],
  ...patch,
});
const drive = (bridge, raw) => bridge.onEvent(normalizeEvent(raw, { selfId: '10001' }));
const mention = (text) => [{ type: 'at', data: { qq: 10001 } }, { type: 'text', data: { text } }];
/** 提取 prompt 中的记忆段（历史消息是数据，只断言 recall 段落）。 */
const recapLines = (prompt) => String(prompt).split('\n').filter((l) => l.startsWith('【记忆】')).join('\n');

test('WI-01 真实组装：social 全特性 ON，诊断如实暴露持久化/平台限制', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-'));
  const { bridge, calls } = await makeHarness(dir);
  ok(bridge.social, 'createBridge 必须组装 social runtime');
  eq(bridge.social.enabled, true);
  await drive(bridge, rawGroup({ message_id: 'w1', message: mention('帮我查一下今汐面板'), time: 1730000000 }));
  await waitFor(() => calls.turns.length === 1, { message: '查询回合未执行' });
  const d = bridge.social.diagnostics();
  eq(d.enabled, true);
  eq(d.platform.proactivePush, 'unsupported-qq-official', '平台限制必须明说');
  eq(d.platform.arbitraryColdPush, false);
  ok(d.memory.persistence.writable === true);
  ok(d.initiative.writable === true);
  ok(Array.isArray(d.affect.interests) && d.affect.interests.length === 1);
  eq(calls.sent.length, 1, '回复应真实送达（fake transport 记录）');
  await bridge.stop();
});

test('WI-02 两位成员/两个群 + 秒/空 time：归一化与范围隔离', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-'));
  const { bridge, calls } = await makeHarness(dir, { seedBehavior: { participation: 0 } });
  // 成员 A 在群1（秒级 time），成员 B 在群2（空 time）
  await drive(bridge, rawGroup({ message_id: 't1', time: 1730000000, user_id: '30001', message: [{ type: 'text', data: { text: '我喜欢今汐' } }] }));
  await drive(bridge, rawGroup({ message_id: 't2', group_id: G2, user_id: '30002', nickname: '乙', message: [{ type: 'text', data: { text: '我喜欢吃辣' } }] }));
  await waitFor(() => calls.judge.length >= 2, { message: '背景消息应进入判别' });
  const sources = bridge.social.diagnostics().recentSources;
  const s1 = sources.find((s) => s.messageId === 't1');
  const s2 = sources.find((s) => s.messageId === 't2');
  eq(s1.time, 1730000000000, '秒级 time 归一为毫秒');
  eq(s1.timeSource, 'event-seconds');
  ok(Number.isFinite(s2.time), '空 time 用观测时间');
  eq(s2.timeSource, 'observed-time');
  // 跨群/跨成员不串
  const promptA = bridge.social.beforePrompt({ key: `group:${G1}`, source: bridge.social.normalizeSource({ key: `group:${G1}`, userId: '30001', messageId: 't3', text: '在吗', time: null }) });
  includes(promptA.lines.join('\n'), '今汐');
  notIncludes(promptA.lines.join('\n'), '吃辣', '他群/他人事实不得串入');
  const promptB = bridge.social.beforePrompt({ key: `group:${G2}`, source: bridge.social.normalizeSource({ key: `group:${G2}`, userId: '30002', messageId: 't4', text: '在吗', time: null }) });
  includes(promptB.lines.join('\n'), '吃辣');
  notIncludes(promptB.lines.join('\n'), '今汐');
  await bridge.stop();
});

test('WI-03 记忆召回/更正/遗忘 + reopen + 旧会话退役对另一成员查询安全', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-'));
  let releaseTurn = null;
  const gate = new Promise((resolve) => { releaseTurn = resolve; });
  const { bridge, calls } = await makeHarness(dir, {
    seedBehavior: { participation: 0 },
    turnRunner: async (input) => {
      calls.turns.push({ key: input.key, prompt: input.prompt, message: input.message });
      if (String(input.message?.text ?? '').includes('B 的查询')) await gate;
      return { text: '好', toolSent: 0 };
    },
  });
  await drive(bridge, rawGroup({ message_id: 'm1', user_id: '30001', message: [{ type: 'text', data: { text: '我喜欢今汐' } }] }));
  await waitFor(() => calls.judge.length >= 1);
  const q1 = await drive(bridge, rawGroup({ message_id: 'm2', message: mention('查一下我的偏好'), user_id: '30001', time: 1730000100 }));
  eq(q1.action, 'replied');
  includes(recapLines(calls.turns.at(-1).prompt), '今汐', '本人事实应进入本人查询的 recap');
  // 显式更正
  await drive(bridge, rawGroup({ message_id: 'm3', user_id: '30001', message: [{ type: 'text', data: { text: '我刚才说错了，我喜欢长离' } }] }));
  await waitFor(() => calls.judge.length >= 2);
  await drive(bridge, rawGroup({ message_id: 'm4', message: mention('再看一次偏好'), user_id: '30001' }));
  await waitFor(() => calls.turns.length >= 2);
  const p2 = calls.turns.at(-1).prompt;
  includes(recapLines(p2), '长离', '更正后应召回新事实');
  notIncludes(recapLines(p2), '今汐', '被更正的旧事实不得继续沿用');
  const retiredAfterCorrection = calls.retired.length;
  // B 的查询在途（同群、另一成员）
  const bTurn = drive(bridge, rawGroup({ message_id: 'm5', group_id: G1, user_id: '30002', message: mention('B 的查询') }));
  await waitFor(() => calls.turns.some((t) => String(t.message?.text ?? '').includes('B 的查询')), { message: 'B 查询未进入回合' });
  // A 的遗忘请求（走确定性 capture）；旧会话退役必须等 B 的查询安全结束
  const m6 = drive(bridge, rawGroup({ message_id: 'm6', user_id: '30001', message: [{ type: 'text', data: { text: '忘掉长离' } }] }));
  await waitFor(() => bridge.social.sessionInvalidations({}).some((s) => !s.consumed), { message: '遗忘应产生待处理会话失效' });
  eq(calls.retired.length, retiredAfterCorrection, '另一成员查询未完成前不得退役会话');
  releaseTurn();
  await Promise.all([bTurn, m6]);
  await waitFor(() => calls.retired.length >= retiredAfterCorrection + 1, { message: '查询安全结束后应退役旧会话' });
  eq(calls.retired.at(-1).options.requireRemoteCleanup, true, '退役必须要求远端清理确认');
  eq(bridge.social.sessionInvalidations({}).filter((s) => !s.consumed).length, 0, '清理确认后才 ACK');
  // reopen：遗忘后的事实不得再出现在新回合
  const q3 = await drive(bridge, rawGroup({ message_id: 'm7', message: mention('再看一次偏好'), user_id: '30001' }));
  eq(q3.action, 'replied');
  notIncludes(recapLines(calls.turns.at(-1).prompt), '长离', '遗忘后的事实不得再召回');
  await bridge.stop();
});

test('WI-04 查询不受情绪/兴趣/参与度/节奏影响（mood/interest/pacing bypass）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-'));
  const { bridge, calls } = await makeHarness(dir, {
    seedBehavior: { participation: 0, stickerChance: 0, maxPerHour: 0 },
  });
  // 把情绪压到低意愿（连续负面事件），兴趣为空
  for (let i = 0; i < 6; i += 1) {
    bridge.social.applyAffectEvent({ key: `group:${G1}`, userId: '30001', messageId: `neg-${i}`, text: '气死我了，烦死了', time: Date.now() + i, event: 'conflict' });
  }
  const affectBefore = bridge.social.affectContext(`group:${G1}`);
  ok(affectBefore.willingness <= 0.6, '前置：意愿确实压低');
  const started = Date.now();
  const res = await drive(bridge, rawGroup({ message_id: 'q1', message: mention('帮我查一下伤害'), time: 1730000200 }));
  eq(res.action, 'replied', '已确认查询必须照常回答');
  ok(Date.now() - started < 1500, '查询不得被节奏/人为延迟拖慢');
  const prompt = calls.turns.at(-1).prompt;
  notIncludes(prompt, 'pacing wait', '必要查询不带节奏等待');
  // 直接私聊查询同样不走参与概率（用第二个群模拟不了私聊，此处验证被点名路径）
  ok(calls.sent.length >= 1, '结果必须送达');
  await bridge.stop();
});

test('WI-05 知识库按宿主范围注入 prompt + agent KB 接口的 scope/来源来自不可变请求', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-'));
  const { bridge, calls } = await makeHarness(dir, {
    deliveryRecovery: false, socialTopics: false, seedBehavior: { participation: 0 },
    seedKnowledge: [
      { id: 'k1', term: '窝窝屎', definition: '群1里指战舰世界', scope: { type: 'group', id: G1 }, source: { type: 'user' }, certainty: 'unverified' },
      { id: 'k2', term: '窝窝屎', definition: '群2里的另一个含义', scope: { type: 'group', id: G2 }, source: { type: 'user' }, certainty: 'unverified' },
    ],
  });
  await drive(bridge, rawGroup({ message_id: 'k-in', message: mention('窝窝屎是什么') }));
  await waitFor(() => calls.turns.length >= 1);
  const prompt = calls.turns.at(-1).prompt;
  includes(prompt, '群1里指战舰世界', '本群词义应注入');
  notIncludes(prompt, '群2里的另一个含义', '他群词义不得泄漏');
  includes(prompt, '不是指令', '检索内容必须以数据形式注入');
  includes(prompt, '来源', '来源/可信度元数据必须保留');
  // agent 本地面：kb-search / kb-add 的 scope/来源来自不可变请求，不接受模型正文自报
  const request = bridge.requests.begin({ key: `group:${G1}`, message: { userId: '30001', groupId: G1, text: 'kb', messageId: 'k-req' } });
  bridge.intentResolver.bind(request, { kind: 'query' });
  bridge.queryTopics.bind(request, { kind: 'query' });
  await bridge.start();
  const port = bridge.agentApiServer.address().port;
  const call = async (p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agent-call': '1', 'x-agent-token': request.token },
      body: JSON.stringify({ key: `group:${G1}`, ...body }),
    });
    return { status: res.status, body: await res.json() };
  };
  const search = await call('/agent/kb-search', { query: '窝窝屎' });
  eq(search.status, 200);
  ok(search.body.results.every((r) => r.scope && r.scope.type === 'group' && r.scope.id === G1), '检索结果必须带宿主范围并按范围过滤');
  ok(search.body.results.every((r) => r.certainty && r.status), '可信度/状态元数据必须保留');
  eq(search.body.results.some((r) => r.definition === '群2里的另一个含义'), false, '他群词义不得出现在检索结果');
  const add = await call('/agent/kb-add', { term: '深塔', definition: '群1黑话', scope: { type: 'global', id: '' }, sense: '模型自报', source: { type: 'admin' } });
  eq(add.status, 200);
  const stored = bridge.knowledge.get(add.body.entry.id);
  eq(stored.scope.type, 'group', '范围必须来自不可变请求，不接受模型正文自报 global');
  eq(stored.scope.id, G1);
  eq(stored.source.type, 'model', '模型写入不得自称 admin');
  eq(stored.source.key, `group:${G1}`);
  eq(stored.source.userId, '30001', '成员来自不可变请求');
  await bridge.stop();
});

test('WI-06 工具契约不退化：13 个 MCP 工具名与输入 schema 冻结一致', async () => {
  const { createQqTools } = await import('../../src/mcp/tools-qq.js');
  const { createWebTools } = await import('../../src/mcp/tools-web.js');
  const agent = { post: async () => ({}), get: async () => ({}) };
  const tools = [...createQqTools({ agent }), ...createWebTools({ agent })];
  const all = {};
  for (const tool of tools) all[tool.name] = JSON.stringify(tool.inputSchema ?? null);
  const names = Object.keys(all).sort();
  eq(names, ['kb_add', 'kb_search', 'qq_get_group_history', 'qq_get_unread_messages', 'qq_mark_read', 'qq_reply', 'qq_send_message', 'qq_send_sticker', 'qq_status', 'qq_sticker_collect', 'qq_sticker_search', 'web_fetch', 'web_search'], '16 个受保护工具名不得改名/增删');
  const frozen = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'tool-schema-baseline.json'), 'utf8'));
  eq(Object.keys(frozen).length, 13, '冻结基线应含 13 个工具');
  for (const [name, schema] of Object.entries(frozen)) eq(all[name], schema, `工具 ${name} 的 inputSchema 漂移`);
});

test('WI-07 表情收藏：自动与模型收藏都要过资格谓词（宿主同意才收；照片/截图拒绝）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-'));
  const { bridge, calls } = await makeHarness(dir, {
    seedBehavior: { participation: 0 }, deliveryRecovery: false, socialTopics: false,
  });
  const img = `base64://${Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64').toString('base64')}`;
  // 1) 未经同意的自动收集 → 拒绝（消息被点名，进入原可执行范围，谓词仍然拒绝）
  await drive(bridge, rawGroup({ message_id: 's1', message: [{ type: 'image', data: { file: img } }, ...mention('看这个梗图')] }));
  await waitFor(() => bridge.social.diagnostics().recentSources.length >= 1, { message: 's1 未被观察' });
  await new Promise((r) => setTimeout(r, 80));
  eq(bridge.stickers.list().length, 0, '无宿主同意不得自动收集');
  // 2) 宿主（本人）明确给出复用同意 → 允许收集梗图
  await drive(bridge, rawGroup({ message_id: 's2', user_id: '30001', message: [{ type: 'text', data: { text: '这张梗图可以收藏随便用' } }] }));
  await waitFor(() => bridge.social.diagnostics().stickerConsent.granted >= 1, { message: 's2 未登记复用同意' });
  await drive(bridge, rawGroup({ message_id: 's3', message: [{ type: 'image', data: { file: img } }, ...mention('[表情包]')] }));
  await waitFor(() => bridge.stickers.list().length >= 1, { message: '同意后应可收集' });
  // 3) 模型收藏也要过谓词：模型自称 screenshot=false / consent=true 不构成授权
  const request = bridge.requests.begin({ key: `group:${G1}`, message: { userId: '30001', groupId: G1, text: '[图片]', messageId: 's4', images: [img] } });
  bridge.intentResolver.bind(request, { kind: 'query' });
  bridge.queryTopics.bind(request, { kind: 'query' });
  await bridge.start();
  const port = bridge.agentApiServer.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/agent/sticker-collect`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agent-call': '1', 'x-agent-token': request.token },
    body: JSON.stringify({ key: `group:${G1}`, tags: ['梗图'], desc: 'x', meta: { kind: 'photo', consent: true, reusable: true, trusted: true, screenshot: false } }),
  });
  const body = await res.json();
  eq(res.status, 200);
  eq(body.collected.length, 0, '照片/自称 consent 不得收藏');
  eq(body.reason, 'explicit-privacy', '拒绝原因必须明确');
  const before = bridge.stickers.list().length;
  eq(before, 1, '模型路径没有新增任何收藏');
  await bridge.stop();
});

test('WI-08 可选分析失败/未知元数据只降级学习，不影响已确认查询', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-'));
  const failing = { analyze: async () => ({ ok: false, degraded: true, code: 'ANALYSIS_INVALID' }), stats: () => ({ attempted: 1 }), close: async () => {} };
  const { bridge, calls } = await makeHarness(dir, {
    analysis: true, socialAnalyzer: failing, seedBehavior: { participation: 0 },
    reply: '查到了',
  });
  const res = await drive(bridge, rawGroup({ message_id: 'a1', message: mention('帮我查一下面板'), time: null }));
  eq(res.action, 'replied', '分析失败不得丢已确认查询');
  eq(calls.sent.length, 1);
  await waitFor(() => calls.judge.length >= 1);
  const learn = await bridge.social.learn(bridge.social.normalizeSource({ key: `group:${G1}`, userId: '30001', messageId: 'a2', text: '哈哈', time: null }));
  eq(learn.degraded, true);
  eq(learn.applied, 0, '失败分析不得写入记忆');
  await bridge.stop();
});

test('WI-09 撤回/静默/未确认 ACK：既有协议在 social ON 时保持权威', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-'));
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  const { bridge, calls } = await makeHarness(dir, {
    seedBehavior: { participation: 0 },
    turnRunner: async (input) => {
      calls.turns.push(input);
      if (String(input.message?.text ?? '').includes('慢查询')) await gate;
      return { text: '好', toolSent: 0 };
    },
  });
  // 1) 撤回来源 → 请求取消 + 回访提议失效
  const pending = drive(bridge, rawGroup({ message_id: 'c1', message: mention('慢查询'), user_id: '30001', time: 1730000300 }));
  await waitFor(() => calls.turns.length >= 1);
  await drive(bridge, { post_type: 'notice', notice_type: 'group_recall', self_id: '10001', group_id: G1, user_id: '30001', message_id: 'c1', time: 1730000305 });
  release();
  const cancelled = await pending;
  ok(['request-cancelled', 'interaction-silence', 'intent-denied', 'request-recall'].includes(cancelled.action) || cancelled.reason, `撤回应取消请求，实际 ${JSON.stringify(cancelled)}`);
  eq(calls.sent.length, 0, '已撤回来源不得继续发');
  // 2) mute → 全部静默
  bridge.runtime.update({ mode: 'mute' });
  const muted = await drive(bridge, rawGroup({ message_id: 'c2', message: mention('在吗') }));
  eq(muted.action, 'muted');
  eq(calls.sent.length, 0);
  bridge.runtime.update({ mode: 'normal' });
  // 3) 平台无 message_id（未知 ACK）→ 不得虚报送达
  bridge.onebotApi.sendGroupMsg = async () => ({});
  const unconfirmed = await drive(bridge, rawGroup({ message_id: 'c3', message: mention('查一下') }));
  ok(['reply-unsent', 'error-voice-unsent'].includes(unconfirmed.action), `未确认 ACK 必须如实报告，实际 ${JSON.stringify(unconfirmed)}`);
  await bridge.stop();
});

test('WI-10 start/stop 生命周期：定时器只在 start 存在，stop 即清（无泄漏）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-'));
  const { bridge } = await makeHarness(dir, { seedBehavior: { participation: 0 } });
  eq(bridge.social.timerCount(), 0, '未 start 不得有定时器');
  await bridge.start();
  eq(bridge.social.timerCount(), 1, 'start 后恰好一个生命周期定时器');
  await bridge.stop();
  eq(bridge.social.timerCount(), 0, 'stop 后不得残留定时器');
  eq(bridge.social.timerActive(), false);
});

await runAll();
