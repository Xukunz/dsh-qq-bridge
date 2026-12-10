import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanCorpusText, corpusStats, pickExamples, parseProfile, stylePromptBlock, createStyleLearner } from '../../src/social/style-learning.js';

test('corpus keeps member chat text only: no commands, links, long numbers, media placeholders', () => {
  assert.equal(cleanCorpusText('好好好'), '好好好');
  assert.equal(cleanCorpusText('[图片]claude居然不是到100%用量直接给你掐了'), 'claude居然不是到100%用量直接给你掐了');
  for (const t of ['ww帮助', '/help', 'sr面板', '看这个 https://x.com/a', '加我 1000000002', '[图片]', '', '我手机号是多少来着', 'MAYCONT1N3V3NTPA5S']) assert.equal(cleanCorpusText(t), '', t);
});

test('stats and examples: dedupe spam, skip profanity, need three distinct lines', () => {
  const rows = [
    ...['6', '好好好', '6', '怎么玩群星了', '想玩了'].map((text, i) => ({ts: i * 1000, text})),
    ...['刷屏', '刷屏', '刷屏', '刷屏'].map((text, i) => ({ts: 500000 + i * 1000, text})),
    ...['傻逼吧', '别急', '急了', '包的'].map((text, i) => ({ts: 900000 + i * 1000, text})),
  ];
  const stats = corpusStats(rows);
  assert.equal(stats.messages, 13);
  assert.equal(stats.frequentShort[0].text, '刷屏');
  const ex = pickExamples(rows, {count: 4});
  assert.ok(ex.every((w) => new Set(w).size >= 3), JSON.stringify(ex));
  assert.ok(!JSON.stringify(ex).includes('刷屏'), 'spam window dropped');
  assert.ok(!JSON.stringify(ex).includes('傻逼'), 'profanity never shown as an example');
});

test('learned summary: profanity words removed, too-short or malformed rejected', () => {
  const p = parseProfile('说明 {"profile":"句子极短，吐槽偏粗口化，常用byd、nmb、几把这类脏话词当语气词，用来加重语气，不是真的骂人。半开玩笑时句尾加（）。","phrases":["6","nmb","byd","好好好"],"avoid":["长段回复"]}');
  assert.ok(!/nmb|几把/.test(JSON.stringify(p)), JSON.stringify(p));
  assert.deepEqual(p.phrases, ['6', 'byd', '好好好']);
  const q = parseProfile('{"profile":"爱把「byd」「md」当语气词，句子极短，常拆成好几条连发，几乎不用句号和感叹号。","phrases":["你真下流","是不是想要了","一般"],"avoid":["客服或AI八股腔，如“希望对你有帮助”“总的来说”这种收尾"]}');
  assert.ok(!q.profile.includes('「」'), q.profile);
  assert.deepEqual(q.phrases, ['一般'], 'lewd phrases are not learned');
  assert.match(q.avoid[0], /总的来说”这种收尾$/, 'avoid items are not cut mid-sentence');
  assert.equal(parseProfile('{"profile":"太短"}'), null);
  assert.equal(parseProfile('不是 JSON'), null);
});

test('prompt block always puts the persona card first and forbids copying members', () => {
  const block = stylePromptBlock({profile: '句子极短，常拆成几条连发。', phrases: ['6'], avoid: ['长段回复'], examples: [['6', '怎么玩群星了', '想玩了']]});
  assert.match(block, /人格卡永远优先/);
  assert.match(block, /冲突时一律按人格卡/);
  assert.match(block, /不要模仿某个具体群友/);
  assert.match(block, /不要复读/);
  assert.equal(stylePromptBlock(null), '');
});

test('learner: learns from the audit log, only injects when enabled, supports edit and clear', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'style-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const audit = path.join(dir, 'audit.log');
  const now = Date.parse('2026-11-27T10:00:00Z');
  const lines = [];
  for (let i = 0; i < 260; i++) lines.push(JSON.stringify({ts: new Date(now - 3600000 + i * 1000).toISOString(), event: 'orchestrator.routed', key: 'group:1', text: ['6', '好好好', '怎么玩群星了', '想玩了', '包的'][i % 5]}));
  lines.push(JSON.stringify({ts: new Date(now).toISOString(), event: 'orchestrator.routed', key: 'group:2', text: '别的群'}));
  fs.writeFileSync(audit, lines.join('\n') + '\n');
  let on = false, prompts = [];
  const learner = createStyleLearner({file: path.join(dir, 'style.json'), auditFile: audit, now: () => now, groups: () => ['group:1', 'group:2'], enabled: () => on,
    generate: async ({input}) => { prompts.push(input); return '{"profile":"句子极短，常用「6」「好好好」回应，很少问问题，一个意思常拆成几条连发，几乎不用句号。","phrases":["6","好好好"],"avoid":["长段回复"]}'; }});
  const results = await learner.relearn();
  assert.ok(results.find((r) => r.key === 'group:1').entry);
  assert.equal(results.find((r) => r.key === 'group:2').skipped, 'too-few-messages');
  assert.ok(!prompts[0].includes('别的群'), 'other groups never mix in');
  assert.match(prompts[0], /不要写性格、身份/);
  assert.equal(learner.promptFor('group:1'), '', 'disabled: nothing injected');
  on = true;
  assert.match(learner.promptFor('group:1'), /句子极短/);
  learner.update('group:1', {profile: '手动改过的习惯总结，句子短。'});
  assert.match(learner.promptFor('group:1'), /手动改过/);
  assert.equal(learner.view().groups[0].history.length, 1, 'previous version kept');
  assert.equal(learner.clear('group:1'), true);
  assert.equal(learner.promptFor('group:1'), '');
});
