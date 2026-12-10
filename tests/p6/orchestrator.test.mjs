// P6-ORCH-01：编排器（api-spec §10.4）——路由提示、工具已发不补发、报错话术、排队安静、冷却记账。
import { test, eq, ok, runAll } from '../harness.mjs';
import { createOrchestrator } from '../../src/pipeline/orchestrator.js';
import { createContextStore } from '../../src/router/context.js';
import { loadSeed, buildCatalog } from '../../src/router/catalog.js';
import { route } from '../../src/router/decide.js';
import { BridgeError } from '../../src/errors.js';
import { createBehaviorState } from '../../src/pipeline/behavior.js';

const catalog = buildCatalog({ seed: loadSeed() });
const TOKEN = 'token-abcdefgh';

/** 造一个可控环境：假 session、假 sender、脚本化的一轮结果。 */
function harness({ turn, sendSticker, stickers } = {}) {
  const sent = [];
  const audits = [];
  const context = createContextStore({ now: () => Date.now() });
  const log = { debug() {}, info() {}, warn() {}, error() {}, audit: (e, f) => audits.push({ e, f }) };
  // 真契约：`ensure()` 返回**会话 id 字符串**（早先 mock 成对象，掩盖了 sessionId=undefined 的缺陷）
  const sessions = { ensured: [], async ensure(key) { this.ensured.push(key); return `s-${key}`; } };
  let turnIndex = 0;
  const turns = Array.isArray(turn) ? turn : [turn ?? { text: '好的呀' }];
  const orch = createOrchestrator({
    log, catalog, context, sessions, router: { route }, sendSticker, stickers,
    turnRunner: async (input) => {
      const t = turns[Math.min(turnIndex, turns.length - 1)];
      turnIndex += 1;
      if (typeof t === 'function') return t(input);
      if (t instanceof Error) throw t;
      return t;
    },
    sender: { send: async (msg) => { sent.push(msg); return { ok: true }; } },
    persona: { cues: { tone: ['松弛'] } },
  });
  return { orch, sent, audits, context, sessions, nextTurn: (t) => turns.push(t) };
}

const evt = (text, over = {}) => ({
  key: 'group:20001', token: TOKEN,
  message: { text, userId: '30001', groupId: '20001', nickname: '甲', messageId: 'm-1', ...over },
});

test('ORCH-01 普通回复：渲染后发群、写上下文、审计路由结果', async () => {
  const h = harness({ turn: { text: '**今汐** 面板我看看……\n\n稍等。' } });
  const out = await h.orch.handle(evt('随便聊聊'));
  eq(out.action, 'replied');
  eq(h.sent.length, 1);
  eq(h.sent[0].text, '今汐 面板我看看……\n\n稍等。', 'Markdown 应清洗掉');
  eq(h.sent[0].replyToMessageId, undefined, '普通群聊自动回复不强制引用');
  eq(h.sessions.ensured, ['group:20001']);
  ok(h.audits.some((a) => a.e === 'orchestrator.routed'));
  eq(h.context.snapshot('group:20001').recentTurns.length, 2, '用户一条 + 机器人一条');
});

test('ORCH-01 工具已发群消息 → 不补发模型文本（防重复发言）', async () => {
  const h = harness({ turn: { toolSent: 2, toolSummary: '已发送', command: 'ww今汐面板', domain: 'wuthering-waves' } });
  const out = await h.orch.handle(evt('看看今汐的面板'));
  eq(out.action, 'tool-sent');
  eq(h.sent.length, 0, '不得重复发言');
  eq(h.context.snapshot('group:20001').lastCommand, 'ww今汐面板');
});

test('ORCH-01 轮次抛错 → 按 persona 发一句人话（不泄漏内部）', async () => {
  const h = harness({ turn: new BridgeError('BACKEND_TIMEOUT', 'backend slow at /srv/x, HTTP 500') });
  const out = await h.orch.handle(evt('看看今汐面板'));
  eq(out.action, 'error-voice');
  eq(out.code, 'BACKEND_TIMEOUT');
  eq(h.sent.length, 1);
  ok(!/500|\/srv|HTTP/.test(h.sent[0].text), h.sent[0].text);
  ok(h.audits.some((a) => a.e === 'orchestrator.turn-failed'));
});

test('ORCH-01 turnRunner 返回 error 字段（工具失败）→ 同样走话术', async () => {
  const h = harness({ turn: { error: new BridgeError('PERMISSION_DENIED', 'policy') } });
  const out = await h.orch.handle(evt('帮我绑定一下uid'));
  eq(out.action, 'error-voice');
  eq(out.code, 'PERMISSION_DENIED');
  eq(out.retriable, false);
});

test('ORCH-01 DSH 不可达（queued）→ 默认安静，不刷屏', async () => {
  const h = harness({ turn: { queued: true } });
  const out = await h.orch.handle(evt('你好'));
  eq(out.action, 'queued');
  eq(h.sent.length, 0);
  eq(h.orch.stats().queued, 1);
});

test('ORCH-01 空回复 → skipped（不发明内容）', async () => {
  const h = harness({ turn: { text: '   ' } });
  const out = await h.orch.handle(evt('你好'));
  eq(out.action, 'empty');
  eq(h.sent.length, 0);
});

test('ORCH-01 提示词：会话 key/令牌 + 路由提示 + L2 候选', async () => {
  const h = harness({ turn: { text: 'ok' } });
  const d = route('帮我看看今汐的面板', catalog, {});
  const prompt = h.orch.buildPrompt({ key: 'group:20001', token: TOKEN, decision: d, message: { text: '帮我看看今汐的面板', userId: '30001', groupId: '20001', nickname: '甲' } });
  ok(prompt.includes('key=group:20001') && prompt.includes(`token=${TOKEN}`), prompt);
  ok(prompt.includes('【路由】'), prompt);
  ok(prompt.includes('甲(30001)') && prompt.includes('群 20001'), prompt);
  eq(prompt.includes('【候选】'), d.layer === 'L2');
});

test('ORCH-01 分批渲染：长回复按条数上限发出且带省略号', async () => {
  // 需要超过 maxLength(450) × maxMessages(3) 才会触发截断
  const long = Array.from({ length: 200 }, (_, i) => `第${i}句完整的话。`).join('');
  const h = harness({ turn: { text: long } });
  const out = await h.orch.handle(evt('讲个长故事'));
  eq(out.sent <= 3, true, `最多 3 条，实际 ${out.sent}`);
  eq(h.sent.length, out.sent);
  ok(h.sent[h.sent.length - 1].text.endsWith('…'), '截断应有省略号');
});

test('ORCH-01 统计口径：replied/toolSent/errored/queued/skipped 各自累计', async () => {
  const h = harness({ turn: [{ text: '一' }, { toolSent: 1 }, new BridgeError('BACKEND_TIMEOUT', 'x'), { queued: true }, { text: '' }] });
  await h.orch.handle(evt('a'));
  await h.orch.handle(evt('b'));
  await h.orch.handle(evt('c'));
  await h.orch.handle(evt('d'));
  await h.orch.handle(evt('e'));
  const s = h.orch.stats();
  eq(s.handled, 5);
  eq(s.replied, 1);
  eq(s.toolSent, 1);
  eq(s.errored, 1);
  eq(s.queued, 1);
  eq(s.skipped, 1);
});

test('ORCH-01 报错返回体必须带 retriable/category（终审 Z-4）', async () => {
  for (const [code, expectRetriable] of [['RATE_LIMITED', true], ['QUEUE_OVERFLOW', true], ['BACKEND_401', false], ['BACKEND_TIMEOUT', true]]) {
    const h = harness({ turn: new BridgeError(code, 'boom') });
    const out = await h.orch.handle(evt('查一下'));
    eq(out.code, code);
    eq(out.retriable, expectRetriable, `${code} 的 retriable 应与 errors.js 一致`);
    ok(typeof out.category === 'string' && out.category.length > 0, `${code} 缺 category`);
  }
});

test('ORCH-01 同一会话串行处理（并发三条也不会交错）', async () => {
  const order = [];
  const h = harness({
    turn: async (input) => {
      order.push(`start:${input.message.text}`);
      await new Promise((r) => setTimeout(r, 30));
      order.push(`end:${input.message.text}`);
      return { text: `回复${input.message.text}` };
    },
  });
  await Promise.all([
    h.orch.handle(evt('A')),
    h.orch.handle(evt('B')),
    h.orch.handle(evt('C')),
  ]);
  eq(order, ['start:A', 'end:A', 'start:B', 'end:B', 'start:C', 'end:C'], `不得交错：${JSON.stringify(order)}`);
  eq(h.sent.map((m) => m.text), ['回复A', '回复B', '回复C'], '回群顺序必须与提问顺序一致');
});

test('ORCH-01 回群失败不静默：返回 reply-unsent 并记审计', async () => {
  const h = harness({ turn: { text: '好的' } });
  h.orch = null;
  // 换一个发送必失败的编排器
  const { createOrchestrator } = await import('../../src/pipeline/orchestrator.js');
  const audits = [];
  const orch = createOrchestrator({
    log: { debug() {}, info() {}, warn() {}, error() {}, audit: (e, f) => audits.push({ e, f }) },
    catalog, context: h.context, sessions: { ensure: async () => 's' },
    router: { route },
    turnRunner: async () => ({ text: '好的' }),
    sender: { send: async () => { throw new Error('gateway down'); } },
  });
  const out = await orch.handle(evt('你好'));
  eq(out.action, 'reply-unsent');
  eq(orch.stats().sendFailed, 1);
  ok(audits.some((a) => a.e === 'orchestrator.reply-send-failed'));
});

test('ORCH-01 报错话术自己也发不出去时同样留痕（error-voice-unsent）', async () => {
  const { createOrchestrator } = await import('../../src/pipeline/orchestrator.js');
  const audits = [];
  const orch = createOrchestrator({
    log: { debug() {}, info() {}, warn() {}, error() {}, audit: (e, f) => audits.push({ e, f }) },
    catalog, context: createContextStore(), sessions: { ensure: async () => 's' },
    router: { route },
    turnRunner: async () => { throw new BridgeError('BACKEND_TIMEOUT', 'slow'); },
    sender: { send: async () => { throw new Error('gateway down'); } },
  });
  const out = await orch.handle(evt('查一下'));
  eq(out.action, 'error-voice-unsent');
  eq(out.code, 'BACKEND_TIMEOUT');
  ok(audits.some((a) => a.e === 'orchestrator.error-voice-send-failed'));
});

test('ORCH-02 运行模式：mute 全静默、queries-only 只回命令', async () => {
  const mk = (mode) => {
    const sent = [];
    const orch = createOrchestrator({
      log: { info() {}, warn() {}, debug() {}, error() {}, audit() {} },
      catalog, context: createContextStore(),
      sessions: { ensure: async () => 's1' },
      router: { route: (text) => (text.startsWith('ww') ? { layer: 'L1', command: 'ww今汐面板', margin: 0.8, candidates: [], hint: 'h' } : { layer: 'L3', command: null, margin: 0.05, candidates: [], hint: 'h' }) },
      turnRunner: async () => ({ text: '回复' }),
      sender: { send: async (m) => { sent.push(m); return { ok: true }; } },
      runtime: { mode: () => mode },
      cfg: {},
    });
    return { orch, sent };
  };
  for (const mode of ['mute', 'queries-only']) {
    const { orch, sent } = mk(mode);
    const r1 = await orch.handle({ key: 'group:1', token: 't', message: { text: '今天天气不错', userId: '2' } });
    const r2 = await orch.handle({ key: 'group:1', token: 't', message: { text: 'ww今汐面板', userId: '2' } });
    if (mode === 'mute') {
      eq(r1.action, 'muted');
      eq(r2.action, 'muted');
      eq(sent.length, 0, 'mute 下不应发任何消息');
    } else {
      eq(r1.action, 'muted-chat');
      eq(r2.action !== 'muted' && r2.action !== 'muted-chat', true, '查询应正常处理');
      eq(sent.length, 1, 'queries-only 只回命令');
    }
  }
});

test('ORCH-03 行为闸门：未点名 L3 由参与意愿决定是否插话（被 @ 不受影响）', async () => {
  const mk = (joinVerdict) => {
    const sent = [];
    const orch = createOrchestrator({
      log: { info() {}, warn() {}, debug() {}, error() {}, audit() {} },
      catalog, context: createContextStore(),
      sessions: { ensure: async () => 's1' },
      router: { route: () => ({ layer: 'L3', command: null, margin: 0.05, candidates: [], hint: '闲聊' }) },
      turnRunner: async () => ({ text: '回复' }),
      sender: { send: async (m) => { sent.push(m); return { ok: true }; } },
      behavior: { get: () => ({ personaExtra: '', stickerChance: 0 }), shouldJoinChat: () => joinVerdict, markSpoke() {} },
      cfg: {},
    });
    return { orch, sent };
  };
  const quiet = mk({ ok: false, reason: 'probability' });
  const r = await quiet.orch.handle({ key: 'group:1', token: 't', message: { text: '随便聊聊', userId: '2', mentioned: false } });
  eq(r.action, 'ignored-chat');
  eq(quiet.sent.length, 0, '不参与时不应发消息');

  const join = mk({ ok: true });
  const r2 = await join.orch.handle({ key: 'group:1', token: 't', message: { text: '随便聊聊', userId: '2', mentioned: false } });
  ok(r2.action !== 'ignored-chat' && join.sent.length === 1, '参与时正常回复');

  const mentioned = mk({ ok: false, reason: 'probability' });
  const r3 = await mentioned.orch.handle({ key: 'group:1', token: 't', message: { text: '大家好', userId: '2', mentioned: true } });
  ok(r3.action !== 'ignored-chat', '被 @ 时不受参与意愿限制');
});

test('ORCH-04 静默协议：模型只输出 <SILENCE> 时不发群，混在正文里则剥掉标记', async () => {
  const mk = (text) => {
    const sent = [];
    const orch = createOrchestrator({
      log: { info() {}, warn() {}, debug() {}, error() {}, audit() {} },
      catalog, context: createContextStore(),
      sessions: { ensure: async () => 's1' },
      router: { route: () => ({ layer: 'L3', command: null, margin: 0.05, candidates: [], hint: '闲聊' }) },
      turnRunner: async () => ({ text }),
      sender: { send: async (m) => { sent.push(m.text); return { ok: true }; } },
      cfg: {},
    });
    return { orch, sent };
  };
  const silent = mk('<SILENCE>');
  const r = await silent.orch.handle({ key: 'group:1', token: 't', message: { text: '嗯', userId: '2', mentioned: true } });
  eq(r.action, 'silent');
  eq(silent.sent.length, 0, '静默标记不能发进群');
  const mixed = mk('行吧 <silence> 我不说了');
  const r2 = await mixed.orch.handle({ key: 'group:1', token: 't', message: { text: '嗯', userId: '2', mentioned: true } });
  eq(r2.action, 'replied');
  eq(mixed.sent, ['行吧 我不说了']);
});

test('ORCH-05 主动/点名后模型选择沉默均不强制重试', async () => {
  const audits = [];
  const run = async ({ mentioned, turns }) => {
    const sent = [];
    let n = 0;
    const orch = createOrchestrator({
      log: { info() {}, warn() {}, debug() {}, error() {}, audit: (e, f) => audits.push({ e, f }) },
      catalog, context: createContextStore(),
      sessions: { ensure: async () => 's1' },
      router: { route: () => ({ layer: 'L3', command: null, margin: 0.05, candidates: [], hint: '闲聊' }) },
      turnRunner: async () => turns[Math.min(n++, turns.length - 1)],
      sender: { send: async (m) => { sent.push(m.text); return { ok: true }; } },
      behavior: { get: () => ({ personaExtra: '', stickerChance: 0 }), shouldJoinChat: () => ({ ok: true }), markSpoke() {} },
      cfg: {},
    });
    const res = await orch.handle({ key: 'group:1', token: 't', message: { text: '随便聊聊', userId: '2', mentioned } });
    return { res, sent, calls: n };
  };
  // 后续脚本即使有文本，也不能为覆盖沉默而调用
  const a = await run({ mentioned: false, turns: [{ text: '<SILENCE>' }, { text: '这话题我有话说' }] });
  eq(a.res.action, 'silent');
  eq(a.sent, []);
  eq(a.calls, 1, '合法沉默不能强制重试');
  ok(!audits.some((x) => x.e === 'orchestrator.silence-retry'));
  // 被 @ 同样保留已判断的沉默
  const b = await run({ mentioned: true, turns: [{ text: '<SILENCE>' }, { text: '在呢，怎么了' }] });
  eq(b.res.action, 'silent');
  eq(b.sent, []);
  eq(b.calls, 1, '被 @ 也不强迫模型改变已判断的沉默');
  // 对方明确让它闭嘴：不重试
  const hush = createOrchestrator({
    log: { info() {}, warn() {}, debug() {}, error() {}, audit() {} },
    catalog, context: createContextStore(),
    sessions: { ensure: async () => 's1' },
    router: { route: () => ({ layer: 'L3', command: null, margin: 0.05, candidates: [], hint: '闲聊' }) },
    turnRunner: async () => ({ text: '<SILENCE>' }),
    sender: { send: async () => ({ ok: true }) },
    cfg: {},
  });
  const hushRes = await hush.handle({ key: 'group:1', token: 't', message: { text: '闭嘴，别说话', userId: '2', mentioned: true } });
  eq(hushRes.action, 'silent', '明确要求闭嘴时保持静默且不重试');
});

test('ORCH-06 跟话沿用原窗口并在发送确认后记账，不重新开启窗口', async () => {
  const sent = [];
  const marked = [];
  let followChecks = 0;
  const orch = createOrchestrator({
    log: { info() {}, warn() {}, debug() {}, error() {}, audit() {} },
    catalog, context: createContextStore(),
    sessions: { ensure: async () => 's1' },
    router: { route: () => ({ layer: 'L3', command: null, margin: 0.05, candidates: [], hint: '闲聊' }) },
    turnRunner: async ({ prompt }) => ({ text: prompt.includes('跟进这个群') ? '顺着接一句' : '回复' }),
    sender: { send: async (m) => { sent.push(m.text); return { ok: true }; } },
    behavior: {
      get: () => ({ personaExtra: '', stickerChance: 0 }),
      shouldJoinChat: () => ({ ok: false, reason: 'probability' }), // 概率闸门故意拒绝
      shouldFollowUp: () => { followChecks += 1; return true; },      // 但处在跟进窗口
      markFollowUp: (k) => marked.push(k),
      markSpoke: () => {},
      markEngaged: () => { throw new Error('跟话不能重开窗口'); },
    },
    cfg: {},
  });
  const res = await orch.handle({ key: 'group:1', token: 't', message: { text: '接着聊刚才那个', userId: '2', mentioned: false } });
  ok(followChecks >= 1, '应先检查跟进窗口');
  eq(res.action, 'replied', '跟进窗口内应接话（即使概率闸门拒绝）');
  eq(sent, ['顺着接一句']);
  ok(marked.includes('group:1'), '确认发送后应记跟话预算');
  // 无跟进窗口时仍走概率闸门并保持沉默
  const orch2 = createOrchestrator({
    log: { info() {}, warn() {}, debug() {}, error() {}, audit() {} },
    catalog, context: createContextStore(),
    sessions: { ensure: async () => 's1' },
    router: { route: () => ({ layer: 'L3', command: null, margin: 0.05, candidates: [], hint: '闲聊' }) },
    turnRunner: async () => ({ text: '不应发出' }),
    sender: { send: async () => ({ ok: true }) },
    behavior: { get: () => ({ personaExtra: '', stickerChance: 0 }), shouldFollowUp: () => false, shouldJoinChat: () => ({ ok: false, reason: 'probability' }), markFollowUp() {}, markSpoke() {}, markEngaged() {} },
    cfg: {},
  });
  const res2 = await orch2.handle({ key: 'group:2', token: 't', message: { text: '无关闲聊', userId: '2', mentioned: false } });
  eq(res2.action, 'ignored-chat');
});

function chatHarness({ turn = { text: '接一句' }, senderFails = false, behaviorOpts = {} } = {}) {
  let ts = 1_700_000_000_000;
  let probability = 0;
  const sent = [];
  const behavior = createBehaviorState({ now: () => ts, random: () => probability });
  behavior.update({ participation: 0.1, cooldownSec: 0, maxPerHour: 10, followCooldownSec: 20, maxFollowReplies: 2, ...behaviorOpts });
  const orch = createOrchestrator({
    catalog, context: createContextStore(), sessions: { ensure: async () => 's1' },
    router: { route: () => ({ layer: 'L3', margin: 0, candidates: [], hint: '闲聊' }) },
    behavior, turnRunner: async () => turn,
    sender: { send: async (message) => {
      if (senderFails) throw Error('QQ offline');
      sent.push(message.text);
    } },
  });
  return { orch, behavior, sent, tick: (ms) => { ts += ms; }, rejectProbability: () => { probability = 0.99; } };
}

test('ORCH-07 连续跟话不重置次数与窗口，达上限后回到参与概率（文本与工具发送都记账）', async () => {
  for (const turn of [{ text: '接一句' }, { toolSent: 1 }]) {
    const h = chatHarness({ turn });
    const input = evt('群聊话题', { mentioned: false });
    await h.orch.handle(input);
    h.rejectProbability();
    for (let n = 1; n <= 2; n += 1) {
      h.tick(21_000);
      const out = await h.orch.handle(input);
      ok(['replied', 'tool-sent'].includes(out.action));
      eq(h.behavior.engagementOf(input.key).count, n, '成功跟话累计次数不能重置');
    }
    h.tick(21_000);
    eq((await h.orch.handle(input)).action, 'ignored-chat', '上限后不能继续保证接话');
    ok(['replied', 'tool-sent'].includes((await h.orch.handle(evt('大肥鱼在吗', { mentioned: true }))).action), '被点名仍然可以回复');
  }
});

test('ORCH-08 沉默或发送失败不消耗主动发言额度（文本与工具发送都只在成功后记账）', async () => {
  for (const options of [{ turn: { text: '<SILENCE>' } }, { senderFails: true }]) {
    const h = chatHarness(options);
    h.behavior.update({ maxPerHour: 1 });
    await h.orch.handle(evt('群聊话题', { mentioned: false }));
    eq(h.sent.length, 0);
    eq(h.behavior.shouldJoinChat('group:20001').ok, true, '未成功发言不应占小时额度');
    eq(h.behavior.engagementOf('group:20001'), null, '未成功发言不应开启跟话窗口');
  }
  // 对照：文本和工具发送成功后都必须记账
  for (const turn of [{ text: '接一句' }, { toolSent: 1 }]) {
    const h = chatHarness({ turn });
    h.behavior.update({ maxPerHour: 1 });
    await h.orch.handle(evt('群聊话题', { mentioned: false }));
    eq(h.behavior.shouldJoinChat('group:20001').reason, 'hourly-cap', '成功发送必须计入发言额度');
  }
});

test('ORCH-09 跟话冷却内从普通参与分支也不能插话（join 回退共享 followCooldown）', async () => {
  const h = chatHarness();
  const input = evt('群聊话题', { mentioned: false });
  eq((await h.orch.handle(input)).action, 'replied');
  h.rejectProbability();
  h.tick(3_000);
  const out = await h.orch.handle(input);
  eq(out.action, 'ignored-chat', '跟话冷却内 join 回退也应被拦下');
  eq(out.reason, 'follow-cooldown');
  h.tick(20_000);
  eq((await h.orch.handle(input)).action, 'replied', '跟话冷却过后可继续跟话');
});

test('ORCH-10 共享发言冷却同样约束跟话（冷却内不跟话）', async () => {
  const h = chatHarness({ behaviorOpts: { cooldownSec: 60, followCooldownSec: 0 } });
  const input = evt('群聊话题', { mentioned: false });
  eq((await h.orch.handle(input)).action, 'replied');
  h.tick(30_000);
  const out = await h.orch.handle(input);
  eq(out.action, 'ignored-chat', '发言冷却内跟话应被拦下');
  eq(out.reason, 'cooldown');
});

test('ORCH-11 一轮多段文本或工具发送只记一次发言预算（不重复记账）', async () => {
  for (const turn of [{ text: '内容。'.repeat(200) }, { toolSent: 3 }]) {
    const h = chatHarness({ turn });
    h.behavior.update({ maxPerHour: 2, maxFollowReplies: 0, followCooldownSec: 0 });
    await h.orch.handle(evt('群聊话题', { mentioned: false }));
    eq(h.behavior.shouldJoinChat('group:20001').ok, true, '一轮只应消耗一次额度，重复记账会立刻封顶');
    await h.orch.handle(evt('群聊话题', { mentioned: false }));
    eq(h.behavior.shouldJoinChat('group:20001').reason, 'hourly-cap', '两轮恰好用满两次额度');
  }
});

test('点名问会不会发表情包，发送真实库条目并等 ACK', async () => {
  const picked = [];
  const h = harness({
    turn: () => { throw new Error('should not call the model'); },
    stickers: { list: () => [{id:'actual',pack:'dafeiyu-diwer',desc:'打招呼'}], search: () => [] },
    sendSticker: async (input) => { picked.push(input); return {sent:1}; },
  });
  const result = await h.orch.handle({...evt('会发表情包吗',{mentioned:true}),intent:{kind:'query'}});
  eq(result.action,'tool-sent');
  eq(picked.map(x=>[x.id,x.explicit]),[['actual',true]]);
  eq(h.sent.length,0);
});

test('Codex 选中表情走 QQ 图片发送器，确认后不补发备选文字', async () => {
  const picked=[];
  const h=harness({turn:{text:'备选回复',stickerId:'actual'},sendSticker:async input=>{picked.push(input);return {sent:1};}});
  const result=await h.orch.handle(evt('嘿嘿',{mentioned:true}));
  eq(result.action,'tool-sent');
  eq(picked.map(x=>x.id),['actual']);
  eq(h.sent.length,0);
});

test('平台没有确认表情送达时不重复补发表情或备选文字', async () => {
  const err=new BridgeError('ONEBOT_ACTION_FAILED','missing ACK');
  const h=harness({turn:{text:'备选回复',stickerId:'actual'},sendSticker:async()=>{throw err;}});
  const result=await h.orch.handle(evt('好耶',{mentioned:true}));
  eq(result.action,'reply-unsent');
  eq(h.sent.length,0);
});

await runAll();
