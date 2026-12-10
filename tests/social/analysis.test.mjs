// FUNCTIONAL-RUNTIME-23 Phase A — bounded NO-TOOLS social semantic analysis (tests/social/analysis*.test.mjs).
// Strict bounded JSON schema (unknown identity/operation fields rejected), transport reuse of
// createDshIntentJudge (qq-social preset sessions), degradation semantics and usage accounting.
// No real model calls: the judge transport is faked at the injected seam.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, ok, eq, includes, notIncludes, rejects, runAll } from '../harness.mjs';
import { parseSocialAnalysis, createDshSocialAnalyzer, SOCIAL_ANALYSIS_KINDS } from '../../src/dsh/social.js';
import { createSocialRuntime } from '../../src/social/runtime.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'social-analysis-'));

test('AN-01 严格有界 schema：合法分析被接受，未知字段/身份/操作字段一律拒绝', () => {
  const good = parseSocialAnalysis(JSON.stringify({
    facts: [{ text: '喜欢今汐', category: 'preference', aspect: 'likes', value: '今汐', truthKind: 'self-report' }],
    emotion: { event: 'praised', dims: { joy: 0.4 }, certainty: 'certain' },
    topic: { label: '配装讨论', status: 'unfinished' },
    styleHints: ['语气轻松'],
  }));
  eq(good.ok, true, '合法载荷必须解析');
  eq(good.analysis.facts.length, 1);
  for (const bad of [
    { facts: [{ text: 'x', op: 'forget' }] },
    { facts: [{ text: 'x', aboutUserId: '30002' }] },
    { facts: [{ text: 'x', userId: '30002' }] },
    { facts: [{ text: 'x', command: 'ww面板' }] },
    { facts: [{ text: 'x', scope: { type: 'global', id: '' } }] },
    { role: 'system', facts: [] },
    { facts: [{ text: 'x', truthKind: 'confirmed' }] },
    { emotion: { event: 'unknown-event-kind', dims: {} } },
    { topic: { label: 'x', status: 'closed-forever' } },
    { facts: [{ text: 'x'.repeat(900) }] },
    { styleHints: ['x'.repeat(400)] },
  ]) {
    const r = parseSocialAnalysis(JSON.stringify(bad));
    eq(r.ok, false, `必须拒绝: ${JSON.stringify(bad).slice(0, 60)}`);
    ok(r.code, '拒绝要有明确原因');
  }
  eq(parseSocialAnalysis('不是 JSON').ok, false);
  eq(parseSocialAnalysis(JSON.stringify([1, 2])).ok, false);
  eq(parseSocialAnalysis('').ok, false);
});

test('AN-02 分析器传输：合法返回可用；垃圾/工具尝试只降级学习，不抛错', async () => {
  const dir = tmp();
  let usageSeen = 0;
  const fakeJudge = async () => JSON.stringify({
    facts: [{ text: '喜欢今汐', category: 'preference', aspect: 'likes', value: '今汐', truthKind: 'self-report' }],
    emotion: { event: 'praised', dims: { joy: 0.2 }, certainty: 'uncertain' },
    topic: { label: '今汐强度', status: 'unfinished' },
    styleHints: [],
  });
  const analyzer = createDshSocialAnalyzer({
    judge: fakeJudge,
    log: { info() {}, warn() {}, debug() {}, audit() {} },
    onUsage: () => { usageSeen += 1; },
  });
  const res = await analyzer.analyze({ key: 'group:20001', text: '我最喜欢今汐了', userId: '30001' });
  eq(res.ok, true, '合法分析应成功');
  eq(res.analysis.facts.length, 1);
  eq(usageSeen, 1, '用量记账必须执行');
  const garbage = createDshSocialAnalyzer({ judge: async () => '哈哈不是JSON', log: { info() {}, warn() {}, debug() {} } });
  const bad = await garbage.analyze({ key: 'group:20001', text: 'x', userId: '30001' });
  eq(bad.ok, false);
  eq(bad.degraded, true, '分析失败只降级学习');
  eq(bad.code, 'ANALYSIS_INVALID');
  const throwing = createDshSocialAnalyzer({
    judge: async () => { const e = new Error('transport down'); e.code = 'DSH_UNREACHABLE'; throw e; },
    log: { info() {}, warn() {}, debug() {} },
  });
  const down = await throwing.analyze({ key: 'group:20001', text: 'x', userId: '30001' });
  eq(down.ok, false, '传输失败不得抛出');
  eq(down.degraded, true);
  const toolAttempt = createDshSocialAnalyzer({
    judge: async () => { const e = new Error('工具尝试'); e.code = 'DSH_PROTOCOL_MISMATCH'; throw e; },
    log: { info() {}, warn() {}, debug() {} },
  });
  const refused = await toolAttempt.analyze({ key: 'group:20001', text: 'x', userId: '30001' });
  eq(refused.ok, false, '分析阶段出现工具尝试必须拒绝采用');
  eq(refused.degraded, true);
  const stats = analyzer.stats();
  eq(stats.attempted, 1);
  ok(stats.completed >= 1, '完成计数可见');
  await analyzer.close();
});

test('AN-03 分析失败只降级可选学习；显式隐私/拒绝控制不受影响', async () => {
  const dir = tmp();
  const failing = createDshSocialAnalyzer({ judge: async () => 'boom', log: { info() {}, warn() {}, debug() {} } });
  const config = {
    social: {
      enabled: true,
      stateDir: path.join(dir, 'state', 'social'),
      analysis: { enabled: true, preset: 'qq-social', timeoutMs: 15000, maxRounds: 20 },
      initiative: { enabled: false }, styleFeedback: { enabled: true }, stickerConsent: { enabled: true },
      personaInterests: [],
    },
    dsh: { sessionCwd: path.join(dir, 'state') },
    allow: { denyUsers: [] },
  };
  const social = createSocialRuntime({ config, log: { info() {}, warn() {}, debug() {}, audit() {} }, botUserId: '10001', analyzer: failing });
  const src = social.normalizeSource({ kind: 'group', key: 'group:20001', userId: '30001', groupId: '20001', text: '我喜欢今汐', messageId: 'a-1', nickname: '甲', time: null });
  const learned = await social.learn(src);
  eq(learned.degraded, true, '分析失败必须降级');
  eq(learned.applied, 0, '失败的分析不得写入记忆');
  // 显式控制走确定性 capture，不受分析故障影响
  const forgot = social.capture(social.normalizeSource({ kind: 'group', key: 'group:20001', userId: '30001', groupId: '20001', text: '以后别主动回我', messageId: 'a-2', time: null }));
  ok(forgot.accepted.length >= 1, '显式边界必须照常生效');
  const prompt = social.beforePrompt({ key: 'group:20001', source: social.normalizeSource({ kind: 'group', key: 'group:20001', userId: '30001', text: '在吗', messageId: 'a-3', time: null }) });
  ok(Array.isArray(prompt.lines), '查询提示组装不受分析故障影响');
});

test('AN-04 分析产物严格不可信：只能走 ingestProposals，玩笑/传闻保持不确定', async () => {
  const dir = tmp();
  const judge = async () => JSON.stringify({
    facts: [
      { text: '是世界冠军', category: 'preference', aspect: 'general', value: '世界冠军', truthKind: 'joke' },
      { text: '据说他住上海', category: 'preference', aspect: 'general', value: '住上海', truthKind: 'unknown' },
    ],
    emotion: { event: 'teased', dims: { amusement: 0.3 }, certainty: 'uncertain' },
    topic: null,
    styleHints: [],
  });
  const analyzer = createDshSocialAnalyzer({ judge, log: { info() {}, warn() {}, debug() {} } });
  const config = {
    social: {
      enabled: true,
      stateDir: path.join(dir, 'state', 'social'),
      analysis: { enabled: true, preset: 'qq-social', timeoutMs: 15000, maxRounds: 20 },
      initiative: { enabled: false }, styleFeedback: { enabled: true }, stickerConsent: { enabled: true },
      personaInterests: [],
    },
    dsh: { sessionCwd: path.join(dir, 'state') },
    allow: { denyUsers: [] },
  };
  const social = createSocialRuntime({ config, log: { info() {}, warn() {}, debug() {}, audit() {} }, botUserId: '10001', analyzer });
  const src = social.normalizeSource({ kind: 'group', key: 'group:20001', userId: '30001', groupId: '20001', text: '哈哈', messageId: 'b-1', time: 1730000000 });
  const learned = await social.learn(src);
  eq(learned.degraded, false);
  ok(learned.applied >= 1, '可选学习应写入（作为不确定事实）');
  const recap = social.beforePrompt({ key: 'group:20001', source: social.normalizeSource({ kind: 'group', key: 'group:20001', userId: '30001', text: '在吗', messageId: 'b-2', time: 1730000100 }) });
  const text = recap.lines.join('\n');
  ok(!/confirmed|已确认事实/.test(text), '不可信产物不得呈现为确认事实');
  includes(text, '不确定', '玩笑/传闻必须标注不确定');
  await analyzer.close();
});

test('AN-05 kinds 集合封闭（新增类别须显式声明，不能静默接受）', () => {
  ok(SOCIAL_ANALYSIS_KINDS.emotion.includes('praised'));
  eq(parseSocialAnalysis(JSON.stringify({ facts: [], emotion: { event: 'praised', dims: {}, certainty: 'certain' } })).ok, true);
  eq(parseSocialAnalysis(JSON.stringify({ facts: [], extraUnknownTop: 1 })).ok, false);
});

await runAll();
