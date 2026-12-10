import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseLearned, createKnowledgeLearner} from '../../src/knowledge/learn.js';
import {createKnowledgeStore, relevantHits} from '../../src/knowledge/store.js';
import {scopeOfKey} from '../../src/agent-api/server.js';

test('parseLearned keeps at most two concrete entries and drops generic/unsafe ones', () => {
  const out = parseLearned('好的\n```json\n{"entries":[{"term":"达妮娅","aliases":["Dania"],"category":"鸣潮","definition":"《鸣潮》3.x 版本登场的共鸣者角色。"},{"term":"游戏","definition":"一种娱乐活动形式而已啦"},{"term":"链接","definition":"见 https://example.com 的说明"}]}\n```');
  assert.deepEqual(out.map(e => e.term), ['达妮娅']);
  assert.deepEqual(parseLearned('没有'), []);
  assert.deepEqual(parseLearned('{"entries":[]}'), []);
});

test('learner writes group-scoped model entries with host provenance, once per lookup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-learn-'));
  try {
    const knowledge = createKnowledgeStore({file: path.join(dir, 'k.json')});
    const prompts = [];
    const learn = createKnowledgeLearner({knowledge, scopeOf: scopeOfKey, generate: async ({input}) => { prompts.push(input); return '{"entries":[{"term":"达妮娅","aliases":["Dania"],"category":"鸣潮","definition":"《鸣潮》3.x 版本登场的共鸣者角色。"}]}'; }});
    const res = await learn({key: 'group:900000001', question: '达妮娅是谁', sources: [{title: '鸣潮 达妮娅', snippet: '达妮娅是3.3版本角色'}], userId: '1000000002', messageId: '9'});
    assert.equal(res.added, 1);
    assert.match(prompts[0], /达妮娅是谁/);
    const [hit] = knowledge.search('达妮娅', {scope: {type: 'group', id: '900000001'}});
    assert.equal(hit.term, '达妮娅');
    assert.equal(hit.source.type, 'model');
    assert.deepEqual(hit.scope, {type: 'group', id: '900000001'});
    assert.equal(knowledge.search('达妮娅', {scope: {type: 'group', id: '1'}}).length, 0, 'other groups do not see it');
    assert.deepEqual(await learn({key: 'group:900000001', question: 'x', sources: []}), {added: 0});
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('relevantHits drops incidental low-score matches', () => {
  const hits = [{term: '窝窝屎', score: 0.97}, {term: '阿斯兰', score: 0.55}, {term: 'nte指令', score: 0.035}, {term: 'sr', score: 0.033}];
  assert.deepEqual(relevantHits(hits).map(h => h.term), ['窝窝屎', '阿斯兰']);
  assert.deepEqual(relevantHits([]), []);
});
