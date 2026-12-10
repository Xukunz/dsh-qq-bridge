// src/social/initiative-dispatcher.js — bounded start/stop dispatcher for ordinary QQ account
// sourced due followups (Task1, platform=qq-account only).
//
// Guarantees:
//   * NO invented inbound message, NO old-query replay, NO model/backend/tool call. Every effect is
//     injected: getHost/send/reserve/recheck/settle. This module owns lifecycle only.
//   * max ONE due proposal per tick; ticks never overlap (busy tick is skipped).
//   * start()/stop() are the real lifecycle hooks; stop() sets the stop flag synchronously and then
//     awaits the in-flight tick, so no send can start after stop even across an awaited host/recheck.
//   * ONLY `proposal.content` (bounded text, one text segment) is handed to `send`; raw source
//     details are never part of the send surface.
//   * delivery requires a real platform message id (`ack.messageId`). Missing/ambiguous ACK is HELD
//     as unknown, never retried and never claimed delivered. Cooldown + per-hour budget are recorded
//     ONLY on a confirmed ACK.
// The caller (src/index.js) wires reserve/recheck/settle to the social runtime, which performs the
// per-send current-state checks (explicit allow/key authorization, deny, member/topic/recalled/
// masked/expired/mute/queries-only/quiet/active-discussion/willingness/behavior budget/cooldown)
// and owns persisted ACK state. NB: allow.lurkGroups is an ambient-delivery opt-in, not a block.

const DEFAULT_INTERVAL_MS = 60000;
const DEFAULT_COOLDOWN_MS = 60000;
const DEFAULT_BUDGET_PER_HOUR = 6;
const MIN_INTERVAL_MS = 100;
const MAX_INTERVAL_MS = 3600000;
const MAX_CONTENT_CHARS = 400;
const HOUR_MS = 3600000;
const MAX_TRACK_KEYS = 256;
const MAX_SEND_TIMES_PER_KEY = 64;

function clampInt(value, min, max, fallback) {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function isRealMessageId(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * @param {{
 *   getHost: (ctx?:object)=>Promise<object>|object,
 *   send: (args:{key:string,target:string,proposalId:string,content:string,segments:Array})=>Promise<{ok?:boolean,messageId?:string|number,unknown?:boolean}>,
 *   reserve: (opts:{getHost:(ctx:object)=>Promise<object>})=>Promise<{reserved:boolean,reason?:string,id?:string,handle?:any,key?:string,target?:string,content?:string}>,
 *   recheck: (args:{reservation:object,host:object})=>Promise<{allow:boolean,reason?:string}>,
 *   settle: (args:{reservation:object,outcome:'delivered'|'unknown'|'failed'})=>Promise<object>,
 *   intervalMs?: number, cooldownMs?: number, budgetPerHour?: number,
 *   now?: ()=>number, log?: object
 * }} opts
 */
export function createInitiativeDispatcher(opts = {}) {
  const { getHost, send, reserve, recheck, settle, onDelivered } = opts;
  for (const [name, fn] of Object.entries({ getHost, send, reserve, recheck, settle })) {
    if (typeof fn !== 'function') throw new TypeError(`initiative dispatcher requires a ${name} function`);
  }
  if (onDelivered !== undefined && typeof onDelivered !== 'function') throw new TypeError('initiative dispatcher onDelivered must be a function');
  const intervalMs = clampInt(opts.intervalMs, MIN_INTERVAL_MS, MAX_INTERVAL_MS, DEFAULT_INTERVAL_MS);
  const cooldownMs = clampInt(opts.cooldownMs, 0, 24 * HOUR_MS, DEFAULT_COOLDOWN_MS);
  // Zero is a REAL limit: preserve it (participation/hourly caps of 0 must not be clamped to 1).
  const budgetPerHour = clampInt(opts.budgetPerHour, 0, 240, DEFAULT_BUDGET_PER_HOUR);
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const log = opts.log ?? null;

  const cooldowns = new Map(); // key -> until(ms)
  const sendTimes = new Map(); // key -> [ack ms], bounded
  const stats = {
    ticks: 0, reserved: 0, sent: 0, delivered: 0, unknown: 0, failed: 0, rejected: 0, skipped: 0,
    lastSkip: null, lastMessageId: null, lastSentAt: null, startedAt: null, timerActive: false,
  };
  let timer = null;
  let inflight = null;
  let ticking = false;
  // `stopped` starts false so an explicit tick() is testable before start(); production only ever
  // ticks from start()'s timer, and stop() suppresses every later tick/send synchronously.
  let stopped = false;
  let started = false;

  function prune(at) {
    for (const [key, list] of sendTimes) {
      const kept = list.filter((ts) => at - ts < HOUR_MS);
      if (kept.length > 0) sendTimes.set(key, kept);
      else sendTimes.delete(key);
    }
    for (const [key, until] of cooldowns) if (until <= at) cooldowns.delete(key);
    while (sendTimes.size > MAX_TRACK_KEYS) sendTimes.delete(sendTimes.keys().next().value);
    while (cooldowns.size > MAX_TRACK_KEYS) cooldowns.delete(cooldowns.keys().next().value);
  }

  /** Injected host + dispatcher-tracked ACK cooldown/budget (never grants platform capability). */
  function trackedHost(key, host) {
    const at = now();
    prune(at);
    const current = host && typeof host === 'object' ? host : {};
    const trackedKey = key == null ? null : String(key);
    const usedThisHour = trackedKey ? (sendTimes.get(trackedKey)?.length ?? 0) : 0;
    const perHour = Number.isFinite(current.maxPerHour) ? Math.max(0, Math.trunc(current.maxPerHour)) : budgetPerHour;
    const budgetRemaining = Math.max(0, perHour - usedThisHour);
    const cooldownUntil = Math.max(
      Number.isFinite(current.cooldownUntil) ? current.cooldownUntil : 0,
      trackedKey ? (cooldowns.get(trackedKey) ?? 0) : 0,
    );
    return {
      ...current,
      budgetRemaining: Number.isFinite(current.budgetRemaining) ? Math.min(current.budgetRemaining, budgetRemaining) : budgetRemaining,
      cooldownUntil,
    };
  }

  function hostView(ctx) {
    return Promise.resolve(getHost(ctx)).then((host) => trackedHost(ctx?.key, host));
  }

  function skip(reason) {
    stats.skipped += 1;
    stats.lastSkip = reason ?? null;
    return { skipped: reason ?? null };
  }

  function recordConfirmedAck(key) {
    const at = now();
    prune(at);
    const trackedKey = String(key);
    const list = sendTimes.get(trackedKey) ?? [];
    list.push(at);
    sendTimes.set(trackedKey, list.slice(-MAX_SEND_TIMES_PER_KEY));
    if (cooldownMs > 0) cooldowns.set(trackedKey, at + cooldownMs);
    stats.lastSentAt = at;
  }

  async function settleSafe(reservation, outcome, reason = null) {
    try {
      const result = await settle({ reservation, outcome, reason });
      if (!result || result.ok !== true) {
        log?.warn?.('initiative.dispatcher.settle-not-durable', { id: reservation?.id ?? null, outcome, reason: result?.reason ?? null });
      }
      return result ?? null;
    } catch (err) {
      log?.warn?.('initiative.dispatcher.settle-failed', { id: reservation?.id ?? null, outcome, code: err?.code ?? 'INTERNAL' });
      return null;
    }
  }

  function classifySendFailure(err) {
    // Only POSITIVE evidence of a pre-delivery rejection permits a retryable failure.
    // api.js reuses ONEBOT_ACTION_FAILED for HTTP200 non-JSON bodies and non-2xx responses which
    // MAY have executed the action, so those are ambiguous => unknown/held (never re-sent).
    // A definitive local outbound-policy block is TERMINAL (rejected): transport was never called
    // and retrying the same content would just hot-loop.
    if (!err || typeof err !== 'object') return 'unknown';
    if (err.definitive === true || err.code === 'SENSITIVE_BLOCKED') return 'rejected';
    if (err.code === 'ONEBOT_AUTH_FAILED') return 'failed';
    if (err.code === 'ONEBOT_ACTION_FAILED') {
      const retcode = err.detail?.retcode;
      const status = err.detail?.status;
      if (Number.isFinite(retcode) && retcode !== 0 && status === undefined) return 'failed';
    }
    return 'unknown';
  }

  /**
   * Record a confirmed platform ACK exactly once. The durable ledger settle happens first so the
   * post-ACK hook can honestly say whether the delivery was persisted; sentText is the EXACT text
   * handed to transport (sender-provided), never the proposed unsent content.
   */
  async function noteConfirmedAck(reservation, ack) {
    recordConfirmedAck(reservation.key);
    stats.delivered += 1;
    stats.lastMessageId = String(ack.messageId);
    const settleResult = await settleSafe(reservation, 'delivered');
    const persisted = settleResult?.ok === true && settleResult?.persisted === true;
    if (typeof onDelivered === 'function') {
      try {
        onDelivered({
          key: reservation.key,
          target: reservation.target,
          proposalId: reservation.id,
          messageId: String(ack.messageId),
          sentText: typeof ack.sentText === 'string' ? ack.sentText : null,
          persisted,
        });
      } catch (err) {
        log?.warn?.('initiative.dispatcher.on-delivered-failed', { id: reservation?.id ?? null, code: err?.code ?? 'INTERNAL' });
      }
    }
    return persisted;
  }

  /** One bounded tick: reserve at most one due proposal, recheck current host, send text, settle. */
  async function tick() {
    if (stopped) return skip('stopped');
    if (ticking) return skip('busy');
    ticking = true;
    stats.ticks += 1;
    try {
      let reservation;
      try {
        reservation = await reserve({ getHost: hostView });
      } catch (err) {
        stats.failed += 1;
        log?.warn?.('initiative.dispatcher.reserve-failed', { code: err?.code ?? 'INTERNAL' });
        return skip('reserve-error');
      }
      if (stopped) {
        if (reservation?.reserved === true) await settleSafe(reservation, 'failed');
        return skip('stopped');
      }
      if (!reservation || reservation.reserved !== true) return skip(reservation?.reason ?? 'no-due-followup');
      stats.reserved += 1;

      let host;
      try {
        host = await hostView({ key: reservation.key, userId: reservation.target, sourceMessageId: reservation.sourceMessageId, phase: 'pre-send' });
      } catch (err) {
        stats.failed += 1;
        await settleSafe(reservation, 'failed');
        return skip('host-unavailable');
      }
      if (stopped) {
        await settleSafe(reservation, 'failed');
        return skip('stopped');
      }
      let gate;
      try {
        gate = await recheck({ reservation, host });
      } catch (err) {
        stats.failed += 1;
        await settleSafe(reservation, 'failed');
        return skip('recheck-error');
      }
      if (stopped) {
        await settleSafe(reservation, 'failed');
        return skip('stopped');
      }
      if (!gate || gate.allow !== true) {
        await settleSafe(reservation, 'failed');
        return skip(gate?.reason ?? 'not-allowed');
      }
      const content = String(reservation.content ?? '').slice(0, MAX_CONTENT_CHARS);
      if (content.trim().length === 0) {
        stats.failed += 1;
        await settleSafe(reservation, 'failed');
        return skip('empty-content');
      }
      stats.sent += 1;
      let ack;
      try {
        ack = await send({
          key: reservation.key,
          target: reservation.target,
          proposalId: reservation.id,
          content,
          segments: [{ type: 'text', data: { text: content } }],
        });
      } catch (err) {
        const outcome = classifySendFailure(err);
        if (outcome === 'rejected') {
          stats.rejected += 1;
          await settleSafe(reservation, 'rejected', err?.policyReason ?? 'outbound-policy');
          return skip('content-rejected');
        }
        if (outcome === 'failed') stats.failed += 1;
        else stats.unknown += 1;
        await settleSafe(reservation, outcome);
        return skip(outcome === 'unknown' ? 'send-unknown' : 'send-failed');
      }
      const confirmed = ack && ack.ok === true && isRealMessageId(ack.messageId);
      if (stopped) {
        // Send already left the process: a real platform ACK is authoritative, ambiguity is held.
        if (confirmed) {
          await noteConfirmedAck(reservation, ack);
        } else {
          stats.unknown += 1;
          await settleSafe(reservation, 'unknown');
        }
        return skip('stopped');
      }
      if (confirmed) {
        await noteConfirmedAck(reservation, ack);
        return { sent: true, id: reservation.id, messageId: String(ack.messageId) };
      }
      // No real platform ACK: hold. Never fabricate a message id, never retry.
      stats.unknown += 1;
      await settleSafe(reservation, 'unknown');
      return skip('ack-unknown');
    } finally {
      ticking = false;
    }
  }

  function kick() {
    if (stopped || ticking || inflight) return;
    // Keep a handle on the single in-flight tick so stop() can await it.
    inflight = Promise.resolve()
      .then(() => tick())
      .catch((err) => {
        log?.warn?.('initiative.dispatcher.tick-failed', { code: err?.code ?? 'INTERNAL' });
        return { skipped: 'tick-error' };
      })
      .finally(() => { inflight = null; });
  }

  function start() {
    if (started) return { started: false, already: true, intervalMs };
    started = true;
    stopped = false;
    stats.startedAt = now();
    timer = setInterval(kick, intervalMs);
    timer.unref?.();
    stats.timerActive = true;
    return { started: true, intervalMs, cooldownMs, budgetPerHour };
  }

  async function stop() {
    stopped = true;
    started = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    stats.timerActive = false;
    const pending = inflight;
    if (pending) {
      try { await pending; } catch { /* tick records its own failure */ }
    }
    return { stopped: true };
  }

  function statsView() {
    prune(now());
    return { ...stats, timerActive: timer !== null, inflight: inflight !== null, cooldownKeys: cooldowns.size };
  }

  return { start, stop, tick, stats: statsView, intervalMs, cooldownMs, budgetPerHour };
}

export default createInitiativeDispatcher;
