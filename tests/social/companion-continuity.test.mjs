import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, includes, notIncludes, runAll } from '../harness.mjs';
import { createSocialRuntime } from '../../src/social/runtime.js';
import { createSocialMemory } from '../../src/social/memory.js';

const KEY = 'group:20001';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'companion-continuity-'));
const source = (patch = {}) => ({ key: KEY, kind: 'group', groupId: '20001', userId: '30001', messageId: 'm1', text: '你好', time: Date.parse('2026-10-31T12:00:00Z'), ...patch });
function runtime(dir, extra = {}) {
  return createSocialRuntime({
    config: { social: { enabled: true, stateDir: dir, analysis: { enabled: Boolean(extra.analyzer) }, initiative: { enabled: true }, styleFeedback: { enabled: true } }, dsh: { sessionCwd: dir } },
    now: () => Date.parse('2026-10-31T12:01:00Z'), botUserId: '10001', ...extra,
  });
}
const prompt = (social, patch = {}) => social.beforePrompt({ key: patch.key ?? KEY, source: social.normalizeSource(source({ messageId: 'next', ...patch })) }).lines.join('\n');

test('COMP-01 semantic analyzer value survives the existing strict memory interface', async () => {
  const social = runtime(tmp(), { analyzer: { analyze: async () => ({ ok: true, analysis: { facts: [{ text: '我习惯喝乌龙茶', category: 'preference', aspect: 'drink', value: '乌龙茶', truthKind: 'self-report' }] } }) } });
  const r = social.observe(source({ text: '我最近习惯喝乌龙茶，记一下' }));
  await r.decision;
  const facts = social.memoryFor({ key: KEY, userId: '30001' }).facts;
  ok(facts.some(f => f.value === '乌龙茶'), 'a grounded semantic preference must be accepted');
});

test('COMP-02 reported/fictional claims and invented values never become personal facts', async () => {
  for (const text of ['他说“我喜欢乌龙茶”', '假如我喜欢乌龙茶呢', '我今天有点困', '我习惯喝红茶', '小明喜欢乌龙茶，我喜欢红茶', '我不喜欢乌龙茶', '我想试试乌龙茶']) {
    const social = runtime(tmp(), { analyzer: { analyze: async () => ({ ok: true, analysis: { facts: [{ text: '我喜欢乌龙茶', category: 'preference', aspect: 'drink', value: '乌龙茶', truthKind: 'self-report' }] } }) } });
    await social.observe(source({ text })).decision;
    ok(!social.memoryFor({ key: KEY, userId: '30001' }).facts.some(f => f.text.includes('我喜欢乌龙茶')), `bad attribution: ${text}`);
  }
});

test('COMP-03 finite aliases rank a relevant older fact over recent unrelated facts, preserving scope and invalidation', () => {
  const dir = tmp(); let at = Date.parse('2026-10-31T12:00:00Z');
  const memory = createSocialMemory({ file: path.join(dir, 'memory.json'), now: () => at });
  const first = memory.capture({ source: source({ text: '我在玩战舰世界' }) }).accepted[0];
  at += 1000;
  memory.capture({ source: source({ messageId: 'm2', text: '我喜欢喝茶' }) });
  const rec = memory.recall({ key: KEY, userId: '30001', query: 'WoWS', limit: 1 });
  includes(rec.facts[0].text, '战舰世界');
  eq(memory.recall({ key: 'group:20002', userId: '30001', query: 'WoWS' }).facts.length, 0);
  memory.forget({ key: KEY, userId: '30001', factIds: [first.factId] });
  notIncludes(JSON.stringify(memory.recall({ key: KEY, userId: '30001', query: 'WoWS' })), '战舰世界');
});

test('COMP-04 delivered dialogue persists separately from facts and stays scoped', () => {
  const dir = tmp(); const social = runtime(dir);
  const src = social.normalizeSource(source({ text: '你觉得这个配装怎么样' }));
  social.afterDelivery({ source: src, text: '主炮这套我不喜欢，转得太慢' });
  social.afterDelivery({ source: src, text: '主炮这套我不喜欢，转得太慢' });
  const restored = runtime(dir);
  const own = prompt(restored, { text: '刚才配装你说了啥' });
  includes(own, '【对话片段】'); includes(own, '主炮这套我不喜欢'); includes(own, '2026-10-31');
  eq((own.match(/主炮这套我不喜欢/g) ?? []).length, 1, 'replayed delivery must not duplicate');
  eq(restored.memoryFor({ key: KEY, userId: '30001' }).facts.length, 0, 'conversation is not a stable fact');
  notIncludes(prompt(restored, { userId: '30002' }), '主炮这套');
  notIncludes(prompt(restored, { key: 'group:20002' }), '主炮这套');
});

test('COMP-05 tools, empty replies, sensitive and undelivered messages do not form episodes', () => {
  const social = runtime(tmp());
  social.observe(source({ text: '还没回答的内容' }));
  social.afterDelivery({ source: social.normalizeSource(source({ messageId: 'm2', text: '普通问题' })), text: '工具机密结果', toolResult: true });
  social.afterDelivery({ source: social.normalizeSource(source({ messageId: 'm3', text: '普通问题' })), text: '' });
  social.afterDelivery({ source: social.normalizeSource(source({ messageId: 'm4', text: '我的密码是 abc' })), text: '不能记密码' });
  notIncludes(prompt(social), '【对话片段】');
});

test('COMP-06 forgotten/corrected/recalled source removes the dependent self reply across restart', () => {
  for (const action of ['forget', 'correct', 'recall']) {
    const dir = tmp(), social = runtime(dir);
    const src = social.normalizeSource(source({ text: '我喜欢咖啡' }));
    social.capture(src); social.afterDelivery({ source: src, text: '行，我记得你这个咖啡党了' });
    includes(prompt(social), '咖啡党', 'a dependent episode exists before invalidation');
    const fact = social.memoryFor({ key: KEY, userId: '30001' }).facts[0];
    if (action === 'recall') social.recall({ key: KEY, userId: '30001', messageId: src.messageId });
    else if (action === 'forget') social.forget({ key: KEY, userId: '30001', factIds: [fact.id] });
    else social.correct({ key: KEY, userId: '30001', factId: fact.id, text: '我喜欢红茶' });
    notIncludes(prompt(social), '咖啡党', action);
    notIncludes(prompt(runtime(dir)), '咖啡党', `restart ${action}`);
  }
});

test('COMP-07 phase grouping, bounded prompt, expiration, and corrupt state fail closed', () => {
  const dir = tmp(), social = runtime(dir);
  for (let i = 0; i < 10; i++) social.afterDelivery({ source: social.normalizeSource(source({ messageId: `turn-${i}`, text: `配装问题${i}` })), text: `第${i}次我觉得可以` });
  const diagnostic = social.diagnostics().continuity;
  eq(diagnostic.episodes, 2); eq(diagnostic.turns, 10);
  ok(prompt(social).length < 4000, 'recap stays bounded');
  const future = runtime(dir, { now: () => Date.parse('2026-12-02T12:00:00Z') });
  notIncludes(prompt(future), '【对话片段】');
  const file = path.join(dir, 'companion-continuity.json');
  fs.writeFileSync(file, 'broken');
  const broken = runtime(dir); broken.afterDelivery({ source: broken.normalizeSource(source()), text: '不能覆盖损坏文件' });
  eq(fs.readFileSync(file, 'utf8'), 'broken'); eq(broken.diagnostics().continuity.writable, false);
});

test('COMP-08 only the owner affirmative related completion resolves a pending followup', async () => {
  const social = runtime(tmp());
  await social.observe(source({ text: '明天装GPU，回头聊聊' })).decision;
  eq(social.diagnostics().initiative.pending, 1);
  for (const patch of [
    { text: '显卡装好了', userId: '30002' }, { text: '显卡还没装好' },
    { text: '他说显卡装好了' }, { text: '饭已经吃完了' }, { text: '如果显卡装好了就好了' },
    { text: '小明的显卡装好了' }, { text: '显卡还在等快递，晚饭已经吃完了' },
  ]) {
    await social.observe(source({ messageId: Math.random().toString(36).slice(2), ...patch })).decision;
    eq(social.diagnostics().initiative.pending, 1, JSON.stringify(patch));
  }
  await social.observe(source({ messageId: 'done', text: '显卡已经装好了，不用再问了' })).decision;
  eq(social.diagnostics().initiative.pending, 0);
  ok(social.diagnostics().initiative.proposals.some(p => p.status === 'resolved'));
});

test('COMP-09 a split delivered reply keeps all distinct bubbles without replay duplication', () => {
  const social = runtime(tmp()); const src = social.normalizeSource(source({ text: '聊下配装' }));
  social.afterDelivery({ source: src, text: '这套主炮可以' });
  social.afterDelivery({ source: src, text: '但是副炮我不喜欢' });
  social.afterDelivery({ source: src, text: '但是副炮我不喜欢' });
  const text = prompt(social);
  includes(text, '这套主炮可以'); includes(text, '但是副炮我不喜欢');
  eq((text.match(/但是副炮我不喜欢/g) ?? []).length, 1);
});

test('COMP-10 failed persistence does not advance the processed-source cursor', () => {
  const dir = tmp(); let blocked = true;
  const fsImpl = new Proxy(fs, { get(target, prop) {
    if (prop === 'openSync') return (file, ...args) => {
      if (blocked && String(file).includes('companion-continuity.json.tmp-')) throw Error('write blocked');
      return target.openSync(file, ...args);
    };
    return Reflect.get(target, prop);
  } });
  const social = runtime(dir, { fsImpl }); const src = social.normalizeSource(source({ text: '记住我们的配装讨论' }));
  eq(social.afterDelivery({ source: src, text: '第一次这套主炮可以' }).episodeRecorded, false);
  eq(social.diagnostics().continuity.turns, 0);
  blocked = false;
  const restored = runtime(dir);
  eq(restored.afterDelivery({ source: src, text: '第一次这套主炮可以' }).episodeRecorded, true);
  includes(prompt(restored), '第一次这套主炮可以');
});

test('COMP-11 a matching noun does not ground extra invented assertions', () => {
  const social = runtime(tmp()), src = social.normalizeSource(source({ text: '我喜欢乌龙茶' }));
  const result = social.ingestProposals(src, [{ text: '我喜欢乌龙茶，每天喝十杯而且失眠', value: '乌龙茶', category: 'preference', truthKind: 'self-report' }]);
  eq(result.accepted.length, 0); eq(result.rejected[0].code, 'PROPOSAL_UNGROUNDED');
});

test('COMP-12 forgetting dialogue-only content also retires history and blocks replay', () => {
  for (const control of ['api', 'source']) {
    const dir = tmp(), social = runtime(dir), src = social.normalizeSource(source({ text: '这个配装怎么样' }));
    social.afterDelivery({ source: src, text: '这套主炮要换' });
    social.afterDelivery({ source: social.normalizeSource(source({ messageId: 'other', userId: '30002', text: '其他成员的配装' })), text: '其他成员的主炮可以' });
    if (control === 'api') social.forget({ key: KEY, userId: '30001', all: true });
    else social.capture(social.normalizeSource(source({ messageId: 'forget', text: '忘掉全部聊天内容' })));
    notIncludes(prompt(social), '这套主炮要换');
    ok(social.sessionInvalidations({}).some(s => s.required && !s.consumed), 'history retirement is required even without stable facts');
    const restored = runtime(dir);
    restored.afterDelivery({ source: src, text: '这套主炮要换' });
    notIncludes(prompt(restored), '这套主炮要换');
    includes(prompt(restored, { userId: '30002' }), '其他成员的主炮可以');
  }
});

test('COMP-13 failed append keeps the committed dialogue view unchanged', () => {
  let blocked = false;
  const fsImpl = new Proxy(fs, { get(target, prop) {
    if (prop === 'openSync') return (file, ...args) => { if (blocked && String(file).includes('companion-continuity.json.tmp-')) throw Error('blocked append'); return target.openSync(file, ...args); };
    return Reflect.get(target, prop);
  } });
  const social = runtime(tmp(), { fsImpl }), src = social.normalizeSource(source());
  social.afterDelivery({ source: src, text: '第一段' }); blocked = true;
  eq(social.afterDelivery({ source: src, text: '第二段' }).episodeRecorded, false);
  includes(prompt(social), '第一段'); notIncludes(prompt(social), '第二段');
});

await runAll();
