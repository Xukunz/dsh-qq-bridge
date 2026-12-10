// QQACCOUNT35 R1 P1：NapCat 4.18.37（OneBot v11）入站事件兼容性（按 Main 提供的
// 已安装 /app/napcat/napcat.mjs 真实转换契约修正 R0 的错误假设）。
//
// 真实契约事实：
//   · 普通图片 → {type:'image', data:{summary, file(fileName), sub_type(picSubType, Number), url, file_size}}；
//     sub_type 是数字，非 0 可表示动图，绝不能据此猜测商城表情。
//   · marketFaceElement → {type:'image', data:{summary(faceName), file(filename), url(gif), key,
//     emoji_id, emoji_package_id}}，没有 sub_type。
// 因此：mface 身份只由显式存在且有界的 emoji_id/emoji_package_id 判定；视觉附件（imageFiles）
// 对商城表情与动图一律保留；url/key 只允许存在于 transport imageFiles，绝不进入 text/mediaMeta。
import { test, eq, ok, notIncludes, runAll } from '../harness.mjs';
import { normalizeEvent } from '../../src/onebot/events.js';

const selfId = '10001';
const groupMsg = (over = {}) => ({
  post_type: 'message',
  message_type: 'group',
  self_id: 10001,
  group_id: 20001,
  user_id: 30001,
  message_id: 40001,
  time: 1700000000,
  message: [{ type: 'text', data: { text: 'hi' } }],
  sender: { nickname: 'nick', card: '群名片', role: 'member' },
  ...over,
});
const imageEvent = (data) => normalizeEvent(groupMsg({ message: [{ type: 'image', data }] }), { selfId });
const mfaceEvent = (data) => normalizeEvent(groupMsg({ message: [{ type: 'mface', data }] }), { selfId });
const noticeEvent = (over = {}) => ({
  post_type: 'notice',
  notice_type: 'group_recall',
  self_id: 10001,
  group_id: 20001,
  user_id: 30001,
  operator_id: 10002,
  message_id: 50001,
  time: 1700000003,
  ...over,
});
// 真实 marketFaceElement 转换形状（无 sub_type；url 是 gif 可下载地址；key 不得外泄）。
const marketFace = (over = {}) => ({
  summary: '[小狗]',
  file: 'market-face-hash.gif',
  url: 'https://gchat.qpic.cn/gchatpic_new/secret-market-face/0',
  key: 'opaque-market-key-must-not-leak',
  emoji_id: 'emoji-178',
  emoji_package_id: '2603',
  ...over,
});
const META_WIRE = (ev) => JSON.stringify(ev.mediaMeta);

test('QQEVT-01 普通图片：opaque 文件名 + 可下载 url 时优先保留 http(s) url', () => {
  const url = 'https://gchat.qpic.cn/gchatpic_new/1/2-3/0';
  const ev = imageEvent({ summary: '[图片]', file: '9f2c8b1e02a1.jpg', sub_type: 0, url, file_size: 12345 });
  eq(ev.imageFiles, [url], 'opaque 平台文件名不得遮蔽可下载的 url');
  eq(ev.text, '[图片]');
  eq(ev.mediaMeta, [], '普通图片不产生表情元数据');
});

test('QQEVT-02 图片：base64:// / data:image / file:// 既有解析契约优先于 url', () => {
  const url = 'https://cdn.example/fixture.png';
  for (const file of ['base64://iVBORw0KGgo=', 'data:image/png;base64,iVBORw0KGgo=', 'file:///home/fixture/sticker.png']) {
    const ev = imageEvent({ file, url });
    eq(ev.imageFiles, [file], `既有受保护引用形态必须原样保留: ${file.slice(0, 24)}`);
  }
});

test('QQEVT-03 图片：仅 url / 空 file / missingURL 兼容回退', () => {
  eq(imageEvent({ url: 'https://cdn.example/a.png' }).imageFiles, ['https://cdn.example/a.png'], '无 file 时沿用 url');
  eq(imageEvent({ file: '', url: 'https://cdn.example/b.png' }).imageFiles, ['https://cdn.example/b.png'], '空 file 不得吞掉 url');
  eq(imageEvent({ file: 'abc.jpg' }).imageFiles, ['abc.jpg'], 'missingURL 时保持既有回退，由图片解析器报不可用而非静默丢弃');
  eq(imageEvent({}).imageFiles, [], '完全没有引用时不制造图片');
});

test('QQEVT-04 真实 marketFace 形状：按 emoji 标识分类、保留 gif 视觉附件、不泄露 url/key', () => {
  const ev = imageEvent(marketFace());
  eq(ev.text, '[表情]', '商城表情应按表情占位，而非 [图片]');
  eq(ev.imageFiles, ['https://gchat.qpic.cn/gchatpic_new/secret-market-face/0'], '商城表情的 gif url 必须保留为视觉附件');
  eq(ev.mediaMeta, [{ kind: 'mface', id: 'emoji-178', packageId: '2603', name: '[小狗]' }]);
  eq(ev.text.includes('gchat.qpic.cn'), false, 'text 不得携带原始 url');
  notIncludes(META_WIRE(ev), 'gchat.qpic.cn', 'mediaMeta 不得携带原始 url');
  notIncludes(META_WIRE(ev), 'opaque-market-key-must-not-leak', 'mediaMeta 不得携带 opaque key');
  notIncludes(META_WIRE(ev), 'market-face-hash.gif', '不得把文件名当语义元数据');
});

test('QQEVT-05 商城表情：只认显式有界 emoji 标识；缺失/畸形保持未知', () => {
  eq(imageEvent(marketFace({ emoji_package_id: undefined })).mediaMeta, [{ kind: 'mface', id: 'emoji-178', name: '[小狗]' }]);
  eq(imageEvent(marketFace({ emoji_id: undefined })).mediaMeta, [{ kind: 'mface', packageId: '2603', name: '[小狗]' }]);
  // 两个标识都缺失/畸形 → 仍是普通图片（视觉附件保留），不得猜测 mface
  for (const data of [
    { summary: '[小狗]', file: 'x.gif', url: 'https://cdn.example/x.gif' },
    { summary: '[小狗]', file: 'x.gif', url: 'https://cdn.example/x.gif', emoji_id: { bad: true }, emoji_package_id: ['bad'] },
    { summary: '[小狗]', file: 'x.gif', url: 'https://cdn.example/x.gif', emoji_id: '', emoji_package_id: null },
  ]) {
    const ev = imageEvent(data);
    eq(ev.text, '[图片]', '无显式 emoji 标识时不得虚构商城表情语义');
    eq(ev.mediaMeta, [], 'unknown/missing 字段保持 unknown');
    eq(ev.imageFiles, ['https://cdn.example/x.gif'], '视觉附件仍必须保留');
  }
});

test('QQEVT-06 数字 sub_type 契约：0 与动图非 0 都是普通图片，保留引用且不虚构 mface', () => {
  for (const subType of [0, 1, 2, 7]) {
    const ev = imageEvent({ summary: '[动图]', file: 'anim-hash.gif', sub_type: subType, url: 'https://cdn.example/anim.gif', file_size: 999 });
    eq(ev.text, '[图片]', `sub_type=${subType} 不得被解释为商城表情`);
    eq(ev.mediaMeta, [], `sub_type=${subType} 不得产生猜测性元数据`);
    eq(ev.imageFiles, ['https://cdn.example/anim.gif'], `sub_type=${subType} 的视觉引用必须保留`);
  }
  // 即使旧 R0 假设的字符串标签出现，也不能作为 mface 判定依据。
  const labelOnly = imageEvent({ summary: '[图片]', file: 'h.gif', sub_type: 'mface', url: 'https://cdn.example/h.gif' });
  eq([labelOnly.text, labelOnly.mediaMeta], ['[图片]', []], 'sub_type 标签不是已安装格式证据');
  const labelWithIds = imageEvent({ file: 'h.gif', sub_type: 'mface', url: 'https://cdn.example/h.gif', emoji_id: 'e1', emoji_package_id: 'p1' });
  eq([labelWithIds.text, labelWithIds.mediaMeta], ['[表情]', [{ kind: 'mface', id: 'e1', packageId: 'p1' }]], '有显式 emoji 标识才分类');
});

test('QQEVT-07 商城表情：summary 只是平台外显，不作为保证语义；有界且不得是 url', () => {
  const long = imageEvent(marketFace({ summary: 's'.repeat(80) }));
  eq(long.mediaMeta[0].name.length, 32, 'summary 有界截断');
  const control = imageEvent(marketFace({ summary: '  a\nb  ' }));
  eq(control.mediaMeta[0].name, 'a b', '控制字符归一');
  const urlish = imageEvent(marketFace({ summary: 'https://evil.example/leak' }));
  eq(urlish.mediaMeta, [{ kind: 'mface', id: 'emoji-178', packageId: '2603' }], '伪装成 summary 的 url 不得进入提示元数据');
  // 标识超长/可疑 → 视为畸形，不截断伪造标识
  const oversized = imageEvent(marketFace({ emoji_id: 'i'.repeat(80), emoji_package_id: '2603' }));
  eq(oversized.mediaMeta, [{ kind: 'mface', packageId: '2603', name: '[小狗]' }]);
  notIncludes(META_WIRE(oversized), 'i'.repeat(40), '超长标识不得被截断保留');
});

test('QQEVT-08 防自环：message_sent 与普通消息 user_id===selfId 一律忽略', () => {
  eq(normalizeEvent(groupMsg({ post_type: 'message_sent' }), { selfId }), { kind: 'ignore', reason: 'self-message' });
  eq(normalizeEvent(groupMsg({ user_id: 10001 }), { selfId }), { kind: 'ignore', reason: 'self-message' });
  eq(normalizeEvent(groupMsg({ user_id: '10001' }), { selfId }), { kind: 'ignore', reason: 'self-message' });
  eq(normalizeEvent({ post_type: 'message', message_type: 'private', self_id: 10001, user_id: '10001', message_id: 1, raw_message: 'x' }, { selfId }), { kind: 'ignore', reason: 'self-message' });
  eq(normalizeEvent(groupMsg({ user_id: 30001 }), { selfId }).kind, 'group', '他人普通消息不受影响');
});

test('QQEVT-09 外来 self_id 过滤保持：message 与 notice 都不放行', () => {
  eq(normalizeEvent(groupMsg({ self_id: 99999 }), { selfId }).reason, 'foreign-self-id');
  eq(normalizeEvent(groupMsg({ self_id: 10001 }), { selfId }).kind, 'group');
  eq(normalizeEvent(noticeEvent({ self_id: 99999 }), { selfId }), { kind: 'ignore', reason: 'foreign-self-id' });
  const own = normalizeEvent(noticeEvent(), { selfId });
  eq([own.kind, own.selfId], ['notice', '10001']);
  const noSelf = normalizeEvent(noticeEvent({ self_id: undefined }), { selfId });
  eq([noSelf.kind, noSelf.selfId], ['notice', null]);
});

test('QQEVT-10 撤回通知：group/user/operator/message ID 精确保留（符号与字符串）', () => {
  const ev = normalizeEvent(noticeEvent({
    group_id: '20001', user_id: 30001, operator_id: 10002,
    message_id: '9007199254740993', sub_type: 'recall', time: 1700000004,
  }), { selfId });
  eq(ev, {
    kind: 'notice', noticeType: 'group_recall', selfId: '10001', subType: 'recall',
    groupId: '20001', userId: '30001', operatorId: '10002',
    messageId: '9007199254740993', time: 1700000004,
  }, '通知字段形状保持不变且 ID 不转换');
  eq(normalizeEvent(noticeEvent({ message_id: -123456789 }), { selfId }).messageId, '-123456789');
  eq(normalizeEvent(noticeEvent({ message_id: '000123' }), { selfId }).messageId, '000123');
});

test('QQEVT-11 未知 notice 无害：不抛错、不伪造撤回字段', () => {
  const ban = normalizeEvent(noticeEvent({ notice_type: 'group_ban', sub_type: 'ban', message_id: undefined }), { selfId });
  eq([ban.kind, ban.noticeType, ban.subType], ['notice', 'group_ban', 'ban']);
  eq([ban.messageId, ban.operatorId], [null, '10002']);
  const poke = normalizeEvent({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke', self_id: 10001, group_id: 20001, user_id: 30001 }, { selfId });
  eq([poke.kind, poke.noticeType, poke.subType], ['notice', 'notify', 'poke']);
  const sparse = normalizeEvent({ post_type: 'notice', notice_type: 'unknown' }, { selfId });
  eq([sparse.kind, sparse.groupId, sparse.userId, sparse.messageId], ['notice', null, null, null]);
});

test('QQEVT-12 引用/消息 ID：保留真实值（含负数、大整数串、0），不合成', () => {
  const negative = normalizeEvent(groupMsg({ message_id: -42, message: [{ type: 'reply', data: { id: -123456789 } }] }), { selfId });
  eq([negative.messageId, negative.replyTo], ['-42', '-123456789']);
  const big = normalizeEvent(groupMsg({ message_id: '9007199254740993', message: [{ type: 'reply', data: { id: '9007199254740993' } }] }), { selfId });
  eq([big.messageId, big.replyTo], ['9007199254740993', '9007199254740993']);
  const zero = normalizeEvent(groupMsg({ message_id: 0, message: [{ type: 'reply', data: { id: 0 } }] }), { selfId });
  eq([zero.messageId, zero.replyTo], ['0', '0']);
  const noId = normalizeEvent(groupMsg({ message: [{ type: 'reply', data: {} }] }), { selfId });
  eq(noId.replyTo, null, '缺失 reply.id 时绝不合成');
  eq(normalizeEvent(groupMsg({ message: [{ type: 'text', data: { text: 'x' } }] }), { selfId }).replyTo, null);
});

test('QQEVT-13 直接 face/mface 段的既有有界元数据契约保持不变', () => {
  const ev = normalizeEvent(groupMsg({
    message: [
      { type: 'face', data: { id: 178, name: '贴纸', emoji: '(贴纸)' } },
      { type: 'mface', data: { name: '商城表情' } },
      { type: 'text', data: { text: '哈' } },
    ],
  }), { selfId });
  eq(ev.text, '[表情][表情]哈');
  eq(ev.mediaMeta, [
    { kind: 'face', id: '178', name: '贴纸', emoji: '(贴纸)' },
    { kind: 'mface', name: '商城表情' },
  ]);
  eq(normalizeEvent(groupMsg({ message: [{ type: 'face', data: {} }] }), { selfId }).mediaMeta, [{ kind: 'face' }]);
});

test('QQEVT-14 直接 mface 段：有界标识 + 可用引用保留（视觉不丢）', () => {
  const ev = mfaceEvent({ summary: '[开心]', emoji_id: '178', emoji_package_id: '2603', url: 'https://cdn.example/mface.gif', file: 'opaque.gif', key: 'secret-key' });
  eq(ev.text, '[表情]');
  eq(ev.imageFiles, ['https://cdn.example/mface.gif'], '直接 mface 有可用引用时也保留视觉附件');
  eq(ev.mediaMeta, [{ kind: 'mface', id: '178', packageId: '2603', name: '[开心]' }]);
  notIncludes(ev.text, 'cdn.example');
  notIncludes(META_WIRE(ev), 'cdn.example');
  notIncludes(META_WIRE(ev), 'secret-key');
  const noRef = mfaceEvent({ name: '商城表情' });
  eq(noRef.imageFiles, [], '无引用时不制造图片');
  eq(noRef.mediaMeta, [{ kind: 'mface', name: '商城表情' }]);
});

test('QQEVT-15 普通群查询：归一化结果形状与既有字段不变', () => {
  const ev = normalizeEvent(groupMsg({
    raw_message: '原始文本',
    message: [
      { type: 'reply', data: { id: '40000' } },
      { type: 'at', data: { qq: 10001 } },
      { type: 'text', data: { text: ' 查一下今汐面板' } },
      { type: 'face', data: { id: 178 } },
    ],
  }), { selfId });
  eq(ev.kind, 'group');
  eq(ev.key, 'group:20001');
  eq([ev.selfId, ev.messageId, ev.userId, ev.groupId], ['10001', '40001', '30001', '20001']);
  eq([ev.text, ev.mentionedSelf, ev.mentionedOthers, ev.replyTo], ['查一下今汐面板[表情]', true, false, '40000']);
  eq(ev.atList, ['10001']);
  eq([ev.nickname, ev.role, ev.time], ['群名片', 'member', 1700000000]);
  eq(ev.imageFiles, []);
  eq(ev.mediaMeta, [{ kind: 'face', id: '178' }]);
  eq(ev.rawText, '原始文本');
});

test('QQEVT-16 畸形图片/表情段不抛错且不制造虚假引用', () => {
  const nullData = normalizeEvent(groupMsg({ message: [{ type: 'image', data: null }] }), { selfId });
  eq([nullData.text, nullData.imageFiles], ['[图片]', []]);
  const mfaceNull = normalizeEvent(groupMsg({ message: [{ type: 'mface', data: null }] }), { selfId });
  eq([mfaceNull.text, mfaceNull.mediaMeta, mfaceNull.imageFiles], ['[表情]', [{ kind: 'mface' }], []]);
  const numericFile = normalizeEvent(groupMsg({ message: [{ type: 'image', data: { file: 12345, url: 'https://cdn.example/n.png' } }] }), { selfId });
  eq(numericFile.imageFiles, ['https://cdn.example/n.png']);
  const malformed = imageEvent({ file: 'h.jpg', url: 'https://cdn.example/h.jpg', emoji_id: 'x'.repeat(300), emoji_package_id: { nested: 'x'.repeat(300) } });
  eq([malformed.text, malformed.mediaMeta], ['[图片]', []], '畸形 emoji 字段不得变成元数据');
  eq(malformed.imageFiles, ['https://cdn.example/h.jpg']);
});

test('QQEVT-17 商城表情有界标识：32 字符内保留；顶层无 url/key，text/meta 无 url', () => {
  const ev = imageEvent(marketFace({ emoji_id: 'e'.repeat(32), emoji_package_id: 'p'.repeat(32) }));
  eq(ev.mediaMeta, [{ kind: 'mface', id: 'e'.repeat(32), packageId: 'p'.repeat(32), name: '[小狗]' }]);
  ok(Array.isArray(ev.imageFiles) && ev.imageFiles.length === 1);
  eq(Object.keys(ev).includes('url'), false, '事件顶层不得新增 url 字段');
  eq(ev.key, 'group:20001', '既有会话键形状保持不变');
  notIncludes(ev.text, 'gchat.qpic.cn');
  notIncludes(META_WIRE(ev), 'gchat.qpic.cn');
});

await runAll();
