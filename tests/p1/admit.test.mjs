// P1-ADM-01：准入矩阵（白名单/黑名单/fail-closed/旁观群）。
import { test, eq, runAll } from '../harness.mjs';
import { admit } from '../../src/pipeline/admit.js';

const base = { groups: [], private: [], denyGroups: [], denyPrivate: [], allowAllWhenEmpty: false };
const group = (groupId = '20001', userId = '30001') => ({ kind: 'group', groupId, userId });
const priv = (userId = '30001') => ({ kind: 'private', userId });

test('ADM-01 空白名单 → 全拒（fail-closed）', () => {
  eq(admit(group(), base), { accept: false, reason: 'not-whitelisted' });
  eq(admit(priv(), base), { accept: false, reason: 'not-whitelisted' });
});

test('ADM-01 allowAllWhenEmpty=true 且白名单为空 → 放行', () => {
  const allow = { ...base, allowAllWhenEmpty: true };
  eq(admit(group(), allow).accept, true);
  eq(admit(priv(), allow).accept, true);
});

test('ADM-01 allowAllWhenEmpty=true 但白名单非空 → 只放行名单内', () => {
  const allow = { ...base, allowAllWhenEmpty: true, groups: ['20001'] };
  eq(admit(group('20001'), allow).accept, true);
  eq(admit(group('20002'), allow), { accept: false, reason: 'not-whitelisted' });
});

test('ADM-01 黑名单优先于白名单', () => {
  const allow = { ...base, groups: ['20001'], denyGroups: ['20001'] };
  eq(admit(group('20001'), allow), { accept: false, reason: 'deny-group' });
  const allow2 = { ...base, private: ['30001'], denyPrivate: ['30001'] };
  eq(admit(priv('30001'), allow2), { accept: false, reason: 'deny-private' });
});

test('ADM-01 号码按字符串比较（数字/字符串混用不误判）', () => {
  const allow = { ...base, groups: [20001] };
  eq(admit({ kind: 'group', groupId: '20001' }, allow).accept, true);
  eq(admit({ kind: 'group', groupId: 20001 }, allow).accept, true);
  eq(admit({ kind: 'group', groupId: '200011' }, allow).accept, false);
});

test('ADM-01 缺 id / 不支持的 kind → 拒绝', () => {
  eq(admit({ kind: 'group', groupId: null }, base).reason, 'missing-group-id');
  eq(admit({ kind: 'private', userId: undefined }, base).reason, 'missing-user-id');
  eq(admit({ kind: 'meta' }, base).reason, 'unsupported-kind:meta');
});

test('ADM-01 allow 缺字段时不崩溃（默认全拒）', () => {
  eq(admit(group(), {}).accept, false);
  eq(admit(group(), undefined).accept, false);
});

test('ADMIT denyUsers：用户级黑名单跨群生效（群消息/私聊都拒）', async () => {
  const { admit } = await import('../../src/pipeline/admit.js');
  const allow = { groups: [], private: [], denyGroups: [], denyPrivate: [], denyUsers: ['BISMARK_OPENID'], allowAllWhenEmpty: true };
  eq(admit({ kind: 'group', groupId: 'G1', userId: 'BISMARK_OPENID' }, allow), { accept: false, reason: 'deny-user' });
  eq(admit({ kind: 'private', userId: 'BISMARK_OPENID' }, allow), { accept: false, reason: 'deny-user' });
  eq(admit({ kind: 'group', groupId: 'G1', userId: 'OTHER' }, allow).accept, true);
});

await runAll();
