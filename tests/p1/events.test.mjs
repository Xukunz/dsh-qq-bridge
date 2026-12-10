// P1-EVT-01：OneBot 事件归一化（含 message_sent 反例、@self、未知段、外来 self_id）。
import { test, eq, ok, runAll } from '../harness.mjs';
import { normalizeEvent, conversationKey, parseConversationKey, shouldDeliver } from '../../src/onebot/events.js';

const selfId = '10001';
const groupMsg = (over = {}) => ({
  post_type: 'message',
  message_type: 'group',
  self_id: 10001,
  group_id: 20001,
  user_id: 30001,
  message_id: 40001,
  time: 1700000000,
  message: [{ type: 'text', data: { text: '你好' } }],
  sender: { nickname: 'nick', card: '群名片', role: 'member' },
  ...over,
});

test('EVT-01 群消息归一化', () => {
  const ev = normalizeEvent(groupMsg(), { selfId });
  eq(ev.kind, 'group');
  eq(ev.key, 'group:20001');
  eq(ev.text, '你好');
  eq(ev.userId, '30001');
  eq(ev.nickname, '群名片');
  eq(ev.mentionedSelf, false);
});

test('EVT-01 message_sent 必须忽略（防自环）', () => {
  eq(normalizeEvent(groupMsg({ post_type: 'message_sent' }), { selfId }).kind, 'ignore');
});

test('EVT-01 外来 self_id 忽略，本方 self_id 放行', () => {
  eq(normalizeEvent(groupMsg({ self_id: 99999 }), { selfId }).reason, 'foreign-self-id');
  eq(normalizeEvent(groupMsg({ self_id: 10001 }), { selfId }).kind, 'group');
});

test('EVT-01 @机器人 置点名；@他人 保留文本', () => {
  const withAt = (qq) => normalizeEvent(groupMsg({ message: [{ type: 'at', data: { qq } }, { type: 'text', data: { text: '看这个' } }] }), { selfId });
  eq(withAt('10001').mentionedSelf, true);
  eq(withAt('10001').text, '看这个');
  eq(withAt('30002').mentionedSelf, false);
  ok(withAt('30002').text.includes('@30002'), '他人 @ 应保留在文本里');
});

test('EVT-01 图片/回复/未知段处理', () => {
  const ev = normalizeEvent(groupMsg({
    message: [
      { type: 'reply', data: { id: 123 } },
      { type: 'image', data: { file: 'abc.jpg' } },
      { type: 'face', data: { id: 1 } },
      { type: 'weird', data: {} },
      { type: 'text', data: { text: '看图' } },
    ],
  }), { selfId });
  eq(ev.replyTo, '123');
  eq(ev.imageFiles, ['abc.jpg']);
  ok(ev.text.includes('[图片]') && ev.text.includes('[表情]') && ev.text.includes('[weird]'), `占位缺失: ${ev.text}`);
});

test('EVT-01 私聊与 meta/notice 归一化', () => {
  const priv = normalizeEvent({ post_type: 'message', message_type: 'private', self_id: 10001, user_id: 30001, message_id: 1, raw_message: 'hi' }, { selfId });
  eq(priv.kind, 'private');
  eq(priv.key, 'private:30001');
  eq(priv.text, 'hi');
  const meta = normalizeEvent({ post_type: 'meta_event', meta_event_type: 'heartbeat', status: { online: true, good: false }, interval: 30000 }, { selfId });
  eq(meta.kind, 'meta');
  eq([meta.online, meta.good, meta.interval], [true, false, 30000]);
  const notice = normalizeEvent({ post_type: 'notice', notice_type: 'group_recall', group_id: 20001, message_id: 9 }, { selfId });
  eq(notice.kind, 'notice');
  eq(notice.noticeType, 'group_recall');
});

test('EVT-01 畸形输入不抛错', () => {
  eq(normalizeEvent(null, { selfId }).kind, 'ignore');
  eq(normalizeEvent({ post_type: 'message', message_type: 'group' }, { selfId }).kind, 'ignore');
  eq(normalizeEvent({ post_type: 'unknown' }, { selfId }).kind, 'ignore');
});

test('EVT-01 会话键往返解析', () => {
  eq(conversationKey('group', '20001'), 'group:20001');
  eq(parseConversationKey('group:20001'), { type: 'group', id: '20001' });
  eq(parseConversationKey('private:abc'), null);
  eq(parseConversationKey(''), null);
});

test('EVT-01 shouldDeliver：私聊/点名/旁观群', () => {
  const group = normalizeEvent(groupMsg(), { selfId });
  const mentioned = normalizeEvent(groupMsg({ message: [{ type: 'at', data: { qq: 10001 } }] }), { selfId });
  const priv = normalizeEvent({ post_type: 'message', message_type: 'private', self_id: 10001, user_id: 1, message_id: 2, raw_message: 'x' }, { selfId });
  eq(shouldDeliver(group, { lurkGroups: [] }), false);
  eq(shouldDeliver(mentioned, { lurkGroups: [] }), true);
  eq(shouldDeliver(priv, { lurkGroups: [] }), true);
  eq(shouldDeliver(group, { lurkGroups: ['20001'] }), true);
});

test('EVT-XX 群消息 @ 别人：mentionedOthers=true、mentionedSelf=false', async () => {
  const { normalizeEvent } = await import('../../src/onebot/events.js');
  const ev = normalizeEvent({
    post_type: 'message', message_type: 'group', self_id: '1000000001',
    group_id: '900000002', user_id: '111',
    message: [{ type: 'at', data: { qq: '999' } }, { type: 'text', data: { text: ' 帮我看下' } }],
  }, { selfId: '1000000001' });
  eq(ev.kind, 'group');
  eq(ev.mentionedSelf, false);
  eq(ev.mentionedOthers, true);
  ok(ev.text.includes('@999'));
});

test('EVT-XX 群消息 @ 自己：mentionedSelf=true', async () => {
  const { normalizeEvent } = await import('../../src/onebot/events.js');
  const ev = normalizeEvent({
    post_type: 'message', message_type: 'group', self_id: '1000000001',
    group_id: '900000002', user_id: '111',
    message: [{ type: 'at', data: { qq: '1000000001' } }, { type: 'text', data: { text: ' 你好' } }],
  }, { selfId: '1000000001' });
  eq(ev.mentionedSelf, true);
  eq(ev.mentionedOthers, false);
});

test('EVT-XX face/mface 统一 [表情] 占位并保留平台安全元数据（id/name/emoji）', () => {
  const ev = normalizeEvent(groupMsg({
    message: [
      { type: 'face', data: { id: 178, name: '贴纸', emoji: '(贴纸)' } },
      { type: 'mface', data: { name: '商城表情' } },
      { type: 'text', data: { text: '哈' } },
    ],
  }), { selfId });
  eq(ev.text, '[表情][表情]哈', 'face/mface 必须降级为统一占位文本');
  eq(ev.mediaMeta, [
    { kind: 'face', id: '178', name: '贴纸', emoji: '(贴纸)' },
    { kind: 'mface', name: '商城表情' },
  ], '平台给出的安全元数据要保留，缺失字段不猜测');
  const ev2 = normalizeEvent(groupMsg({ message: [{ type: 'face', data: {} }] }), { selfId });
  eq(ev2.mediaMeta, [{ kind: 'face' }], '平台没给的字段保持缺失');
  eq(ev2.text, '[表情]');
});

await runAll();
