// FUNCTIONAL-RUNTIME-23 Phase A — social runtime facade (tests/social/runtime*.test.mjs).
// Focused RED->GREEN coverage for: immutable normalized host source (seconds/null/replay),
// deterministic capture vs strictly-untrusted proposals, scoped recap/style feedback,
// affect/initiative integration, session-invalidation safe points, sticker consent
// predicate and lifecycle timer hygiene. No real model/platform calls.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, ok, eq, includes, notIncludes, rejects, runAll } from '../harness.mjs';
import { createSocialRuntime } from '../../src/social/runtime.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'social-runtime-'));
const KEY_A = 'group:20001';
const KEY_B = 'group:20002';
const KEY_P = 'private:30001';

function makeRuntime(dir, overrides = {}) {
  const config = {
    social: {
      enabled: true,
      stateDir: path.join(dir, 'state', 'social'),
      analysis: { enabled: false, preset: 'qq-social', timeoutMs: 15000, maxRounds: 20 },
      initiative: { enabled: true, followupDelayMs: 60000, followupTtlMs: 3600000, maxPending: 8 },
      styleFeedback: { enabled: true },
      stickerConsent: { enabled: true },
      personaInterests: [{ topic: '战舰世界', weight: 0.6 }],
      ...(overrides.config ?? {}),
    },
    dsh: { sessionCwd: path.join(dir, 'state') },
    allow: { denyUsers: [] },
    ...overrides.top,
  };
  return createSocialRuntime({
    config,
    log: { info() {}, warn() {}, debug() {}, audit() {} },
    botUserId: '10001',
    now: overrides.now,
    knowledge: overrides.knowledge,
    analyzer: overrides.analyzer,
  });
}

const event = (patch = {}) => ({
  kind: 'group', key: KEY_A, userId: '30001', groupId: '20001',
  text: '你好', messageId: 'm-1', nickname: '甲', time: null,
  mentionedSelf: true, mentionedOthers: false, atList: [], imageFiles: [],
  ...patch,
});

test('RT-01 host source normalization：秒级/空 time 都归一成毫秒，来源留痕', () => {
  const dir = tmp();
  const social = makeRuntime(dir, { now: () => 1730000099000 });
  const seconds = social.normalizeSource(event({ time: 1730000000, messageId: 'm-s' }));
  eq(seconds.time, 1730000000000, '秒必须转毫秒');
  eq(seconds.timeSource, 'event-seconds');
  eq(Object.isFrozen(seconds), true, '宿主来源必须不可变');
  const absent = social.normalizeSource(event({ time: null, messageId: 'm-n' }));
  eq(absent.time, 1730000099000, '缺 time 用观测时间');
  eq(absent.timeSource, 'observed-time');
  ok(Number.isFinite(absent.observedAt), '观测时间必须留痕');
  // event 已带毫秒时不重复放大
  eq(social.normalizeSource(event({ time: 1730000000123, messageId: 'm-ms' })).time, 1730000000123);
  eq(social.normalizeSource(event({ time: 1730000000123 })).timeSource, 'event-ms');
});

test('RT-01 重放/reopen 不得把旧消息重定为新事件（保留原时间与作者/范围）', () => {
  const dir = tmp();
  let tick = 1730000000000;
  const social = makeRuntime(dir, { now: () => tick });
  social.observe(event({ time: null, messageId: 'm-r', text: '我是老消息' }), { eligible: true });
  tick = 1730000500000;
  const replayed = social.observe(event({ time: null, messageId: 'm-r', text: '我是老消息' }), { eligible: true });
  eq(replayed.source.time, 1730000000000, '重放沿用原时间');
  eq(replayed.source.timeSource, 'observed-time');
  eq(replayed.source.userId, '30001', '作者不变');
  eq(replayed.source.key, KEY_A, '范围不变');
});

test('RT-02 capture：确定性显式控制（更正/边界/遗忘）来自真实来源', () => {
  const dir = tmp();
  const social = makeRuntime(dir);
  social.capture(social.normalizeSource(event({ messageId: 'm-2', text: '我喜欢今汐' })));
  const fixed = social.capture(social.normalizeSource(event({ messageId: 'm-3', text: '我刚才说错了，我喜欢长离' })));
  ok(fixed.corrected >= 1, '显式更正必须生效');
  const boundary = social.capture(social.normalizeSource(event({ messageId: 'm-4', text: '以后别主动回我' })));
  ok(boundary.accepted.length + boundary.corrected > 0, '互动边界应被记录');
  const forgot = social.capture(social.normalizeSource(event({ messageId: 'm-5', text: '忘掉我喜欢的角色' })));
  ok((forgot.forgotten?.length ?? 0) >= 1 || forgot.rejected.some((r) => r.code?.startsWith('FORGET')), '遗忘要有真实处理结果');
  if (forgot.sessionInvalidation) {
    eq(forgot.sessionInvalidation.kind, 'session-retirement');
    eq(forgot.sessionInvalidation.consumed, false, '未清理前不得 ACK');
  }
  const sensitive = social.capture(social.normalizeSource(event({ messageId: 'm-6', text: '我的密码是 hunter2，记住它' })));
  ok(sensitive.rejected.length > 0, '敏感内容不得留存');
});

test('RT-03 ingestProposals：不可信提议不能触发操作/身份/confirmed', () => {
  const dir = tmp();
  const social = makeRuntime(dir);
  const src = social.normalizeSource(event({ messageId: 'm-7', text: '哈哈哈' }));
  const op = social.ingestProposals(src, [{ op: 'forget', all: true, text: 'x' }]);
  ok(op.rejected.some((r) => r.code === 'PROPOSAL_OP_NOT_ALLOWED'), 'op 字段必须拒绝');
  const id = social.ingestProposals(src, [{ aboutUserId: '30002', text: '他喜欢猫', category: 'preference' }]);
  ok(id.rejected.length > 0, '第三人称/身份冒充必须拒绝或降级');
  const conf = social.ingestProposals(src, [{ text: '他喜欢猫', truthKind: 'confirmed' }]);
  ok(conf.rejected.some((r) => r.code === 'PROPOSAL_TRUTH_NOT_ALLOWED'), '不可信来源不得 confirmed');
  const joke = social.ingestProposals(src, [{ text: '我是世界冠军', truthKind: 'joke' }]);
  eq(joke.accepted.length, 1, '玩笑可存为非事实');
  ok(joke.accepted[0].truthKind !== 'confirmed', '玩笑仍是不确定');
});

test('RT-04 beforePrompt：按成员/范围召回，遗忘后不再出现；反馈真实影响风格提示', () => {
  const dir = tmp();
  const social = makeRuntime(dir);
  social.capture(social.normalizeSource(event({ messageId: 'm-8', text: '我喜欢今汐，别剧透' })));
  social.capture(social.normalizeSource(event({ messageId: 'm-9', text: '我喜欢吃辣', userId: '30002', nickname: '乙' })));
  const mine = social.beforePrompt({ key: KEY_A, source: social.normalizeSource(event({ messageId: 'm-10', text: '在吗' })) });
  includes(mine.lines.join('\n'), '今汐', '本人事实应进本人 recap');
  notIncludes(mine.lines.join('\n'), '吃辣', '他人事实不得串进本人 recap');
  const before = mine.lines.join('\n');
  social.recordFeedback({ key: KEY_A, userId: '30001', scope: 'member', hint: '说话再简短些，少用感叹号', by: 'operator', source: 'console' });
  const after = social.beforePrompt({ key: KEY_A, source: social.normalizeSource(event({ messageId: 'm-11', text: '在吗' })) });
  includes(after.lines.join('\n'), '说话再简短些', '反馈必须进入后续风格提示');
  notIncludes(before, '说话再简短些');
  // 遗忘后衍生/召回都停止（确定性遗忘按显式目标命中本人事实）
  social.capture(social.normalizeSource(event({ messageId: 'm-12', text: '忘掉今汐' })));
  const later = social.beforePrompt({ key: KEY_A, source: social.normalizeSource(event({ messageId: 'm-13', text: '在吗' })) });
  notIncludes(later.lines.join('\n'), '今汐', '遗忘后的事实不得再召回');
});

test('RT-05 afterDelivery：只记录真实送达的表达，更新关系证据', () => {
  const dir = tmp();
  const social = makeRuntime(dir);
  const src = social.normalizeSource(event({ messageId: 'm-14', text: '今汐强不强' }));
  social.afterDelivery({ source: src, text: '还行吧', kind: 'chat' });
  const style = social.styleState(KEY_A);
  ok(style.replies.length >= 1, '送达表达进入反重复观察');
  const rel = social.relationshipView(KEY_A, '30001');
  ok(rel.familiarity.evidence.exchanges >= 1, '真实互动计入关系证据');
  ok(rel.familiarity.band, '关系给可解释段位');
  ok(!('score' in rel.familiarity), '不向成员暴露关系分数');
});

test('RT-06 initiative：真实来源回访；冷启动平台不支持；重发前重查；ACK 一次；未知即保持', () => {
  const dir = tmp();
  const social = makeRuntime(dir);
  // rev02：窗口能力来自真实入站来源登记（不是调用方开关）
  social.observe(event({ messageId: 'm-15', text: '我那个配装问题还没解决', time: 1730000000 }), { eligible: true });
  const src = social.normalizeSource(event({ messageId: 'm-15', text: '我那个配装问题还没解决' }));
  const cold = social.proposeFollowup({ source: src, content: '你之前那个配装问题后来怎么样了', kind: 'cold', dueAt: Date.now() + 1000, expiresAt: Date.now() + 60000 });
  eq(cold.accepted, false, 'qq_official 无冷启动推送能力');
  eq(cold.reason, 'platform-unavailable');
  const forged = social.proposeFollowup({ source: { ...src, text: '' }, content: '回访', kind: 'followup', dueAt: Date.now(), expiresAt: Date.now() + 60000 });
  eq(forged.accepted, false, '没有真实来源不得回访');
  const okProposal = social.proposeFollowup({ source: src, content: '你之前那个配装问题后来怎么样了', kind: 'followup', dueAt: Date.now() - 1, expiresAt: Date.now() + 600000 });
  eq(okProposal.accepted, true, '有真实来源的未结讨论可回访');
  const gate = social.initiativeGate({ id: okProposal.id, key: KEY_A, userId: '30001', host: { platformSupportsProactive: false, mode: 'normal', passiveWindow: true } });
  eq(gate.allow, true, '被动窗口内的来源回访可发');
  const recheck = social.recheckBeforeSend({ id: okProposal.id, key: KEY_A, userId: '30001', host: { platformSupportsProactive: false, mode: 'mute', passiveWindow: true } });
  eq(recheck.allow, false, '发送前必须重查运行模式');
  eq(recheck.reason, 'mode-mute');
  const unknown = social.recheckBeforeSend({ id: okProposal.id, key: KEY_A, userId: '30001', host: {} });
  eq(unknown.allow, false, '未知状态必须保持不发');
  eq(unknown.hold, true);
  const acked = social.initiativeAck({ id: okProposal.id, status: 'delivered' });
  eq(acked.ok, true);
  const twice = social.initiativeAck({ id: okProposal.id, status: 'delivered' });
  eq(twice.ok, false, 'ACK 只记一次');
  const src2 = social.normalizeSource(event({ messageId: 'm-16', text: '那个配装问题已经解决了' }));
  const same = social.proposeFollowup({ source: src2, content: '回访', kind: 'followup', dueAt: Date.now(), expiresAt: Date.now() + 600000 });
  eq(same.accepted, true, '新来源是新提议');
  social.recall({ key: KEY_A, userId: '30001', messageId: 'm-16' });
  const afterRecall = social.recheckBeforeSend({ id: same.id, key: KEY_A, userId: '30001', host: { platformSupportsProactive: false, mode: 'normal', passiveWindow: true } });
  eq(afterRecall.allow, false, '撤回来源不得继续回访');
});

test('RT-07 生命周期定时器：start 才有、stop 即清、无泄漏', () => {
  const dir = tmp();
  const social = makeRuntime(dir);
  eq(social.timerActive(), false, '未 start 不得有定时器');
  social.startLifecycleTimer({ intervalMs: 50 });
  eq(social.timerActive(), true);
  social.startLifecycleTimer({ intervalMs: 50 });
  eq(social.timerCount(), 1, '重复 start 不叠加定时器');
  social.stopLifecycleTimer();
  eq(social.timerActive(), false);
  eq(social.timerCount(), 0, 'stop 后不得残留定时器');
  social.stopLifecycleTimer(); // 幂等
  eq(social.timerCount(), 0);
});

test('RT-08 会话失效：确认清理后才 ACK；他人查询未完时挂起不打断', async () => {
  const dir = tmp();
  const social = makeRuntime(dir);
  social.capture(social.normalizeSource(event({ messageId: 'm-17', text: '我喜欢今汐' })));
  const forgot = social.capture(social.normalizeSource(event({ messageId: 'm-18', text: '忘掉今汐' })));
  ok(forgot.sessionInvalidation, '遗忘要产生会话失效信号');
  const pending = social.sessionInvalidations({});
  ok(pending.some((s) => s.id === forgot.sessionInvalidation.id && s.consumed === false));
  const deferred = await social.retirementSafePoint({ key: KEY_A, hasActiveRequest: () => true, retire: async () => ({ retired: true }) });
  eq(deferred.deferred, true, '他人有效查询执行中必须延后退役');
  let retiredArgs = null;
  const applied = await social.retirementSafePoint({
    key: KEY_A, hasActiveRequest: () => false,
    retire: async (key, opts) => { retiredArgs = { key, opts }; return { retired: true, reason: 'retired' }; },
  });
  eq(applied.attempted, true);
  eq(retiredArgs.key, KEY_A);
  eq(retiredArgs.opts.requireRemoteCleanup, true, '退役必须要求远端清理确认');
  eq(applied.acked, true, '清理确认后才 ACK');
  eq(social.sessionInvalidations({}).filter((s) => !s.consumed).length, 0);
  social.capture(social.normalizeSource(event({ messageId: 'm-19', text: '我喜欢长离' })));
  const failed = social.capture(social.normalizeSource(event({ messageId: 'm-20', text: '忘掉全部' })));
  ok(failed.sessionInvalidation, '第二次遗忘也要产生失效信号');
  const fail = await social.retirementSafePoint({
    key: KEY_A, hasActiveRequest: () => false,
    retire: async () => ({ retired: false, cleanupPending: true }),
  });
  eq(fail.acked, false, '清理未确认不得 ACK');
  ok(fail.error, '真实失败要如实报告');
  ok(social.sessionInvalidations({}).some((s) => s.consumed === false), '未确认的失效保持挂起');
});

test('RT-09 表情收藏资格：宿主证据才授权；照片/截图/私密一律拒绝', () => {
  const dir = tmp();
  const social = makeRuntime(dir);
  const src = social.normalizeSource(event({ messageId: 'm-20', text: '[图片]' }));
  const denied = social.stickerEligibility({ source: src, meta: { kind: 'meme', consent: true, reusable: true } });
  eq(denied.collectible, false, '模型自称 consent 不是授权');
  social.grantReuseConsent({ key: KEY_A, userId: '30001', by: 'member', source: social.normalizeSource(event({ messageId: 'm-21', text: '这张梗图可以收藏随便用' })) });
  const allowed = social.stickerEligibility({ source: src, meta: { kind: 'meme' } });
  eq(allowed.collectible, true, '真实复用同意 + 梗图可收藏');
  for (const meta of [{ kind: 'meme', screenshot: true }, { kind: 'photo' }, { kind: 'meme', private: true }, { kind: 'sensitive' }]) {
    eq(social.stickerEligibility({ source: src, meta }).collectible, false, `隐私/截图必须拒绝: ${JSON.stringify(meta)}`);
  }
});

test('RT-10 诊断：持久化/降级/平台限制如实暴露', () => {
  const dir = tmp();
  const social = makeRuntime(dir);
  social.observe(event({ messageId: 'm-22', text: '今天打了三把' }), { eligible: true });
  const d = social.diagnostics();
  eq(d.enabled, true);
  ok(d.memory.persistence.writable === true, 'memory 持久化状态可见');
  ok(d.initiative.writable === true);
  eq(d.platform.proactivePush, 'unsupported-qq-official', '平台限制必须明说');
  eq(d.platform.arbitraryColdPush, false);
  ok(Array.isArray(d.affect.interests), '稳定兴趣可见');
  eq(d.affect.interests[0].topic, '战舰世界', 'seeded persona interests');
  social.flush();
});

await runAll();
