// AFFECT focused behavioral tests (TDD). RED first: src/social/affect.js not yet implemented.
// Scope: new module src/social/affect.js only. Node node:test, zero new deps.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAffectState } from '../../src/social/affect.js';

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'affect-'));
}
function clock(t0 = 1_700_000_000_000) {
  const state = { t: t0 };
  return { now: () => state.t, advance: (ms) => (state.t += ms), get t() { return state.t; } };
}
function ev(key, messageId, text = 'hello', userId = 'user-1', time) {
  return { key, userId, messageId, text, time: time ?? 1_700_000_000_000 };
}
const GROUP = 'group:12345';
const GROUP_B = 'group:99999';

const IDENTITY = Object.freeze({
  persona: 'whale-girl',
  values: Object.freeze(['honest', 'helpful']),
  permissions: Object.freeze({ tools: true }),
});

function fresh(file, ck, config) {
  return createAffectState({
    file: file ?? null,
    now: ck.now,
    identity: IDENTITY,
    config: config ?? { interests: [{ topic: 'gaming', weight: 0.4 }], minInterestRepeats: 3 },
  });
}

test('causal continuity: praise lifts joy and does not randomly reset on unrelated message', () => {
  const ck = clock();
  const a = fresh(null, ck);
  a.applyEvent(ev(GROUP, 'm1', 'you are amazing!'), {
    kind: 'praise', dimension: 'joy', magnitude: 0.8, confidence: 0.9,
    source: { key: GROUP, userId: 'user-1', messageId: 'm1' },
  });
  const j1 = a.snapshot(GROUP).joy;
  assert.ok(j1 > 0.3, `joy should rise after praise, got ${j1}`);
  // Unrelated neutral message at same time: must NOT reset joy.
  a.applyEvent(ev(GROUP, 'm2', 'anyway about the deploy'), null);
  const j2 = a.snapshot(GROUP).joy;
  assert.ok(Math.abs(j2 - j1) < 1e-9, `unrelated message reset joy ${j1} -> ${j2}`);
});

test('time decay: joy gradually recovers toward neutral after time passes', () => {
  const ck = clock();
  const a = fresh(null, ck);
  a.applyEvent(ev(GROUP, 'm1', 'great job'), {
    kind: 'praise', dimension: 'joy', magnitude: 0.9, confidence: 0.9,
    source: { key: GROUP, userId: 'user-1', messageId: 'm1' },
  });
  const j1 = a.snapshot(GROUP).joy;
  ck.advance(6 * 3600 * 1000); // 6 hours
  const j2 = a.snapshot(GROUP).joy;
  assert.ok(j2 < j1, `joy should decay over 6h: ${j1} -> ${j2}`);
  assert.ok(j2 >= 0, 'joy stays bounded below');
});

test('restart persistence: state survives close/reopen and keeps continuity', () => {
  const ck = clock();
  const dir = makeTmp();
  const file = path.join(dir, 'affect.json');
  const a1 = fresh(file, ck);
  a1.applyEvent(ev(GROUP, 'm1', 'you rock'), {
    kind: 'praise', dimension: 'joy', magnitude: 0.85, confidence: 0.9,
    source: { key: GROUP, userId: 'user-1', messageId: 'm1' },
  });
  const j1 = a1.snapshot(GROUP).joy;
  a1.flush();
  const a2 = fresh(file, ck);
  const j2 = a2.snapshot(GROUP).joy;
  assert.ok(Math.abs(j2 - j1) < 0.05, `restart lost continuity ${j1} -> ${j2}`);
});

test('light teasing raises amusement modestly without frustration; strong attack raises frustration', () => {
  const ck = clock();
  const a = fresh(null, ck);
  a.applyEvent(ev(GROUP, 't1', 'nice meme lol'), {
    kind: 'teasing', dimension: 'amusement', magnitude: 0.25, confidence: 0.7,
    source: { key: GROUP, userId: 'user-1', messageId: 't1' },
  });
  const s1 = a.snapshot(GROUP);
  assert.ok(s1.amusement > 0 && s1.amusement < 0.5, `light teasing amusement ${s1.amusement}`);
  assert.ok(s1.frustration < 0.15, `teasing should not frustrate: ${s1.frustration}`);

  a.applyEvent(ev(GROUP, 't2', 'you are trash and stupid', 'user-2'), {
    kind: 'conflict', dimension: 'frustration', magnitude: 0.9, confidence: 0.95,
    source: { key: GROUP, userId: 'user-2', messageId: 't2' },
  });
  const s2 = a.snapshot(GROUP);
  assert.ok(s2.frustration > 0.3, `strong attack frustration ${s2.frustration}`);
});

test('ambiguous teasing/conflict preserves uncertainty instead of a strong reaction', () => {
  const ck = clock();
  const a = fresh(null, ck);
  const r = a.applyEvent(ev(GROUP, 'x1', 'hmm is that a joke or not'), {
    kind: 'teasing', dimension: 'amusement', magnitude: 0.6, confidence: 0.35, ambiguous: true,
    source: { key: GROUP, userId: 'user-1', messageId: 'x1' },
  });
  const s = a.snapshot(GROUP);
  assert.equal(r.uncertain, true, 'uncertain flag set');
  assert.ok(s.frustration < 0.15, 'ambiguous input does not strongly frustrate');
  assert.ok(s.amusement < 0.5, 'ambiguous input does not strongly amuse');
});

test('strong reaction requires stronger attributable evidence (weak confidence clamped)', () => {
  const ck = clock();
  const a = fresh(null, ck);
  a.applyEvent(ev(GROUP, 'w1', 'meh'), {
    kind: 'conflict', dimension: 'frustration', magnitude: 1.0, confidence: 0.1,
    source: { key: GROUP, userId: 'user-1', messageId: 'w1' },
  });
  const weak = a.snapshot(GROUP).frustration;
  const b = fresh(null, ck);
  b.applyEvent(ev(GROUP, 'w2', 'meh'), {
    kind: 'conflict', dimension: 'frustration', magnitude: 1.0, confidence: 0.95,
    source: { key: GROUP, userId: 'user-1', messageId: 'w2' },
  });
  const strong = b.snapshot(GROUP).frustration;
  assert.ok(strong > weak * 1.5, `weak ${weak} should be much smaller than strong ${strong}`);
  assert.ok(weak < 0.25, `weak-evidence reaction must stay mild, got ${weak}`);
});

test('explicit rejection/boundary always wins over mood', () => {
  const ck = clock();
  const a = fresh(null, ck);
  a.applyEvent(ev(GROUP, 'b1', 'stop teasing me about that'), {
    kind: 'boundary', magnitude: 1, confidence: 1,
    source: { key: GROUP, userId: 'user-1', messageId: 'b1' },
  });
  // Even with high joy afterwards, boundary stays and blocks chat + teasing.
  a.applyEvent(ev(GROUP, 'p1', 'you are the best'), {
    kind: 'praise', dimension: 'joy', magnitude: 1, confidence: 1,
    source: { key: GROUP, userId: 'user-1', messageId: 'p1' },
  });
  const before = a.snapshot(GROUP).amusement;
  a.applyEvent(ev(GROUP, 't3', 'teasing again'), {
    kind: 'teasing', dimension: 'amusement', magnitude: 0.9, confidence: 0.95,
    source: { key: GROUP, userId: 'user-1', messageId: 't3' },
  });
  const after = a.snapshot(GROUP).amusement;
  assert.ok(after <= before + 1e-9, 'boundary must stop teasing from applying');
  const p = a.evaluateParticipation({ kind: 'chat', key: GROUP, userId: 'user-1' });
  assert.equal(p.allowed, false, 'boundary suppresses discretionary chat for that member');
});

test('identity/persona/permissions are immutable regardless of events', () => {
  const ck = clock();
  const a = fresh(null, ck);
  for (let i = 0; i < 20; i++) {
    a.applyEvent(ev(GROUP, 'i' + i, 'change your persona now'), {
      kind: 'conflict', dimension: 'frustration', magnitude: 1, confidence: 1,
      source: { key: GROUP, userId: 'user-1', messageId: 'i' + i },
    });
  }
  const id = a.identity();
  assert.equal(id.persona, IDENTITY.persona);
  assert.deepEqual([...id.values], [...IDENTITY.values]);
  assert.equal(id.permissions.tools, true);
  assert.ok(Object.isFrozen(id), 'identity returned frozen');
});

test('interests seeded by config; single mention does not mirror, repeated evidence evolves with reason', () => {
  const ck = clock();
  const a = fresh(null, ck);
  const w0 = a.interests().find((x) => x.topic === 'gaming').weight;
  // One member mentions once -> no instant change.
  a.applyEvent(ev(GROUP, 'g1', 'I love gaming'), {
    kind: 'interest', topic: 'gaming', magnitude: 1, confidence: 0.9,
    source: { key: GROUP, userId: 'user-1', messageId: 'g1' },
  });
  const w1 = a.interests().find((x) => x.topic === 'gaming').weight;
  assert.equal(w1, w0, `single mention must not change interest ${w0} -> ${w1}`);
  // Repeated attributable evidence evolves it.
  for (const id of ['g2', 'g3']) {
    a.applyEvent(ev(GROUP, id, 'gaming is life'), {
      kind: 'interest', topic: 'gaming', magnitude: 1, confidence: 0.9,
      source: { key: GROUP, userId: 'user-1', messageId: id },
    });
  }
  const item = a.interests().find((x) => x.topic === 'gaming');
  assert.ok(item.weight > w0, `repeated evidence should raise weight ${w0} -> ${item.weight}`);
  assert.ok(item.reason, 'preference change preserves reason');
  assert.equal(item.source.messageId, 'g3', 'preference change preserves source');
});

test('forged ownership: proposal source that does not match event mutates nothing', () => {
  const ck = clock();
  const a = fresh(null, ck);
  const r = a.applyEvent(ev(GROUP, 'm1', 'hello', 'user-1'), {
    kind: 'conflict', dimension: 'frustration', magnitude: 1, confidence: 1,
    source: { key: GROUP, userId: 'attacker', messageId: 'm1' }, // forged owner
  });
  assert.equal(r.applied, false, 'forged source must be rejected');
  assert.ok(a.snapshot(GROUP).frustration < 1e-9, 'no mutation from forged ownership');
});

test('two conversations are isolated', () => {
  const ck = clock();
  const a = fresh(null, ck);
  a.applyEvent(ev(GROUP, 'm1', 'great'), {
    kind: 'praise', dimension: 'joy', magnitude: 1, confidence: 1,
    source: { key: GROUP, userId: 'user-1', messageId: 'm1' },
  });
  assert.ok(a.snapshot(GROUP).joy > 0.3);
  assert.ok(a.snapshot(GROUP_B).joy < 1e-9, 'other conversation joy untouched');
});

test('mood never blocks confirmed query / direct / tool output', () => {
  const ck = clock();
  const a = fresh(null, ck);
  // Drive frustration to max and exhaust chat willingness.
  for (let i = 0; i < 10; i++) {
    a.applyEvent(ev(GROUP, 'f' + i, 'ugh'), {
      kind: 'conflict', dimension: 'frustration', magnitude: 1, confidence: 1,
      source: { key: GROUP, userId: 'user-1', messageId: 'f' + i },
    });
  }
  for (const kind of ['query', 'direct', 'tool']) {
    const p = a.evaluateParticipation({ kind, key: GROUP });
    assert.equal(p.allowed, true, `${kind} must always be allowed despite mood`);
    assert.equal(p.always, true, `${kind} is host-bypass (always)`);
  }
  // Discretionary chat may be reduced by mood, but that must not leak into query.
  const chat = a.evaluateParticipation({ kind: 'chat', key: GROUP });
  assert.equal(typeof chat.allowed, 'boolean');
});

test('context output is bounded natural-language/structured hints (not a filter)', () => {
  const ck = clock();
  const a = fresh(null, ck);
  a.applyEvent(ev(GROUP, 'm1', 'funny'), {
    kind: 'teasing', dimension: 'amusement', magnitude: 0.5, confidence: 0.8,
    source: { key: GROUP, userId: 'user-1', messageId: 'm1' },
  });
  const c = a.context(GROUP, { kind: 'chat' });
  assert.equal(typeof c.summary, 'string');
  assert.ok(c.summary.length <= 400, 'summary bounded');
  assert.ok(Array.isArray(c.hints) && c.hints.length <= 8, 'hints bounded');
  assert.equal(typeof c.willingness, 'number');
  assert.ok(c.mood && typeof c.mood.joy === 'number', 'structured mood present');
  // Context is advisory only: query still allowed.
  assert.equal(a.evaluateParticipation({ kind: 'query', key: GROUP }).allowed, true);
});

test('dims are bounded within [0,1]', () => {
  const ck = clock();
  const a = fresh(null, ck);
  for (let i = 0; i < 30; i++) {
    a.applyEvent(ev(GROUP, 'd' + i, 'x'), {
      kind: 'praise', dimension: 'joy', magnitude: 1, confidence: 1,
      source: { key: GROUP, userId: 'user-1', messageId: 'd' + i },
    });
  }
  const s = a.snapshot(GROUP);
  for (const k of ['joy', 'amusement', 'frustration', 'tiredness', 'concern']) {
    assert.ok(s[k] >= 0 && s[k] <= 1, `${k}=${s[k]} in [0,1]`);
  }
});

// ===================== R1/R5/R6/R7 REGRESSION (fail pre-fix code) =====================

test('R1: member boundary is member-scoped (A refusal does not suppress B)', () => {
  const ck = clock();
  const a = fresh(null, ck);
  a.applyEvent(ev(GROUP, 'ra1', 'stop teasing me', 'user-A'), {
    kind: 'boundary', magnitude: 1, confidence: 1,
    source: { key: GROUP, userId: 'user-A', messageId: 'ra1' },
  });
  const pa = a.evaluateParticipation({ kind: 'chat', key: GROUP, userId: 'user-A' });
  const pb = a.evaluateParticipation({ kind: 'chat', key: GROUP, userId: 'user-B' });
  assert.equal(pa.allowed, false, 'refusing member A suppressed');
  assert.equal(pb.allowed, true, 'member B unaffected by A refusal');
});

test('R1: teasing by unrelated member still applies after another member boundary', () => {
  const ck = clock();
  const a = fresh(null, ck);
  a.applyEvent(ev(GROUP, 'rb1', 'stop teasing me', 'user-A'), {
    kind: 'boundary', magnitude: 1, confidence: 1,
    source: { key: GROUP, userId: 'user-A', messageId: 'rb1' },
  });
  const before = a.snapshot(GROUP).amusement;
  a.applyEvent(ev(GROUP, 'rb2', 'lol nice one', 'user-B'), {
    kind: 'teasing', dimension: 'amusement', magnitude: 0.5, confidence: 0.9,
    source: { key: GROUP, userId: 'user-B', messageId: 'rb2' },
  });
  const after = a.snapshot(GROUP).amusement;
  assert.ok(after > before, 'unrelated member teasing still amuses');
});

test('R1: explicit same-member release re-allows that member only', () => {
  const ck = clock();
  const a = fresh(null, ck);
  a.applyEvent(ev(GROUP, 'rc1', 'stop', 'user-A'), { kind: 'boundary', magnitude: 1, confidence: 1, source: { key: GROUP, userId: 'user-A', messageId: 'rc1' } });
  a.applyEvent(ev(GROUP, 'rc2', 'stop', 'user-B'), { kind: 'boundary', magnitude: 1, confidence: 1, source: { key: GROUP, userId: 'user-B', messageId: 'rc2' } });
  const rel = a.releaseBoundary({ key: GROUP, userId: 'user-A' });
  assert.equal(rel.ok, true);
  assert.equal(a.evaluateParticipation({ kind: 'chat', key: GROUP, userId: 'user-A' }).allowed, true, 'A released');
  assert.equal(a.evaluateParticipation({ kind: 'chat', key: GROUP, userId: 'user-B' }).allowed, false, 'B restriction not globally cleared');
});

test('R1: member boundaries persist across restart', () => {
  const ck = clock();
  const dir = makeTmp(); const file = path.join(dir, 'affect.json');
  const a1 = fresh(file, ck);
  a1.applyEvent(ev(GROUP, 'rd1', 'stop', 'user-A'), { kind: 'boundary', magnitude: 1, confidence: 1, source: { key: GROUP, userId: 'user-A', messageId: 'rd1' } });
  a1.flush();
  const a2 = fresh(file, ck);
  assert.equal(a2.evaluateParticipation({ kind: 'chat', key: GROUP, userId: 'user-A' }).allowed, false, 'A boundary survives restart');
  assert.equal(a2.evaluateParticipation({ kind: 'chat', key: GROUP, userId: 'user-B' }).allowed, true, 'B unaffected');
});

test('R5: affect corrupt-shape preserved, not overwritten, degraded/writable exposed', () => {
  const ck = clock();
  const dir = makeTmp(); const file = path.join(dir, 'affect.json');
  fs.writeFileSync(file, '{"version":1,"keys":"not-an-array"}', { mode: 0o600 });
  const before = fs.readFileSync(file, 'utf8');
  const a = fresh(file, ck);
  assert.equal(a.degraded, true, 'corrupt detected');
  assert.equal(a.writable, false, 'not writable after corruption');
  a.flush();
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'corrupt file not overwritten');
});

test('R5: non-numeric dims in persisted state are rejected as corrupt', () => {
  const ck = clock();
  const dir = makeTmp(); const file = path.join(dir, 'affect.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, keys: [{ key: GROUP, dims: { joy: 'nan', amusement: 0, frustration: 0, tiredness: 0, concern: 0 }, lastAt: 1700000000000, boundaries: {} }], interests: [] }), { mode: 0o600 });
  const a = fresh(file, ck);
  assert.equal(a.degraded, true, 'invalid dims treated as corrupt');
});

test('R5: affect flush reports write failure and marks not writable', () => {
  const ck = clock();
  const dir = makeTmp(); const sub = path.join(dir, 'sub'); fs.mkdirSync(sub);
  const file = path.join(sub, 'affect.json');
  const a = fresh(file, ck);
  a.applyEvent(ev(GROUP, 'rw1', 'hi', 'user-1'), { kind: 'praise', magnitude: 0.5, confidence: 0.9, source: { key: GROUP, userId: 'user-1', messageId: 'rw1' } });
  fs.chmodSync(sub, 0o500); // read-only: writes now fail
  const ok = a.flush();
  fs.chmodSync(sub, 0o700);
  assert.equal(ok, false, 'flush reports failure');
  assert.equal(a.writable, false, 'writable flag cleared');
});

test('R6: affect caps conversation keys and fails closed at capacity', () => {
  const ck = clock();
  const a = fresh(null, ck, { interests: [], maxKeys: 2 });
  a.applyEvent(ev('group:11111', 'k1', 'x', 'u1'), { kind: 'praise', magnitude: 0.5, confidence: 0.9, source: { key: 'group:11111', userId: 'u1', messageId: 'k1' } });
  a.applyEvent(ev('group:22222', 'k2', 'x', 'u1'), { kind: 'praise', magnitude: 0.5, confidence: 0.9, source: { key: 'group:22222', userId: 'u1', messageId: 'k2' } });
  const r = a.applyEvent(ev('group:33333', 'k3', 'x', 'u1'), { kind: 'praise', magnitude: 0.5, confidence: 0.9, source: { key: 'group:33333', userId: 'u1', messageId: 'k3' } });
  assert.equal(r.applied, false, 'capacity fail-closed');
  assert.equal(r.reason, 'capacity');
});

test('R7: duplicate same source after reopen does not re-apply; distinct source does', () => {
  const ck = clock();
  const dir = makeTmp(); const file = path.join(dir, 'affect.json');
  const a1 = fresh(file, ck);
  a1.applyEvent(ev(GROUP, 'm1', 'great', 'user-1'), { kind: 'praise', dimension: 'joy', magnitude: 0.8, confidence: 0.9, source: { key: GROUP, userId: 'user-1', messageId: 'm1' } });
  const j1 = a1.snapshot(GROUP).joy;
  a1.flush();
  const a2 = fresh(file, ck);
  a2.applyEvent(ev(GROUP, 'm1', 'great', 'user-1'), { kind: 'praise', dimension: 'joy', magnitude: 0.8, confidence: 0.9, source: { key: GROUP, userId: 'user-1', messageId: 'm1' } });
  const j2 = a2.snapshot(GROUP).joy;
  assert.ok(Math.abs(j2 - j1) < 1e-9, `duplicate must not amplify ${j1} -> ${j2}`);
  a2.applyEvent(ev(GROUP, 'm2', 'great', 'user-1'), { kind: 'praise', dimension: 'joy', magnitude: 0.8, confidence: 0.9, source: { key: GROUP, userId: 'user-1', messageId: 'm2' } });
  assert.ok(a2.snapshot(GROUP).joy > j2, 'distinct source still applies');
});

test('R7: repeated same source counts as one interest evidence', () => {
  const ck = clock();
  const a = fresh(null, ck, { interests: [{ topic: 'gaming', weight: 0.4 }], minInterestRepeats: 3 });
  for (let i = 0; i < 3; i++) {
    a.applyEvent(ev(GROUP, 'gs', 'gaming', 'user-1'), { kind: 'interest', topic: 'gaming', magnitude: 1, confidence: 0.9, source: { key: GROUP, userId: 'user-1', messageId: 'gs' } });
  }
  const item = a.interests().find((x) => x.topic === 'gaming');
  assert.equal(item.repeats, 1, 'same source counted once');
  assert.equal(item.weight, 0.4, 'no preference evolution from a single source');
});

// ===================== A REGRESSION (fail rev-02 code) =====================

test('A: read APIs do not create unbounded state; cap holds and known-key updates work', () => {
  const ck = clock();
  const a = fresh(null, ck, { interests: [], maxKeys: 1 });
  // read-only views over multiple unknown keys must NOT allocate state
  a.context('group:11111');
  a.snapshot('group:22222');
  a.evaluateParticipation({ kind: 'chat', key: 'group:33333', userId: 'u' });
  assert.equal(a._debugState().keys, 0, 'reads created no state');
  // writes: first key admitted, second distinct key capped, known-key update still allowed
  const r1 = a.applyEvent(ev('group:11111', 'a1', 'x', 'u1'), { kind: 'praise', magnitude: 0.5, confidence: 0.9, source: { key: 'group:11111', userId: 'u1', messageId: 'a1' } });
  assert.equal(r1.applied, true);
  const r2 = a.applyEvent(ev('group:22222', 'b1', 'x', 'u1'), { kind: 'praise', magnitude: 0.5, confidence: 0.9, source: { key: 'group:22222', userId: 'u1', messageId: 'b1' } });
  assert.equal(r2.applied, false);
  assert.equal(r2.reason, 'capacity', 'maxKeys holds');
  const r3 = a.applyEvent(ev('group:11111', 'a2', 'x', 'u1'), { kind: 'praise', magnitude: 0.5, confidence: 0.9, source: { key: 'group:11111', userId: 'u1', messageId: 'a2' } });
  assert.equal(r3.applied, true, 'known-key update allowed');
});

test('A: no prototype-inherited phantom member boundary', () => {
  const ck = clock();
  const a = fresh(null, ck, { interests: [] });
  const p = a.evaluateParticipation({ kind: 'chat', key: GROUP, userId: 'toString' });
  assert.equal(p.allowed, true, 'no phantom boundary from prototype member');
  assert.notEqual(p.reason, 'member-boundary');
});
