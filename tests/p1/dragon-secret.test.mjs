import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dragonCue, createDragonSecret } from '../../src/pipeline/dragon-secret.js';
import { createBehaviorState } from '../../src/pipeline/behavior.js';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-secret-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test('only a short remark addressed to the fish can trigger the secret', () => {
  const cue = (text, extra) => dragonCue('group:1', {text, mentioned:true, ...extra});
  for (const text of ['你是不是 GPT 龙娘假装的大肥鱼？', '你其实是 GPT 龙娘吧', '别装啦，你就是 GPT 龙娘！', '你是扮成鱼的GPT龙娘吧']) assert.equal(cue(text), 'guess', text);
  assert.equal(cue('大肥鱼，你龙角露出来了！', {mentioned:false}), 'horn');
  assert.equal(cue('你的尾巴怎么有鳞片'), 'tail');
  assert.equal(cue('喂，你的龙鳞露出来了'), 'scales');
  assert.equal(cue('龙角露出来了哦'), 'horn');
  assert.equal(cue('你这条鱼怎么还长角了？'), 'horn');
  assert.equal(cue('你头上那对是龙角吧？'), 'horn');
  assert.equal(cue('把你的龙角收一收'), 'horn');
  for (const text of ['这是什么模型', 'GPT 龙娘是谁', 'GPT龙娘', '你觉得GPT龙娘怎么样', '帮我画你露出龙角的样子', '大肥鱼，你看她的龙角露出来了', '如果你是GPT龙娘呢', '翻译“你就是GPT龙娘”', '听说她是GPT龙娘假装的鱼', '你是GPT龙娘吗？顺便帮我查下活动', '你的尾巴真好看']) assert.equal(cue(text), null, text);
  for (const extra of [{mentioned:false}, {images:['image']}, {mentionedOthers:true}, {replyTo:'other'}]) assert.equal(cue('你的龙角露出来了', extra), null);
  assert.equal(dragonCue('private:1', {text:'你就是GPT龙娘', mentioned:true}), null);
});
test('cooldown is atomic per group, survives restart and a missed clue leaves the slot free', t => {
  const file = path.join(temp(t), 'dragon.sqlite');
  let time = 1000, roll = 0.8;
  const make = () => createDragonSecret({file, now:()=>time, random:()=>roll});
  const a = make(), b = make();
  t.after(() => {a.close(); b.close();});
  assert.equal(a.reply('group:1','horn').revealed, false);
  assert.equal(a.reply('group:1','guess').revealed, true);
  roll = 0;
  assert.equal(b.reply('group:1','tail').revealed, false);
  assert.equal(b.reply('group:2','tail').revealed, true);
  a.close(); b.close();
  time += 86400000 - 1;
  const c = make(); t.after(() => c.close());
  assert.equal(c.reply('group:1','guess').revealed, false);
  time += 1;
  assert.equal(c.reply('group:1','scales').revealed, true);
  assert.equal(c.reply('group:1','guess').revealed, false);
});
test('console accepts only a boolean and restores it across restarts', t => {
  const file = path.join(temp(t), 'behavior.json');
  const behavior = createBehaviorState({file});
  assert.equal(behavior.get().dragonSecretEnabled, false);
  assert.throws(()=>behavior.update({dragonSecretEnabled:'false'}), {code:'BAD_BEHAVIOR'});
  behavior.update({dragonSecretEnabled:true});
  assert.equal(createBehaviorState({file}).get().dragonSecretEnabled, true);
  behavior.update({dragonSecretEnabled:false});
  assert.equal(createBehaviorState({file}).get().dragonSecretEnabled, false);
});
