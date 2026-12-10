// QQ-ACCOUNT Task1 — social runtime sourced-proactive lifecycle tests (qq-account).
// RED first: reserve/recheck/settle sourced methods and platform capability do not exist yet.
// No timers beyond the dispatcher unit tests, no network/model/platform calls, no fabricated
// inbound events (observe() is used only to register the genuine source the proposal requires).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, ok, eq, includes, runAll } from '../harness.mjs';
import { createSocialRuntime } from '../../src/social/runtime.js';

const KEY = 'group:900000001';
const USER = '30001';
const BOT = '1000000001';

function dir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'qqacc-runtime-')); }
function silentLog() { return { info() {}, warn() {}, debug() {}, audit() {}, error() {} }; }

function makeRuntime(baseDir, over = {}) {
  const platform = over.platform ?? 'qq-account';
  const selfId = over.selfId ?? BOT;
  const config = {
    onebot: { platform, selfId },
    social: {
      enabled: true,
      stateDir: path.join(baseDir, 'state', 'social'),
      analysis: { enabled: false, preset: 'qq-social', timeoutMs: 15000, maxRounds: 20 },
      initiative: { enabled: true, followupDelayMs: 1, followupTtlMs: 3600000, maxPending: 8 },
      styleFeedback: { enabled: true },
      stickerConsent: { enabled: true },
      personaInterests: [],
      ...(over.social ?? {}),
    },
    dsh: { sessionCwd: path.join(baseDir, 'state') },
    allow: { denyUsers: [] },
  };
  return createSocialRuntime({ config, log: silentLog(), botUserId: selfId, now: over.now });
}

function host(over = {}) {
  return {
    mode: 'normal', allow: true, keyAllowed: true, denied: false, quiet: false,
    memberRestricted: false, topicClosed: false, activeDiscussion: false,
    semanticWillingness: true, behaviorAllowed: true, behaviorReason: null,
    budgetRemaining: 3, cooldownUntil: 0,
    platformSupportsProactive: true, maxPerHour: 6,
    ...over,
  };
}

const event = (patch = {}) => ({
  kind: 'group', key: KEY, userId: USER, groupId: '900000001',
  text: '我那个配装问题还没解决', messageId: 'm-15', nickname: '甲',
  time: null, mentionedSelf: true, mentionedOthers: false, atList: [], imageFiles: [],
  ...patch,
});

function seedProposal(social, patch = {}) {
  const ev = event(patch);
  social.observe(ev, { eligible: true });
  const source = social.normalizeSource(ev);
  const proposal = social.proposeFollowup({
    source,
    content: patch.content ?? '之前那个配装问题后来怎么样了',
    kind: 'followup',
    dueAt: Date.now() + (patch.dueOffset ?? -1),
    expiresAt: Date.now() + (patch.expiresOffset ?? 600000),
  });
  eq(proposal.accepted, true, `proposal must be accepted: ${JSON.stringify(proposal)}`);
  return { proposal, source, ev };
}

async function reserve(social, h = host()) {
  return social.reserveSourcedDue({ getHost: () => h });
}

test('QQRT-01 qq-account 真实来源预留→当前状态重查→ACK 送达（持久）', async () => {
  const social = makeRuntime(dir());
  const { proposal } = seedProposal(social);
  const r = await reserve(social);
  eq(r.reserved, true, `must reserve a genuine due source: ${JSON.stringify(r)}`);
  eq(r.id, proposal.id);
  eq(r.key, KEY);
  eq(r.target, USER);
  eq(typeof r.content, 'string');
  eq(social.initiative.get(proposal.id).status, 'reserved');
  const gate = await social.recheckSourcedDue({ id: r.id, handle: r.handle, key: r.key, userId: r.target, host: host() });
  eq(gate.allow, true, `clean current state allows: ${JSON.stringify(gate)}`);
  const settled = social.settleSourcedFollowup({ id: r.id, handle: r.handle, outcome: 'delivered' });
  eq(settled.ok, true);
  eq(settled.status, 'delivered');
  eq(settled.persisted, true, 'ACK must be persisted');
  eq(social.initiative.get(proposal.id).status, 'delivered');
  const again = await reserve(social);
  eq(again.reserved, false, 'delivered proposal must never be sent twice');
});

test('QQRT-02 预留前逐项当前状态闸门：不可用宿主一律不预留', async () => {
  const social = makeRuntime(dir());
  const { proposal } = seedProposal(social);
  const cases = [
    [{ mode: 'mute' }, 'mode-mute'],
    [{ mode: 'queries-only' }, 'mode-queries-only'],
    [{ quiet: true }, 'quiet-hours'],
    [{ memberRestricted: true }, 'member-restricted'],
    [{ topicClosed: true }, 'topic-closed'],
    [{ activeDiscussion: true }, 'active-discussion'],
    [{ semanticWillingness: false }, 'unwilling'],
    [{ budgetRemaining: 0 }, 'budget'],
    [{ cooldownUntil: Date.now() + 10000 }, 'cooldown'],
    [{ allow: false }, 'scope-denied'],
    [{ denied: true }, 'scope-denied'],
    [{ behaviorAllowed: false, behaviorReason: 'hourly-cap' }, 'hourly-cap'],
    [{ behaviorAllowed: false, behaviorReason: 'participation-0' }, 'participation-0'],
  ];
  for (const [over, reason] of cases) {
    const r = await reserve(social, host(over));
    eq(r.reserved, false, `host ${JSON.stringify(over)} must not reserve`);
    eq(r.reason, reason, `reason for ${JSON.stringify(over)}`);
    eq(social.initiative.get(proposal.id).status, 'pending', 'an unavailable host must leave the proposal pending');
  }
  // 未知/缺失宿主事实不得授权：空对象与缺权限字段都保持不发。
  const absentHost = await reserve(social, {});
  eq(absentHost.reserved, false, 'absent host facts must not authorize a sourced send');
  eq(absentHost.reason, 'unknown-host-state');
  const absentPermissions = await reserve(social, { mode: 'normal' });
  eq(absentPermissions.reserved, false, 'absent permissions must not authorize a sourced send');
  eq(absentPermissions.reason, 'scope-denied');
  // 宿主布尔不是权限来源（既不能授予也不能伪造拒绝）：普通账号的能力来自显式配置。
  const noBoolean = await reserve(social, host({ platformSupportsProactive: false }));
  eq(noBoolean.reserved, true, 'host boolean must not revoke config-declared ordinary-account capability');
  social.settleSourcedFollowup({ id: noBoolean.id, handle: noBoolean.handle, outcome: 'failed' });
});

test('QQRT-03 发送前重查覆盖同一组当前状态（reservation 不构成放行）', async () => {
  const social = makeRuntime(dir());
  seedProposal(social);
  const r = await reserve(social);
  eq(r.reserved, true);
  const cases = [
    [{ mode: 'mute' }, 'mode-mute'],
    [{ mode: 'queries-only' }, 'mode-queries-only'],
    [{ quiet: true }, 'quiet-hours'],
    [{ memberRestricted: true }, 'member-restricted'],
    [{ topicClosed: true }, 'topic-closed'],
    [{ activeDiscussion: true }, 'active-discussion'],
    [{ semanticWillingness: false }, 'unwilling'],
    [{ budgetRemaining: 0 }, 'budget'],
    [{ cooldownUntil: Date.now() + 10000 }, 'cooldown'],
    [{ allow: false }, 'scope-denied'],
    [{ behaviorAllowed: false, behaviorReason: 'hourly-cap' }, 'hourly-cap'],
  ];
  for (const [over, reason] of cases) {
    const gate = await social.recheckSourcedDue({ id: r.id, handle: r.handle, key: r.key, userId: r.target, host: host(over) });
    eq(gate.allow, false, `current ${JSON.stringify(over)} must block send`);
    eq(gate.reason, reason);
  }
  const unknownGate = await social.recheckSourcedDue({ id: r.id, handle: r.handle, key: r.key, userId: r.target, host: {} });
  eq(unknownGate.allow, false, 'unknown current host must not allow a send');
  eq(unknownGate.reason, 'unknown-host-state');
  const okGate = await social.recheckSourcedDue({ id: r.id, handle: r.handle, key: r.key, userId: r.target, host: host() });
  eq(okGate.allow, true);
  social.settleSourcedFollowup({ id: r.id, handle: r.handle, outcome: 'failed' });
});

test('QQRT-04 持久来源必须真实：未登记/伪造来源不预留；登记后才可预留', async () => {
  const social = makeRuntime(dir());
  const fake = {
    key: KEY, target: USER, kind: 'followup',
    source: { key: KEY, userId: USER, messageId: 'm-fake', text: '伪造来源文本', time: Date.now() },
    content: '之前那件事后来怎么样了',
    dueAt: Date.now() - 1, expiresAt: Date.now() + 600000, reason: 'test',
  };
  const created = social.initiative.propose(fake);
  eq(created.accepted, true, 'initiative layer alone accepts shape-valid sources');
  const blocked = await reserve(social);
  eq(blocked.reserved, false, 'unregistered source must not be able to send');
  eq(blocked.reason, 'source-unknown', 'persistent genuine source lookup must stay authoritative');
  social.observe(event({ messageId: 'm-fake', text: '伪造来源文本' }), { eligible: true });
  const allowed = await reserve(social);
  eq(allowed.reserved, true, 'registered real source is reservable');
  social.settleSourcedFollowup({ id: allowed.id, handle: allowed.handle, outcome: 'failed' });
});

test('QQRT-05 撤回来源：重新预留与发送前重查都拒绝', async () => {
  const social = makeRuntime(dir());
  const { proposal } = seedProposal(social);
  const r = await reserve(social);
  eq(r.reserved, true);
  social.recall({ key: KEY, userId: USER, messageId: 'm-15' });
  eq(social.initiative.get(proposal.id).source.recalled, true);
  const gate = await social.recheckSourcedDue({ id: r.id, handle: r.handle, key: r.key, userId: r.target, host: host() });
  eq(gate.allow, false);
  eq(gate.reason, 'source-recalled');
  social.settleSourcedFollowup({ id: r.id, handle: r.handle, outcome: 'failed' });
  const retry = await reserve(social);
  eq(retry.reserved, false, 'recalled source cannot be sourced again');
});

test('QQRT-06 遗忘/更正来源：提案被持久失效，且重查拒绝被屏蔽来源', async () => {
  const social = makeRuntime(dir());
  const { source } = seedProposal(social, { messageId: 'm-16', text: '我喜欢战舰世界，配装问题还没解决' });
  // Personal facts must be grounded in the actual source, not invented by a proposal.
  ok(social.memoryFor({key:KEY,userId:USER}).facts.some(f=>f.category==='preference'));
  const forgot = social.forget({ key: KEY, userId: USER, all: true, reason: '用户要求' });
  ok((forgot.tombstones ?? []).some((t) => (t.messageIds ?? []).includes('m-16')), 'tombstone must reference the genuine source message');
  const afterForget = await reserve(social);
  eq(afterForget.reserved, false, 'forgotten source cannot send');
  const proposalNow = social.initiative.list().find((p) => p.source.messageId === 'm-16');
  eq(proposalNow?.source?.recalled, true, 'forget must durably invalidate the proposal source');

  const social2 = makeRuntime(dir());
  const seeded = seedProposal(social2, { messageId: 'm-17' });
  social2.registerInvalidationMask(KEY, { messageIds: ['m-17'] });
  const masked = await social2.reserveSourcedDue({ getHost: () => host() });
  eq(masked.reserved, false, 'masked (corrected/forgotten) source cannot send');
  eq(masked.reason, 'source-masked');
  void seeded;

  const social3 = makeRuntime(dir());
  const seeded3 = seedProposal(social3, { messageId: 'm-18', text: '我喜欢长离，配装问题还没解决' });
  const fact=social3.memoryFor({key:KEY,userId:USER}).facts.find(f=>f.category==='preference');
  const corrected = social3.correct({ key: KEY, userId: USER, factId:fact.id, text: '我喜欢今汐' });
  eq(corrected.status, 'corrected', 'correction must apply to a grounded fact');
  const afterCorrect = await reserve(social3);
  eq(afterCorrect.reserved, false, 'corrected source cannot send');
  const now3 = social3.initiative.list().find((p) => p.source.messageId === 'm-18');
  eq(now3?.source?.recalled, true, 'correction must durably invalidate the proposal source');
});

test('QQRT-07 未知 ACK 挂起不重发；重启后仍挂起；已送达重启不重发', async () => {
  const base = dir();
  const social = makeRuntime(base);
  seedProposal(social);
  const r = await reserve(social);
  eq(r.reserved, true);
  const unknown = social.settleSourcedFollowup({ id: r.id, handle: r.handle, outcome: 'unknown' });
  eq(unknown.ok, true);
  eq(unknown.status, 'unknown');
  const held = social.initiative.get(r.id);
  eq(held.status, 'held', 'unknown delivery is held, never re-authorized');
  eq((await reserve(social)).reserved, false, 'held proposal is not re-sent in the same process');
  const restarted = makeRuntime(base);
  eq(restarted.initiative.get(r.id).status, 'held', 'held must survive restart');
  eq((await reserve(restarted)).reserved, false, 'restart must not resend an unknown-delivery proposal');

  const base2 = dir();
  const s2 = makeRuntime(base2);
  seedProposal(s2);
  const r2 = await reserve(s2);
  eq(s2.settleSourcedFollowup({ id: r2.id, handle: r2.handle, outcome: 'delivered' }).ok, true);
  const restarted2 = makeRuntime(base2);
  eq(restarted2.initiative.get(r2.id).status, 'delivered', 'delivered must survive restart');
  eq((await reserve(restarted2)).reserved, false, 'restart must not resend a delivered proposal');
});

test('QQRT-08 官方通道保持原行为：宿主布尔为 true 也不能通过普通账号 sourced 路径', async () => {
  const social = makeRuntime(dir(), { platform: 'qq-official', selfId: '10001' });
  seedProposal(social);
  const gatePlatform = social.diagnostics().platform;
  eq(gatePlatform.proactivePush, 'unsupported-qq-official');
  const r = await social.reserveSourcedDue({ getHost: () => host({ platformSupportsProactive: true }) });
  eq(r.reserved, false, 'qq-official must not gain the sourced dispatcher path');
  eq(r.reason, 'platform-unavailable');
  const recheck = await social.recheckSourcedDue({ id: 'init-1', handle: {}, key: KEY, userId: USER, host: host({ platformSupportsProactive: true }) });
  eq(recheck.allow, false);
  eq(recheck.reason, 'platform-unavailable');
});

test('QQRT-09 已解决/过期来源不可发送；查询/直接互动不经过该可裁量路径', async () => {
  const social = makeRuntime(dir());
  const { proposal } = seedProposal(social);
  const r = await reserve(social);
  eq(r.reserved, true);
  social.initiative.resolve(proposal.id);
  const resolved = await social.recheckSourcedDue({ id: r.id, handle: r.handle, key: r.key, userId: r.target, host: host() });
  eq(resolved.allow, false, 'resolved proposal cannot send');
  eq((await reserve(social)).reserved, false);

  const social2 = makeRuntime(dir());
  seedProposal(social2, { expiresOffset: -1000 });
  eq((await reserve(social2)).reserved, false, 'expired proposal cannot send');

  // Required queries/direct interactions bypass the discretionary gate (host bypass is explicit).
  eq(social.evaluateParticipation({ kind: 'query', key: KEY, userId: USER }).allowed, true);
  eq(social.evaluateParticipation({ kind: 'direct', key: KEY, userId: USER }).allowed, true);
  eq(social.evaluateParticipation({ kind: 'tool', key: KEY, userId: USER }).allowed, true);
});

test('QQRT-10 来源作者绑定：复用已登记 messageId 伪造作者必须被拒绝', async () => {
  const social = makeRuntime(dir());
  const ev = event({ messageId: 'm-19', text: '真实来源文本' });
  social.observe(ev, { eligible: true }); // authoritative owner = USER
  const forged = social.initiative.propose({
    key: KEY, target: '40004', kind: 'followup',
    source: { key: KEY, userId: '40004', messageId: 'm-19', text: '真实来源文本', time: Date.now() },
    content: '伪造作者的回访', dueAt: Date.now() - 1, expiresAt: Date.now() + 600000, reason: 'forged',
  });
  eq(forged.accepted, true, 'shape-valid forgery can reach the initiative layer');
  const blocked = await reserve(social);
  eq(blocked.reserved, false, 'forged author reusing a registered messageId must not send');
  eq(blocked.reason, 'source-author-mismatch');
  const genuine = social.proposeFollowup({
    source: social.normalizeSource(ev), content: '真正作者的回访', kind: 'followup',
    dueAt: Date.now() - 1, expiresAt: Date.now() + 600000,
  });
  eq(genuine.accepted, true);
  const allowed = await reserve(social);
  eq(allowed.reserved, true, 'the genuine author of the same source may send');
  eq(allowed.target, USER);
  social.settleSourcedFollowup({ id: allowed.id, handle: allowed.handle, outcome: 'failed' });
});

test('QQRT-11 不再被全局最早但不可用的来源饿死：跳过不可用候选，仍只预留一个', async () => {
  const KEY_B = 'group:900000009';
  const social = makeRuntime(dir());
  const evA = event({ messageId: 'm-a', dueOffset: -5000, content: 'A 组较老的回访' });
  social.observe(evA, { eligible: true });
  const a = social.proposeFollowup({
    source: social.normalizeSource(evA), content: 'A 组较老的回访', kind: 'followup',
    dueAt: Date.now() - 5000, expiresAt: Date.now() + 600000,
  });
  eq(a.accepted, true);
  const evB = { ...event({ messageId: 'm-b' }), key: KEY_B, groupId: '900000009', text: 'B 组合法来源' };
  social.observe(evB, { eligible: true });
  const b = social.proposeFollowup({
    source: social.normalizeSource(evB), content: 'B 组较晚的回访', kind: 'followup',
    dueAt: Date.now() - 1000, expiresAt: Date.now() + 600000,
  });
  eq(b.accepted, true);
  const hosts = [];
  const reserved = await social.reserveSourcedDue({
    getHost: (ctx) => { hosts.push(ctx.key); return ctx.key === KEY ? host({ allow: false }) : host(); },
  });
  eq(reserved.reserved, true, 'a later eligible candidate must still be reserved');
  eq(reserved.key, KEY_B, 'the eligible later group wins instead of starving');
  eq(social.initiative.get(a.id).status, 'pending', 'blocked older candidate stays pending (not reserved)');
  eq(social.initiative.get(b.id).status, 'reserved', 'exactly one candidate is reserved');
  eq(hosts.length >= 2, true, 'candidate iteration inspected both due proposals');
  social.settleSourcedFollowup({ id: reserved.id, handle: reserved.handle, outcome: 'failed' });
});


test('QQRT-12 出站策略拒绝是终态：rejected 持久化且不再预留重试', async () => {
  const social = makeRuntime(dir());
  const { proposal } = seedProposal(social);
  const r = await reserve(social);
  eq(r.reserved, true);
  const settled = social.settleSourcedFollowup({ id: r.id, handle: r.handle, outcome: 'rejected', reason: 'outbound-policy' });
  eq(settled.ok, true);
  eq(settled.status, 'rejected');
  eq(settled.persisted, true);
  eq(social.initiative.get(proposal.id).status, 'rejected');
  eq((await reserve(social)).reserved, false, 'rejected content must never be retried');
});

await runAll();
