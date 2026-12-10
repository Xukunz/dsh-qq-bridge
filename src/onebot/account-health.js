// @file src/onebot/account-health.js
// ACCOUNT-STATUS-30: bounded, read-only QQ account health observation for the operator console.
//
// What this module is:
//   a small read-only observer that exposes exactly one method, `get()`, returning the fixed
//   account contract consumed by the Main UI:
//     { supported, status, severity, expectedId, actualId, checkedAt, lastHealthyAt, reason, stale }
//   It classifies the *actually configured* ordinary QQ account from two existing OneBot v11 read
//   actions (`get_status` + `get_login_info`, both served by the already-assembled production
//   `onebotApi`). It never sends messages, never calls the model/backend/DSH, never writes: state.
//
// Bounds (all enforced here, verified by tests/console/account-health.test.mjs):
//   * 10s cache: one completed observation is reused for at most 10s (the boundary is inclusive);
//   * single flight: concurrent/queued reads share ONE in-flight observation, so repeated console
//     polls cannot launch unlimited probes;
//   * <=3s observation deadline: a read waits at most 3s for the in-flight probe, then reports
//     `unavailable` (never a guessed/green value). The underlying flight is NOT abandoned
//     unobserved: it stays referenced, its API calls keep their own HTTP action deadlines (the
//     production onebotApi aborts a whole request including body; read actions retry at most once),
//     its rejections are observed, and its late result is discarded;
//   * no server-lifetime timer and no start()/stop(): the only timers are a per-read wait timer and
//     a per-flight deadline guard, both cleared on settle; `get()` is the entire public surface.
//
// Truth rules:
//   * `get_status` needs STRICT boolean `online` and `good`; `get_login_info` needs a numeric
//     `user_id` in the same 5-12 digit space the config validator uses for `onebot.selfId`.
//     Missing/malformed/partial/rejected/timeout observations are `unavailable` (`stale` where an
//     older, now-expired authority exists) — never green.
//   * Identity mismatch is reported as `identity-mismatch` even when get_status claims online.
//   * Only ordinary account (`onebot.platform=qq-account`) over the HTTP action channel is
//     supported. Official / synthetic-WS `get_status` cannot prove the underlying login identity,
//     so those modes are rejected as `unsupported` BEFORE any API call and can never be green.
//   * Output is rebuilt from bounded primitives/enums only: no raw errors, tokens, nicknames,
//     API payloads or exception messages are ever serialized. Returned objects are copies; cached
//     authority is frozen, so callers cannot mutate the next read.
import { isNumericSelfId, resolvePlatformCapabilities } from './capabilities.js';

/** Default completed-observation reuse window (10s). */
export const ACCOUNT_CACHE_TTL_MS = 10_000;
/** Hard upper bound for how long a read waits for one observation (<=3s). */
export const ACCOUNT_OBSERVATION_DEADLINE_MS = 3_000;

export const ACCOUNT_STATUSES = Object.freeze([
  'online', 'offline', 'degraded', 'identity-mismatch', 'unavailable', 'checking', 'unsupported',
]);
export const ACCOUNT_SEVERITIES = Object.freeze(['ok', 'warn', 'bad', 'neutral']);
export const ACCOUNT_REASONS = Object.freeze([
  'online', 'offline', 'status-not-good', 'identity-mismatch', 'unsupported',
  'unavailable', 'rejected', 'timeout',
]);

const REASONS = new Set(ACCOUNT_REASONS);
const STATUSES = new Set(ACCOUNT_STATUSES);
const SEVERITIES = new Set(ACCOUNT_SEVERITIES);

/** Normalize a QQ account id: numeric text only, 5-12 digits (same bound as config validation). */
function normalizeAccountId(value) {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : (typeof value === 'string' ? value.trim() : '');
  return isNumericSelfId(text) ? text : null;
}

function finiteMs(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function positiveMs(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Monotonic elapsed clock used ONLY to enforce observation deadlines. Wall-clock movement (including
 * a backwards jump in the injected `now()` clock) must never lengthen how long a read waits.
 */
function monotonicMs() {
  const perf = globalThis.performance;
  return perf && typeof perf.now === 'function' ? perf.now() : Date.now();
}

/** Build the fixed frozen snapshot; every field is normalized/bounded here. */
function createSnapshot(fields) {
  return Object.freeze({
    supported: fields.supported === true,
    status: STATUSES.has(fields.status) ? fields.status : 'unavailable',
    severity: SEVERITIES.has(fields.severity) ? fields.severity : 'warn',
    expectedId: normalizeAccountId(fields.expectedId),
    actualId: normalizeAccountId(fields.actualId),
    checkedAt: finiteMs(fields.checkedAt),
    lastHealthyAt: finiteMs(fields.lastHealthyAt),
    reason: REASONS.has(fields.reason) ? fields.reason : 'unavailable',
    stale: fields.stale === true,
  });
}

function copySnapshot(snapshot) {
  return { ...snapshot };
}

/**
 * Resolve the observation mode ONCE at construction (config is immutable for the process):
 * supported only for an explicit ordinary account with a numeric selfId over the HTTP action
 * channel. This function never throws: an unusable config fails closed to `unsupported`.
 */
function resolveMode(config) {
  try {
    const capabilities = resolvePlatformCapabilities({ config: config ?? {} });
    const actionMode = config?.onebot?.actionMode === 'ws' ? 'ws' : 'http';
    const expectedId = capabilities.platform === 'qq-account' && capabilities.numericSelfId
      ? normalizeAccountId(capabilities.selfId)
      : null;
    const supported = capabilities.platform === 'qq-account' && expectedId !== null && actionMode === 'http';
    return Object.freeze({ supported, expectedId });
  } catch {
    return Object.freeze({ supported: false, expectedId: null });
  }
}

/**
 * @param {{
 *   onebotApi: {getStatus:Function, getLoginInfo:Function},
 *   config: object,
 *   now?: () => number,
 *   cacheTtlMs?: number,
 *   observationDeadlineMs?: number,
 * }} opts
 * @returns {{get: () => Promise<Readonly<object>>}}
 */
export function createAccountHealthProvider(opts = {}) {
  const onebotApi = opts.onebotApi ?? null;
  const clock = typeof opts.now === 'function' ? opts.now : Date.now;
  // The reuse window is capped by the contract: injection can shorten it for tests, never extend it.
  const ttlMs = Math.min(positiveMs(opts.cacheTtlMs, ACCOUNT_CACHE_TTL_MS), ACCOUNT_CACHE_TTL_MS);
  const deadlineMs = Math.min(
    positiveMs(opts.observationDeadlineMs, ACCOUNT_OBSERVATION_DEADLINE_MS),
    ACCOUNT_OBSERVATION_DEADLINE_MS,
  );
  const mode = resolveMode(opts.config);

  const unsupported = createSnapshot({
    supported: false,
    status: 'unsupported',
    severity: 'neutral',
    expectedId: mode.expectedId,
    actualId: null,
    checkedAt: null,
    lastHealthyAt: null,
    reason: 'unsupported',
    stale: false,
  });

  /** Newest completed observation, frozen. It is authority only while `cacheAt` is within TTL. */
  let cache = null;
  /** Clock value at which `cache` was written (its checkedAt). */
  let cacheAt = 0;
  /** Epoch ms of the newest observation that was online + good + identity-verified. */
  let lastHealthyAt = null;
  /** The single in-flight observation (never more than one probe may be pending). */
  let flight = null;

  function readClock() {
    const value = Number(clock());
    return Number.isFinite(value) ? value : Date.now();
  }

  /**
   * Classify two settled OneBot reads into a bounded outcome. `actualId` is only ever a numeric
   * account id; no payload/error/exception text can reach a snapshot through this path.
   */
  function classify(statusOutcome, loginOutcome, completedAt) {
    const loginFulfilled = loginOutcome.status === 'fulfilled';
    const statusFulfilled = statusOutcome.status === 'fulfilled';
    const actualId = loginFulfilled ? normalizeAccountId(loginOutcome.value?.user_id) : null;
    const base = { expectedId: mode.expectedId, actualId, checkedAt: completedAt };
    if (!statusFulfilled || !loginFulfilled) {
      return { ...base, status: 'unavailable', severity: 'warn', reason: 'rejected', healthy: false };
    }
    if (actualId === null) {
      return { ...base, status: 'unavailable', severity: 'warn', reason: 'unavailable', healthy: false };
    }
    const statusData = statusOutcome.value;
    const online = statusData !== null && typeof statusData === 'object' ? statusData.online : undefined;
    const good = statusData !== null && typeof statusData === 'object' ? statusData.good : undefined;
    if (typeof online !== 'boolean' || typeof good !== 'boolean') {
      return { ...base, status: 'unavailable', severity: 'warn', reason: 'unavailable', healthy: false };
    }
    if (actualId !== mode.expectedId) {
      return { ...base, status: 'identity-mismatch', severity: 'bad', reason: 'identity-mismatch', healthy: false };
    }
    if (online === false) {
      return { ...base, status: 'offline', severity: 'warn', reason: 'offline', healthy: false };
    }
    if (good !== true) {
      return { ...base, status: 'degraded', severity: 'warn', reason: 'status-not-good', healthy: false };
    }
    return { ...base, status: 'online', severity: 'ok', reason: 'online', healthy: true };
  }

  /** Apply one completed observation to the in-memory authority (never a late/timed-out one). */
  function applyOutcome(outcome) {
    const checkedAt = finiteMs(outcome.checkedAt);
    if (outcome.healthy === true && checkedAt !== null && (lastHealthyAt === null || checkedAt >= lastHealthyAt)) {
      lastHealthyAt = checkedAt; // monotonic: a backwards clock can never lower the last healthy time
    }
    const snapshot = createSnapshot({
      supported: true,
      status: outcome.status,
      severity: outcome.severity,
      expectedId: mode.expectedId,
      actualId: outcome.actualId,
      checkedAt,
      lastHealthyAt,
      reason: outcome.reason,
      stale: false,
    });
    cache = snapshot;
    cacheAt = checkedAt;
    return snapshot;
  }

  function timeoutSnapshot() {
    return createSnapshot({
      supported: true,
      status: 'unavailable',
      severity: 'warn',
      expectedId: mode.expectedId,
      actualId: null,
      checkedAt: null,
      lastHealthyAt,
      reason: 'timeout',
      stale: cache !== null,
    });
  }

  /**
   * Launch the single in-flight observation. The returned promise NEVER rejects: both underlying
   * reads are settled via Promise.allSettled and any unexpected internal error is mapped to an
   * `unavailable` outcome, so no rejection can escape unobserved.
   */
  function startFlight() {
    const startedAt = readClock();
    // `startedMono` is the deadline authority: a monotonic relative duration, not wall time.
    const current = { startedAt, startedMono: monotonicMs(), timedOut: false, guard: null };
    current.guard = setTimeout(() => { current.timedOut = true; }, deadlineMs);
    const probe = (async () => {
      let outcome;
      try {
        const [statusOutcome, loginOutcome] = await Promise.allSettled([
          Promise.resolve().then(() => onebotApi.getStatus()),
          Promise.resolve().then(() => onebotApi.getLoginInfo()),
        ]);
        outcome = classify(statusOutcome, loginOutcome, readClock());
      } catch {
        // Defensive: classification is pure, but an internal fault must still fail closed.
        outcome = { status: 'unavailable', severity: 'warn', reason: 'rejected', actualId: null, checkedAt: readClock(), healthy: false };
      }
      const settledAt = readClock();
      if (current.guard !== null) {
        clearTimeout(current.guard);
        current.guard = null;
      }
      const elapsedMono = monotonicMs() - current.startedMono;
      if (current.timedOut || !Number.isFinite(elapsedMono) || elapsedMono > deadlineMs) {
        // The reading caller already returned unavailable. A late success must NOT overwrite a
        // newer failure, revive the timed-out observation as current green, or move lastHealthyAt.
        return { applied: false, snapshot: null };
      }
      return { applied: true, snapshot: applyOutcome(outcome) };
    })();
    current.promise = probe.then(
      (result) => {
        if (flight === current) flight = null;
        return result;
      },
      () => {
        if (flight === current) flight = null;
        return { applied: false, snapshot: null };
      },
    );
    flight = current;
  }

  /** Wait for the already-started single flight, bounded by its observation deadline. */
  function observe(current) {
    const elapsedMono = monotonicMs() - current.startedMono;
    // Expired retained flight: return timeout immediately, never renew a timer. This is also the
    // fast path once the guard fired; it is independent of any wall-clock value (clock rollback or
    // a shifted injected clock cannot create a new long wait).
    if (current.timedOut === true || !Number.isFinite(elapsedMono) || elapsedMono >= deadlineMs) {
      current.timedOut = true;
      return Promise.resolve(timeoutSnapshot());
    }
    // Remaining wait is a bounded RELATIVE duration clamped to [0, deadlineMs]: no read may wait
    // longer than the configured observation deadline, regardless of wall-clock movement.
    const waitMs = Math.max(0, Math.min(deadlineMs, deadlineMs - elapsedMono));
    let timer = null;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), waitMs);
    });
    return Promise.race([current.promise, deadline]).then(
      (result) => {
        if (result === null) {
          // Make sure a late settle is rejected even if this timer fired before the guard timer.
          current.timedOut = true;
          return timeoutSnapshot();
        }
        return result.applied && result.snapshot ? copySnapshot(result.snapshot) : timeoutSnapshot();
      },
      () => timeoutSnapshot(),
    ).finally(() => {
      if (timer !== null) clearTimeout(timer);
    });
  }

  async function get() {
    if (!mode.supported) return copySnapshot(unsupported);
    const nowMs = readClock();
    if (cache !== null) {
      const age = nowMs - cacheAt;
      if (Number.isFinite(age) && age >= 0 && age <= ttlMs) return copySnapshot(cache);
    }
    if (flight === null) startFlight();
    return observe(flight);
  }

  return Object.freeze({ get });
}

export default createAccountHealthProvider;
