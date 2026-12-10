// src/social/initiative.js — bounded initiative proposal/scheduling component.
//
// Contract (integration): factory createInitiativeState({file, fsImpl, now, log, config}).
// Proposes MEANINGFUL followups only from REAL unresolved sources / shared commitments or a genuine new
// topic, each carrying original source + target + expiry. Ownership enforced: candidate.key === source.key
// and target === source.owner (private:<id> requires key owner). Never: timer greetings, fabricated
// real-world activity, stale query replays, tool calls. Cold/new-topic require EXPLICIT platform proactive
// capability + real bounded source/content, else explicit 'unavailable'.
//
// Stable LOGICAL IDENTITY (source+kind+target) rejects repeats within persisted validity (no re-send
// before/after reopen); monotonic persisted ids never collide. Due selection (nextDue) + lifecycle
// mark-delivered/cancel/resolve/reject/recall. Readiness is host-conditioned; only a PENDING + DUE
// proposal can be reserved; the caller MUST recheckSend(capability) before an actual send. Reserve and
// ACK are distinct (private capability never serialized); failed send never claims delivery; unknown ACK
// holds safely (never reauthorized).
//
// PERSISTENCE TRUTH: every lifecycle mutation returns its real `persisted` status. File-backed durability
// uses local-commit.js (fsync file+dir) — plain write+rename is NOT called durable. If state cannot be
// durably recorded, the caller is told (`persisted:false`, suppression is in-memory only) and durable
// delivery is never claimed. Delivered history is committed ATOMICALLY with proposal state (survives
// immediate reopen). Reserved-on-restart HOLDS. LOAD is schema+OWNERSHIP validated and atomic: wrong
// key/target/private-owner/logicalId/duplicate-id degrade the file (no partial unsafe proposal) without
// overwriting it. NO timers, network or live sends.
import fs from 'node:fs';
import { commitLocalFile } from '../pipeline/local-commit.js';

const safe = (v) => typeof v === 'string' && v.length > 0 && v.length <= 256 && v === v.trim();
const validKey = (v) => typeof v === 'string' && /^(?:group|private):(?:\d{5,12}|[a-fA-F0-9]{16,64})$/.test(v);
const validOwner = (key, userId) => validKey(key) && safe(userId) && (!key.startsWith('private:') || key.slice(8) === userId);
const VALID_KINDS = new Set(['followup', 'new-topic', 'cold']);
const VALID_STATUS = new Set(['pending', 'reserved', 'held', 'delivered', 'cancelled', 'resolved', 'rejected']);
const TERMINAL = new Set(['delivered', 'cancelled', 'resolved', 'rejected']);
const CONTENT_MAX = 400, REASON_MAX = 200;

function validSource(s) {
  return s && validOwner(s.key, s.userId) && safe(s.messageId) && typeof s.text === 'string'
    && s.text.length > 0 && Number.isFinite(s.time) && s.recalled !== true;
}
function sourceShape(s) {
  return s && validOwner(s.key, s.userId) && safe(s.messageId) && typeof s.text === 'string'
    && s.text.length > 0 && s.text.length <= CONTENT_MAX && Number.isFinite(s.time)
    && (s.recalled === undefined || typeof s.recalled === 'boolean');
}
function logicalIdOf(src, kind, target) { return [src.key, src.userId, src.messageId, kind, target].join('|'); }

export function createInitiativeState({ file, fsImpl = fs, now = () => Date.now(), log, config = {} } = {}) {
  const maxQueue = Number.isSafeInteger(config.maxQueue) && config.maxQueue > 0 ? config.maxQueue : 8;
  const maxTotal = Number.isSafeInteger(config.maxTotal) && config.maxTotal > 0 ? config.maxTotal : 500;
  const maxHistory = Number.isSafeInteger(config.maxHistory) && config.maxHistory > 0 ? config.maxHistory : 500;
  const platformCapability = config.platformSupportsProactive === true; // explicit only

  const proposals = new Map();
  const logical = new Map();
  const reservations = new Map();
  const history = [];
  let degraded = false;
  let writable = true;
  let seq = 0;

  function persist() {
    if (!file || !writable || degraded) return false;
    try {
      const payload = {
        version: 1, seq,
        proposals: [...proposals.values()].map((p) => ({
          id: p.id, logicalId: p.logicalId, key: p.key, target: p.target, kind: p.kind,
          source: { ...p.source }, content: p.content, dueAt: p.dueAt, expiresAt: p.expiresAt,
          reason: p.reason, status: p.status, createdAt: p.createdAt, deliveredAt: p.deliveredAt, reservedAt: p.reservedAt ?? null,
        })),
        history: [...history],
      };
      commitLocalFile(file, JSON.stringify(payload), { fsImpl }); // fsync file+dir
      return true;
    } catch (err) {
      writable = false;
      log?.warn?.('initiative.persist-failed', { file, error: String(err?.message ?? err) });
      return false;
    }
  }
  function commit() { return file ? persist() : true; }

  function load() {
    if (!file) return;
    try {
      const data = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      if (!data || data.version !== 1) throw new Error('bad-version');
      if (!Number.isSafeInteger(data.seq) || !Array.isArray(data.proposals) || !Array.isArray(data.history)) throw new Error('bad-shape');
      if (data.proposals.length > maxTotal) throw new Error('over-capacity');
      const lp = new Map(), ll = new Map();
      let lseq = data.seq;
      for (const p of data.proposals) {
        if (!p || !safe(p.id) || typeof p.logicalId !== 'string' || !validKey(p.key) || !safe(p.target)
          || !VALID_KINDS.has(p.kind) || !sourceShape(p.source) || typeof p.content !== 'string' || p.content.length > CONTENT_MAX
          || (p.reason != null && (typeof p.reason !== 'string' || p.reason.length > REASON_MAX))
          || !Number.isFinite(p.dueAt) || !Number.isFinite(p.expiresAt) || !Number.isFinite(p.createdAt)
          || !VALID_STATUS.has(p.status) || (p.deliveredAt !== null && !Number.isFinite(p.deliveredAt))) throw new Error('bad-proposal');
        // ownership bindings (R/C): exact key/source + target-owner + private owner + recomputed logicalId
        if (p.key !== p.source.key) throw new Error('key-source-mismatch');
        if (p.target !== p.source.userId) throw new Error('target-not-owner');
        if (!validOwner(p.source.key, p.source.userId)) throw new Error('not-owner');
        if (logicalIdOf(p.source, p.kind, p.target) !== p.logicalId) throw new Error('bad-logical');
        if (lp.has(p.id)) throw new Error('dup-id');
        if (ll.has(p.logicalId)) throw new Error('dup-logical');
        const status = p.status === 'reserved' ? 'held' : p.status; // reserved-on-restart holds safely
        lp.set(p.id, {
          id: p.id, logicalId: p.logicalId, key: p.key, target: p.target, kind: p.kind,
          source: { ...p.source }, content: p.content, dueAt: p.dueAt, expiresAt: p.expiresAt,
          reason: p.reason, status, createdAt: p.createdAt, deliveredAt: p.deliveredAt ?? null, reservedAt: null,
        });
        ll.set(p.logicalId, p.id);
        const n = Number(p.id.slice('init-'.length));
        if (Number.isSafeInteger(n)) lseq = Math.max(lseq, n);
      }
      // publish atomically only when the whole file is valid
      for (const [id, p] of lp) proposals.set(id, p);
      for (const [lid, id] of ll) logical.set(lid, id);
      for (const h of data.history) if (typeof h === 'string' && history.length < maxHistory) history.push(h);
      seq = Math.max(seq, lseq);
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        degraded = true; writable = false;
        log?.warn?.('initiative.history-corrupt', { file, error: String(err?.message ?? err), degraded: true });
      }
    }
  }
  load();

  function activeCount() { let n = 0; for (const p of proposals.values()) if (!TERMINAL.has(p.status)) n++; return n; }
  function sanitize(p) { return { ...p, source: { ...p.source }, reservation: p.status === 'reserved' ? { reserved: true, at: p.reservedAt ?? null } : null }; }

  function propose(candidate = {}) {
    if (degraded) return { accepted: false, status: 'unavailable', reason: 'history-corrupt' };
    const kind = String(candidate.kind ?? '');
    if (!VALID_KINDS.has(kind)) return { accepted: false, reason: 'invalid-kind' };
    if (candidate.fabricated === true) return { accepted: false, reason: 'fabricated-activity' };
    if (candidate.toolCall === true) return { accepted: false, reason: 'tool-call' };
    if (candidate.replayQuery === true) return { accepted: false, reason: 'stale-query-replay' };
    if (!validSource(candidate.source)) return { accepted: false, reason: 'no-real-source' };
    if (candidate.key !== candidate.source.key) return { accepted: false, reason: 'key-source-mismatch' };
    if (!validKey(candidate.key) || !safe(candidate.target) || candidate.target !== candidate.source.userId) return { accepted: false, reason: 'target-not-owner' };
    if (!safe(candidate.content) || String(candidate.content).length > CONTENT_MAX) return { accepted: false, reason: 'no-bounded-content' };
    if (candidate.reason != null && String(candidate.reason).length > REASON_MAX) return { accepted: false, reason: 'unbounded-reason' };
    if (!Number.isFinite(candidate.expiresAt) || !Number.isFinite(candidate.dueAt)) return { accepted: false, reason: 'missing-timing' };
    if ((kind === 'cold' || kind === 'new-topic') && !platformCapability) return { accepted: false, status: 'unavailable', reason: 'platform-unavailable' };
    const logicalId = logicalIdOf(candidate.source, kind, candidate.target);
    if (logical.has(logicalId)) return { accepted: false, reason: 'duplicate', existingId: logical.get(logicalId) };
    if (proposals.size >= maxTotal) return { accepted: false, reason: 'capacity' };
    if (activeCount() >= maxQueue) return { accepted: false, reason: 'queue-full' };

    seq += 1;
    const id = 'init-' + seq;
    const proposal = {
      id, logicalId, key: candidate.key, target: candidate.target, kind,
      source: { key: candidate.source.key, userId: candidate.source.userId, messageId: candidate.source.messageId, text: String(candidate.source.text).slice(0, CONTENT_MAX), time: candidate.source.time, recalled: false },
      content: String(candidate.content).slice(0, CONTENT_MAX),
      dueAt: candidate.dueAt, expiresAt: candidate.expiresAt,
      reason: String(candidate.reason ?? kind).slice(0, REASON_MAX),
      status: 'pending', createdAt: now(), deliveredAt: null, reservedAt: null,
    };
    proposals.set(id, proposal);
    logical.set(logicalId, id);
    if (!commit()) { proposals.delete(id); logical.delete(logicalId); seq -= 1; return { accepted: false, reason: 'not-durable', persisted: false }; }
    return { accepted: true, id, persisted: true };
  }

  function get(id) { const p = proposals.get(id); return p ? sanitize(p) : null; }

  function nextDue(at = now()) {
    if (degraded) return null;
    let best = null;
    for (const p of proposals.values()) {
      if (p.status !== 'pending') continue;
      if (!validSource(p.source)) continue;
      if (at < p.dueAt || at > p.expiresAt) continue;
      if (!best || p.dueAt < best.dueAt) best = p;
    }
    return best ? get(best.id) : null;
  }

  function hostBlocked(host) {
    if (host.platformSupportsProactive !== true) return 'platform-unavailable';
    if (host.mode === 'mute') return 'mode-mute';
    if (host.mode === 'queries-only') return 'mode-queries-only';
    if (host.memberRestricted === true) return 'member-restricted';
    if (host.topicClosed === true) return 'topic-closed';
    if (host.quiet === true) return 'quiet-hours';
    if (host.activeWindow === true) return 'active-window';
    if (Number.isFinite(host.budgetRemaining) && host.budgetRemaining <= 0) return 'budget';
    if (Number.isFinite(host.cooldownUntil) && host.cooldownUntil > now()) return 'cooldown';
    if (host.semanticWillingness === false) return 'unwilling';
    return null;
  }
  function readiness(id, host = {}) {
    if (degraded) return { ready: false, ok: false, reason: 'history-corrupt', status: 'unavailable' };
    const hb = hostBlocked(host);
    if (hb) return { ready: false, ok: false, reason: hb, ...(hb === 'platform-unavailable' ? { status: 'unavailable' } : {}) };
    const p = proposals.get(id);
    if (!p) return { ready: false, ok: false, reason: 'unknown-proposal' };
    if (p.status === 'held') return { ready: false, ok: false, reason: 'held' };
    if (p.status === 'reserved') return { ready: false, ok: false, reason: 'reserved' };
    if (p.status === 'delivered') return { ready: false, ok: false, reason: 'already-delivered' };
    if (TERMINAL.has(p.status)) return { ready: false, ok: false, reason: 'closed' };
    if (!validSource(p.source)) return { ready: false, ok: false, reason: 'source-invalid' };
    if (now() > p.expiresAt) return { ready: false, ok: false, reason: 'expired' };
    if (now() < p.dueAt) return { ready: false, ok: false, reason: 'not-due' };
    return { ready: true, ok: true, reason: 'ready' };
  }
  function recheck(id, host = {}) { return readiness(id, host); }
  function recheckSend(handle, host = {}) {
    const id = reservations.get(handle);
    if (!id) return { ok: false, reason: 'no-reservation' };
    const p = proposals.get(id);
    if (!p) return { ok: false, reason: 'unknown-proposal' };
    if (p.status !== 'reserved') return { ok: false, reason: p.status };
    const hb = hostBlocked(host);
    if (hb) return { ok: false, reason: hb, ...(hb === 'platform-unavailable' ? { status: 'unavailable' } : {}) };
    if (!validSource(p.source)) return { ok: false, reason: 'source-invalid' };
    if (now() > p.expiresAt) return { ok: false, reason: 'expired' };
    return { ok: true, reason: 'ready' };
  }

  function reserve(id, host = {}) {
    if (degraded) return { ok: false, reason: 'history-corrupt' };
    const p = proposals.get(id);
    if (!p) return { ok: false, reason: 'unknown-proposal' };
    if (p.status !== 'pending') return { ok: false, reason: p.status === 'held' ? 'held' : 'not-pending' };
    if (now() < p.dueAt) return { ok: false, reason: 'not-due' };
    const gate = readiness(id, host);
    if (!gate.ok) return { ok: false, reason: gate.reason };
    p.status = 'reserved'; p.reservedAt = now();
    const handle = {};
    reservations.set(handle, id);
    if (!commit()) { reservations.delete(handle); p.status = 'pending'; p.reservedAt = null; return { ok: false, reason: 'not-durable', persisted: false }; }
    return { ok: true, handle, reservationId: id, persisted: true };
  }

  function ack(handle, { status } = {}) {
    const id = reservations.get(handle);
    if (!id) return { ok: false, reason: 'stale-reservation', persisted: false };
    const p = proposals.get(id);
    reservations.delete(handle);
    if (!p || p.status !== 'reserved') return { ok: false, reason: 'stale-reservation', persisted: false };
    if (status === 'delivered') {
      p.status = 'delivered'; p.deliveredAt = now(); p.reservedAt = null;
      const added = !history.includes(id);
      if (added) history.push(id); // commit ATOMICALLY with proposal state
      const persisted = commit();
      if (!persisted) {
        if (added) { const i = history.indexOf(id); if (i >= 0) history.splice(i, 1); }
        p.status = 'held'; p.deliveredAt = null;
        return { ok: false, delivered: false, reason: 'not-durable', persisted: false };
      }
      while (history.length > maxHistory) history.shift();
      return { ok: true, delivered: true, persisted: true };
    }
    if (status === 'failed') { p.status = 'pending'; p.reservedAt = null; const persisted = commit(); return { ok: true, delivered: false, retryable: true, persisted }; }
    if (status === 'unknown') { p.status = 'held'; p.reservedAt = null; const persisted = commit(); return { ok: true, delivered: false, held: true, persisted }; }
    p.status = 'pending'; p.reservedAt = null; const persisted = commit();
    return { ok: true, delivered: false, persisted };
  }

  function clearReservation(p) { if (p.reservedAt != null) { for (const [h, id] of reservations) if (id === p.id) reservations.delete(h); p.reservedAt = null; } }

  function markDelivered(id) {
    const p = proposals.get(id); if (!p) return { ok: false, reason: 'unknown-proposal', persisted: false };
    p.status = 'delivered'; p.deliveredAt = now(); clearReservation(p);
    const added = !history.includes(id); if (added) history.push(id);
    const persisted = commit();
    if (!persisted) { if (added) { const i = history.indexOf(id); if (i >= 0) history.splice(i, 1); } p.status = 'held'; p.deliveredAt = null; return { ok: false, reason: 'not-durable', persisted: false }; }
    while (history.length > maxHistory) history.shift();
    return { ok: true, persisted: true };
  }
  function cancel(id, reason = 'cancelled') {
    const p = proposals.get(id); if (!p) return { ok: false, reason: 'unknown-proposal', persisted: false };
    p.status = 'cancelled'; p.reason = String(reason).slice(0, REASON_MAX); clearReservation(p);
    const persisted = commit();
    return { ok: true, persisted };
  }
  function resolve(id) {
    const p = proposals.get(id); if (!p) return { ok: false, reason: 'unknown-proposal', persisted: false };
    p.status = 'resolved'; clearReservation(p); const persisted = commit(); return { ok: true, persisted };
  }
  function reject(id, reason = 'rejected') {
    const p = proposals.get(id); if (!p) return { ok: false, reason: 'unknown-proposal', persisted: false };
    p.status = 'rejected'; p.reason = String(reason).slice(0, REASON_MAX); clearReservation(p); const persisted = commit(); return { ok: true, persisted };
  }
  function recall(id) {
    const p = proposals.get(id); if (!p) return { ok: false, reason: 'unknown-proposal', persisted: false };
    p.source.recalled = true; clearReservation(p); const persisted = commit(); return { ok: true, persisted };
  }

  function list() { return [...proposals.values()].map(sanitize); }

  return {
    propose, get, nextDue, readiness, recheck, recheckSend, reserve, ack,
    markDelivered, cancel, resolve, reject, recall,
    list, history: () => [...history], flush: persist,
    get degraded() { return degraded; },
    get writable() { return writable; },
  };
}

export default createInitiativeState;
