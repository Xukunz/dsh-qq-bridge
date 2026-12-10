import {test} from 'node:test';
import assert from 'node:assert/strict';
import {wantsLookup, searchQueryFrom, lookupTopic, soundsUninformed, buildFreshnessContext, timeContextLine, needsPublicLookup} from '../../integrations/codex-chat/freshness.mjs';

const results = rows => ({text: JSON.stringify({provider: 'deepseek', results: rows})});
const noPage = async () => ({status: 'unavailable'});

test('directed questions about outside things trigger a lookup; chit-chat and personal questions do not', () => {
  assert.equal(wantsLookup('达妮娅是好女人吗', {directed: true}), true);
  assert.equal(wantsLookup('鸣潮第一御姐是谁', {directed: true}), true);
  assert.equal(wantsLookup('谁是莫塔里斯第一高人', {directed: true}), true);
  assert.equal(wantsLookup('你觉得达妮娅怎么样', {directed: true}), true);
  assert.equal(wantsLookup('达妮娅是好女人吗', {directed: false}), false, 'undirected chatter is not searched');
  assert.equal(wantsLookup('你喜欢吃什么', {directed: true}), false);
  assert.equal(wantsLookup('你是谁', {directed: true}), false);
  assert.equal(wantsLookup('我是不是很帅', {directed: true}), false);
  assert.equal(wantsLookup('哈哈哈哈', {directed: true}), false);
  assert.equal(wantsLookup('上网搜一下达妮娅', {directed: false}), true, 'explicit search requests always search');
  assert.equal(wantsLookup('别搜了，直接说', {directed: true}), false);
  assert.equal(needsPublicLookup('不用查了'), false);
});

test('bare search requests resolve to the previous outside-topic question', () => {
  assert.equal(searchQueryFrom('不知道是谁上网搜'), '');
  assert.match(searchQueryFrom('@大肥鱼 达妮娅是好女人吗'), /达妮娅/);
  const history = [
    {text: '刚花了9178买的号', userId: '1'},
    {text: '达妮娅是好女人吗', userId: '2'},
    {text: '达妮娅我真不认识', isBot: true},
  ];
  const topic = lookupTopic('不知道是谁上网搜', history);
  assert.match(topic.query, /达妮娅/);
  assert.equal(topic.previous, '达妮娅是好女人吗');
  assert.equal(lookupTopic('今天吃什么', history), null);
});

test('text questions search without calling the Codex planner (works while Codex quota is exhausted)', async () => {
  const queries = [];
  const fresh = await buildFreshnessContext({
    text: '达妮娅是好女人吗', directed: true,
    plan: async () => { throw Object.assign(new Error('quota'), {code: 'CODEX_QUOTA_EXHAUSTED'}); },
    search: async ({query, question}) => { queries.push([query, question]); return results([{title: '达妮娅 - 维基百科', url: 'https://zh.wikipedia.org/wiki/达妮娅', snippet: '《鸣潮》中的角色', date: '2026-06-20'}]); },
    readPage: noPage,
  });
  assert.equal(queries.length, 1);
  assert.match(queries[0][0], /达妮娅/);
  assert.equal(fresh.count, 1);
  assert.match(fresh.prompt, /鸣潮/);
  assert.match(fresh.prompt, /不附链接/, 'casual questions do not force a source link');
  assert.match(fresh.prompt, /2026-06-20/);
});

test('follow-up topic and forced lookups search; image planner failure falls back to the text query', async () => {
  const seen = [];
  const search = async ({query}) => { seen.push(query); return results([{title: 'x', url: 'https://example.org/x', snippet: 'y'}]); };
  const topic = lookupTopic('不知道是谁上网搜', [{text: '达妮娅是好女人吗'}]);
  await buildFreshnessContext({text: '不知道是谁上网搜', topic, search, readPage: noPage, plan: async () => '{"queries":[]}'});
  await buildFreshnessContext({text: '那个锁暝', forceLookup: true, search, readPage: noPage, plan: async () => '{}'});
  await buildFreshnessContext({text: '这是谁', hasImage: true, images: [{}], search, readPage: noPage, plan: async () => { throw new Error('quota'); }});
  assert.deepEqual(seen.slice(0, 2).map(q => /达妮娅|锁暝/.test(q)), [true, true]);
  assert.equal(seen.length, 2, 'an image question with no usable text and no planner does not search blindly');
});

test('uninformed replies are detected and the time line states the real date', () => {
  assert.equal(soundsUninformed('达妮娅我真不认识\n别老拿新角色钓鱼'), true);
  assert.equal(soundsUninformed('你这名儿是不是打错了'), true);
  assert.equal(soundsUninformed('达妮娅是鸣潮的角色'), false);
  const line = timeContextLine(new Date('2026-11-24T07:00:00Z'));
  assert.match(line, /2026年11月24日/);
  assert.match(line, /不是模拟/);
});
