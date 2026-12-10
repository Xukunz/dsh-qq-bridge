// P1-KNOWLEDGE-SEED-01：基础业务知识种子——结构校验、幂等合并、检索命中、不覆盖已有解释。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, runAll } from '../harness.mjs';
import { createKnowledgeStore } from '../../src/knowledge/store.js';
import { loadSeedEntries, applySeeds } from '../../scripts/seed-knowledge.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const SEED = path.join(ROOT, 'knowledge', 'seed.json');
const log = { info() {}, warn() {}, debug() {} };
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kbseed-')), 'knowledge.json');

test('KBSEED-01 种子结构：足够多、覆盖四大游戏、字段合法、term 不重复', () => {
  const entries = loadSeedEntries(SEED);
  ok(entries.length >= 90, `种子条目应有 90+（实际 ${entries.length}）`);
  const cats = new Set(entries.map((e) => e.category));
  for (const game of ['鸣潮', '崩铁', '异环', '战舰世界']) ok(cats.has(game), `缺少 ${game} 分类`);
  const terms = new Set();
  for (const item of entries) {
    ok(typeof item.term === 'string' && item.term.trim().length > 0, 'term 合法');
    ok(typeof item.definition === 'string' && item.definition.trim().length >= 8, `${item.term} 应有像样的解释`);
    ok(Array.isArray(item.aliases) && Array.isArray(item.tags), `${item.term} aliases/tags 必须是数组`);
    const key = item.term.trim().toLowerCase();
    ok(!terms.has(key), `term 重复：${item.term}`);
    terms.add(key);
  }
});

test('KBSEED-02 合并幂等：连续两次 apply 后条数不再增长', () => {
  const file = tmpFile();
  const r1 = applySeeds({ file, seedPath: SEED, mode: 'apply' });
  ok(r1.added > 0);
  const store = createKnowledgeStore({ file, log });
  const count1 = store.size();
  ok(count1 >= 90, `实际入库 ${count1}`);
  const r2 = applySeeds({ file, seedPath: SEED, mode: 'apply' });
  eq(r2.added, 0, '第二次不应再新增');
  eq(createKnowledgeStore({ file, log }).size(), count1);
});

test('KBSEED-03 种子可被检索命中（含别名/分类）', () => {
  const file = tmpFile();
  applySeeds({ file, seedPath: SEED, mode: 'apply' });
  const kb = createKnowledgeStore({ file, log });
  const cases = [
    ['窝窝屎', '战舰世界'],
    ['wws 怎么用', 'wws'],
    ['爱弥斯面板', '爱弥斯'],
    ['深塔', '深塔'],
    ['希儿', '希儿'],
    ['异环是什么游戏', '异环'],
    ['黄泉', '黄泉'],
  ];
  for (const [query, expectTerm] of cases) {
    const hits = kb.search(query, { limit: 3 });
    ok(hits.length > 0, `${query} 应有结果`);
    ok(hits.some((h) => h.term === expectTerm || (h.aliases ?? []).includes(expectTerm)), `${query} 应命中 ${expectTerm}（实际 ${hits.map((h) => h.term)}）`);
  }
});

test('KBSEED-04 不覆盖用户已有解释，只补别名/标签', () => {
  const file = tmpFile();
  const kb = createKnowledgeStore({ file, log });
  kb.add({ term: '窝窝屎', definition: '我自己写的解释：战舰世界俗称', aliases: ['我自己的别名'], category: '群黑话' });
  applySeeds({ file, seedPath: SEED, mode: 'apply' });
  const after = createKnowledgeStore({ file, log }).search('窝窝屎', { limit: 1 })[0];
  eq(after.definition, '我自己写的解释：战舰世界俗称');
  ok(after.aliases.includes('我自己的别名'));
  ok(after.aliases.includes('wws'), '应补充种子别名');
});

test('KBSEED-05 dry-run/check 不写文件', () => {
  const file = tmpFile();
  const r = applySeeds({ file, seedPath: SEED, mode: 'dry-run' });
  ok(r.added > 0);
  ok(!fs.existsSync(file), 'dry-run 不应创建知识库文件');
  const check = applySeeds({ file, seedPath: SEED, mode: 'check' });
  eq(check.missing, loadSeedEntries(SEED).length - check.merged);
  ok(!fs.existsSync(file), 'check 不应创建文件');
});

await runAll();
