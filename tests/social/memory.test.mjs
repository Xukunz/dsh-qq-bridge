// Social memory / relationship store — behavioural tests (task functional-memory-20).
//
// Scope: NEW module `src/social/memory.js` only (private until integration accepts it).
// Style: existing zero-dependency harness (tests/harness.mjs); deterministic injected clock.
// Coverage required by the task brief:
//   two users same nickname across two groups/private · explicit self preference ·
//   joint event attribution · joke/inference not fact · correction conflict ·
//   own forget/other-user denial · replay tombstone · derived invalidation · rename ·
//   restart/day advance · bounded store · corrupt/read-only persistence truthful status
//   and no destructive overwrite · sensitive rejection · strict proposal identity rules.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, includes, notIncludes, runAll } from '../harness.mjs';
import { createSocialMemory } from '../../src/social/memory.js';

const DAY = 86400000;
const log = { info() {}, warn() {}, debug() {}, error() {} };

function makeClock(iso = '2026-10-29T12:00:00Z') {
  return { t: Date.parse(iso) };
}

function makeStore(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-mem-'));
  const file = path.join(dir, 'social-memory.json');
  const clock = opts.clock ?? makeClock();
  const store = createSocialMemory({ file, now: () => clock.t, log, ...(opts.limits ? { limits: opts.limits } : {}) });
  return { store, file, clock, dir };
}

function src(over = {}) {
  return {
    key: 'group:1001', userId: 'u-1', messageId: 'm-1', text: '', time: Date.parse('2026-10-29T12:00:00Z'),
    ...over,
  };
}

// ---------------------------------------------------------------------------
// MEM-01: two users with the SAME nickname across two groups and a private key.
// Scoping must use exact conversation key + member ID; no cross-group/private leakage.
// ---------------------------------------------------------------------------
test('MEM-01 same nickname two groups + private: facts scoped by key and userId, no leakage', () => {
  const { store } = makeStore();
  // u-1 and u-2 BOTH nicknamed 小明, in different groups.
  store.capture({ source: src({ key: 'group:1001', userId: 'u-1', messageId: 'm-a', nickname: '小明', text: '记住，我喜欢蓝色' }) });
  store.capture({ source: src({ key: 'group:2002', userId: 'u-2', messageId: 'm-b', nickname: '小明', text: '记住，我喜欢红色' }) });
  store.capture({ source: src({ key: 'private:u-1', userId: 'u-1', messageId: 'm-c', nickname: '小明', text: '记住，我讨厌香菜' }) });

  const g1 = store.recall({ key: 'group:1001', userId: 'u-1' });
  eq(g1.facts.length, 1);
  includes(g1.facts[0].text, '蓝色');
  const g2 = store.recall({ key: 'group:2002', userId: 'u-2' });
  eq(g2.facts.length, 1);
  includes(g2.facts[0].text, '红色');
  const pv = store.recall({ key: 'private:u-1', userId: 'u-1' });
  eq(pv.facts.length, 1);
  includes(pv.facts[0].text, '香菜');

  // Cross-scope leakage checks (exact key + member id).
  eq(store.recall({ key: 'group:1001', userId: 'u-2' }).facts.length, 0, 'u-2 has no facts in group:1001');
  ok(!JSON.stringify(g1).includes('红色'), 'group:1001 recall must not leak u-2 preference');
  ok(!JSON.stringify(g1).includes('香菜'), 'group:1001 recall must not leak private fact');
  ok(!JSON.stringify(g2).includes('蓝色'), 'group:2002 recall must not leak u-1 preference');

  // Same nickname, different identities: both members keep their own ID-scoped record.
  eq(store.relationship({ key: 'group:1001', userId: 'u-1' }).aliases.includes('小明'), true);
  eq(store.relationship({ key: 'group:2002', userId: 'u-2' }).aliases.includes('小明'), true);
  eq(store.relationship({ key: 'group:1001', userId: 'u-2' }).familiarity.band, 'stranger', 'unknown member in this key is a stranger');
});

// ---------------------------------------------------------------------------
// MEM-02: explicit self preference via deterministic extraction; plain chat is not
// a permanent fact; bounded provenance returned.
// ---------------------------------------------------------------------------
test('MEM-02 explicit self preference captured; plain chat not stored as fact', () => {
  const { store, clock } = makeStore();
  const r1 = store.capture({ source: src({ messageId: 'm-10', text: '记住，我喜欢吃辣', time: clock.t }) });
  ok(r1.accepted.length === 1, 'explicit remember accepted');
  eq(r1.accepted[0].category, 'preference');
  eq(r1.accepted[0].truthKind, 'self-report');

  // Same claim again merges provenance (no duplicate fact).
  store.capture({ source: src({ messageId: 'm-11', text: '我说过了，我喜欢吃辣', time: clock.t + 1000 }) });
  const rec = store.recall({ key: 'group:1001', userId: 'u-1', query: '吃辣' });
  eq(rec.facts.length, 1, 'identical claim merges');
  ok(rec.facts[0].provenance.length >= 2, 'merged provenance');
  ok(rec.facts[0].provenance.length <= 3, 'provenance bounded');

  // Ordinary chat must not become a permanent fact.
  const r2 = store.capture({ source: src({ messageId: 'm-12', text: '今天天气不错啊', time: clock.t + 2000 }) });
  eq(r2.accepted.length, 0);
  eq(store.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 1, 'chat did not add facts');
  eq(r2.sourceId ? true : false, true, 'source is still recorded for provenance accounting');
});

// ---------------------------------------------------------------------------
// MEM-03: joint event attribution needs verified participants; extraction never
// invents participants or events.
// ---------------------------------------------------------------------------
test('MEM-03 joint event attribution with verified participants; no fabricated participants', () => {
  const { store } = makeStore();
  const evSource = { key: 'group:1001', userId: 'u-1', messageId: 'ev-m-0', text: '周本打完了', time: Date.parse('2026-10-28T20:00:00Z') };
  const bad = store.recordEvent({ key: 'group:1001', source: evSource, event: { title: '周本开荒', time: Date.parse('2026-10-28T20:00:00Z') } });
  eq(bad.status, 'rejected');
  eq(bad.code, 'EVENT_PARTICIPANTS_REQUIRED');

  const okEv = store.recordEvent({
    key: 'group:1001',
    source: evSource,
    event: {
      title: '周本开荒', time: Date.parse('2026-10-28T20:00:00Z'), participants: ['u-1', 'u-2'], summary: '一起打过了周本',
      attestations: [{ key: 'group:1001', userId: 'u-2', messageId: 'ev-m-0b', time: Date.parse('2026-10-28T20:01:00Z') }],
    },
  });
  eq(okEv.status, 'recorded');
  eq(okEv.event.truthKind, 'confirmed');

  const ev1 = store.events({ key: 'group:1001', userId: 'u-1' });
  eq(ev1.length, 1);
  eq(ev1[0].participants.includes('u-2'), true);
  eq(store.events({ key: 'group:1001', userId: 'u-3' }).length, 0, 'non-participant does not get attribution');
  eq(store.events({ key: 'group:2002' }).length, 0, 'events never leak across conversation keys');

  // Shared interaction evidence attributed to BOTH verified participants.
  eq(store.relationship({ key: 'group:1001', userId: 'u-1' }).familiarity.evidence.sharedEvents, 1);
  eq(store.relationship({ key: 'group:1001', userId: 'u-2' }).familiarity.evidence.sharedEvents, 1);

  // Chat mentioning another person must NOT create an event or a member record.
  store.capture({ source: src({ messageId: 'm-20', text: '下周我和小明约好一起打团' }) });
  eq(store.events({ key: 'group:1001' }).length, 1, 'no fabricated event from chat');
  const unknown = store.relationship({ key: 'group:1001', userId: '小明' });
  eq(unknown.known, false, 'nickname is never a member identity');
  const rec = store.recall({ key: 'group:1001', userId: 'u-1' });
  ok(rec.facts.every((f) => f.memberId === 'u-1'), 'chat claim stays attributed to the speaker only');
});

// ---------------------------------------------------------------------------
// MEM-04: joke / inference are never factual claims and cannot be promoted to
// confirmed truth; hearsay about others is uncertain at best.
// ---------------------------------------------------------------------------
test('MEM-04 joke and inference are not facts and cannot be confirmed', () => {
  const { store } = makeStore();
  // Joke-framed self claim.
  const jokeCapture = store.capture({ source: src({ messageId: 'm-30', text: '（开玩笑）我喜欢被骂' }) });
  let rec = store.recall({ key: 'group:1001', userId: 'u-1' });
  eq(rec.facts.length, 0, 'joke is not a factual claim');
  eq(rec.suppressed.joke, 1);

  // Untrusted structured proposal cannot assert another person's self-report,
  // and inference about someone else stays out of factual recall.
  const prop = store.ingestProposals({
    source: src({ messageId: 'm-31', userId: 'u-1' }),
    proposals: [{ text: 'u-2 应该喜欢蓝色', category: 'preference', truthKind: 'inference', aboutUserId: 'u-2', thirdParty: true, aspect: 'likes-color' }],
  });
  eq(prop.accepted.length, 1);
  rec = store.recall({ key: 'group:1001', userId: 'u-2', includeUncertain: true });
  eq(rec.facts.length, 0, 'inference is not a factual claim about u-2');
  ok(rec.uncertain.length === 1, 'inference retained as uncertain');

  // Promoting a joke to confirmed truth is refused on the real joke fact id.
  const jokeId = jokeCapture.accepted[0].factId;
  const confirmJoke = store.confirm({ key: 'group:1001', userId: 'u-1', factId: jokeId });
  eq(confirmJoke.status, 'denied');
  eq(confirmJoke.code, 'NOT_CONFIRMABLE');
  eq(store.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 0, 'joke still not factual after confirm attempt');

  // Confirming someone ELSE's claim (hearsay owner) is denied.
  const hearsay = rec.uncertain[0];
  const denied = store.confirm({ key: 'group:1001', userId: 'u-1', factId: hearsay.id });
  eq(denied.status, 'denied');
  eq(denied.code, 'OWNER_ONLY');
});

// ---------------------------------------------------------------------------
// MEM-05: correction conflict — ambiguous contradictions retain uncertainty
// (no silent overwrite); an explicit correction supersedes the old claim.
// ---------------------------------------------------------------------------
test('MEM-05 conflicting assertions keep uncertainty; explicit correction supersedes', () => {
  const { store, clock } = makeStore();
  store.capture({ source: src({ messageId: 'm-40', text: '记住，我最喜欢蓝色', time: clock.t }) });
  store.capture({ source: src({ messageId: 'm-41', text: '我最喜欢红色', time: clock.t + 1000 }) });

  let rec = store.recall({ key: 'group:1001', userId: 'u-1', includeUncertain: true });
  eq(rec.facts.length, 0, 'conflicting claims are not asserted as facts');
  eq(rec.uncertain.length, 2, 'both ambiguous assertions retained');
  ok(rec.suppressed.conflicting >= 2, 'conflicts suppressed from factual claims');

  // Explicit correction resolves the ambiguity: 蓝色 is superseded by 红色.
  const corr = store.capture({ source: src({ messageId: 'm-42', text: '更正：我喜欢的是红色', time: clock.t + 2000 }) });
  ok(corr.accepted.length + corr.corrected >= 1, 'correction applied');
  rec = store.recall({ key: 'group:1001', userId: 'u-1', includeUncertain: true });
  eq(rec.facts.length, 1, 'corrected claim is a fact');
  includes(rec.facts[0].text, '红色');
  eq(rec.uncertain.length, 0, 'ambiguity resolved');
  ok(rec.suppressed.superseded >= 1, 'old claim superseded, not deleted silently');
});

// ---------------------------------------------------------------------------
// MEM-06: owner may forget own facts; another user may neither forget nor
// correct them; text commands cannot assume another identity.
// ---------------------------------------------------------------------------
test('MEM-06 own forget works; other-user forget/correct denied', () => {
  const { store } = makeStore();
  store.capture({ source: src({ key: 'group:1001', userId: 'u-1', messageId: 'm-50', text: '记住，我喜欢蓝色' }) });
  store.capture({ source: src({ key: 'group:1001', userId: 'u-2', messageId: 'm-51', text: '记住，我讨厌香菜' }) });

  const mine = store.recall({ key: 'group:1001', userId: 'u-1' }).facts[0];
  const theirs = store.recall({ key: 'group:1001', userId: 'u-2' }).facts[0];

  // Another user cannot erase the member's private fact (API or text command).
  const denied = store.forget({ key: 'group:1001', userId: 'u-2', factIds: [mine.id] });
  eq(denied.forgotten.length, 0);
  eq(denied.denied[0].code, 'OWNER_ONLY');
  const deniedCorrect = store.correct({ key: 'group:1001', userId: 'u-2', factId: mine.id, text: '我喜欢红色' });
  eq(deniedCorrect.status, 'denied');
  eq(deniedCorrect.code, 'OWNER_ONLY');

  // u-1 text command asking to forget someone else's memory must not work.
  const cmd = store.capture({ source: src({ key: 'group:1001', userId: 'u-1', messageId: 'm-52', text: '忘掉小明讨厌香菜' }) });
  ok((cmd.rejected ?? []).some((r) => r.code === 'FORGET_NO_TARGET') || cmd.accepted.length === 0,
    'no cross-identity forget via chat');
  eq(store.recall({ key: 'group:1001', userId: 'u-2' }).facts.length, 1, 'u-2 fact untouched');

  // Owner forgetting own fact works and returns the session-retirement signal.
  const forgot = store.forget({ key: 'group:1001', userId: 'u-1', factIds: [mine.id] });
  eq(forgot.forgotten.length, 1);
  eq(forgot.sessionInvalidation.required, true);
  eq(forgot.sessionInvalidation.remoteHistoryDeleted, false, 'must not claim remote hard deletion');
  includes(forgot.scopeNote, 'NOT deleted');
  eq(store.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 0);
  eq(store.recall({ key: 'group:1001', userId: 'u-2' }).facts.length, 1);
  ok(theirs.id !== mine.id);
});

// ---------------------------------------------------------------------------
// MEM-07: replay tombstone — old sources and identical claims cannot silently
// relearn a forgotten fact; only an explicit fresh re-statement may.
// ---------------------------------------------------------------------------
test('MEM-07 forget tombstones prevent replay relearning across reopen', () => {
  const { file, clock } = makeStore();
  const s1 = createSocialMemory({ file, now: () => clock.t, log });
  s1.capture({ source: src({ messageId: 'm-60', text: '记住，我喜欢蓝色', time: clock.t }) });
  const fact = s1.recall({ key: 'group:1001', userId: 'u-1' }).facts[0];
  const forgot = s1.forget({ key: 'group:1001', userId: 'u-1', factIds: [fact.id] });
  eq(forgot.tombstones.length, 1);

  // 1) Replay of the exact old source is rejected.
  const replay = s1.capture({ source: src({ messageId: 'm-60', text: '记住，我喜欢蓝色', time: clock.t + 5000 }) });
  ok((replay.rejected ?? []).some((r) => r.code === 'TOMBSTONED'), 'replayed source tombstoned');
  eq(s1.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 0);

  // 2) A later NON-explicit restatement of the same claim stays suppressed.
  const casual = s1.capture({ source: src({ messageId: 'm-61', text: '我喜欢蓝色', time: clock.t + 6000 }) });
  ok((casual.rejected ?? []).some((r) => r.code === 'REPLAY_SUPPRESSED'), 'non-explicit relearn suppressed');
  eq(s1.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 0);

  // 3) Tombstone and session invalidation survive restart.
  clock.t += DAY;
  const s2 = createSocialMemory({ file, now: () => clock.t, log });
  ok(s2.isTombstoned({ key: 'group:1001', userId: 'u-1', messageId: 'm-60' }), 'tombstone persisted');
  const inv = s2.sessionInvalidations({});
  eq(inv.length, 1);
  eq(inv[0].required, true);
  eq(inv[0].remoteHistoryDeleted, false);
  const replay2 = s2.capture({ source: src({ messageId: 'm-60', text: '记住，我喜欢蓝色', time: clock.t }) });
  ok((replay2.rejected ?? []).some((r) => r.code === 'TOMBSTONED'), 'replay still blocked after reopen');

  // 4) Only an explicit fresh first-person re-statement may relearn (new fact id).
  const restated = s2.capture({ source: src({ messageId: 'm-62', text: '重新记一下吧，我其实喜欢蓝色', time: clock.t + 1000 }) });
  ok(restated.accepted.length === 1, 'explicit restatement may relearn');
  eq(s2.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 1);
});

// ---------------------------------------------------------------------------
// MEM-08: derived recall/summaries are invalidated when their source facts are
// corrected or forgotten.
// ---------------------------------------------------------------------------
test('MEM-08 correction/forget invalidates derived summaries', () => {
  const { store } = makeStore();
  store.capture({ source: src({ messageId: 'm-70', text: '记住，我喜欢蓝色' }) });
  const fact = store.recall({ key: 'group:1001', userId: 'u-1' }).facts[0];
  const derived = store.derive({ key: 'group:1001', userId: 'u-1', text: '用户偏好：蓝色', fromFactIds: [fact.id] });
  eq(derived.status, 'derived');
  eq(store.recall({ key: 'group:1001', userId: 'u-1' }).summaries.length, 1);

  // Correct the source fact → derived summary must stop being used.
  const corr = store.correct({ key: 'group:1001', userId: 'u-1', factId: fact.id, text: '我喜欢红色' });
  eq(corr.status, 'corrected');
  ok(corr.invalidatedDerived.length >= 1, 'derived invalidation reported');
  const rec = store.recall({ key: 'group:1001', userId: 'u-1' });
  eq(rec.summaries.length, 0, 'invalidated summary suppressed');
  eq(rec.facts.length, 1);
  includes(rec.facts[0].text, '红色');

  // Same for forget.
  store.capture({ source: src({ messageId: 'm-71', text: '记住，我讨厌香菜' }) });
  const f2 = store.recall({ key: 'group:1001', userId: 'u-1' }).facts.find((f) => f.text.includes('香菜'));
  store.derive({ key: 'group:1001', userId: 'u-1', text: '用户讨厌香菜', fromFactIds: [f2.id] });
  eq(store.recall({ key: 'group:1001', userId: 'u-1' }).summaries.length, 1);
  store.forget({ key: 'group:1001', userId: 'u-1', factIds: [f2.id] });
  eq(store.recall({ key: 'group:1001', userId: 'u-1' }).summaries.length, 0, 'forget invalidates derived too');
});

// ---------------------------------------------------------------------------
// MEM-09: nickname rename keeps the same member ID; unknown members stay strangers.
// ---------------------------------------------------------------------------
test('MEM-09 rename preserves identity; unknown members are not intimate', () => {
  const { store, clock } = makeStore();
  store.capture({ source: src({ messageId: 'm-80', nickname: '小明', text: '记住，我喜欢蓝色', time: clock.t }) });
  clock.t += DAY;
  store.capture({ source: src({ messageId: 'm-81', nickname: '阿明', text: '记住，我在玩战舰世界', time: clock.t }) });

  const rel = store.relationship({ key: 'group:1001', userId: 'u-1' });
  ok(rel.aliases.includes('小明') && rel.aliases.includes('阿明'), 'both nicknames recorded as aliases');
  eq(store.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 2, 'facts follow the ID, not the nickname');
  eq(store.stats().relationships, 1, 'rename does not create a second member');

  const stranger = store.relationship({ key: 'group:1001', userId: 'u-9' });
  eq(stranger.known, false);
  eq(stranger.familiarity.band, 'stranger');
  eq(stranger.warmth.effective >= 40 && stranger.warmth.effective <= 60, true, 'neutral warmth, not intimate');
});

// ---------------------------------------------------------------------------
// MEM-10: restart + day advance — stable facts and unfinished/shared events
// survive reopen; a single conflict decays and recovers; no permanent punishment
// and no authority change.
// ---------------------------------------------------------------------------
test('MEM-10 restart/day advance: persistence, decay and recovery, no permanent punishment', () => {
  const { file, clock } = makeStore();
  const s1 = createSocialMemory({ file, now: () => clock.t, log });
  s1.capture({ source: src({ key: 'group:1001', userId: 'u-1', messageId: 'm-90', text: '记住，我喜欢蓝色' }) });
  s1.capture({ source: src({ key: 'group:1001', userId: 'u-1', messageId: 'm-91', text: '下周约好一起开荒新本' }) });
  s1.recordEvent({ key: 'group:1001', source: { key: 'group:1001', userId: 'u-1', messageId: 'ev-m-1', text: '周本', time: clock.t - DAY }, event: { title: '周本开荒', time: clock.t - DAY, participants: ['u-1', 'u-2'] } });
  s1.recordInteraction({ key: 'group:1001', userId: 'u-1', kind: 'conflict', source: { key: 'group:1001', userId: 'u-1', messageId: 'ix-m-1', text: '争执', time: clock.t } });
  const warmDropped = s1.relationship({ key: 'group:1001', userId: 'u-1' }).warmth.effective;
  ok(warmDropped < 50, 'single conflict lowers warmth once');

  clock.t += DAY;
  const s2 = createSocialMemory({ file, now: () => clock.t, log });
  const rec = s2.recall({ key: 'group:1001', userId: 'u-1' });
  ok(rec.facts.some((f) => f.text.includes('蓝色')), 'stable fact survives reopen');
  ok(rec.facts.some((f) => f.category === 'pending'), 'unfinished item survives reopen');
  eq(s2.events({ key: 'group:1001' }).length, 1, 'shared event survives reopen');
  const warmDay1 = s2.relationship({ key: 'group:1001', userId: 'u-1' }).warmth.effective;
  ok(warmDay1 < 50, 'penalty still active after one day');

  // Recovery: the single conflict decays; no permanent punishment.
  clock.t += 30 * DAY;
  const rel30 = s2.relationship({ key: 'group:1001', userId: 'u-1' });
  ok(Math.abs(rel30.warmth.effective - rel30.warmth.baseline) < 1, 'warmth recovers after decay');
  ok(!('blocked' in rel30) && !('punished' in rel30), 'no permanent punishment state');
  eq(rel30.permissionImpact, 'none', 'relationship never grants authority');
  eq(rel30.familiarity.evidence.sharedEvents, 1, 'shared-event evidence retained');
});

// ---------------------------------------------------------------------------
// MEM-11: bounded store — configured limits hold under growth; newest retained.
// ---------------------------------------------------------------------------
test('MEM-11 bounded store: limits hold, newest records retained, tombstones bounded', () => {
  const { store, file, clock } = makeStore({ limits: { maxFacts: 5, maxTombstones: 2 } });
  for (let i = 0; i < 8; i += 1) {
    store.capture({ source: src({ messageId: `m-b${i}`, text: `下周计划第${i}项`, time: clock.t + i * 1000 }) });
  }
  const st = store.stats();
  ok(st.facts.total <= 5, `facts bounded (got ${st.facts.total})`);
  ok(store.recall({ key: 'group:1001', userId: 'u-1' }).facts.some((f) => f.text.includes('第7')), 'newest retained');
  ok(fs.statSync(file).size < 200000, 'file size bounded');

  // Tombstone bound.
  const s2 = makeStore({ limits: { maxTombstones: 2 } });
  for (let i = 0; i < 4; i += 1) {
    s2.store.capture({ source: src({ messageId: `m-t${i}`, text: `记住，我的编号是${i}号`, time: clock.t + i * 1000 }) });
    const f = s2.store.recall({ key: 'group:1001', userId: 'u-1' }).facts[0];
    s2.store.forget({ key: 'group:1001', userId: 'u-1', factIds: [f.id] });
  }
  ok(s2.store.stats().tombstones <= 2, 'tombstones bounded');
});

// ---------------------------------------------------------------------------
// MEM-12: corrupt persistence — truthful status, no destructive overwrite.
// ---------------------------------------------------------------------------
test('MEM-12 corrupt file: truthful degraded status and no destructive overwrite', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-mem-corrupt-'));
  const file = path.join(dir, 'social-memory.json');
  const corruptBytes = '{"broken';
  fs.writeFileSync(file, corruptBytes);
  const clock = makeClock();
  const store = createSocialMemory({ file, now: () => clock.t, log });

  const st = store.stats();
  eq(st.persistence.loaded, false);
  eq(st.persistence.corrupt, true);
  eq(st.persistence.writable, false, 'corrupt file is preserved, never overwritten');

  // In-memory operation still works and reports persisted:false honestly.
  const r = store.capture({ source: src({ messageId: 'm-c1', text: '记住，我喜欢蓝色' }) });
  eq(r.persisted, false);
  eq(store.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 1, 'memory still usable in degraded mode');
  eq(store.stats().persistence.writable, false);
  ok(String(store.stats().persistence.lastError ?? '').length > 0, 'degraded status carries a reason');

  // The corrupt file must be byte-identical: no destructive overwrite.
  eq(fs.readFileSync(file, 'utf8'), corruptBytes);
});

// ---------------------------------------------------------------------------
// MEM-13: read-only persistence — truthful failure status, existing data intact.
// ---------------------------------------------------------------------------
test('MEM-13 read-only target: truthful writable:false, no destructive overwrite', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-mem-ro-'));
  const file = path.join(dir, 'social-memory.json');
  const clock = makeClock();
  const s1 = createSocialMemory({ file, now: () => clock.t, log });
  s1.capture({ source: src({ messageId: 'm-d1', text: '记住，我喜欢蓝色' }) });
  const before = fs.readFileSync(file);

  fs.chmodSync(dir, 0o500); // read-only directory: any commit must fail
  try {
    const s2 = createSocialMemory({ file, now: () => clock.t, log });
    const r = s2.capture({ source: src({ messageId: 'm-d2', text: '记住，我讨厌香菜' }) });
    eq(r.persisted, false, 'mutation reports unconfirmed persistence');
    eq(s2.stats().persistence.writable, false);
    ok(String(s2.stats().persistence.lastError ?? '').length > 0, 'reason recorded');
    eq(s2.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 2, 'in-memory state still consistent');
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  // Previously persisted data untouched (no destructive overwrite on failure).
  eq(Buffer.compare(fs.readFileSync(file), before), 0);
  eq(s1.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 1);
});

// ---------------------------------------------------------------------------
// MEM-14: sensitive material (passwords/tokens/…) is never retained.
// ---------------------------------------------------------------------------
test('MEM-14 passwords/tokens are never stored', () => {
  const { store, file } = makeStore();
  const r1 = store.capture({ source: src({ messageId: 'm-e1', text: '记住，我的密码是abc123PASS' }) });
  ok(r1.accepted.length === 0);
  ok(r1.rejected.some((x) => x.code === 'SENSITIVE_CONTENT'));
  const r2 = store.ingestProposals({
    source: src({ messageId: 'm-e2' }),
    proposals: [{ text: 'API token is deadbeef01', category: 'preference', truthKind: 'self-report' }],
  });
  eq(r2.accepted.length, 0);
  ok(r2.rejected.some((x) => x.code === 'SENSITIVE_CONTENT'));

  const dump = JSON.stringify(store.stats()) + fs.readFileSync(file, 'utf8');
  notIncludes(dump, 'abc123PASS');
  notIncludes(dump, 'deadbeef01');
  eq(store.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 0);
});

// ---------------------------------------------------------------------------
// MEM-15: strict proposal ingestion — no invented provenance, no identity
// assumption, untrusted proposals cannot claim confirmed truth.
// ---------------------------------------------------------------------------
test('MEM-15 proposal identity/ownership rules are strict', () => {
  const { store } = makeStore();
  // Claiming another member's self-report identity → rejected.
  const r1 = store.ingestProposals({
    source: src({ messageId: 'm-f1', userId: 'u-1' }),
    proposals: [{ text: '我喜欢蓝色', category: 'preference', truthKind: 'self-report', aboutUserId: 'u-2' }],
  });
  eq(r1.accepted.length, 0);
  ok(r1.rejected.some((x) => x.code === 'PROPOSAL_IDENTITY_MISMATCH'));

  // Untrusted proposals cannot assert confirmed truth.
  const r2 = store.ingestProposals({
    source: src({ messageId: 'm-f2', userId: 'u-1' }),
    proposals: [{ text: '我喜欢红色', category: 'preference', truthKind: 'confirmed' }],
  });
  eq(r2.accepted.length, 0);
  ok(r2.rejected.some((x) => x.code === 'PROPOSAL_TRUTH_NOT_ALLOWED'));

  // Invented/mismatched source ownership (different messageId) → rejected.
  const r3 = store.ingestProposals({
    source: src({ messageId: 'm-f3', userId: 'u-1' }),
    proposals: [{ text: '我喜欢绿色', category: 'preference', truthKind: 'self-report', sourceMessageId: 'm-fake' }],
  });
  eq(r3.accepted.length, 0);
  ok(r3.rejected.some((x) => x.code === 'SOURCE_MISMATCH'));

  // Unknown fields (e.g. injected secrets or authority flags) → schema rejection.
  const r4 = store.ingestProposals({
    source: src({ messageId: 'm-f4', userId: 'u-1' }),
    proposals: [{ text: '我喜欢黑色', category: 'preference', truthKind: 'self-report', adminOverride: true }],
  });
  eq(r4.accepted.length, 0);
  ok(r4.rejected.some((x) => x.code === 'PROPOSAL_SCHEMA'));

  // A well-formed self proposal works and stays scoped to the speaker.
  const r5 = store.ingestProposals({
    source: src({ messageId: 'm-f5', userId: 'u-1' }),
    proposals: [{ text: '我喜欢黑色', category: 'preference', truthKind: 'self-report', aspect: 'likes-color' }],
  });
  eq(r5.accepted.length, 1);
  eq(r5.accepted[0].memberId, 'u-1');
  eq(store.recall({ key: 'group:1001', userId: 'u-2' }).facts.length, 0);
});

// ---------------------------------------------------------------------------
// MEM-16: retrieval relevance, bounded provenance, suppression of superseded /
// forgotten / expired / joke / conflicting claims as factual claims.
// ---------------------------------------------------------------------------
test('MEM-16 retrieval uses relevance and suppresses non-current claims', () => {
  const { store, clock } = makeStore();
  store.ingestProposals({
    source: src({ messageId: 'm-g1', time: clock.t }),
    proposals: [{ text: '我最喜欢的颜色是蓝色', category: 'preference', truthKind: 'self-report', aspect: 'likes-color' }],
  });
  store.ingestProposals({
    source: src({ messageId: 'm-g2', time: clock.t + 1000 }),
    proposals: [{ text: '我在玩战舰世界', category: 'preference', truthKind: 'self-report', aspect: 'plays' }],
  });

  const hit = store.recall({ key: 'group:1001', userId: 'u-1', query: '颜色 蓝色' });
  ok(hit.facts.length >= 2);
  includes(hit.facts[0].text, '颜色', 'relevance ranks the matching claim first');

  // Suppression battery: superseded, forgotten, expired, joke, conflicting.
  store.capture({ source: src({ messageId: 'm-g3', text: '记住，我喜欢绿色', time: clock.t + 2000 }) }); // conflicts with 蓝色? aspect likes vs likes-color differ
  store.capture({ source: src({ messageId: 'm-g4', text: '（开玩笑）我喜欢被骂', time: clock.t + 3000 }) });
  store.ingestProposals({
    source: src({ messageId: 'm-g5', time: clock.t + 4000 }),
    proposals: [{ text: '明天记得买牛奶', category: 'pending', truthKind: 'self-report', aspect: 'plan', expiresAt: clock.t - 1000 }],
  });
  const forgettable = store.recall({ key: 'group:1001', userId: 'u-1' }).facts.find((f) => f.text.includes('战舰世界'));
  store.forget({ key: 'group:1001', userId: 'u-1', factIds: [forgettable.id] });
  const colorFact = store.recall({ key: 'group:1001', userId: 'u-1' }).facts.find((f) => f.text.includes('颜色'));
  store.correct({ key: 'group:1001', userId: 'u-1', factId: colorFact.id, text: '我最喜欢的颜色是紫色' });

  const rec = store.recall({ key: 'group:1001', userId: 'u-1', includeUncertain: true });
  ok(rec.facts.every((f) => ['self-report', 'confirmed'].includes(f.truthKind)), 'factual claims only');
  ok(!JSON.stringify(rec.facts).includes('战舰世界'), 'forgotten claim suppressed');
  ok(!JSON.stringify(rec.facts).includes('被骂'), 'joke suppressed');
  ok(!JSON.stringify(rec.facts).includes('买牛奶'), 'expired claim suppressed');
  ok(!JSON.stringify(rec.facts).includes('蓝色'), 'superseded claim suppressed');
  ok(rec.suppressed.forgotten >= 1 && rec.suppressed.expired >= 1 && rec.suppressed.joke >= 1
    && rec.suppressed.superseded >= 1, 'suppression accounting reported');
  ok(rec.facts.every((f) => f.provenance.length <= 3), 'provenance bounded');
});

// ---------------------------------------------------------------------------
// MEM-17: relationship difference derives from attributable shared interactions
// and explicit boundaries, NOT message count; allow/refusal preferences persist
// independently of warmth.
// ---------------------------------------------------------------------------
test('MEM-17 relationship: evidence-based familiarity, boundaries independent of warmth', () => {
  const { store, clock } = makeStore();
  // 50 same-day exchanges must NOT become "familiar" (message count != affinity).
  for (let i = 0; i < 50; i += 1) {
    store.recordInteraction({ key: 'group:1001', userId: 'u-1', kind: 'exchange', source: { key: 'group:1001', userId: 'u-1', messageId: `ix-${i}`, text: 'hi', time: clock.t + i * 1000 } });
  }
  let rel = store.relationship({ key: 'group:1001', userId: 'u-1' });
  ok(rel.familiarity.band !== 'familiar', 'message count alone never yields familiarity');
  eq(rel.familiarity.evidence.activeDays, 1);

  // Attributable shared events across distinct days DO build familiarity.
  store.recordEvent({ key: 'group:1001', source: { key: 'group:1001', userId: 'u-1', messageId: 'ev-a', text: 'a', time: clock.t }, event: { title: '活动1', time: clock.t, participants: ['u-1', 'u-2'] } });
  clock.t += DAY;
  store.recordEvent({ key: 'group:1001', source: { key: 'group:1001', userId: 'u-1', messageId: 'ev-b', text: 'b', time: clock.t }, event: { title: '活动2', time: clock.t, participants: ['u-1', 'u-2'] } });
  store.recordInteraction({ key: 'group:1001', userId: 'u-1', kind: 'exchange', source: { key: 'group:1001', userId: 'u-1', messageId: 'ix-d1', text: 'hi', time: clock.t } });
  clock.t += DAY;
  store.recordInteraction({ key: 'group:1001', userId: 'u-1', kind: 'exchange', source: { key: 'group:1001', userId: 'u-1', messageId: 'ix-d2', text: 'hi', time: clock.t } });
  rel = store.relationship({ key: 'group:1001', userId: 'u-1' });
  eq(rel.familiarity.band, 'familiar', 'shared events + distinct active days build familiarity');
  eq(rel.familiarity.evidence.sharedEvents, 2);

  // Explicit boundary is persisted independently of warmth.
  store.capture({ source: src({ messageId: 'm-h1', text: '以后别开我玩笑了', time: clock.t }) });
  store.recordInteraction({ key: 'group:1001', userId: 'u-1', kind: 'conflict', source: { key: 'group:1001', userId: 'u-1', messageId: 'ix-c1', text: '争执', time: clock.t } });
  rel = store.relationship({ key: 'group:1001', userId: 'u-1' });
  ok(rel.boundaries.refuse.includes('no-joke'), 'boundary recorded');
  const coldWarmth = rel.warmth.effective;
  ok(coldWarmth < 50, 'conflict cools warmth');

  clock.t += 30 * DAY;
  rel = store.relationship({ key: 'group:1001', userId: 'u-1' });
  ok(rel.warmth.effective > coldWarmth, 'warmth recovers after a single conflict');
  ok(rel.boundaries.refuse.includes('no-joke'), 'boundary survives warmth recovery unchanged');
  eq(rel.permissionImpact, 'none');
  eq(store.recall({ key: 'group:1001', userId: 'u-1' }).facts.filter((f) => f.category === 'boundary').length, 1);

  // Explicit boundary release with a stated basis releases only the matching refusal.
  store.capture({ source: src({ messageId: 'm-h2', text: '以后别主动回我', time: clock.t }) });
  rel = store.relationship({ key: 'group:1001', userId: 'u-1' });
  ok(rel.boundaries.refuse.includes('no-proactive-reply'), 'refusal recorded');
  store.capture({ source: src({ messageId: 'm-h3', text: '现在可以主动回我了', time: clock.t + 1000 }) });
  rel = store.relationship({ key: 'group:1001', userId: 'u-1' });
  ok(!rel.boundaries.refuse.includes('no-proactive-reply'), 'explicit release removes the refusal');
  ok(rel.boundaries.refuse.includes('no-joke'), 'unrelated boundary untouched by the release');
});

// ===========================================================================
// Revision-02 regressions (Main review R1, findings 1-6). These are written to
// FAIL against the reviewed code first (out/revision02-red-01), then fixed.
// ===========================================================================

// ---------------------------------------------------------------------------
// MEM-18 (R1-1): exact key+owner on every ID path; strict identifiers;
// missing-scope reads fail closed; private:key owner enforced.
// ---------------------------------------------------------------------------
test('MEM-18 exact key+owner mutation, strict IDs, fail-closed reads, private owner', () => {
  const { store } = makeStore();
  store.capture({ source: src({ key: 'group:A', userId: 'u-1', messageId: 'm-1', text: '记住，我喜欢蓝色' }) });
  store.capture({ source: src({ key: 'group:B', userId: 'u-1', messageId: 'm-2', text: '记住，我喜欢红色' }) });
  store.capture({ source: src({ key: 'private:u-1', userId: 'u-1', messageId: 'm-3', text: '记住，我讨厌香菜' }) });
  const factA = store.recall({ key: 'group:A', userId: 'u-1' }).facts[0];
  const factB = store.recall({ key: 'group:B', userId: 'u-1' }).facts[0];

  // Same user, cross-key ID mutation must be denied (key mismatch, not owner mismatch).
  const c1 = store.correct({ key: 'group:A', userId: 'u-1', factId: factB.id, text: '我喜欢绿色' });
  eq(c1.status, 'denied');
  eq(c1.code, 'SCOPE_MISMATCH');
  const f1 = store.forget({ key: 'group:A', userId: 'u-1', factIds: [factB.id] });
  eq(f1.forgotten.length, 0);
  eq(f1.denied[0].code, 'SCOPE_MISMATCH');
  const cf1 = store.confirm({ key: 'group:A', userId: 'u-1', factId: factB.id });
  eq(cf1.status, 'denied');
  eq(cf1.code, 'SCOPE_MISMATCH');
  eq(store.recall({ key: 'group:B', userId: 'u-1' }).facts.length, 1, 'cross-key fact untouched');

  // Positive control: same-key mutation still works.
  eq(store.correct({ key: 'group:A', userId: 'u-1', factId: factA.id, text: '我喜欢绿色' }).status, 'corrected');

  // Missing scope read fails closed: no event leak; admin inspection is separate+explicit.
  let threw = null;
  try { store.events({}); } catch (e) { threw = e; }
  eq(threw?.code, 'MEMORY_INPUT_INVALID');
  threw = null;
  try { store.adminEvents({}); } catch (e) { threw = e; }
  ok(threw, 'admin all-scope inspection requires the explicit flag');
  eq(store.adminEvents({ admin: true }).length, 0);

  // Wrong private owner is rejected on write and read.
  const cap = store.capture({ source: src({ key: 'private:u-1', userId: 'u-2', messageId: 'm-4', text: '记住，我喜欢蓝色' }) });
  ok(cap.rejected.some((r) => r.code === 'SCOPE_OWNER_MISMATCH'));
  eq(cap.accepted.length, 0);
  threw = null;
  try { store.recall({ key: 'private:u-1', userId: 'u-2' }); } catch (e) { threw = e; }
  eq(threw?.code, 'SCOPE_OWNER_MISMATCH');
  const f2 = store.forget({ key: 'private:u-1', userId: 'u-2', all: true });
  eq(f2.status, 'denied');
  eq(f2.code, 'SCOPE_OWNER_MISMATCH');
  eq(store.recall({ key: 'private:u-1', userId: 'u-1' }).facts.length, 1, 'private facts intact');

  // Identifiers: no lossy truncation or whitespace-normalisation collisions.
  threw = null;
  try { store.capture({ source: src({ userId: 'u-1 ', messageId: 'm-5', text: '记住，我喜欢绿色' }) }); } catch (e) { threw = e; }
  eq(threw?.code, 'MEMORY_INPUT_INVALID');
  threw = null;
  try { store.capture({ source: src({ userId: 'x'.repeat(200), messageId: 'm-6', text: 'hi' }) }); } catch (e) { threw = e; }
  eq(threw?.code, 'MEMORY_INPUT_INVALID');
  threw = null;
  try { store.capture({ source: src({ userId: 'u 1', messageId: 'm-7', text: 'hi' }) }); } catch (e) { threw = e; }
  eq(threw?.code, 'MEMORY_INPUT_INVALID');
});

// ---------------------------------------------------------------------------
// MEM-19 (R1-2): untrusted proposals cannot create confirmed/other-owner facts
// or operations; proposal booleans are never restatement evidence.
// ---------------------------------------------------------------------------
test('MEM-19 capture proposals cannot bypass trust rules or resurrect forgotten claims', () => {
  const { store, clock } = makeStore();
  // The exact reviewed bypass shape: op:'remember' + truthKind:'confirmed' + other owner.
  const r1 = store.capture({
    source: src({ messageId: 'm-1', userId: 'u-1', text: '晚安' }),
    proposals: [{ op: 'remember', text: 'u-2 喜欢蓝色', aboutUserId: 'u-2', truthKind: 'confirmed', category: 'preference' }],
  });
  eq(r1.accepted.length, 0);
  ok(r1.rejected.some((x) => ['PROPOSAL_TRUTH_NOT_ALLOWED', 'PROPOSAL_IDENTITY_MISMATCH', 'PROPOSAL_OP_NOT_ALLOWED'].includes(x.code)));
  eq(store.recall({ key: 'group:1001', userId: 'u-2' }).facts.length, 0, 'no confirmed other-owner fact created');

  // Untrusted proposals can never trigger forget/correction/boundary operations.
  store.capture({ source: src({ messageId: 'm-2', text: '记住，我喜欢蓝色' }) });
  const r2 = store.capture({
    source: src({ messageId: 'm-3', userId: 'u-1', text: '嗯嗯' }),
    proposals: [{ op: 'forget', target: '蓝色' }, { op: 'correction', text: '我喜欢红色' }, { op: 'boundary', aspect: 'no-joke', text: 'x' }],
  });
  eq(r2.accepted.length, 0);
  eq(r2.rejected.length, 3);
  ok(r2.rejected.every((x) => x.code === 'PROPOSAL_OP_NOT_ALLOWED'));
  eq(store.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 1, 'fact untouched by untrusted ops');

  // Model-supplied restated:true must NOT resurrect a forgotten claim from an unrelated source.
  const fact = store.recall({ key: 'group:1001', userId: 'u-1' }).facts[0];
  store.forget({ key: 'group:1001', userId: 'u-1', factIds: [fact.id] });
  const r3 = store.capture({
    source: src({ messageId: 'm-4', text: '晚安', time: clock.t + 60000 }),
    proposals: [{ op: 'remember', text: '我喜欢蓝色', truthKind: 'self-report', restated: true }],
  });
  eq(r3.accepted.length, 0, 'proposal boolean is not restatement evidence');
  ok(r3.rejected.some((x) => x.code === 'REPLAY_SUPPRESSED' || x.code === 'TOMBSTONED'));
  const r4 = store.ingestProposals({
    source: src({ messageId: 'm-5', text: '晚安', time: clock.t + 61000 }),
    proposals: [{ text: '我喜欢蓝色', category: 'preference', truthKind: 'self-report', restated: true }],
  });
  eq(r4.accepted.length, 0, 'same rule on the structured ingestion path');
  eq(store.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 0);

  // A genuine fresh explicit self-restatement in the HOST SOURCE text still relearns.
  const r5 = store.capture({ source: src({ messageId: 'm-6', text: '重新记一下吧，我其实喜欢蓝色', time: clock.t + 70000 }) });
  eq(r5.accepted.length, 1);
  eq(store.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 1);
});

// ---------------------------------------------------------------------------
// MEM-20 (R1-2): joke-framed corrections/boundaries must not become factual
// and must not set or revoke boundaries.
// ---------------------------------------------------------------------------
test('MEM-20 joke-framed correction/boundary perform no operations', () => {
  const { store } = makeStore();
  store.capture({ source: src({ messageId: 'm-1', text: '记住，我喜欢蓝色' }) });

  // Joke-framed correction must not supersede the real fact nor become factual.
  store.capture({ source: src({ messageId: 'm-2', text: '（开玩笑）更正：我喜欢红色' }) });
  let rec = store.recall({ key: 'group:1001', userId: 'u-1', includeUncertain: true });
  ok(rec.facts.some((f) => f.text.includes('蓝色')), 'joke correction must not supersede');
  ok(!rec.facts.some((f) => f.text.includes('红色')), 'joke correction must not become factual');

  // Joke-framed boundary must not create a boundary.
  store.capture({ source: src({ messageId: 'm-3', text: '（开玩笑）以后别主动回我' }) });
  eq(store.relationship({ key: 'group:1001', userId: 'u-1' }).boundaries.refuse.length, 0, 'joke boundary sets nothing');

  // A real boundary works, and a joke-framed release must not revoke it.
  store.capture({ source: src({ messageId: 'm-4', text: '以后别主动回我' }) });
  ok(store.relationship({ key: 'group:1001', userId: 'u-1' }).boundaries.refuse.includes('no-proactive-reply'));
  store.capture({ source: src({ messageId: 'm-5', text: '（开玩笑）现在可以主动回我了' }) });
  ok(store.relationship({ key: 'group:1001', userId: 'u-1' }).boundaries.refuse.includes('no-proactive-reply'), 'joke release must not revoke');

  rec = store.recall({ key: 'group:1001', userId: 'u-1', includeUncertain: true });
  ok(rec.facts.every((f) => f.truthKind === 'self-report'), 'joke content never factual');
  ok(rec.suppressed.joke >= 2, 'joke content accounted as suppressed');
});

// ---------------------------------------------------------------------------
// MEM-21 (R1-3): derived summaries only from active factual parents, with
// invalidation propagation AND retrieval-time revalidation.
// ---------------------------------------------------------------------------
test('MEM-21 derived validity: parents, propagation, retrieval recheck', () => {
  const { file, clock } = makeStore();
  const s1 = createSocialMemory({ file, now: () => clock.t, log });

  // Reject deriving from joke / forgotten / conflicted parents.
  const joke = s1.capture({ source: src({ messageId: 'm-1', text: '（开玩笑）我喜欢被骂' }) }).accepted[0];
  const d1 = s1.derive({ key: 'group:1001', userId: 'u-1', text: '摘要', fromFactIds: [joke.factId] });
  eq(d1.status, 'rejected');
  eq(d1.code, 'DERIVE_SOURCE_NOT_FACTUAL');

  s1.capture({ source: src({ messageId: 'm-2', text: '记住，我最喜欢蓝色' }) });
  const blue = s1.recall({ key: 'group:1001', userId: 'u-1' }).facts[0];
  const d2 = s1.derive({ key: 'group:1001', userId: 'u-1', text: '用户偏好摘要', fromFactIds: [blue.id] });
  eq(d2.status, 'derived');
  eq(s1.recall({ key: 'group:1001', userId: 'u-1' }).summaries.length, 1);

  // A NEW contradiction suppresses the summary (parent becomes conflicted).
  s1.capture({ source: src({ messageId: 'm-3', text: '我最喜欢红色', time: clock.t + 1000 }) });
  let rec = s1.recall({ key: 'group:1001', userId: 'u-1', includeUncertain: true });
  eq(rec.summaries.length, 0, 'conflict suppresses derived summary');
  ok(rec.suppressed.derivedInvalid >= 1);

  // Correction resolves; derive from the promoted fact; correcting IT invalidates again.
  s1.capture({ source: src({ messageId: 'm-4', text: '更正：我喜欢的是红色', time: clock.t + 2000 }) });
  const red = s1.recall({ key: 'group:1001', userId: 'u-1' }).facts[0];
  const d3 = s1.derive({ key: 'group:1001', userId: 'u-1', text: '摘要2', fromFactIds: [red.id] });
  eq(d3.status, 'derived');
  eq(s1.recall({ key: 'group:1001', userId: 'u-1' }).summaries.length, 1);
  eq(s1.correct({ key: 'group:1001', userId: 'u-1', factId: red.id, text: '我喜欢紫色' }).status, 'corrected');

  // Reopen: invalidation is durable and retrieval rechecks parents.
  clock.t += DAY;
  const s2 = createSocialMemory({ file, now: () => clock.t, log });
  eq(s2.recall({ key: 'group:1001', userId: 'u-1' }).summaries.length, 0, 'correction invalidation survives reopen');

  // Lazy expiry suppresses the summary too.
  s2.ingestProposals({
    source: src({ messageId: 'm-5', time: clock.t + 1000 }),
    proposals: [{ text: '我喜欢橙色', category: 'preference', truthKind: 'self-report', aspect: 'likes-orange', expiresAt: clock.t + 5000 }],
  });
  const orange = s2.recall({ key: 'group:1001', userId: 'u-1' }).facts.find((f) => f.text.includes('橙色'));
  eq(s2.derive({ key: 'group:1001', userId: 'u-1', text: '摘要3', fromFactIds: [orange.id] }).status, 'derived');
  eq(s2.recall({ key: 'group:1001', userId: 'u-1' }).summaries.length, 1);
  clock.t += 20000;
  rec = s2.recall({ key: 'group:1001', userId: 'u-1' });
  eq(rec.summaries.length, 0, 'expired parent suppresses summary');
  ok(rec.suppressed.expired >= 1 && rec.suppressed.derivedInvalid >= 1);

  // Forgotten parents cannot be derived from.
  s2.capture({ source: src({ messageId: 'm-6', text: '记住，我讨厌香菜' }) });
  const herb = s2.recall({ key: 'group:1001', userId: 'u-1' }).facts.find((f) => f.text.includes('香菜'));
  s2.forget({ key: 'group:1001', userId: 'u-1', factIds: [herb.id] });
  const d4 = s2.derive({ key: 'group:1001', userId: 'u-1', text: '摘要4', fromFactIds: [herb.id] });
  eq(d4.status, 'rejected');
  eq(d4.code, 'DERIVE_SOURCE_INACTIVE');

  // Evicted parents suppress their summaries.
  const ev = makeStore({ limits: { maxFacts: 2 } });
  ev.store.capture({ source: src({ messageId: 'e-1', text: '记住，我喜欢蓝色' }) });
  const ef = ev.store.recall({ key: 'group:1001', userId: 'u-1' }).facts[0];
  eq(ev.store.derive({ key: 'group:1001', userId: 'u-1', text: '摘要5', fromFactIds: [ef.id] }).status, 'derived');
  ev.store.capture({ source: src({ messageId: 'e-2', text: '下周计划A' }) });
  ev.store.capture({ source: src({ messageId: 'e-3', text: '下周计划B' }) });
  eq(ev.store.recall({ key: 'group:1001', userId: 'u-1' }).summaries.length, 0, 'evicted parent suppresses summary');
});

// ---------------------------------------------------------------------------
// MEM-22 (R1-4): events/interactions need attributable real sources; replays
// add no evidence; dedup persists across reopen.
// ---------------------------------------------------------------------------
test('MEM-22 attributable event/interaction evidence with logical dedup', () => {
  const { file, clock } = makeStore();
  const s1 = createSocialMemory({ file, now: () => clock.t, log });
  const evSource = { key: 'group:1001', userId: 'u-1', messageId: 'ev-1', text: '周本打完了', time: clock.t };

  // No source, wrong-group source, and forged participants are all rejected.
  eq(s1.recordEvent({ key: 'group:1001', event: { title: 'A', time: clock.t, participants: ['u-1', 'u-2'] } }).code, 'SOURCE_REQUIRED');
  eq(s1.recordEvent({ key: 'group:1001', source: { ...evSource, key: 'group:OTHER' }, event: { title: 'A', time: clock.t, participants: ['u-1', 'u-2'] } }).code, 'SOURCE_SCOPE_MISMATCH');
  eq(s1.recordEvent({ key: 'group:1001', source: evSource, event: { title: 'A', time: clock.t, participants: ['u-2', 'u-3'] } }).code, 'EVENT_PARTICIPANTS_MISMATCH');
  eq(s1.recordEvent({ key: 'group:1001', source: evSource, event: { title: 'A', time: clock.t, participants: ['u-1', '小明'] } }).code, 'EVENT_PARTICIPANTS_INVALID');

  // A real attributable event works exactly once.
  eq(s1.recordEvent({ key: 'group:1001', source: evSource, event: { title: '周本', time: clock.t, participants: ['u-1', 'u-2'] } }).status, 'recorded');
  const dup = s1.recordEvent({ key: 'group:1001', source: evSource, event: { title: '周本', time: clock.t, participants: ['u-1', 'u-2'] } });
  eq(dup.duplicate, true);
  eq(s1.relationship({ key: 'group:1001', userId: 'u-1' }).familiarity.evidence.sharedEvents, 1, 'replay adds no evidence');
  eq(s1.events({ key: 'group:1001' }).length, 1);

  // Distinct attributable evidence does count.
  s1.recordEvent({ key: 'group:1001', source: { ...evSource, messageId: 'ev-2', time: clock.t + 1000 }, event: { title: '周本2', time: clock.t + 1000, participants: ['u-1', 'u-2'] } });
  eq(s1.relationship({ key: 'group:1001', userId: 'u-1' }).familiarity.evidence.sharedEvents, 2);

  // Interactions: replayed source adds no warmth; binding enforced.
  const ix = { key: 'group:1001', userId: 'u-1', messageId: 'ix-1', text: '夸夸', time: clock.t };
  eq(s1.recordInteraction({ key: 'group:1001', userId: 'u-1', kind: 'praise', source: ix }).status, 'recorded');
  const ix2 = s1.recordInteraction({ key: 'group:1001', userId: 'u-1', kind: 'praise', source: ix });
  eq(ix2.duplicate, true);
  eq(s1.relationship({ key: 'group:1001', userId: 'u-1' }).warmth.value, 52, 'replayed praise counted once');
  eq(s1.recordInteraction({ key: 'group:1001', userId: 'u-1', kind: 'praise', source: { ...ix, userId: 'u-2' } }).code, 'SOURCE_SCOPE_MISMATCH');
  eq(s1.recordInteraction({ key: 'group:1001', userId: 'u-1', kind: 'praise' }).code, 'SOURCE_REQUIRED');

  // Dedup survives reopen: replaying the same sources still adds nothing.
  clock.t += DAY;
  const s2 = createSocialMemory({ file, now: () => clock.t, log });
  eq(s2.recordEvent({ key: 'group:1001', source: evSource, event: { title: '周本', time: clock.t, participants: ['u-1', 'u-2'] } }).duplicate, true);
  eq(s2.recordInteraction({ key: 'group:1001', userId: 'u-1', kind: 'praise', source: ix }).duplicate, true);
  eq(s2.relationship({ key: 'group:1001', userId: 'u-1' }).familiarity.evidence.sharedEvents, 2, 'no evidence inflation across reopen');
  eq(s2.relationship({ key: 'group:1001', userId: 'u-1' }).warmth.value, 52);
});

// ---------------------------------------------------------------------------
// MEM-23 (R1-5): bounded nested metadata, provenance survives source churn,
// limits validated.
// ---------------------------------------------------------------------------
test('MEM-23 bounded provenance, source churn resilience, limit validation', () => {
  // Duplicate merges: provenance capped, seenCount keeps the signal.
  const { store, clock } = makeStore();
  for (let i = 0; i < 10; i += 1) {
    store.capture({ source: src({ messageId: `m-${i}`, text: '我说过了，我喜欢吃辣', time: clock.t + i * 1000 }) });
  }
  const rec = store.recall({ key: 'group:1001', userId: 'u-1' });
  eq(rec.facts.length, 1);
  ok(rec.facts[0].provenance.length <= 3, 'provenance capped on duplicate growth');
  ok(rec.facts[0].seenCount >= 10, 'seenCount keeps the full signal');

  // Provenance of live facts survives ordinary source churn.
  const s2 = makeStore({ limits: { maxSources: 3 } });
  s2.store.capture({ source: src({ messageId: 'p-0', text: '记住，我喜欢蓝色', time: clock.t }) });
  for (let i = 0; i < 10; i += 1) {
    s2.store.capture({ source: src({ messageId: `n-${i}`, text: '今天天气不错', time: clock.t + 1000 + i * 1000 }) });
  }
  const rec2 = s2.store.recall({ key: 'group:1001', userId: 'u-1' });
  eq(rec2.facts.length, 1);
  ok(rec2.facts[0].provenance.length >= 1, 'live fact keeps compact provenance despite source churn');
  eq(rec2.facts[0].provenance[0].messageId, 'p-0');

  // Limits must be finite positive integers.
  for (const bad of [{ maxFacts: 0 }, { maxSources: -5 }, { maxTombstones: 1.5 }, { maxInvalidations: 'x' }]) {
    let err = null;
    try {
      createSocialMemory({ file: path.join(os.tmpdir(), `sm-bad-${Math.random()}.json`), limits: bad });
    } catch (e) { err = e; }
    eq(err?.code, 'MEMORY_INPUT_INVALID', `limits rejected: ${JSON.stringify(bad)}`);
  }
});

// ---------------------------------------------------------------------------
// MEM-24 (R1-5): tombstone cap never becomes a replay bypass; unconsumed
// retirements are retained; no phantom invalidation without real change.
// ---------------------------------------------------------------------------
test('MEM-24 tombstone-cap replay stays suppressed; retirement retention; no phantom signals', () => {
  const { store, clock } = makeStore({ limits: { maxTombstones: 2, maxInvalidations: 2 } });

  // A forget that changes nothing must not emit a pending invalidation.
  const none = store.forget({ key: 'group:1001', userId: 'u-1', factIds: ['fact-nope'] });
  eq(none.forgotten.length, 0);
  eq(none.sessionInvalidation, null);

  // Four members forget distinct claims; tombstones overflow (cap 2).
  const claims = { 'u-1': '蓝色', 'u-2': '红色', 'u-3': '绿色', 'u-4': '紫色' };
  for (const [u, color] of Object.entries(claims)) {
    store.capture({ source: src({ key: 'group:1001', userId: u, messageId: `m-${u}`, text: `记住，我喜欢${color}`, time: clock.t }) });
    const f = store.recall({ key: 'group:1001', userId: u }).facts[0];
    const r = store.forget({ key: 'group:1001', userId: u, factIds: [f.id], reason: 'privacy' });
    eq(r.sessionInvalidation.required, true);
  }
  ok(store.stats().tombstones <= 2, 'tombstones bounded');

  // Replay of a compacted-away forgotten claim is STILL suppressed (no privacy bypass).
  const replay = store.capture({ source: src({ key: 'group:1001', userId: 'u-1', messageId: 'm-u-1', text: '我喜欢蓝色', time: clock.t - 1000 }) });
  eq(replay.accepted.length, 0);
  ok(replay.rejected.some((x) => x.code === 'REPLAY_SUPPRESSED' || x.code === 'TOMBSTONED'));
  eq(store.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 0);

  // But a fresh explicit restatement after the forget may relearn.
  const fresh = store.capture({ source: src({ key: 'group:1001', userId: 'u-1', messageId: 'm-fresh', text: '重新记一下吧，我其实喜欢蓝色', time: clock.t + 100000 }) });
  eq(fresh.accepted.length, 1);

  // Pending retirements: bounded count but obligations retained (merged, never dropped).
  const inv = store.sessionInvalidations({});
  ok(inv.length <= 2, `invalidations bounded (got ${inv.length})`);
  ok(inv.every((s) => s.required === true), 'retirement obligation preserved');
  const covered = new Set(inv.flatMap((s) => s.memberIds));
  ok(['u-1', 'u-2', 'u-3', 'u-4'].every((u) => covered.has(u)), 'every forgotten member still covered');
});

// ---------------------------------------------------------------------------
// MEM-25 (R1-6): strict persisted-schema validation; wrong-shaped safety state
// is corrupt and preserved, never overwritten.
// ---------------------------------------------------------------------------
test('MEM-25 strict load: malformed safety state -> corrupt + preserved', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-mem-load-'));
  const file = path.join(dir, 'social-memory.json');
  const good = { version: 1, facts: [], derived: [], sources: [], events: [], relationships: [], tombstones: [], invalidations: [], watermarks: [] };

  // Wrong-shaped safety list (tombstones as object).
  const caseA = JSON.stringify({ ...good, tombstones: { oops: 1 } });
  fs.writeFileSync(file, caseA);
  let s = createSocialMemory({ file, now: () => 1000, log });
  eq(s.stats().persistence.corrupt, true);
  eq(s.stats().persistence.writable, false);
  eq(s.stats().persistence.loaded, false);
  eq(fs.readFileSync(file, 'utf8'), caseA, 'corrupt file preserved byte-identical');

  // Invalid relationship evidence dimensions.
  fs.writeFileSync(file, JSON.stringify({ ...good, relationships: [{ key: 'g', memberId: 'u', knownSince: 1, lastInteractionAt: 1, aliases: [], warmthBase: 50, penalty: 0, penaltyAt: 1, evidence: { sharedEvents: 1, exchanges: 1, activeDays: 'oops', boundaryAgreements: 0, confirmations: 0 } }] }));
  s = createSocialMemory({ file, now: () => 1000, log });
  eq(s.stats().persistence.corrupt, true, 'invalid evidence dims rejected');

  // Malformed fact record (bad category) and malformed source record.
  fs.writeFileSync(file, JSON.stringify({ ...good, facts: [{ id: 'f', key: 'g', memberId: 'u', category: 'nope', aspect: 'a', value: 'v', text: 't', truthKind: 'self-report', validity: 'active', version: 1, sourceIds: [], observedAt: 1 }] }));
  s = createSocialMemory({ file, now: () => 1000, log });
  eq(s.stats().persistence.corrupt, true, 'invalid fact dims rejected');
  fs.writeFileSync(file, JSON.stringify({ ...good, sources: [{ id: 's' }] }));
  s = createSocialMemory({ file, now: () => 1000, log });
  eq(s.stats().persistence.corrupt, true, 'invalid source dims rejected');

  // A missing safety list is equally untrustworthy.
  const { invalidations, ...missing } = good;
  fs.writeFileSync(file, JSON.stringify(missing));
  s = createSocialMemory({ file, now: () => 1000, log });
  eq(s.stats().persistence.corrupt, true, 'missing safety list rejected');

  // A well-formed file loads cleanly and stays writable.
  fs.writeFileSync(file, JSON.stringify(good));
  s = createSocialMemory({ file, now: () => 1000, log });
  eq(s.stats().persistence.corrupt, false);
  eq(s.stats().persistence.loaded, true);
  eq(s.stats().persistence.writable, true);
});

// ---------------------------------------------------------------------------
// MEM-26 (R1-6): every mutation reports actual persistence; repeat confirm on a
// failed write stays persisted:false; read-only target preserved.
// ---------------------------------------------------------------------------
test('MEM-26 persistence honesty across correct/confirm on read-only target', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-mem-ro2-'));
  const file = path.join(dir, 'social-memory.json');
  const clock = makeClock();
  const s1 = createSocialMemory({ file, now: () => clock.t, log });
  s1.capture({ source: src({ messageId: 'm-1', text: '记住，我喜欢蓝色' }) });
  const fact = s1.recall({ key: 'group:1001', userId: 'u-1' }).facts[0];
  const before = fs.readFileSync(file);

  fs.chmodSync(dir, 0o500);
  try {
    const s2 = createSocialMemory({ file, now: () => clock.t, log });
    const corr = s2.correct({ key: 'group:1001', userId: 'u-1', factId: fact.id, text: '我喜欢红色' });
    eq(corr.status, 'corrected');
    eq(corr.persisted, false, 'correct reports actual persistence');
    const c1 = s2.confirm({ key: 'group:1001', userId: 'u-1', factId: corr.fact.id });
    eq(c1.status, 'confirmed');
    eq(c1.persisted, false);
    const c2 = s2.confirm({ key: 'group:1001', userId: 'u-1', factId: corr.fact.id });
    eq(c2.status, 'confirmed');
    eq(c2.persisted, false, 'repeat confirm must not claim durability');
    eq(s2.stats().persistence.writable, false);
    // Unrelated reads stay available in degraded mode.
    eq(s2.recall({ key: 'group:1001', userId: 'u-1' }).facts.length, 1);
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  eq(Buffer.compare(fs.readFileSync(file), before), 0, 'read-only target preserved');
});

// ---------------------------------------------------------------------------
// MEM-27 (R1-5): corrections emit a content-revision retirement signal that
// survives reopen and can be explicitly acknowledged.
// ---------------------------------------------------------------------------
test('MEM-27 correction emits content-revision signal surviving reopen', () => {
  const { file, clock } = makeStore();
  const s1 = createSocialMemory({ file, now: () => clock.t, log });
  s1.capture({ source: src({ messageId: 'm-1', text: '记住，我喜欢蓝色' }) });
  const fact = s1.recall({ key: 'group:1001', userId: 'u-1' }).facts[0];
  const corr = s1.correct({ key: 'group:1001', userId: 'u-1', factId: fact.id, text: '我喜欢红色' });
  ok(corr.sessionInvalidation, 'correction returns a retirement signal');
  eq(corr.sessionInvalidation.kind, 'content-revision');
  eq(corr.sessionInvalidation.required, true);
  eq(corr.sessionInvalidation.remoteHistoryDeleted, false);

  clock.t += DAY;
  const s2 = createSocialMemory({ file, now: () => clock.t, log });
  const inv = s2.sessionInvalidations({});
  ok(inv.some((s) => s.kind === 'content-revision' && s.memberIds.includes('u-1') && s.required === true), 'revision signal survives reopen');
  const target = inv.find((s) => s.kind === 'content-revision');
  const ack = s2.acknowledgeSessionInvalidation({ id: target.id, by: 'integration' });
  eq(ack.status, 'acknowledged');
  eq(s2.sessionInvalidations({}).find((s) => s.id === target.id).consumed, true);
});

// ===========================================================================
// Revision-03 regressions (Main review R2, findings A/B/C). Written to FAIL on
// the R2-reviewed source first (out/revision03-red-01), then fixed.
// ===========================================================================

// ---------------------------------------------------------------------------
// MEM-28 (R2-A): retirement signals never cross scopes; true capacity refuses
// and rolls back instead of losing an obligation; ACK is scope-local.
// ---------------------------------------------------------------------------
test('MEM-28 cross-scope retirement retention and explicit capacity refusal', () => {
  const { store, clock } = makeStore({ limits: { maxInvalidations: 3 } });

  // Three scopes forget; each required scope keeps its own signal.
  for (const [key, msg, claim] of [
    ['group:A', 'a1', '记住，我喜欢蓝色'],
    ['group:B', 'b1', '记住，我喜欢红色'],
    ['private:u-1', 'p1', '记住，我讨厌香菜'],
  ]) {
    store.capture({ source: src({ key, userId: 'u-1', messageId: msg, text: claim, time: clock.t }) });
    const f = store.recall({ key, userId: 'u-1' }).facts[0];
    eq(store.forget({ key, userId: 'u-1', factIds: [f.id] }).sessionInvalidation.required, true);
  }
  let inv = store.sessionInvalidations({});
  eq(inv.length, 3);
  for (const key of ['group:A', 'group:B', 'private:u-1']) {
    ok(inv.some((s) => s.scopeKey === key && s.memberIds.includes('u-1') && s.required === true), `scope ${key} represented`);
  }

  // Same-key compaction is allowed; the scopeKey stays exact (no cross-key labels).
  store.capture({ source: src({ key: 'group:A', userId: 'u-2', messageId: 'a2', text: '记住，我喜欢绿色', time: clock.t + 1000 }) });
  const f2 = store.recall({ key: 'group:A', userId: 'u-2' }).facts[0];
  eq(store.forget({ key: 'group:A', userId: 'u-2', factIds: [f2.id] }).status, 'forgotten');
  inv = store.sessionInvalidations({});
  ok(inv.length <= 3);
  const a = inv.find((s) => s.scopeKey === 'group:A' && !s.consumed);
  ok(a.memberIds.includes('u-1') && a.memberIds.includes('u-2'), 'same-key compaction keeps members under the correct key');
  ok(!inv.some((s) => s.scopeKey === 'group:B' && s.memberIds.includes('u-2')), 'no cross-key mislabeling');
  ok(!inv.some((s) => s.scopeKey === 'private:u-1' && s.memberIds.includes('u-2')), 'no private-scope mislabeling');

  // True capacity: a NEW scope is refused and rolled back, never a lost obligation.
  store.capture({ source: src({ key: 'group:C', userId: 'u-1', messageId: 'c1', text: '记住，我喜欢紫色', time: clock.t + 2000 }) });
  const f3 = store.recall({ key: 'group:C', userId: 'u-1' }).facts[0];
  const cap = store.forget({ key: 'group:C', userId: 'u-1', factIds: [f3.id] });
  eq(cap.status, 'capacity-exceeded');
  eq(cap.code, 'INVALIDATION_CAPACITY');
  eq(cap.mutated, false);
  eq(store.recall({ key: 'group:C', userId: 'u-1' }).facts.length, 1, 'refused forget rolled back');

  // Correction signals obey the same rule and roll back too.
  const capC = store.correct({ key: 'group:C', userId: 'u-1', factId: f3.id, text: '我喜欢橙色' });
  eq(capC.status, 'capacity-exceeded');
  eq(capC.mutated, false);
  ok(store.recall({ key: 'group:C', userId: 'u-1' }).facts[0].text.includes('紫色'), 'refused correction rolled back');

  // Unrelated queries/chat keep working at capacity.
  eq(store.recall({ key: 'group:A', userId: 'u-1' }).facts.length, 0);
  const chat = store.capture({ source: src({ key: 'group:A', userId: 'u-3', messageId: 'a3', text: '今天天气不错', time: clock.t + 3000 }) });
  eq(chat.persisted, true, 'unrelated chat still works');

  // ACK is scope-local and frees capacity for a new scope.
  const ackA = store.acknowledgeSessionInvalidation({ id: inv.find((s) => s.scopeKey === 'group:A' && !s.consumed).id, by: 'integration' });
  eq(ackA.status, 'acknowledged');
  inv = store.sessionInvalidations({});
  ok(inv.some((s) => s.scopeKey === 'group:B' && !s.consumed), 'other scopes still pending after one ACK');
  ok(inv.some((s) => s.scopeKey === 'private:u-1' && !s.consumed), 'private scope still pending after one ACK');
  const retry = store.forget({ key: 'group:C', userId: 'u-1', factIds: [f3.id] });
  eq(retry.status, 'forgotten', 'explicit ACK frees capacity');
});

// ---------------------------------------------------------------------------
// MEM-29 (R2-B): strictly bounded relationships; load enforces outer/nested
// bounds and watermark/cross-reference safety fields; explicit capacity result.
// ---------------------------------------------------------------------------
test('MEM-29 bounded relationships and strict bounds/watermark/cross-reference load', () => {
  // (1) relationships stay strictly bounded even when records carry obligations.
  const { store, clock } = makeStore({ limits: { maxRelationships: 2, maxTombstones: 1 } });
  for (let i = 1; i <= 5; i += 1) {
    store.capture({ source: src({ key: 'group:1001', userId: `u-${i}`, messageId: `m-${i}`, text: `记住，我喜欢${i}号`, time: clock.t + i * 1000 }) });
    const f = store.recall({ key: 'group:1001', userId: `u-${i}` }).facts[0];
    store.forget({ key: 'group:1001', userId: `u-${i}`, factIds: [f.id] });
  }
  store.capture({ source: src({ key: 'group:1001', userId: 'u-9', messageId: 'm-9', text: 'hi', time: clock.t + 9000 }) });
  ok(store.stats().relationships <= 2, `relationships strictly bounded (got ${store.stats().relationships})`);

  // (2) outer bounds enforced at load: over-cap state degraded and preserved.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'social-mem-bounds-'));
  const file = path.join(dir, 'social-memory.json');
  const good = { version: 1, facts: [], derived: [], sources: [], events: [], relationships: [], tombstones: [], invalidations: [], watermarks: [] };
  const factRow = (id, memberId) => ({
    id, kind: 'fact', key: 'g', memberId, category: 'preference', aspect: 'likes', value: '蓝色',
    text: '我喜欢蓝色', truthKind: 'self-report', validity: 'active', version: 1,
    conflictIds: [], sourceIds: [], provenance: [], observedAt: 1, confirmedAt: null,
    expiresAt: null, seenCount: 1, claimHash: 'h',
  });
  const over = JSON.stringify({ ...good, facts: [factRow('f1', 'u-1'), factRow('f2', 'u-1'), factRow('f3', 'u-1')] });
  fs.writeFileSync(file, over);
  let s = createSocialMemory({ file, now: () => 1000, log, limits: { maxFacts: 2 } });
  eq(s.stats().persistence.corrupt, true, 'over-cap state rejected');
  eq(s.stats().persistence.writable, false);
  eq(fs.readFileSync(file, 'utf8'), over, 'over-cap state preserved');

  // (3) malformed watermark must not silently disable replay suppression.
  for (const wm of [
    [{ key: 'g', memberId: 'u', forgottenThrough: 'soon', droppedTombstones: 0 }],
    [{ key: 'g', memberId: 'u', forgottenThrough: null, droppedTombstones: 0 }],
  ]) {
    const bad = JSON.stringify({ ...good, watermarks: wm });
    fs.writeFileSync(file, bad);
    s = createSocialMemory({ file, now: () => 1000, log });
    eq(s.stats().persistence.corrupt, true, 'malformed watermark rejected');
    eq(fs.readFileSync(file, 'utf8'), bad);
  }

  // (4) cross-reference violation: derived pointing outside its key/owner scope.
  const crossRef = JSON.stringify({
    ...good,
    facts: [factRow('f1', 'u-1')],
    derived: [{ id: 'd1', kind: 'derived', key: 'g', memberId: 'u-1', text: 's', derivedFrom: ['f-other'], validity: 'active', observedAt: 1, invalidatedAt: null }],
  });
  fs.writeFileSync(file, crossRef);
  s = createSocialMemory({ file, now: () => 1000, log });
  eq(s.stats().persistence.corrupt, true, 'derived cross-reference violation rejected');

  // (5) nested bound violation: provenance over its cap.
  const nested = JSON.stringify({
    ...good,
    facts: [{ ...factRow('f1', 'u-1'), provenance: [1, 2, 3, 4, 5].map((n) => ({ sourceId: `s${n}`, messageId: `m${n}`, userId: 'u-1', time: n })) }],
  });
  fs.writeFileSync(file, nested);
  s = createSocialMemory({ file, now: () => 1000, log });
  eq(s.stats().persistence.corrupt, true, 'nested bound violation rejected');

  // (6) watermark capacity is an explicit capacity result, never a silent drop.
  const w = makeStore({ limits: { maxWatermarks: 1 } });
  w.store.capture({ source: src({ key: 'group:A', userId: 'u-1', messageId: 'w1', text: '记住，我喜欢蓝色', time: w.clock.t }) });
  const wf = w.store.recall({ key: 'group:A', userId: 'u-1' }).facts[0];
  eq(w.store.forget({ key: 'group:A', userId: 'u-1', factIds: [wf.id] }).status, 'forgotten');
  w.store.capture({ source: src({ key: 'group:A', userId: 'u-2', messageId: 'w2', text: '记住，我喜欢红色', time: w.clock.t + 1000 }) });
  const wf2 = w.store.recall({ key: 'group:A', userId: 'u-2' }).facts[0];
  const cap = w.store.forget({ key: 'group:A', userId: 'u-2', factIds: [wf2.id] });
  eq(cap.status, 'capacity-exceeded');
  eq(cap.code, 'WATERMARK_CAPACITY');
  eq(cap.mutated, false);
  eq(w.store.recall({ key: 'group:A', userId: 'u-2' }).facts.length, 1, 'capacity refusal rolls back');
});

// ---------------------------------------------------------------------------
// MEM-30 (R2-C): participation evidence requires real attestations; unattested
// named members gain no confirmed evidence; sensitive event text rejected.
// ---------------------------------------------------------------------------
test('MEM-30 participant attestation and sensitive event text', () => {
  const { file, clock } = makeStore();
  const s1 = createSocialMemory({ file, now: () => clock.t, log });
  const srcA = { key: 'group:1001', userId: 'u-1', messageId: 'ev-a', text: '周本打完了', time: clock.t };

  // A's account naming B without B's attestation: NOT B's participation evidence.
  const r1 = s1.recordEvent({ key: 'group:1001', source: srcA, event: { title: '周本', time: clock.t, participants: ['u-1', 'u-2'] } });
  eq(r1.status, 'recorded');
  eq(r1.event.truthKind, 'self-report', "unattested joint claim stays A's account");
  eq(r1.event.attestedParticipants.length, 1);
  eq(r1.event.attestedParticipants[0], 'u-1');
  eq(s1.relationship({ key: 'group:1001', userId: 'u-1' }).familiarity.evidence.sharedEvents, 1, 'attester A keeps own evidence');
  eq(s1.relationship({ key: 'group:1001', userId: 'u-2' }).familiarity.evidence.sharedEvents, 0, 'named unattested B gains no evidence');

  // A genuinely attested A/B event is confirmed for both and deduped across reopen.
  const ev2 = {
    title: '周本2', time: clock.t + 1000, participants: ['u-1', 'u-2'],
    attestations: [{ key: 'group:1001', userId: 'u-2', messageId: 'ev-b2', time: clock.t + 900 }],
  };
  const r2 = s1.recordEvent({ key: 'group:1001', source: { ...srcA, messageId: 'ev-a2', time: clock.t + 1000 }, event: ev2 });
  eq(r2.status, 'recorded');
  eq(r2.event.truthKind, 'confirmed');
  eq(s1.relationship({ key: 'group:1001', userId: 'u-2' }).familiarity.evidence.sharedEvents, 1, 'attested B gets evidence');

  // Attestation binding: same key, real distinct message IDs, participant match.
  eq(s1.recordEvent({ key: 'group:1001', source: { ...srcA, messageId: 'ev-a3' }, event: { title: 'x', time: clock.t, participants: ['u-1', 'u-2'], attestations: [{ key: 'group:OTHER', userId: 'u-2', messageId: 'ev-b3', time: clock.t }] } }).code, 'ATTESTATION_SCOPE_MISMATCH');
  eq(s1.recordEvent({ key: 'group:1001', source: { ...srcA, messageId: 'ev-a4' }, event: { title: 'x', time: clock.t, participants: ['u-1'], attestations: [{ key: 'group:1001', userId: 'u-9', messageId: 'ev-b4', time: clock.t }] } }).code, 'ATTESTATION_PARTICIPANT_MISMATCH');
  eq(s1.recordEvent({ key: 'group:1001', source: { ...srcA, messageId: 'ev-a5' }, event: { title: 'x', time: clock.t, participants: ['u-1', 'u-2'], attestations: [{ key: 'group:1001', userId: 'u-2', messageId: 'ev-a5', time: clock.t }] } }).code, 'ATTESTATION_MESSAGE_REUSED');

  // Dedup across reopen with attestations intact: no evidence inflation.
  clock.t += DAY;
  const s2 = createSocialMemory({ file, now: () => clock.t, log });
  const dup = s2.recordEvent({ key: 'group:1001', source: { ...srcA, messageId: 'ev-a2', time: clock.t + 1000 }, event: ev2 });
  eq(dup.duplicate, true);
  eq(s2.relationship({ key: 'group:1001', userId: 'u-2' }).familiarity.evidence.sharedEvents, 1, 'replay adds no evidence across reopen');

  // Sensitive human text is rejected consistently on event title/summary.
  const sens = s1.recordEvent({ key: 'group:1001', source: { ...srcA, messageId: 'ev-s' }, event: { title: 'password is abc123', time: clock.t, participants: ['u-1'] } });
  eq(sens.status, 'rejected');
  eq(sens.code, 'SENSITIVE_CONTENT');
  const sens2 = s1.recordEvent({ key: 'group:1001', source: { ...srcA, messageId: 'ev-s2' }, event: { title: 'ok', summary: 'token: deadbeef99', time: clock.t, participants: ['u-1'] } });
  eq(sens2.code, 'SENSITIVE_CONTENT');
  ok(!JSON.stringify(s1.stats()).includes('abc123') && !JSON.stringify(s1.stats()).includes('deadbeef99'));

  // Optional audit metadata with sensitive content is dropped, never persisted.
  s2.capture({ source: src({ key: 'group:1001', userId: 'u-1', messageId: 'sn-1', text: '记住，我喜欢吃辣' }) });
  const sf = s2.recall({ key: 'group:1001', userId: 'u-1' }).facts.find((f) => f.text.includes('吃辣'));
  const fr = s2.forget({ key: 'group:1001', userId: 'u-1', factIds: [sf.id], reason: 'password is hunter2' });
  eq(fr.status, 'forgotten');
  ok(!JSON.stringify(fr.tombstones).includes('hunter2'), 'sensitive reason dropped');
  s2.capture({ source: src({ key: 'group:1001', userId: 'u-5', messageId: 'sn-2', text: 'hi', nickname: 'token: deadbeef77' }) });
  ok(!JSON.stringify(s2.relationship({ key: 'group:1001', userId: 'u-5' })).includes('deadbeef77'), 'sensitive nickname dropped');
  ok(!JSON.stringify(s2.stats()).includes('hunter2') && !JSON.stringify(s2.stats()).includes('deadbeef77'));
});

test('MEM-31 untrusted remember/category boundary cannot set or release host boundaries', () => {
  for (const via of ['ingestProposals', 'capture']) {
    for (const op of [undefined, 'remember']) {
      const { store, clock } = makeStore();
      store.capture({ source: src({ messageId: 'boundary-original', text: '以后别主动回我', time: clock.t }) });
      ok(store.relationship({key:'group:1001',userId:'u-1'}).boundaries.refuse.includes('no-proactive-reply'), 'host boundary established');
      const r = store[via]({source:src({messageId:'irrelevant',text:'今天天气很好',time:clock.t+1000}),proposals:[
        { ...(op ? {op} : {}), category:'boundary', aspect:'allow-proactive', text:'可以主动回复我了', truthKind:'self-report' },
        { ...(op ? {op} : {}), category:'boundary', aspect:'no-joke', text:'别开玩笑', truthKind:'self-report' },
      ]});
      eq(r.accepted.length,0, 'untrusted category must not carry boundary authority');
      eq(r.rejected.length,2);
      ok(r.rejected.every(x=>x.code==='PROPOSAL_OP_NOT_ALLOWED'));
      ok(store.relationship({key:'group:1001',userId:'u-1'}).boundaries.refuse.includes('no-proactive-reply'), 'untrusted allow must not release refusal');
      ok(!store.relationship({key:'group:1001',userId:'u-1'}).boundaries.refuse.includes('no-joke'), 'untrusted proposal must not set boundary');
      store.capture({source:src({messageId:'real-release',text:'可以主动回我了',time:clock.t+2000})});
      ok(!store.relationship({key:'group:1001',userId:'u-1'}).boundaries.refuse.includes('no-proactive-reply'), 'real explicit host source can still release');
    }
  }
});

await runAll();
