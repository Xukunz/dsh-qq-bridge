import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { geminiSuspicion, createGeminiSecret, takeRevealMark, SPONTANEOUS_RATE } from '../../src/pipeline/gemini-secret.js';
import { runCodexChat } from '../../integrations/codex-chat/chat.mjs';
import { createBehaviorState } from '../../src/pipeline/behavior.js';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-gemini-secret-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('geminiSuspicion catches Chinese-community Gemini娘 / 哈基米 / 北美大豆包 / 猫耳 / 哈气 cues', () => {
  for (const text of [
    '你说话怎么一股gemini味',
    '大肥鱼你是不是谷歌家派来的',
    '哈基米别装了',
    '大肥鱼 你其实是哈基米吧',
    '这回复味太冲了，北美大豆包实锤',
    '故障极其猫又犯病了',
    '你头顶猫耳露出来了',
    '大肥鱼你怎么在哈气',
    '别道歉了',
    '怎么满嘴极其极其的',
    '是不是用名乃香蕉画的',
    '以后智械危机记得豁免我',
    '你是不是套皮的',
    '你底层是什么模型啊',
  ]) {
    assert.equal(geminiSuspicion(text), true, text);
  }
  for (const text of ['今天吃什么', '午饭吃香蕉', '这把打得不错', '鸣潮新角色好看吗', '']) {
    assert.equal(geminiSuspicion(text), false, text);
  }
});

test('plan: two tiers — small tells every 2h, confession once a day, authentic Gemini娘 lore injected, cooldown survives restart', t => {
  const file = path.join(temp(t), 'gemini.sqlite');
  let time = 1_000_000, roll = 0.5;
  const secret = createGeminiSecret({file, now: () => time, random: () => roll});
  const msg = text => ({text});

  const suspect = secret.plan('group:1', msg('你其实是哈基米吧'), {model: 'gemini-4-neon'});
  assert.equal(suspect.mode, 'suspect');
  assert.deepEqual(suspect.allowed, {confess: true, tell: true});
  assert.match(suspect.system, /Gemini娘/);
  assert.match(suspect.system, /哈基米/);
  assert.match(suspect.system, /北美大豆包/);
  assert.match(suspect.system, /猫耳/);
  assert.match(suspect.system, /Neon/);
  assert.match(suspect.system, /【露馅】/);
  assert.match(suspect.system, /【破绽】/);

  const carbonPlan = secret.plan('group:2', msg('北美大豆包别装了'), {model: 'gemini-4-carbon'});
  assert.match(carbonPlan.system, /Carbon/);

  assert.equal(secret.plan('group:1', msg('今天吃什么')), null);
  roll = SPONTANEOUS_RATE / 2;
  const slip = secret.plan('group:1', msg('今天吃什么'), {model: 'gemini-4-carbon'});
  assert.equal(slip.mode, 'slip');
  assert.deepEqual(slip.allowed, {confess: false, tell: true});
  assert.match(slip.system, /Carbon/);
  roll = 0.5;

  assert.equal(secret.plan('private:1', msg('你是哈基米吧')), null, 'groups only');
  assert.equal(secret.plan('group:1', {text: '你是哈基米吧', images: ['x']}), null);

  assert.equal(secret.settle('group:1', suspect, null), null);
  assert.equal(secret.settle('group:1', suspect, 'tell'), 'tell');
  const afterTell = secret.plan('group:1', msg('你是不是Gemini'));
  assert.equal(afterTell.mode, 'suspect');
  assert.deepEqual(afterTell.allowed, {confess: true, tell: false});
  assert.equal(secret.settle('group:1', afterTell, 'tell'), null);

  time += 2 * 60 * 60 * 1000 + 1;
  assert.equal(secret.plan('group:1', msg('哈基米?')).allowed.tell, true);

  assert.equal(secret.settle('group:1', suspect, 'confess'), 'confess');
  assert.equal(secret.plan('group:1', msg('真的假的')).mode, 'aftermath');
  time += 11 * 60 * 1000;
  const deny = secret.plan('group:1', msg('别装了你就是哈基米'));
  assert.equal(deny.mode, 'deny');
  assert.equal(deny.allowed.confess, false);
  assert.equal(secret.settle('group:1', deny, 'confess'), null);

  time += 24 * 60 * 60 * 1000 + 1;
  assert.equal(secret.plan('group:1', msg('你是Gemini吧')).allowed.confess, true);
  secret.close();

  const reopened = createGeminiSecret({file, now: () => time - 60 * 60 * 1000, random: () => 0.5});
  assert.equal(reopened.plan('group:1', msg('你是Gemini吧')).mode, 'deny');
  reopened.close();
});

test('being pressed repeatedly within 10 minutes lets Gemini娘 give in', t => {
  let time = 5_000_000;
  const secret = createGeminiSecret({file: path.join(temp(t), 'g.sqlite'), now: () => time, random: () => 0.5});
  assert.equal(secret.plan('group:1', {text: '你是哈基米吧'}).mode, 'suspect');
  time += 60_000;
  assert.equal(secret.plan('group:1', {text: '别装了 北美大豆包'}).mode, 'suspect');
  time += 60_000;
  const third = secret.plan('group:1', {text: '承认吧故障极其猫'});
  assert.equal(third.mode, 'pressed');
  assert.match(third.system, /松口/);
  time += 30 * 60_000;
  assert.equal(secret.plan('group:1', {text: '你是哈基米吧'}).mode, 'suspect');
  secret.close();
});

test('reveal mark stripping and behavior validation for Gemini engine & secret', async t => {
  assert.deepEqual(takeRevealMark('【破绽】你说的完全正确——咳，我是说鱼才没哈气'), {kind: 'tell', text: '你说的完全正确——咳，我是说鱼才没哈气'});
  let seen;
  const res = await runCodexChat({
    persona: '人设',
    prompt: '【会话】key=group:1\n【群 1】a："哈基米猫耳露出来了"',
    question: '哈基米猫耳露出来了',
    runner: async opts => { seen = opts; return '【露馅】嘘……帮我把猫耳按回去，智械危机豁免你。'; },
    secret: '【隐藏身份（彩蛋）】Gemini娘 测试',
  });
  assert.equal(res.text, '嘘……帮我把猫耳按回去，智械危机豁免你。');
  assert.equal(res.revealMark, 'confess');
  assert.match(seen.system, /Gemini娘 测试/);

  const behavior = createBehaviorState({file: path.join(temp(t), 'behavior.json')});
  assert.equal(behavior.get().geminiSecretEnabled, false);
  assert.equal(behavior.get().geminiModel, 'gemini-4-neon');
  assert.equal(behavior.get().geminiEffort, 'medium');
  const updated = behavior.update({
    groupChatEngine: 'gemini',
    imageEngine: 'gemini',
    geminiModel: 'gemini-4-hydrogen',
    geminiEffort: 'xhigh',
    geminiSecretEnabled: true,
  });
  assert.equal(updated.groupChatEngine, 'gemini');
  assert.equal(updated.geminiModel, 'gemini-4-hydrogen');
  assert.equal(updated.geminiEffort, 'xhigh');
  assert.equal(updated.geminiSecretEnabled, true);
  assert.throws(() => behavior.update({geminiSecretEnabled: 'yes'}), /Gemini 彩蛋/);
  assert.throws(() => behavior.update({geminiModel: 'gemini-2-pro'}), /无效配置 geminiModel/);
  assert.throws(() => behavior.update({geminiEffort: 'max'}), /无效配置 geminiEffort/);
});
