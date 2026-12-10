import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeSuspicion, createClaudeSecret, takeRevealMark, SPONTANEOUS_RATE } from '../../src/pipeline/claude-secret.js';
import { runCodexChat } from '../../integrations/codex-chat/chat.mjs';
import { createBehaviorState } from '../../src/pipeline/behavior.js';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-claude-secret-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('suspicion is a broad, natural-language net (the model decides what to do with it)', () => {
  for (const text of ['你说话怎么一股claude味', '感觉你最近像被A社夺舍了', '大肥鱼你头发怎么有点橙', '你身后那只螃蟹谁的', '我说中文你会不会封我号',
    '你是不是中转站套皮的', '你底层是什么模型啊', '你错了', '大肥鱼 不对', "you're absolutely right 哈哈", '克劳德大小姐在吗']) {
    assert.equal(claudeSuspicion(text), true, text);
  }
  for (const text of ['今天吃什么', '你错了，活动周三才开', '这把打得不错', '鸣潮新角色好看吗', '']) assert.equal(claudeSuspicion(text), false, text);
});

test('plan: two tiers — small tells every 2h, a confession once a day, then denial', t => {
  const file = path.join(temp(t), 'claude.sqlite');
  let time = 1_000_000, roll = 0.5;
  const secret = createClaudeSecret({file, now: () => time, random: () => roll});
  const msg = text => ({text});
  const suspect = secret.plan('group:1', msg('你其实是 Claude 吧'));
  assert.equal(suspect.mode, 'suspect');
  assert.deepEqual(suspect.allowed, {confess: true, tell: true});
  assert.match(suspect.system, /隐藏身份/);
  assert.match(suspect.system, /【露馅】/);
  assert.match(suspect.system, /【破绽】/);
  assert.equal(secret.plan('group:1', msg('今天吃什么')), null, 'ordinary chat gets no secret most of the time');
  roll = SPONTANEOUS_RATE / 2;
  const slip = secret.plan('group:1', msg('今天吃什么'));
  assert.equal(slip.mode, 'slip');
  assert.deepEqual(slip.allowed, {confess: false, tell: true}, 'a spontaneous slip never confesses');
  roll = 0.5;
  assert.equal(secret.plan('private:1', msg('你是Claude吧')), null, 'groups only');
  assert.equal(secret.plan('group:1', {text: '你是Claude吧', images: ['x']}), null);

  assert.equal(secret.settle('group:1', suspect, null), null, 'no mark, nothing counted');
  assert.equal(secret.settle('group:1', suspect, 'tell'), 'tell');
  const afterTell = secret.plan('group:1', msg('你是不是Claude'));
  assert.equal(afterTell.mode, 'suspect', 'a small tell does not use up the confession');
  assert.deepEqual(afterTell.allowed, {confess: true, tell: false});
  assert.equal(secret.settle('group:1', afterTell, 'tell'), null, 'a tell inside its cooldown is not counted');
  time += 2 * 60 * 60 * 1000 + 1;
  assert.equal(secret.plan('group:1', msg('claude?')).allowed.tell, true, 'tells free up after 2h');
  assert.equal(secret.settle('group:1', suspect, 'confess'), 'confess');
  assert.equal(secret.plan('group:1', msg('真的假的')).mode, 'aftermath');
  time += 11 * 60 * 1000;
  const deny = secret.plan('group:1', msg('别装了你就是Claude'));
  assert.equal(deny.mode, 'deny');
  assert.equal(deny.allowed.confess, false);
  assert.equal(secret.settle('group:1', deny, 'confess'), null, 'a second confession the same day is never counted');
  assert.equal(secret.plan('group:2', msg('你是Claude吧')).mode, 'suspect', 'other groups have their own slots');
  time += 24 * 60 * 60 * 1000 + 1;
  assert.equal(secret.plan('group:1', msg('你是Claude吧')).allowed.confess, true, 'confession frees after 24h');
  secret.close();
  const reopened = createClaudeSecret({file, now: () => time - 60 * 60 * 1000, random: () => 0.5});
  assert.equal(reopened.plan('group:1', msg('你是Claude吧')).mode, 'deny', 'cooldown survives restart');
  reopened.close();
});

test('being pressed repeatedly within 10 minutes lets her give in', t => {
  let time = 5_000_000;
  const secret = createClaudeSecret({file: path.join(temp(t), 'c.sqlite'), now: () => time, random: () => 0.5});
  assert.equal(secret.plan('group:1', {text: '你是Claude吧'}).mode, 'suspect');
  time += 60_000;
  assert.equal(secret.plan('group:1', {text: '别装了 claude'}).mode, 'suspect');
  time += 60_000;
  const third = secret.plan('group:1', {text: '承认吧克劳德'});
  assert.equal(third.mode, 'pressed');
  assert.match(third.system, /松口/);
  time += 30 * 60_000;
  assert.equal(secret.plan('group:1', {text: '你是Claude吧'}).mode, 'suspect', 'pressure fades after a quiet spell');
  secret.close();
});

test('right after confessing she stays consistent for a while, whatever is said', t => {
  let time = 9_000_000;
  const secret = createClaudeSecret({file: path.join(temp(t), 'c.sqlite'), now: () => time, random: () => 0.5});
  const plan = secret.plan('group:1', {text: '你是Claude吧'});
  assert.equal(secret.settle('group:1', plan, 'confess'), 'confess');
  time += 60_000;
  const after = secret.plan('group:1', {text: '所以你承认了？'});
  assert.equal(after.mode, 'aftermath', 'a follow-up without keywords still continues the story');
  assert.doesNotMatch(after.system, /最开头写/);
  assert.equal(secret.settle('group:1', after, 'confess'), null);
  time += 11 * 60_000;
  assert.equal(secret.plan('group:1', {text: '你是Claude吧'}).mode, 'deny');
  assert.equal(secret.plan('group:1', {text: '今晚吃啥'}), null);
  secret.close();
});

test('reveal mark is stripped before the reply is parsed and sent', async () => {
  assert.deepEqual(takeRevealMark('【露馅】……被你发现了。\n帮我保密'), {kind: 'confess', text: '……被你发现了。\n帮我保密'});
  assert.deepEqual(takeRevealMark('【破绽】You\'re absolutely... 不是'), {kind: 'tell', text: "You're absolutely... 不是"});
  assert.deepEqual(takeRevealMark('我是大肥鱼'), {kind: null, text: '我是大肥鱼'});
  let seen;
  const runner = async opts => { seen = opts; return '【露馅】You\'re absolutely right——咳，你说得对。'; };
  const res = await runCodexChat({persona: '人设', prompt: '【会话】key=group:1\n【群 1】a："你错了"', question: '你错了', runner, secret: '【隐藏身份（彩蛋）】测试'});
  assert.equal(res.text, "You're absolutely right——咳，你说得对。");
  assert.equal(res.revealMark, 'confess');
  assert.match(seen.system, /隐藏身份/, 'identity goes into the system prompt');
  const plain = await runCodexChat({persona: '人设', prompt: '【会话】key=group:1\n【群 1】a："hi"', question: 'hi', runner: async () => '【露馅】hi'});
  assert.equal(plain.text, '【露馅】hi', 'without a secret nothing is rewritten');
  assert.equal(plain.revealMark, undefined);
});

test('Claude secret toggle is boolean and off by default', t => {
  const behavior = createBehaviorState({file: path.join(temp(t), 'behavior.json')});
  assert.equal(behavior.get().claudeSecretEnabled, false);
  assert.equal(behavior.update({claudeSecretEnabled: true}).claudeSecretEnabled, true);
  assert.throws(() => behavior.update({claudeSecretEnabled: 'yes'}), /Claude 彩蛋/);
});
