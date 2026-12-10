import {test} from 'node:test';
import assert from 'node:assert/strict';
import {lowValueFact, lowValueRuleClaim, lowValueStoredFact} from '../../src/social/memory-quality.js';
import {extractSocialClaims} from '../../src/social/memory.js';

// 线上 2026-11-24 memory.json 里真实出现过的噪音（模型提议）。
const noise = [
  {category: 'event', aspect: 'reaction', text: '发送者用“这傻鱼”称呼某个对象，语气带有调侃或嫌弃，但所指的具体对象不明'},
  {category: 'preference', aspect: '语气标记', text: '“（）”形式暗示语气带调侃、非严肃'},
  {category: 'event', aspect: '指代对象', text: '“全封闭”具体所指对象未在消息中说明'},
  {category: 'pending', aspect: 'question', text: '发送者提问“达妮娅是好女人吗”，请人对达妮娅作出评价'},
  {category: 'event', aspect: '群聊内容', text: '群内有人发送火影手游11周年庆宣传广告'},
  {category: 'preference', aspect: 'general', text: '有bug没修好'},
  {category: 'preference', aspect: 'general', text: '身高'},
  {category: 'event', aspect: '美国信号灯规则', text: '称美国所有红绿灯都是直行与左转同时放行'},
  {category: 'preference', aspect: '对知识时效的推测', text: '用户推测对方的知识数据只到2025年', truthKind: 'inference'},
];
const useful = [
  {category: 'preference', aspect: 'plays', text: '常玩鸣潮，喜欢玩辅助'},
  {category: 'preference', aspect: 'likes', text: '爱好烘焙和旅游'},
  {category: 'pending', aspect: 'plan', text: '明天还要考试'},
  {category: 'pending', aspect: 'plan', text: '明天记得买牛奶'},
  {category: 'event', aspect: '工作', text: '刚入职一家外包公司'},
  {category: 'preference', aspect: 'named', text: '希望被称呼为小明'},
];

test('model-proposed meta-analysis, chatter and fragments are rejected; durable personal facts pass', () => {
  for (const fact of noise) assert.ok(lowValueFact(fact), fact.text);
  for (const fact of useful) assert.equal(lowValueFact(fact), null, fact.text);
});

test('rule-based implicit claims keep explicit statements but drop one-off actions and non-plans', () => {
  assert.equal(extractSocialClaims('我开力竭了').length, 0);
  assert.equal(extractSocialClaims('到时候看了').length, 0);
  assert.equal(extractSocialClaims('明天的食材就是你').length, 0);
  assert.equal(extractSocialClaims('我叫小明')[0]?.aspect, 'named');
  assert.equal(extractSocialClaims('我玩鸣潮')[0]?.aspect, 'plays');
  assert.equal(extractSocialClaims('明天还要考试，好紧张')[0]?.category, 'pending');
  assert.equal(extractSocialClaims('记住，我喜欢打辅助')[0]?.restated, true, 'explicit remember is never gated');
  assert.equal(lowValueRuleClaim({category: 'pending', text: '回头记得问我港卡办好了没有'}), null);
});

test('stored-fact cleanup never touches boundaries, confirmed facts or joke markers', () => {
  assert.equal(lowValueStoredFact({category: 'boundary', text: '别插嘴'}), null);
  assert.equal(lowValueStoredFact({category: 'preference', truthKind: 'confirmed', text: '身高'}), null);
  assert.equal(lowValueStoredFact({category: 'preference', truthKind: 'joke', text: '我是世界冠军'}), null);
  assert.ok(lowValueStoredFact({category: 'preference', truthKind: 'inference', text: '用户推测对方的知识数据只到2025年'}));
});

// 上线后 11 小时（2026-11-24）规则抽取仍写进的噪音：「现在/应该是」被当成更正、「我爱弥斯」被当成喜欢、
// 「可以找个地方」被当成允许主动发言的边界。
test('rule extraction: change/correction words, character names and loose boundaries are not memories', () => {
  for (const text of ['驴现在在岛直播间', '现在可以烧角色了', '我23润去上海应该是', '这期矩阵我爱弥斯都没打',
    '我用一条鲸鱼做了剁椒鱼头', '我用的这个资源软件什么毛病', '不然现在可以找个地方用脑袋肘击地球了', '你如果后面还好用的话可以提前倒一点余额（']) {
    assert.deepEqual(extractSocialClaims(text), [], text);
  }
  const pick = text => extractSocialClaims(text).map(c => [c.op, c.aspect, c.value]);
  assert.deepEqual(pick('我现在喜欢玩鸣潮'), [['correction', 'likes', '玩鸣潮']]);
  assert.deepEqual(pick('我不再喜欢原神了'), [['correction', 'dislikes', '原神']]);
  assert.deepEqual(pick('他现在喜欢猫'), [], 'someone else\'s preference is not the speaker\'s');
  assert.deepEqual(pick('我爱好烘焙旅游'), [['remember', 'likes', '烘焙旅游']]);
  assert.equal(pick('我喜欢战舰世界，配装问题还没解决')[0][1], 'likes');
  for (const text of ['现在可以主动回我了', '可以主动回复我了', '好了，可以找我了']) {
    assert.equal(extractSocialClaims(text)[0]?.aspect, 'allow-proactive', text);
  }
  for (const text of ['已经懒得看社区了', '牢蔡玩的（）', '只能走一步看一步了（）']) {
    assert.ok(lowValueStoredFact({category: 'preference', aspect: 'general', text, value: text, truthKind: 'self-report'}), text);
  }
});
