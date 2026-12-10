// src/social/affect.js — continuous, event-driven emotional state + stable preferences/interests.
//
// Contract (integration): factory createAffectState({file, fsImpl, now, log, identity, config}).
// Source events use the EXACT shape {key, userId, messageId, text, time}. Structured labels are
// UNTRUSTED proposals bound to those sources; a forged owner never mutates state. Observations are
// IDEMPOTENT by source identity (key|messageId): a replayed event never re-applies emotional/interest
// change; a conflicting duplicate ownership is rejected.
//
// Bounded dims (joy, amusement, frustration, tiredness, concern) in [0,1], event-dependent magnitude,
// continuous hold + gradual time recovery; unrelated messages never reset. Strong reactions need
// stronger attributable evidence; ambiguity preserved as uncertainty. Explicit rejection/boundary
// ALWAYS wins and is MEMBER-SCOPED (A's refusal never suppresses B; same-member release only). Core
// identity immutable. Interests seeded by config, evolving only with attributable repeated evidence.
//
// READ paths (context/snapshot/evaluateParticipation) NEVER allocate state: unbounded keys cannot be
// created by reads; maxKeys admits only writes. Boundary maps are null-prototype + own-property so a
// member id like "toString" can never resolve to an inherited phantom boundary. Bounded, schema-
// validated, atomic 0600 JSON persistence via local-commit.js (fsync). Corrupt/over-capacity state is
// preserved (never overwritten) and surfaced via degraded/writable. evaluateParticipation({kind}) is
// the host bypass (query/direct/tool/clarify always allowed; only chat is discretionary/member-scoped).
import fs from 'node:fs';
import { commitLocalFile } from '../pipeline/local-commit.js';

const safe = (v) => typeof v === 'string' && v.length > 0 && v.length <= 128 && v === v.trim();
const validKey = (v) => typeof v === 'string' && /^(?:group|private):(?:\d{5,12}|[a-fA-F0-9]{16,64})$/.test(v);
const validOwner = (key, userId) => validKey(key) && safe(userId) && (!key.startsWith('private:') || key.slice(8) === userId);
const clamp01 = (x) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);
const in01 = (x) => Number.isFinite(x) && x >= 0 && x <= 1;
const num = (x) => (Number.isFinite(x) ? x : 0);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

export const DIMENSIONS = Object.freeze(['joy', 'amusement', 'frustration', 'tiredness', 'concern']);
const TAU_H = Object.freeze({ joy: 4, amusement: 4, frustration: 6, tiredness: 3, concern: 5 });
const EFFECTS = Object.freeze({
  praise: { joy: 0.5, amusement: 0.2 },
  teasing: { amusement: 0.35 },
  conflict: { frustration: 0.5, concern: 0.1 },
  attack: { frustration: 0.5, concern: 0.1 },
  correction: { concern: 0.3, tiredness: 0.1 },
  repetition: { tiredness: 0.3 },
});
const STRONG_MAG = 0.6, STRONG_CONF = 0.8, MILD_MAG = 0.2;
const BOUNDARY_KINDS = new Set(['boundary', 'rejection', 'refusal']);
const REASON_MAX = 200;

function emptyDims() { return { joy: 0, amusement: 0, frustration: 0, tiredness: 0, concern: 0 }; }
function validDims(d) { return d && typeof d === 'object' && DIMENSIONS.every((k) => in01(d[k])); }
function neutral() { return { dims: emptyDims(), lastAt: 0, uncertainty: false, boundaries: Object.create(null) }; }

export function createAffectState({ file, fsImpl = fs, now = () => Date.now(), log, identity = {}, config = {} } = {}) {
  const frozenIdentity = Object.freeze({
    persona: identity.persona ?? null,
    values: Object.freeze([...(Array.isArray(identity.values) ? identity.values : [])]),
    permissions: Object.freeze({ ...(identity.permissions && typeof identity.permissions === 'object' ? identity.permissions : {}) }),
  });
  const interestsSeed = Array.isArray(config.interests) ? config.interests : [];
  const minInterestRepeats = Number.isSafeInteger(config.minInterestRepeats) && config.minInterestRepeats > 0 ? config.minInterestRepeats : 3;
  const chatThreshold = Number.isFinite(config.chatThreshold) ? config.chatThreshold : 0.35;
  const maxKeys = Number.isSafeInteger(config.maxKeys) && config.maxKeys > 0 ? config.maxKeys : 200;
  const maxInterests = Number.isSafeInteger(config.maxInterests) && config.maxInterests > 0 ? config.maxInterests : 50;
  const maxEvidence = Number.isSafeInteger(config.maxEvidence) && config.maxEvidence > 0 ? config.maxEvidence : 500;

  const keys = new Map();
  const interests = new Map();
  const seen = new Map();
  let replayBefore = -1;
  let degraded = false;
  let writable = true;

  for (const s of interestsSeed) {
    if (s && safe(s.topic) && interests.size < maxInterests) {
      interests.set(s.topic, { topic: s.topic, weight: clamp01(num(s.weight)), repeats: 0, reason: 'seeded-by-config', source: null });
    }
  }

  function persist() {
    if (!file || !writable || degraded) return false;
    try {
      const payload = {
        version: 1,
        replayBefore,
        keys: [...keys.entries()].map(([key, k]) => ({
          key, dims: { ...k.dims }, lastAt: k.lastAt, uncertainty: k.uncertainty === true,
          boundaries: Object.fromEntries(Object.entries(k.boundaries).map(([u, b]) => [u, { reason: b.reason ?? null, source: b.source ?? null, at: b.at }])),
        })),
        interests: [...interests.values()].map((i) => ({ topic: i.topic, weight: i.weight, repeats: i.repeats, reason: i.reason, source: i.source })),
        seen: [...seen.entries()].map(([k, v]) => ({ k, userId: v.userId, at: v.at })),
      };
      commitLocalFile(file, JSON.stringify(payload), { fsImpl }); // fsync file+dir
      return true;
    } catch (err) {
      writable = false;
      log?.warn?.('affect.persist-failed', { file, error: String(err?.message ?? err) });
      return false;
    }
  }

  function load() {
    if (!file) return;
    try {
      const data = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      if (!data || data.version !== 1) throw new Error('bad-version');
      if (data.replayBefore !== undefined && (!Number.isFinite(data.replayBefore) || data.replayBefore < -1)) throw new Error('bad-replay-cutoff');
      if (!Array.isArray(data.keys) || !Array.isArray(data.interests) || !Array.isArray(data.seen)) throw new Error('bad-shape');
      if (data.keys.length > maxKeys || data.interests.length > maxInterests || data.seen.length > maxEvidence) throw new Error('over-capacity');
      const lk = new Map(), li = new Map(), ls = new Map();
      for (const k of data.keys) {
        if (!k || !validKey(k.key) || !validDims(k.dims) || !Number.isFinite(k.lastAt) || typeof k.uncertainty !== 'boolean') throw new Error('bad-key');
        const b = k.boundaries && typeof k.boundaries === 'object' ? k.boundaries : {};
        const boundaries = Object.create(null);
        for (const [u, bb] of Object.entries(b)) {
          if (!safe(u) || !bb || typeof bb !== 'object' || !Number.isFinite(bb.at)) throw new Error('bad-boundary');
          if (bb.reason != null && (typeof bb.reason !== 'string' || bb.reason.length > REASON_MAX)) throw new Error('bad-boundary-reason');
          if (bb.source != null && (typeof bb.source !== 'object' || (bb.source.messageId != null && !safe(bb.source.messageId)))) throw new Error('bad-boundary-source');
          boundaries[u] = { reason: bb.reason ?? null, source: bb.source ?? null, at: bb.at };
        }
        lk.set(k.key, { dims: { ...emptyDims(), ...k.dims }, lastAt: k.lastAt, uncertainty: k.uncertainty, boundaries });
      }
      for (const it of data.interests) {
        if (!it || !safe(it.topic) || !in01(it.weight) || !Number.isSafeInteger(it.repeats)) throw new Error('bad-interest');
        li.set(it.topic, { topic: it.topic, weight: it.weight, repeats: it.repeats, reason: typeof it.reason === 'string' ? it.reason : 'seeded-by-config', source: it.source && typeof it.source === 'object' ? it.source : null });
      }
      for (const s of data.seen) {
        if (!s || typeof s.k !== 'string' || !safe(s.userId) || !Number.isFinite(s.at)) throw new Error('bad-seen');
        ls.set(s.k, { userId: s.userId, at: s.at });
      }
      // publish atomically only when the whole file is valid
      for (const [key, k] of lk) keys.set(key, k);
      for (const [t, i] of li) interests.set(t, i);
      for (const [k, v] of ls) seen.set(k, v);
      replayBefore = data.replayBefore ?? -1;
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        degraded = true;
        writable = false;
        log?.warn?.('affect.load-failed', { file, error: String(err?.message ?? err), degraded: true });
      }
    }
  }
  load();

  function slot(key) {
    let k = keys.get(key);
    if (!k) { k = { dims: emptyDims(), lastAt: now(), uncertainty: false, boundaries: Object.create(null) }; keys.set(key, k); }
    return k;
  }
  // read-only view: NEVER inserts into keys
  function view(key) {
    const real = validKey(key) ? keys.get(key) : undefined;
    return real || neutral();
  }
  function recover(k, at) {
    const elapsedMs = at - k.lastAt;
    if (elapsedMs <= 0) return;
    const hours = elapsedMs / 3600000;
    for (const d of DIMENSIONS) { k.dims[d] = k.dims[d] * Math.exp(-hours / TAU_H[d]); if (k.dims[d] < 1e-6) k.dims[d] = 0; }
    k.lastAt = at;
  }
  function validEvent(e) { return e && validOwner(e.key, e.userId) && safe(e.messageId) && typeof e.text === 'string' && Number.isFinite(e.time); }
  function boundToSource(event, proposal) {
    if (!proposal || !proposal.source) return true;
    const s = proposal.source;
    return s.key === event.key && s.userId === event.userId && s.messageId === event.messageId;
  }

  function applyEvent(event, proposal = null) {
    if (!validEvent(event)) return { applied: false, reason: 'invalid-event' };
    const seenKey = event.key + '|' + event.messageId;
    const prior = seen.get(seenKey);
    if (prior) {
      if (prior.userId === event.userId) return { applied: false, changed: false, reason: 'duplicate' };
      return { applied: false, changed: false, reason: 'conflicting-ownership' };
    }
    const newKey = !keys.has(event.key);
    if (newKey && keys.size >= maxKeys) return { applied: false, changed: false, reason: 'capacity' };
    if (proposal && !boundToSource(event, proposal)) return { applied: false, reason: 'forged-source' };
    if (event.time <= replayBefore) return { applied: false, changed: false, reason: 'stale-evidence' };

    const at = Number.isFinite(event.time) ? event.time : now();
    const k = slot(event.key);
    recover(k, at);
    const source = { key: event.key, userId: event.userId, messageId: event.messageId, time: at };
    seen.set(seenKey, { userId: event.userId, at });
    if (seen.size > maxEvidence) {
      const oldest = [...seen.entries()].sort((a,b) => a[1].at-b[1].at)[0];
      replayBefore = Math.max(replayBefore, oldest[1].at);
      seen.delete(oldest[0]);
    }

    if (!proposal) return { applied: true, changed: false, dims: { ...k.dims }, uncertain: k.uncertainty, reason: 'unrelated-no-label' };
    const kind = String(proposal.kind ?? '');
    if (BOUNDARY_KINDS.has(kind)) {
      k.boundaries[event.userId] = { reason: String(proposal.reason ?? kind).slice(0, REASON_MAX), source, at };
      return { applied: true, changed: true, dims: { ...k.dims }, uncertain: k.uncertainty, reason: 'boundary-set' };
    }
    if (kind === 'interest') {
      applyInterest(event, proposal, source);
      return { applied: true, changed: true, dims: { ...k.dims }, uncertain: k.uncertainty, reason: 'interest-evidence' };
    }
    const effects = EFFECTS[kind];
    if (!effects) return { applied: true, changed: false, dims: { ...k.dims }, uncertain: k.uncertainty, reason: 'no-dimension-effect' };
    if (kind === 'teasing' && hasOwn(k.boundaries, event.userId)) {
      return { applied: true, changed: false, dims: { ...k.dims }, uncertain: k.uncertainty, reason: 'boundary-preserved' };
    }
    let magnitude = clamp01(num(proposal.magnitude));
    const confidence = clamp01(num(proposal.confidence ?? 1));
    const ambiguous = proposal.ambiguous === true;
    if (magnitude >= STRONG_MAG && confidence < STRONG_CONF) magnitude = MILD_MAG;
    let delta = magnitude * confidence;
    if (ambiguous) { k.uncertainty = true; delta *= 0.3; }
    let changed = false;
    for (const d of Object.keys(effects)) {
      const before = k.dims[d];
      k.dims[d] = clamp01(before + delta * effects[d]);
      if (Math.abs(k.dims[d] - before) > 1e-9) changed = true;
    }
    return { applied: true, changed, dims: { ...k.dims }, uncertain: k.uncertainty, reason: ambiguous ? 'ambiguous-mild' : 'applied' };
  }

  function applyInterest(event, proposal, source) {
    const topic = String(proposal.topic ?? '');
    if (!safe(topic)) return;
    let item = interests.get(topic);
    if (!item) {
      if (interests.size >= maxInterests) return;
      item = { topic, weight: 0, repeats: 0, reason: 'candidate-observed', source: null };
      interests.set(topic, item);
    }
    item.repeats += 1;
    if (item.repeats >= minInterestRepeats) {
      const dir = num(proposal.magnitude) >= 0 ? 1 : -1;
      const before = item.weight;
      item.weight = clamp01(item.weight + dir * 0.15);
      if (Math.abs(item.weight - before) > 1e-9) { item.reason = 'repeated-attributable-evidence'; item.source = source; }
    }
  }

  function memberBoundary(k, userId) {
    return userId && k.boundaries && hasOwn(k.boundaries, userId) ? k.boundaries[userId] : undefined;
  }
  function willingness(k) {
    const d = k.dims;
    return clamp01(0.6 + d.joy * 0.2 + d.amusement * 0.1 - d.frustration * 0.3 - d.tiredness * 0.3 - d.concern * 0.1);
  }

  function evaluateParticipation({ kind, key, userId } = {}) {
    const t = String(kind ?? '');
    if (t === 'query' || t === 'direct' || t === 'tool' || t === 'clarify') return { allowed: true, always: true, reason: 'host-bypass' };
    if (t === 'chat') {
      const k = view(key);
      const b = memberBoundary(k, userId);
      if (b) return { allowed: false, always: false, reason: 'member-boundary' };
      if (keys.has(key)) recover(k, now());
      const w = willingness(k);
      return { allowed: w >= chatThreshold, always: false, reason: w >= chatThreshold ? 'willing' : 'low-willingness', willingness: w };
    }
    return { allowed: true, always: true, reason: 'unknown-kind-pass' };
  }

  function releaseBoundary({ key, userId } = {}) {
    if (!validKey(key) || !safe(userId)) return { ok: false, reason: 'invalid' };
    const k = keys.get(key);
    if (!k || !hasOwn(k.boundaries, userId)) return { ok: false, reason: 'no-boundary' };
    delete k.boundaries[userId];
    return { ok: true };
  }

  function context(key, { userId } = {}) {
    const k = view(key);
    if (keys.has(key)) recover(k, now());
    const mood = { ...k.dims };
    const w = willingness(k);
    const b = memberBoundary(k, userId);
    const hints = [];
    if (mood.joy > 0.3) hints.push('upbeat tone welcome');
    if (mood.amusement > 0.3) hints.push('playful framing fits');
    if (mood.frustration > 0.3) hints.push('keep it calm and brief');
    if (mood.tiredness > 0.3) hints.push('avoid over-enthusiasm');
    if (mood.concern > 0.3) hints.push('be considerate');
    if (b) hints.push('respect stated member boundary');
    if (k.uncertainty) hints.push('unsure if teasing or serious');
    const summary = (`mood ${DIMENSIONS.map((d) => `${d} ${mood[d].toFixed(2)}`).join(', ')}; willingness ${w.toFixed(2)}`).slice(0, 400);
    return { mood, summary, willingness: w, hints: hints.slice(0, 8), uncertainty: k.uncertainty === true, boundary: b ? { active: true, member: userId ?? null, reason: b.reason ?? null } : { active: false }, advisoryOnly: true };
  }

  function snapshot(key) {
    const k = view(key);
    if (keys.has(key)) recover(k, now());
    return { ...k.dims };
  }
  function interestsSnapshot() {
    return [...interests.values()].map((i) => ({ topic: i.topic, weight: i.weight, repeats: i.repeats, reason: i.reason, source: i.source ? { ...i.source } : null }));
  }

  return {
    identity: () => frozenIdentity,
    applyEvent, evaluateParticipation, releaseBoundary, context, snapshot,
    interests: interestsSnapshot, flush: persist,
    get degraded() { return degraded; },
    get writable() { return writable; },
    _debugState: () => ({ keys: keys.size, interests: interests.size, seen: seen.size, degraded, writable }),
  };
}

export default createAffectState;
