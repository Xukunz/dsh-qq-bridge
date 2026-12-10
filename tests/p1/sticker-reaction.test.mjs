import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeEvent } from '../../src/onebot/events.js';
import { isStickerOnlyMessage } from '../../src/stickers/chat-hint.js';

const ev = message => normalizeEvent({post_type: 'message', self_id: 1, message_type: 'group', group_id: 9, user_id: 2, message_id: 3, sender: {user_id: 2}, message}, {selfId: '1'});
const img = (extra = {}) => ({type: 'image', data: {file: 'a.jpg', url: 'https://multimedia.nt.qq.com.cn/download?x=1', file_size: '2861', ...extra}});

// 线上 2026-11-25：群友单发收藏表情，机器人主动接话评价了表情画面（「这仓鼠像六点被闹钟干醒的」）。
test('QQ-labeled collected stickers are recognized from the platform summary only', () => {
  const sticker = ev([img({summary: '[动画表情]', sub_type: 1})]);
  assert.equal(sticker.text, '[表情]');
  assert.deepEqual(sticker.mediaMeta, [{kind: 'sticker', name: '动画表情'}]);
  assert.equal(sticker.imageFiles.length, 1);
  const photo = ev([img({summary: '', sub_type: 0})]);
  assert.equal(photo.text, '[图片]');
  assert.deepEqual(photo.mediaMeta ?? [], []);
  assert.equal(ev([img({sub_type: 1})]).text, '[图片]', 'sub_type alone is not evidence');
});

test('sticker-only means: only platform-labeled stickers and no words', () => {
  const msg = (text, kinds) => ({text, images: kinds.map(() => 'ref'), mediaMeta: kinds.filter(Boolean).map(kind => ({kind}))});
  assert.equal(isStickerOnlyMessage(msg('[表情]', ['sticker'])), true);
  assert.equal(isStickerOnlyMessage(msg('[表情]', ['mface'])), true);
  assert.equal(isStickerOnlyMessage(msg(' [表情] ', ['sticker'])), true);
  assert.equal(isStickerOnlyMessage(msg('[表情]这是啥', ['sticker'])), false, 'a question about it is not a bare sticker');
  assert.equal(isStickerOnlyMessage(msg('[图片]', [null])), false, 'plain pictures still get looked at');
  assert.equal(isStickerOnlyMessage(msg('[表情][图片]', ['sticker', null])), false);
  assert.equal(isStickerOnlyMessage({text: '哈哈'}), false);
});

// 同一回放里：Claude 判别时写了 newTopic:false + topicIds，被严格格式拒绝，整条消息判别失败、机器人不回。
test('intent: newTopic:false is the same as leaving it out', async () => {
  const { parseIntent } = await import('../../src/pipeline/intent.js');
  assert.deepEqual(parseIntent('{"kind":"chat","newTopic":false,"topicIds":["social-1"]}'), {kind: 'chat', topicIds: ['social-1']});
  assert.deepEqual(parseIntent('{"kind":"chat","newTopic":false}'), {kind: 'chat'});
  assert.throws(() => parseIntent('{"kind":"chat","newTopic":true,"topicIds":["x"]}'));
});
