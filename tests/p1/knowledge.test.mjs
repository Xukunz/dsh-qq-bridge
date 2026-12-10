// P1-KNOWLEDGE-01：业务知识库——增删改查、术语去重合并、向量检索、持久化、有界。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, runAll } from '../harness.mjs';
import { createKnowledgeStore } from '../../src/knowledge/store.js';

const log = { info() {}, warn() {}, debug() {} };
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kb-')), 'knowledge.json');

test('KB-01 新增/检索：term/别名命中，无关查询不命中', () => {
  const kb = createKnowledgeStore({ file: tmpFile(), log });
  const a = kb.add({ term: '窝窝屎', definition: '《战舰世界》的玩家俗称', aliases: ['wws', '战舰世界'], tags: ['战舰世界'], category: '战舰世界' });
  eq(a.added, true);
  kb.add({ term: '爱弥斯', definition: '鸣潮热熔主C', category: '鸣潮', aliases: ['Aemeath'] });
  const hit = kb.search('窝窝屎是什么游戏', { limit: 3 });
  ok(hit.length >= 1);
  eq(hit[0].term, '窝窝屎');
  const aliasHit = kb.search('wws 怎么玩', { limit: 3 });
  eq(aliasHit[0].term, '窝窝屎');
  eq(kb.search('zzzzzzzz', { limit: 3 }).length, 0);
});

test('KB-02 同词条/别名去重合并（新增 definition、别名、tags）', () => {
  const kb = createKnowledgeStore({ file: tmpFile(), log });
  kb.add({ term: '窝窝屎', definition: '战舰世界俗称', aliases: ['wws'] });
  const r = kb.add({ term: 'wws', definition: '《战舰世界》的简称', aliases: ['窝窝屎'], tags: ['海战'], category: '战舰世界' });
  eq(r.added, false, '同义词应合并');
  eq(kb.size(), 1);
  const entry = kb.list({ limit: 10 })[0];
  ok(entry.definition.includes('简称'));
  ok(entry.aliases.includes('wws'));
  ok(entry.tags.includes('海战'));
});

test('KB-03 持久化：重建实例仍可读（0600）', () => {
  const file = tmpFile();
  const kb1 = createKnowledgeStore({ file, log });
  kb1.add({ term: '深塔', definition: '鸣潮的深渊模式', category: '鸣潮' });
  eq(fs.statSync(file).mode & 0o777, 0o600);
  const kb2 = createKnowledgeStore({ file, log });
  eq(kb2.size(), 1);
  eq(kb2.search('深塔')[0].term, '深塔');
});

test('KB-04 删除 + 非法词条报错', () => {
  const kb = createKnowledgeStore({ file: tmpFile(), log });
  const { entry } = kb.add({ term: '共鸣链', definition: '鸣潮角色天赋' });
  eq(kb.remove(entry.id), true);
  eq(kb.size(), 0);
  let err = null;
  try { kb.add({ term: '', definition: 'x' }); } catch (e) { err = e; }
  eq(err?.code, 'KNOWLEDGE_INVALID');
  err = null;
  try { kb.add({ term: 'x', definition: '' }); } catch (e) { err = e; }
  eq(err?.code, 'KNOWLEDGE_INVALID');
});

test('KB-05 有界：超过 maxEntries 丢最旧更新项', () => {
  const kb = createKnowledgeStore({ file: tmpFile(), log, maxEntries: 2 });
  kb.add({ term: 'a', definition: 'A' });
  kb.add({ term: 'b', definition: 'B' });
  kb.add({ term: 'c', definition: 'C' });
  eq(kb.size(), 2);
  ok(!kb.list({ limit: 10 }).some((e) => e.term === 'a'));
});

test('KB-06 命中计数 touch 可累计（用于排序/清理参考）', () => {
  const kb = createKnowledgeStore({ file: tmpFile(), log });
  const { entry } = kb.add({ term: '声骸', definition: '鸣潮装备' });
  kb.touch([entry.id]);
  eq(kb.get(entry.id).hits, 1);
});

// ---- TASK22 store 扩展：scope / provenance / status（向后兼容）----
test('KB-07 同词跨 scope 共存（多义不覆盖），旧无 scope 默认 global 合并', () => {
  const kb = createKnowledgeStore({ file: tmpFile(), log });
  kb.add({ term: '开黑', definition: '一起组队', scope: { type: 'group', id: 'g1' }, source: { type: 'user' } });
  kb.add({ term: '开黑', definition: '黑店', scope: { type: 'group', id: 'g2' }, source: { type: 'user' } });
  eq(kb.size(), 2, '不同 scope 的同词各自成条');
  // 旧式无 scope 调用仍按 global 合并（向后兼容）
  kb.add({ term: '同义', definition: 'A', aliases: ['s'] });
  const r = kb.add({ term: 's', definition: 'B', aliases: ['同义'] });
  eq(r.added, false, '无 scope 旧调用保持合并');
  eq(kb.search('同义', { limit: 5 }).length >= 1, true);
});

test('KB-08 scoped search/list 不泄漏其他群/私聊', () => {
  const kb = createKnowledgeStore({ file: tmpFile(), log });
  kb.add({ term: '词', definition: 'g1', scope: { type: 'group', id: 'g1' }, source: { type: 'user' } });
  kb.add({ term: '词', definition: 'g2', scope: { type: 'group', id: 'g2' }, source: { type: 'user' } });
  kb.add({ term: '词', definition: 'priv', scope: { type: 'private', id: 'u1' }, source: { type: 'user' } });
  kb.add({ term: '词', definition: 'gen', source: { type: 'user' } });
  eq(kb.size(), 4, '四个 scope 各自成条');
  const hits = kb.search('词', { limit: 10, scope: { type: 'group', id: 'g1' } });
  ok(hits.some((h) => h.definition === 'g1'));
  ok(hits.some((h) => h.definition === 'gen'), 'global 可见');
  ok(!hits.some((h) => h.definition === 'g2'), '不泄漏 g2');
  ok(!hits.some((h) => h.definition === 'priv'), '不泄漏私聊');
});

test('KB-09 失效是 tombstone：invalidate 后保留可追溯、状态可读', () => {
  const kb = createKnowledgeStore({ file: tmpFile(), log });
  const { entry } = kb.add({ term: '旧', definition: 'x', scope: { type: 'group', id: 'g1' }, source: { type: 'user' } });
  eq(kb.invalidate(entry.id, { reason: '被更正' }), true);
  const e = kb.get(entry.id);
  eq(e.status, 'invalidated');
  ok(e.invalidatedReason.includes('被更正'));
  eq(kb.invalidate('nope'), false);
});

test('KB-10 模型来源不升级为事实；user 可标注 certainty', () => {
  const kb = createKnowledgeStore({ file: tmpFile(), log });
  const m = kb.add({ term: 'M', definition: 'x', source: { type: 'model' }, certainty: 'verified' });
  eq(m.entry.certainty, 'unverified', 'model 来源强制 unverified');
  const u = kb.add({ term: 'U', definition: 'y', source: { type: 'user' }, certainty: 'verified' });
  eq(u.entry.certainty, 'verified', 'user 可标注 verified');
});

test('KB-11 更正 update + 标记冲突 markConflicting', () => {
  const kb = createKnowledgeStore({ file: tmpFile(), log });
  const { entry } = kb.add({ term: 'T', definition: 'old', source: { type: 'user' } });
  const upd = kb.update(entry.id, { definition: 'new' }, { source: { type: 'user' } });
  eq(upd.definition, 'new');
  eq(kb.markConflicting(entry.id, { reason: '两处不一致' }), true);
  eq(kb.get(entry.id).status, 'conflicting');
});

test('KB-12 scope 持久化：重建实例仍带 scope/provenance（读写可用）', () => {
  const file = tmpFile();
  const kb1 = createKnowledgeStore({ file, log });
  kb1.add({ term: 'P', definition: 'd', scope: { type: 'group', id: 'g1' }, source: { type: 'user' } });
  const kb2 = createKnowledgeStore({ file, log });
  const hits = kb2.search('P', { limit: 5, scope: { type: 'group', id: 'g1' } });
  ok(hits.length >= 1);
  eq(hits[0].scope.id, 'g1');
});

// ---- TASK22 R1 回归：严格 scope / 同 scope 多义 / provenance+durable ----
test('KB-13 严格 scope：非法/超长/数组 scope 拒绝，不变全局；旧无 scope 仍全局可用', () => {
  const kb = createKnowledgeStore({ file: tmpFile(), log });
  const bad = [
    { type: 'bogus', id: 'x' },           // invalid type -> must NOT become global
    { type: 'private', id: '' },          // private empty id
    { type: 'group', id: 'x'.repeat(65) },// long id -> reject (no lossy truncation)
    ['group', 'g1'],                      // array
  ];
  for (const scope of bad) {
    let err = null;
    try { kb.add({ term: 'a', definition: 'b', scope }); } catch (e) { err = e; }
    eq(err?.code, 'KNOWLEDGE_INVALID', `scope ${JSON.stringify(scope)} should be rejected`);
  }
  eq(kb.size(), 0, 'no malformed-scope entries created');
  // legacy no-scope add -> global, visible in scoped read
  kb.add({ term: 'legacy', definition: 'd' });
  ok(kb.search('legacy', { limit: 3, scope: { type: 'group', id: 'g9' } }).length >= 1, 'legacy global visible in scoped read');
});

test('KB-14 同 scope 多义/多昵称共存，sense 身份区分，更新互不覆盖', () => {
  const file = tmpFile();
  const kb = createKnowledgeStore({ file, log });
  const G1 = { type: 'group', id: 'g1' };
  kb.add({ term: '开黑', definition: '含义A', scope: G1, sense: 'gaming', source: { type: 'user' } });
  kb.add({ term: '开黑', definition: '含义B', scope: G1, sense: 'crime', source: { type: 'user' } });
  eq(kb.size(), 2, 'two senses coexist in same scope');
  kb.add({ term: '老六', definition: '小明外号', scope: G1, senseType: 'nickname', member: { id: 'm1', nick: '小明' }, source: { type: 'user' } });
  kb.add({ term: '老六', definition: '小李外号', scope: G1, senseType: 'nickname', member: { id: 'm2', nick: '小李' }, source: { type: 'user' } });
  eq(kb.size(), 4, 'two nicknames for different members coexist');
  const a = kb.list({ limit: 10 }).find((e) => e.definition === '含义A');
  kb.update(a.id, { definition: '含义A改' });
  ok(kb.list({ limit: 10 }).find((e) => e.definition === '含义B'), 'other sense not replaced');
  ok(kb.list({ limit: 10 }).find((e) => e.definition === '小李外号'), 'other nickname not replaced');
  eq(createKnowledgeStore({ file, log }).size(), 4, 'coexist across reopen');
});

test('KB-15 来源历史/不隐式复原/枚举校验/模型不升级/durable 失败不破坏', () => {
  const kb = createKnowledgeStore({ file: tmpFile(), log });
  const m = kb.add({ term: 'M', definition: 'x', source: { type: 'model' } });
  const id = m.entry.id;
  eq(m.entry.origin.type, 'model');
  let err = null;
  try { kb.add({ term: 'e', definition: 'd', certainty: 'bogus' }); } catch (e) { err = e; }
  eq(err?.code, 'KNOWLEDGE_INVALID', 'invalid certainty enum rejected');
  err = null;
  try { kb.update(id, { status: 'active' }); } catch (e) { err = e; }
  eq(err?.code, 'KNOWLEDGE_INVALID', 'status not settable via update (no implicit reactivation)');
  kb.update(id, { definition: 'x2', certainty: 'verified' });
  eq(kb.get(id).certainty, 'unverified', 'model not promoted without confirm');
  kb.update(id, { definition: 'x3' }, { source: { type: 'user' } });
  eq(kb.get(id).origin.type, 'model', 'origin survives correction / source reassignment');
  kb.update(id, { definition: 'x4', certainty: 'verified' }, { confirm: { by: 'user', at: '2026-10-29' } });
  eq(kb.get(id).certainty, 'verified', 'explicit confirm allows promotion');
  ok(Array.isArray(kb.get(id).sourceHistory) && kb.get(id).sourceHistory.length >= 1, 'source timeline retained');
  kb.invalidate(id, { reason: 'r' });
  eq(kb.get(id).status, 'invalidated');
  kb.update(id, { definition: 'x5' });
  eq(kb.get(id).status, 'invalidated', 'update does not reactivate');
  eq(kb.restore(id).status, 'active', 'explicit restore reactivates');
});

test('KB-15b corrupt load: durable mutation fails without destructive overwrite', () => {
  const file = tmpFile();
  fs.writeFileSync(file, '{"entries":"not-an-array"}');
  const before = fs.readFileSync(file, 'utf8');
  const kb = createKnowledgeStore({ file, log });
  let threw = null;
  try { kb.invalidate('x', { durable: true }); } catch (e) { threw = e; }
  ok(threw, 'durable mutation on corrupt load throws');
  eq(fs.readFileSync(file, 'utf8'), before, 'file not destructively overwritten');
});

test('KB-16 invalidated content cannot be replayed via add (same def rejected)', () => {
  const kb = createKnowledgeStore({ file: tmpFile(), log });
  const G1 = { type: 'group', id: 'g1' };
  const { entry } = kb.add({ term: 'X', definition: 'OLD_DEF', scope: G1, source: { type: 'user' } });
  kb.invalidate(entry.id, { reason: 'r' });
  let err = null;
  try { kb.add({ term: 'X', definition: 'OLD_DEF', scope: G1, source: { type: 'user' } }); } catch (e) { err = e; }
  eq(err?.code, 'KNOWLEDGE_INVALID', 'identical invalidated content replay rejected');
  const okAdd = kb.add({ term: 'X', definition: 'NEW_DEF', scope: G1, source: { type: 'user' } });
  eq(okAdd.entry.definition, 'NEW_DEF', 'corrected content accepted');
});

test('KB-17 overlong/malformed identity fields rejected (no truncation/merge)', () => {
  const file = tmpFile();
  const kb = createKnowledgeStore({ file, log });
  const G1 = { type: 'group', id: 'g1' };
  let err = null;
  try { kb.add({ term: 'N', definition: 'a', scope: G1, senseType: 'nickname', member: { id: 'x'.repeat(65), nick: 'a' } }); } catch (e) { err = e; }
  eq(err?.code, 'KNOWLEDGE_INVALID', 'overlong member.id rejected (not truncated)');
  err = null;
  try { kb.add({ term: 'S', definition: 'a', scope: G1, sense: 'y'.repeat(41) }); } catch (e) { err = e; }
  eq(err?.code, 'KNOWLEDGE_INVALID', 'overlong sense rejected (not truncated)');
  // valid distinct member/sense still coexist + reopen
  kb.add({ term: 'K', definition: 'k1', scope: G1, senseType: 'nickname', member: { id: 'm1', nick: 'A' } });
  kb.add({ term: 'K', definition: 'k2', scope: G1, senseType: 'nickname', member: { id: 'm2', nick: 'B' } });
  eq(kb.size(), 2);
  eq(createKnowledgeStore({ file, log }).size(), 2, 'coexist across reopen');
});

test('KB-18 null/prototype scope: present-null rejected, custom-proto rejected, undefined legacy works', () => {
  const kb = createKnowledgeStore({ file: tmpFile(), log });
  let err = null;
  try { kb.add({ term: 'a', definition: 'b', scope: null }); } catch (e) { err = e; }
  eq(err?.code, 'KNOWLEDGE_INVALID', 'explicit null scope rejected');
  err = null;
  try { kb.add({ term: 'a', definition: 'b', scope: Object.create({ type: 'group', id: 'g1' }) }); } catch (e) { err = e; }
  eq(err?.code, 'KNOWLEDGE_INVALID', 'custom-prototype scope rejected');
  // undefined (truly omitted) -> legacy global
  eq(kb.add({ term: 'legacy', definition: 'd' }).added, true);
  ok(kb.search('legacy', { limit: 3, scope: { type: 'group', id: 'g9' } }).length >= 1, 'legacy global visible in scoped read');
  // null-prototype with own fields is a valid plain object
  eq(kb.add({ term: 'np', definition: 'd', scope: Object.assign(Object.create(null), { type: 'group', id: 'g1' }) }).added, true);
});

await runAll();
