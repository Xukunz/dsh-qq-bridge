// INITIATIVE focused behavioral tests (TDD). RED first: src/social/initiative.js not yet implemented.
// Scope: new module src/social/initiative.js only. Clock-based, no timers/network/live sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInitiativeState } from '../../src/social/initiative.js';

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'init-'));
}
function clock(t0 = 1_700_000_000_000) {
  const state = { t: t0 };
  return { now: () => state.t, advance: (ms) => (state.t += ms) };
}
const GROUP = 'group:12345';
const T0 = 1_700_000_000_000;

function src(messageId = 's1', userId = 'user-1') {
  return { key: GROUP, userId, messageId, text: 'we should revisit the raid plan tomorrow', time: T0 };
}
function followupCandidate(over = {}) {
  return {
    key: GROUP,
    target: 'user-1',
    kind: 'followup',
    source: src(),
    content: 'How did the raid plan go? Want to pick it back up?',
    dueAt: T0 + 3600_000,
    expiresAt: T0 + 24 * 3600_000,
    reason: 'unresolved discussion',
    ...over,
  };
}
function host(over = {}) {
  return {
    mode: 'normal',
    memberRestricted: false,
    topicClosed: false,
    quiet: false,
    activeWindow: false,
    platformSupportsProactive: true,
    budgetRemaining: 5,
    cooldownUntil: 0,
    semanticWillingness: true,
    ...over,
  };
}
function fresh(file, ck, config) {
  return createInitiativeState({
    file: file ?? null,
    now: ck.now,
    config: config ?? { maxQueue: 8, platformSupportsProactive: true },
  });
}

test('no real due source => no outreach', () => {
  const ck = clock();
  const init = fresh(null, ck);
  assert.equal(init.nextDue(), null, 'empty queue yields no outreach');
  // A proposal not yet due is also not outreach now.
  init.propose(followupCandidate());
  assert.equal(init.nextDue(), null, 'future-dated proposal is not due now');
});

test('proposal carries source + target + expiry', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate());
  assert.equal(r.accepted, true);
  const item = init.get(r.id);
  assert.ok(item.source && item.source.messageId === 's1', 'original source kept');
  assert.equal(item.target, 'user-1', 'target kept');
  assert.ok(Number.isFinite(item.expiresAt), 'expiry kept');
});

test('rejects arbitrary timer greeting, fabricated activity, stale query replay and tool calls', () => {
  const ck = clock();
  const init = fresh(null, ck);
  assert.equal(init.propose({ kind: 'greeting', content: 'hi', key: GROUP, target: 'user-1' }).accepted, false);
  assert.equal(init.propose({ kind: 'real-world', fabricated: true, content: 'I went hiking', key: GROUP, target: 'user-1' }).accepted, false);
  assert.equal(init.propose(followupCandidate({ replayQuery: true })).accepted, false);
  assert.equal(init.propose(followupCandidate({ kind: 'tool', toolCall: true })).accepted, false);
  assert.equal(init.propose(followupCandidate({ source: null })).accepted, false);
});

test('followup once after confirmed ACK (no repeat)', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate());
  ck.advance(3600_000);
  const due = init.nextDue();
  assert.equal(due.id, r.id, 'due proposal selected');
  const gate = init.recheck(r.id, host());
  assert.equal(gate.ok, true);
  const res = init.reserve(r.id, host());
  assert.equal(res.ok, true);
  // Reserve alone must NOT claim delivery.
  assert.equal(init.get(r.id).status, 'reserved');
  assert.ok(!init.history().includes(r.id), 'reserve is not delivery');
  init.ack(res.handle, { status: 'delivered' });
  assert.equal(init.get(r.id).status, 'delivered');
  assert.ok(init.history().includes(r.id), 'delivered recorded in history');
  assert.equal(init.nextDue(), null, 'delivered followup not re-proposed');
});

test('failure ACK does not claim delivery; unknown ACK holds safely', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate());
  ck.advance(3600_000);
  const res1 = init.reserve(r.id, host());
  init.ack(res1.handle, { status: 'failed' });
  assert.notEqual(init.get(r.id).status, 'delivered', 'failed send is not delivered');
  assert.ok(!init.history().includes(r.id), 'failed is not delivery');
  assert.ok(init.nextDue(), 'failed send is retryable (still due, not delivered)');
  // retry then unknown -> held
  const res2 = init.reserve(r.id, host());
  init.ack(res2.handle, { status: 'unknown' });
  assert.equal(init.get(r.id).status, 'held', 'unknown ACK holds safely');
  assert.ok(!init.history().includes(r.id), 'unknown is not delivery');
  assert.equal(init.nextDue(), null, 'unknown ACK is not immediately re-fired');
});

test('readiness: mute / queries-only / closure / refusal / quiet / budget / cooldown / activity / recall / expiry each stop proposal', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate());
  ck.advance(3600_000);
  const cases = [
    [{ mode: 'mute' }, 'mode-mute'],
    [{ mode: 'queries-only' }, 'mode-queries-only'],
    [{ topicClosed: true }, 'topic-closed'],
    [{ memberRestricted: true }, 'member-restricted'],
    [{ quiet: true }, 'quiet-hours'],
    [{ budgetRemaining: 0 }, 'budget'],
    [{ cooldownUntil: T0 + 7200_000 }, 'cooldown'],
    [{ activeWindow: true }, 'active-window'],
    [{ semanticWillingness: false }, 'unwilling'],
    [{ platformSupportsProactive: false }, 'platform-unavailable'],
  ];
  for (const [over, expected] of cases) {
    const g = init.recheck(r.id, host(over));
    assert.equal(g.ok, false, `expected stop for ${expected}`);
    assert.equal(g.reason, expected, `reason for ${expected}`);
  }
  // source recall stops proposal
  init.recall(r.id);
  const g = init.recheck(r.id, host());
  assert.equal(g.ok, false);
  assert.equal(g.reason, 'source-invalid');
  // expiry stops proposal
  const r2 = init.propose(followupCandidate({ source: src('s2'), dueAt: T0, expiresAt: T0 + 1000 }));
  ck.advance(5000);
  const g2 = init.recheck(r2.id, host());
  assert.equal(g2.ok, false);
  assert.equal(g2.reason, 'expired');
});

test('unsupported platform produces explicit unavailable status', () => {
  const ck = clock();
  const init = fresh(null, ck, { maxQueue: 8, platformSupportsProactive: false });
  const r = init.propose(followupCandidate({ kind: 'cold', source: src('c1'), content: 'new bounded topic' }));
  assert.equal(r.accepted, false);
  assert.equal(r.status, 'unavailable', 'explicit unavailable status');
  const gate = init.readiness('anything', host({ platformSupportsProactive: false }));
  assert.equal(gate.ready, false);
  assert.equal(gate.status, 'unavailable');
});

test('queue bounds: overflow is rejected, never unbounded', () => {
  const ck = clock();
  const init = fresh(null, ck, { maxQueue: 3, platformSupportsProactive: true });
  let accepted = 0;
  for (let i = 0; i < 10; i++) {
    const r = init.propose(followupCandidate({ source: src('q' + i), content: 'followup ' + i }));
    if (r.accepted) accepted++;
  }
  assert.ok(accepted <= 3, `queue bounded to maxQueue, accepted ${accepted}`);
  assert.ok(init.list().length <= 3);
});

test('corrupted persistence must not spam or overwrite', () => {
  const ck = clock();
  const dir = makeTmp();
  const file = path.join(dir, 'init.json');
  fs.writeFileSync(file, '{ this is not valid json !!!', { mode: 0o600 });
  const before = fs.readFileSync(file, 'utf8');
  const init = fresh(file, ck);
  assert.equal(init.degraded, true, 'corruption detected');
  // Outbound must be suppressed (no spam).
  const r = init.propose(followupCandidate());
  assert.equal(r.accepted, false, 'no outreach while history is corrupt');
  assert.equal(init.nextDue(), null, 'no spam after corruption');
  // Original file preserved (not overwritten).
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'corrupt file not overwritten');
});

test('persist across reopen: delivered outreach is not repeated', () => {
  const ck = clock();
  const dir = makeTmp();
  const file = path.join(dir, 'init.json');
  const a = fresh(file, ck);
  const r = a.propose(followupCandidate());
  ck.advance(3600_000);
  const res = a.reserve(r.id, host());
  a.ack(res.handle, { status: 'delivered' });
  a.flush();
  const b = fresh(file, ck);
  assert.ok(b.history().includes(r.id), 'history restored after reopen');
  assert.equal(b.nextDue(), null, 'delivered outreach not repeated after reopen');
});

test('cancellation cleanup removes reservation and stops proposal', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate());
  ck.advance(3600_000);
  const res = init.reserve(r.id, host());
  assert.ok(res.handle);
  init.cancel(r.id, 'user said drop it');
  assert.equal(init.get(r.id).status, 'cancelled');
  assert.equal(init.nextDue(), null, 'cancelled proposal not selected');
  // reservation handle invalidated after cancel
  const ack = init.ack(res.handle, { status: 'delivered' });
  assert.equal(ack.ok, false, 'stale reservation cannot claim delivery after cancel');
});

// ===================== R2/R3/R4/R5/R6 REGRESSION (fail pre-fix code) =====================

test('R2: candidate.key different from source.key rejected without state mutation', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate({ key: 'group:99999', source: src() }));
  assert.equal(r.accepted, false, 'mixed key/source rejected');
  assert.equal(init.list().length, 0, 'no state mutation');
});

test('R2: target different from source.userId rejected without state mutation', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate({ target: 'user-9', source: src() }));
  assert.equal(r.accepted, false, 'target not source-owner rejected');
  assert.equal(init.list().length, 0, 'no state mutation');
});

test('R2: private conversation source must be the key owner', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate({
    key: 'private:12345678',
    source: { key: 'private:12345678', userId: 'user-1', messageId: 'po1', text: 'hi there', time: T0 },
    target: 'user-1',
  }));
  assert.equal(r.accepted, false, 'non-owner private source rejected');
  assert.equal(init.list().length, 0, 'no state mutation');
});

test('R2: normal valid followup still usable', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate());
  assert.equal(r.accepted, true);
});

test('R3: delivered same source+kind+target not re-proposed before reopen', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate());
  ck.advance(3600_000);
  const res = init.reserve(r.id, host());
  init.ack(res.handle, { status: 'delivered' });
  const dup = init.propose(followupCandidate());
  assert.equal(dup.accepted, false, 'duplicate rejected after delivery');
  assert.equal(init.list().filter((p) => p.status === 'pending').length, 0, 'no new pending');
});

test('R3: delivered same source not re-proposed after reopen', () => {
  const ck = clock();
  const dir = makeTmp(); const file = path.join(dir, 'init.json');
  const a = fresh(file, ck);
  const r = a.propose(followupCandidate());
  ck.advance(3600_000);
  const res = a.reserve(r.id, host());
  a.ack(res.handle, { status: 'delivered' });
  a.flush();
  const b = fresh(file, ck);
  const dup = b.propose(followupCandidate());
  assert.equal(dup.accepted, false, 'duplicate rejected after reopen');
  assert.equal(b.list().filter((p) => p.status === 'pending').length, 0, 'no new pending after reopen');
});

test('R3: distinct real source can still be proposed', () => {
  const ck = clock();
  const init = fresh(null, ck);
  init.propose(followupCandidate());
  const r2 = init.propose(followupCandidate({ source: src('other-1') }));
  assert.equal(r2.accepted, true, 'distinct source accepted');
});

test('R3: ids do not collide after restart at same clock', () => {
  const ck = clock();
  const dir = makeTmp(); const file = path.join(dir, 'init.json');
  const a = fresh(file, ck);
  const r1 = a.propose(followupCandidate());
  a.flush();
  const b = fresh(file, ck);
  const r2 = b.propose(followupCandidate({ source: src('z2') }));
  assert.notEqual(r1.id, r2.id, 'ids unique across restart');
});

test('R3: get/list do not expose reservation.handle', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate());
  ck.advance(3600_000);
  init.reserve(r.id, host());
  const g = init.get(r.id);
  assert.equal(g.reservation?.handle, undefined, 'no handle in get');
  const l = init.list().find((p) => p.id === r.id);
  assert.equal(l.reservation?.handle, undefined, 'no handle in list');
});

test('R4: omitted platform capability does not authorize cold/new-topic', () => {
  const ck = clock();
  const init = fresh(null, ck, { maxQueue: 8 });
  const r = init.propose(followupCandidate({ kind: 'cold', source: src('c9'), content: 'new relevant topic' }));
  assert.equal(r.accepted, false, 'omitted capability must not authorize');
  assert.equal(r.status, 'unavailable');
});

test('R4: reserve before dueAt is rejected (not sendable early)', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate());
  const res = init.reserve(r.id, host());
  assert.equal(res.ok, false, 'early reserve rejected');
  assert.equal(res.reason, 'not-due');
});

test('R4: held proposal is never reauthorized', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate());
  ck.advance(3600_000);
  const res = init.reserve(r.id, host());
  init.ack(res.handle, { status: 'unknown' });
  const g = init.recheck(r.id, host());
  assert.equal(g.ok, false);
  assert.equal(g.reason, 'held');
  assert.equal(init.reserve(r.id, host()).ok, false, 'held cannot be reserved again');
});

test('R4: reserved pre-send recheck via capability succeeds when valid', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate());
  ck.advance(3600_000);
  const res = init.reserve(r.id, host());
  const rs = init.recheckSend(res.handle, host());
  assert.equal(rs.ok, true, 'owned reserved pre-send recheck ok');
});

test('R4: mute and source recall after reserve fail pre-send recheck', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate());
  ck.advance(3600_000);
  const res = init.reserve(r.id, host());
  const mute = init.recheckSend(res.handle, host({ mode: 'mute' }));
  assert.equal(mute.ok, false);
  assert.equal(mute.reason, 'mode-mute');
  init.recall(r.id);
  assert.equal(init.recheckSend(res.handle, host()).ok, false, 'recall blocks pre-send');
  assert.equal(init.readiness(r.id, host()).ok, false, 'recalled source not sendable');
  const r2 = init.propose(followupCandidate({ source: src('rc2') }));
  init.recall(r2.id);
  assert.equal(init.readiness(r2.id, host()).reason, 'source-invalid', 'recall stops proposal');
});

test('R4: expiry after reserve fails pre-send recheck', () => {
  const ck = clock();
  const init = fresh(null, ck);
  const r = init.propose(followupCandidate({ dueAt: T0, expiresAt: T0 + 5000, source: src('exp1') }));
  const res = init.reserve(r.id, host());
  ck.advance(10_000);
  const rs = init.recheckSend(res.handle, host());
  assert.equal(rs.ok, false);
  assert.equal(rs.reason, 'expired');
});

test('R5: initiative corrupt-shape preserved, degraded/writable exposed', () => {
  const ck = clock();
  const dir = makeTmp(); const file = path.join(dir, 'init.json');
  fs.writeFileSync(file, '{ not valid json', { mode: 0o600 });
  const before = fs.readFileSync(file, 'utf8');
  const init = fresh(file, ck);
  assert.equal(init.degraded, true);
  assert.equal(init.writable, false, 'writable exposed false');
  init.flush();
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'corrupt file not overwritten');
});

test('R5: reservation on reopen holds safely (not re-sent)', () => {
  const ck = clock();
  const dir = makeTmp(); const file = path.join(dir, 'init.json');
  const a = fresh(file, ck);
  const r = a.propose(followupCandidate());
  ck.advance(3600_000);
  a.reserve(r.id, host()); // status reserved; simulates crash before ACK
  a.flush();
  const b = fresh(file, ck);
  assert.equal(b.get(r.id).status, 'held', 'reserved-on-restart holds safely');
  assert.equal(b.nextDue(), null, 'not re-sent');
});

test('R5: reserve fails closed when reservation cannot be persisted', () => {
  const ck = clock();
  const dir = makeTmp(); const sub = path.join(dir, 'sub'); fs.mkdirSync(sub);
  const file = path.join(sub, 'init.json');
  const init = fresh(file, ck);
  const r = init.propose(followupCandidate());
  ck.advance(3600_000);
  fs.chmodSync(sub, 0o500);
  const res = init.reserve(r.id, host());
  fs.chmodSync(sub, 0o700);
  assert.equal(res.ok, false, 'reserve not authorized when not durable');
});

test('R5: ack cannot claim durable delivery when commit fails', () => {
  const ck = clock();
  const dir = makeTmp(); const sub = path.join(dir, 'sub'); fs.mkdirSync(sub);
  const file = path.join(sub, 'init.json');
  const init = fresh(file, ck);
  const r = init.propose(followupCandidate());
  ck.advance(3600_000);
  const res = init.reserve(r.id, host());
  fs.chmodSync(sub, 0o500);
  const ack = init.ack(res.handle, { status: 'delivered' });
  fs.chmodSync(sub, 0o700);
  assert.notEqual(ack.delivered, true, 'no durable delivery claim on failed commit');
  assert.ok(!init.history().includes(r.id), 'not recorded delivered');
});

test('R6: initiative bounds total proposals (fail-closed capacity)', () => {
  const ck = clock();
  const init = fresh(null, ck, { maxQueue: 8, maxTotal: 2, platformSupportsProactive: true });
  init.propose(followupCandidate({ source: src('b1') }));
  init.propose(followupCandidate({ source: src('b2') }));
  const r = init.propose(followupCandidate({ source: src('b3') }));
  assert.equal(r.accepted, false, 'capacity fail-closed');
  assert.equal(r.reason, 'capacity');
});

// ===================== B/C REGRESSION (fail rev-02 code) =====================

function wp(file, proposals, seq = 1, history = []) {
  fs.writeFileSync(file, JSON.stringify({ version: 1, seq, proposals, history }), { mode: 0o600 });
}
function gp(over = {}) {
  const source = { key: GROUP, userId: 'user-1', messageId: 's1', text: 'follow up', time: T0, recalled: false, ...(over.source || {}) };
  const target = over.target ?? source.userId;
  const kind = over.kind ?? 'followup';
  const key = over.key ?? source.key;
  const logicalId = over.logicalId ?? [source.key, source.userId, source.messageId, kind, target].join('|');
  return {
    id: over.id ?? 'init-1', logicalId, key, target, kind, source,
    content: over.content ?? 'How did it go?', dueAt: over.dueAt ?? T0, expiresAt: over.expiresAt ?? T0 + 86400000,
    reason: over.reason ?? 'unresolved', status: over.status ?? 'pending', createdAt: over.createdAt ?? T0,
    deliveredAt: over.deliveredAt ?? null, reservedAt: over.reservedAt ?? null,
  };
}

test('B: lifecycle mutations report not-persisted on write failure (cancel/recall/ack-unknown)', () => {
  const ck = clock();
  const dir = makeTmp(); const sub = path.join(dir, 'sub'); fs.mkdirSync(sub);
  const file = path.join(sub, 'init.json');
  const init = fresh(file, ck);
  const r1 = init.propose(followupCandidate({ source: src('L1') }));
  const r2 = init.propose(followupCandidate({ source: src('L2') }));
  const r3 = init.propose(followupCandidate({ source: src('L3') }));
  ck.advance(3600_000);
  const res3 = init.reserve(r3.id, host());
  fs.chmodSync(sub, 0o500);
  const cr = init.cancel(r1.id, 'drop');
  const rec = init.recall(r2.id);
  const ack = init.ack(res3.handle, { status: 'unknown' });
  fs.chmodSync(sub, 0o700);
  assert.equal(cr.persisted, false, 'cancel reports not-persisted');
  assert.equal(rec.persisted, false, 'recall reports not-persisted');
  assert.equal(ack.persisted, false, 'ack-unknown reports not-persisted');
});

test('B: delivered history survives immediate reopen (no extra flush)', () => {
  const ck = clock();
  const dir = makeTmp(); const file = path.join(dir, 'init.json');
  const a = fresh(file, ck);
  const r = a.propose(followupCandidate());
  ck.advance(3600_000);
  const res = a.reserve(r.id, host());
  const ack = a.ack(res.handle, { status: 'delivered' });
  assert.equal(ack.delivered, true);
  assert.equal(ack.persisted, true);
  const b = fresh(file, ck); // immediate reopen: delivered history must already be durable
  assert.ok(b.history().includes(r.id), 'delivered id in history after reopen');
  assert.equal(b.get(r.id).status, 'delivered');
});

test('C: persisted wrong key fails closed (no unsafe proposal published)', () => {
  const ck = clock();
  const dir = makeTmp(); const file = path.join(dir, 'init.json');
  wp(file, [gp({ key: 'group:99999' })]); // key != source.key
  const init = fresh(file, ck);
  assert.equal(init.degraded, true, 'wrong key degrades load');
  assert.equal(init.list().length, 0, 'no unsafe proposal published');
});

test('C: persisted wrong target / private non-owner / bad logicalId / duplicate id each fail closed', () => {
  const ck = clock();
  const dir = makeTmp();
  const f1 = path.join(dir, 'i1.json'); wp(f1, [gp({ target: 'user-9' })]);
  assert.equal(fresh(f1, ck).degraded, true, 'wrong target degrades');
  assert.equal(fresh(f1, ck).list().length, 0);
  const f2 = path.join(dir, 'i2.json');
  wp(f2, [gp({ key: 'private:12345678', source: { key: 'private:12345678', userId: 'user-1', messageId: 'p1', text: 'hi', time: T0 } })]);
  assert.equal(fresh(f2, ck).degraded, true, 'private non-owner degrades');
  assert.equal(fresh(f2, ck).list().length, 0);
  const f3 = path.join(dir, 'i3.json'); wp(f3, [gp({ logicalId: 'tampered' })]);
  assert.equal(fresh(f3, ck).degraded, true, 'bad logicalId degrades');
  assert.equal(fresh(f3, ck).list().length, 0);
  const f4 = path.join(dir, 'i4.json');
  wp(f4, [gp({ id: 'init-1', source: { ...gp().source, messageId: 'd1' } }), gp({ id: 'init-1', source: { ...gp().source, messageId: 'd2' } })]);
  assert.equal(fresh(f4, ck).degraded, true, 'duplicate id degrades');
  assert.equal(fresh(f4, ck).list().length, 0);
});

test('C: same valid file reopens and remains useful', () => {
  const ck = clock();
  const dir = makeTmp(); const file = path.join(dir, 'init.json');
  wp(file, [gp()]);
  const init = fresh(file, ck);
  assert.equal(init.degraded, false, 'valid file loads');
  assert.equal(init.list().length, 1);
  const res = init.reserve('init-1', host());
  assert.equal(res.ok, true, 'loaded proposal remains usable');
});
