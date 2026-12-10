// ACCOUNT-STATUS-30 (contract tests): bounded read-only QQ account health provider.
//
// These are CONTRACT tests for `src/onebot/account-health.js`. They inject a fake clock, fake
// deadlines and fake onebotApi functions; no network, no QQ/NapCat/DSH/backend/model call is made.
// The fake API mirrors the verified OneBot v11 shapes from the locked migration evidence:
//   get_login_info -> { user_id: <number>, nickname: <string> }   (docs/quality/phase-0-evidence.md)
//   get_status     -> { online: <boolean>, good: <boolean> }      (docs/quality/phase-0-evidence.md)
import { test, eq, ok, includes, notIncludes, sleep, runAll } from '../harness.mjs';
import { createAccountHealthProvider } from '../../src/onebot/account-health.js';

const EXPECTED = '1000000001';
const OTHER = '12345678';
const KEYS = ['actualId', 'checkedAt', 'expectedId', 'lastHealthyAt', 'reason', 'severity', 'stale', 'status', 'supported'];
const STATUSES = ['online', 'offline', 'degraded', 'identity-mismatch', 'unavailable', 'checking', 'unsupported'];
const SEVERITIES = ['ok', 'warn', 'bad', 'neutral'];

function config(onebot = {}) {
  return { onebot: { platform: 'qq-account', selfId: EXPECTED, actionMode: 'http', ...onebot } };
}

function assertShape(account, label = 'account') {
  eq(Object.keys(account).sort(), KEYS, `${label}: fixed contract fields`);
  eq(typeof account.supported, 'boolean', `${label}: supported boolean`);
  ok(STATUSES.includes(account.status), `${label}: bounded status enum (${account.status})`);
  ok(SEVERITIES.includes(account.severity), `${label}: bounded severity enum (${account.severity})`);
  ok(account.expectedId === null || /^\d{5,12}$/.test(account.expectedId), `${label}: expectedId numeric|null`);
  ok(account.actualId === null || /^\d{5,12}$/.test(account.actualId), `${label}: actualId numeric|null`);
  ok(account.checkedAt === null || Number.isFinite(account.checkedAt), `${label}: checkedAt epochMs|null`);
  ok(account.lastHealthyAt === null || Number.isFinite(account.lastHealthyAt), `${label}: lastHealthyAt epochMs|null`);
  ok(typeof account.reason === 'string' && /^[a-z][a-z-]{0,31}$/.test(account.reason), `${label}: reason bounded safe enum`);
  eq(typeof account.stale, 'boolean', `${label}: stale boolean`);
}

function staticApi({ status = async () => ({ online: true, good: true }), login = async () => ({ user_id: Number(EXPECTED), nickname: 'SECRET-NICKNAME' }) } = {}) {
  const calls = { status: 0, login: 0 };
  return {
    calls,
    getStatus() { calls.status += 1; return status(calls.status); },
    getLoginInfo() { calls.login += 1; return login(calls.login); },
  };
}

function mutableApi(initial = {}) {
  const calls = { status: 0, login: 0 };
  const state = {
    status: initial.status ?? 'ok',
    login: initial.login ?? 'ok',
    loginId: initial.loginId ?? EXPECTED,
  };
  return {
    calls,
    state,
    getStatus() {
      calls.status += 1;
      if (state.status === 'ok') return Promise.resolve({ online: true, good: true });
      if (state.status === 'offline') return Promise.resolve({ online: false, good: false });
      if (state.status === 'degraded') return Promise.resolve({ online: true, good: false });
      return Promise.reject(new Error('SECRET_SENTINEL_STATUS'));
    },
    getLoginInfo() {
      calls.login += 1;
      if (state.login === 'reject') return Promise.reject(new Error('SECRET_SENTINEL_LOGIN'));
      return Promise.resolve({ user_id: Number(state.loginId), nickname: 'SECRET-NICKNAME' });
    },
  };
}

function hangingApi() {
  const calls = { status: 0, login: 0 };
  const pending = { status: [], login: [] };
  const api = {
    calls,
    getStatus() { calls.status += 1; return new Promise((resolve) => pending.status.push(resolve)); },
    getLoginInfo() { calls.login += 1; return new Promise((resolve) => pending.login.push(resolve)); },
    resolveLate() {
      for (const resolve of pending.status.splice(0)) resolve({ online: true, good: true });
      for (const resolve of pending.login.splice(0)) resolve({ user_id: Number(EXPECTED), nickname: 'SECRET-NICKNAME' });
    },
    rejectNext() {
      api.getStatus = () => { calls.status += 1; return Promise.reject(new Error('SECRET_SENTINEL_STATUS')); };
      api.getLoginInfo = () => { calls.login += 1; return Promise.reject(new Error('SECRET_SENTINEL_LOGIN')); };
    },
  };
  return api;
}

function rollbackApi() {
  // The injected wall clock jumps backwards WHILE the probe starts, i.e. after startFlight() has
  // taken its start time but before the first observe()/settle computations: the exact shape that
  // previously inflated the caller wait to (deadlineAt - rolledBackNow).
  const calls = { status: 0, login: 0 };
  const pending = { status: [], login: [] };
  const state = { wall: 1_000 };
  const api = {
    calls,
    now: () => state.wall,
    getStatus() { calls.status += 1; state.wall = 0; return new Promise((resolve) => pending.status.push(resolve)); },
    getLoginInfo() { calls.login += 1; state.wall = 0; return new Promise((resolve) => pending.login.push(resolve)); },
    resolveLate() {
      for (const resolve of pending.status.splice(0)) resolve({ online: true, good: true });
      for (const resolve of pending.login.splice(0)) resolve({ user_id: Number(EXPECTED), nickname: 'SECRET-NICKNAME' });
    },
    rejectNext() {
      api.getStatus = () => { calls.status += 1; return Promise.reject(new Error('SECRET_SENTINEL_STATUS')); };
      api.getLoginInfo = () => { calls.login += 1; return Promise.reject(new Error('SECRET_SENTINEL_LOGIN')); };
    },
  };
  return api;
}

function countRollbackApi() {
  // Main's exact reproduction: the injected clock returns 1000 for the first two reads (get() and
  // startFlight()), then rolls back to 0 for the observe() read.
  const calls = { status: 0, login: 0 };
  const pending = { status: [], login: [] };
  let clockReads = 0;
  const api = {
    calls,
    now: () => { clockReads += 1; return clockReads <= 2 ? 1_000 : 0; },
    getStatus() { calls.status += 1; return new Promise((resolve) => pending.status.push(resolve)); },
    getLoginInfo() { calls.login += 1; return new Promise((resolve) => pending.login.push(resolve)); },
    resolveLate() {
      for (const resolve of pending.status.splice(0)) resolve({ online: true, good: true });
      for (const resolve of pending.login.splice(0)) resolve({ user_id: Number(EXPECTED), nickname: 'SECRET-NICKNAME' });
    },
    rejectNext() {
      api.getStatus = () => { calls.status += 1; return Promise.reject(new Error('SECRET_SENTINEL_STATUS')); };
      api.getLoginInfo = () => { calls.login += 1; return Promise.reject(new Error('SECRET_SENTINEL_LOGIN')); };
    },
  };
  return api;
}

function makeProvider(apiInstance, overrides = {}) {
  const onebot = overrides.onebot;
  return createAccountHealthProvider({
    onebotApi: apiInstance,
    config: config(onebot ?? {}),
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.cacheTtlMs != null ? { cacheTtlMs: overrides.cacheTtlMs } : {}),
    ...(overrides.observationDeadlineMs != null ? { observationDeadlineMs: overrides.observationDeadlineMs } : {}),
  });
}

test('ACCT-01 fixed shape and online: status/good strict true booleans, actual id numeric, lastHealthyAt set', async () => {
  const t = 1_700_000_000_000;
  const api = staticApi();
  const account = await makeProvider(api, { now: () => t }).get();
  assertShape(account);
  eq(account.supported, true);
  eq(account.status, 'online');
  eq(account.severity, 'ok');
  eq(account.expectedId, EXPECTED);
  eq(account.actualId, EXPECTED);
  eq(account.checkedAt, t);
  eq(account.lastHealthyAt, t);
  eq(account.reason, 'online');
  eq(account.stale, false);
  eq(api.calls, { status: 1, login: 1 });
  // Never serialize raw payload / nickname / exception text.
  const raw = JSON.stringify(account);
  notIncludes(raw, 'SECRET-NICKNAME');
  notIncludes(raw, 'nickname');
  notIncludes(raw, 'mock-bot');
});

test('ACCT-02 offline (online=false) is not healthy and never green', async () => {
  const api = mutableApi({ status: 'offline' });
  const account = await makeProvider(api).get();
  assertShape(account);
  eq(account.status, 'offline');
  eq(account.severity, 'warn');
  eq(account.lastHealthyAt, null);
  eq(account.actualId, EXPECTED, 'verified identity is still reported');
  eq(account.reason, 'offline');
});

test('ACCT-03 good=false with online=true is degraded, not online', async () => {
  const api = mutableApi({ status: 'degraded' });
  const account = await makeProvider(api).get();
  assertShape(account);
  eq(account.status, 'degraded');
  eq(account.severity, 'warn');
  eq(account.reason, 'status-not-good');
  eq(account.lastHealthyAt, null);
});

test('ACCT-04 identity mismatch is visible even when get_status says online', async () => {
  const api = mutableApi({ status: 'ok', loginId: OTHER });
  const account = await makeProvider(api).get();
  assertShape(account);
  eq(account.status, 'identity-mismatch');
  eq(account.severity, 'bad');
  eq(account.expectedId, EXPECTED);
  eq(account.actualId, OTHER);
  eq(account.reason, 'identity-mismatch');
  eq(account.lastHealthyAt, null, 'wrong account is never healthy');
});

test('ACCT-05 missing/malformed/partial responses are unavailable, never green', async () => {
  const cases = [
    ['status number online', { status: async () => ({ online: 1, good: true }) }],
    ['status string good', { status: async () => ({ online: true, good: 'yes' }) }],
    ['status empty object', { status: async () => ({}) }],
    ['status null', { status: async () => null }],
    ['status non-object', { status: async () => 'ok' }],
    ['login empty', { login: async () => ({}) }],
    ['login non-numeric id', { login: async () => ({ user_id: '12ab' }) }],
    ['login too-short id', { login: async () => ({ user_id: 12 }) }],
    ['login null', { login: async () => null }],
  ];
  for (const [label, handlers] of cases) {
    const api = staticApi(handlers);
    const account = await makeProvider(api).get();
    assertShape(account, label);
    eq(account.supported, true, `${label}: mode still supported`);
    eq(account.status, 'unavailable', `${label}: status unavailable`);
    eq(account.severity, 'warn', `${label}: severity warn`);
    eq(account.lastHealthyAt, null, `${label}: no healthy evidence`);
    eq(account.stale, false, `${label}: completed-but-invalid observation is not stale`);
    notIncludes(JSON.stringify(account), 'SECRET');
  }
});

test('ACCT-06 rejected underlying reads are observed and sanitized (no unhandled rejection, no raw error)', async () => {
  const seen = [];
  const onUnhandled = (reason) => seen.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const api = staticApi({
      status: async () => { throw new Error('SECRET_SENTINEL_STATUS_TOKEN'); },
      login: async () => { throw new Error('SECRET_SENTINEL_LOGIN_TOKEN'); },
    });
    const account = await makeProvider(api).get();
    assertShape(account);
    eq(account.status, 'unavailable');
    eq(account.severity, 'warn');
    eq(account.reason, 'rejected');
    eq(account.actualId, null);
    const raw = JSON.stringify(account);
    notIncludes(raw, 'SECRET_SENTINEL');
    notIncludes(raw, 'Error');
    await sleep(25);
    eq(seen.length, 0, 'every rejection must be observed (no unhandledRejection)');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('ACCT-07 unsupported modes are rejected before any API call (official / synthetic WS / unknown)', async () => {
  const cases = [
    ['official platform', { onebot: { platform: 'qq-official', selfId: '10001' } }, null],
    ['qq-account over synthetic WS action channel', { onebot: { platform: 'qq-account', actionMode: 'ws' } }, EXPECTED],
    ['unknown platform enum', { onebot: { platform: 'qq-other' } }, null],
  ];
  for (const [label, onebotPatch, expectedId] of cases) {
    const api = staticApi();
    const account = await makeProvider(api, { onebot: onebotPatch.onebot }).get();
    assertShape(account, label);
    eq(account.supported, false, `${label}: supported=false`);
    eq(account.status, 'unsupported', `${label}: status unsupported`);
    eq(account.severity, 'neutral', `${label}: severity neutral`);
    eq(account.expectedId, expectedId, `${label}: expectedId exposure is truthful`);
    eq(account.actualId, null);
    eq(account.checkedAt, null);
    eq(account.lastHealthyAt, null);
    eq(account.stale, false);
    eq(api.calls, { status: 0, login: 0 }, `${label}: rejected before any API call`);
  }
});

test('ACCT-08 default cache TTL is exactly 10s and served from cache without new calls', async () => {
  let t = 1_000_000;
  const api = mutableApi();
  const p = makeProvider(api, { now: () => t });
  const first = await p.get();
  eq(first.checkedAt, t);
  eq(api.calls, { status: 1, login: 1 });
  t += 9_999;
  const cached = await p.get();
  eq(cached.checkedAt, first.checkedAt, 'cache hit keeps observation time');
  eq(api.calls, { status: 1, login: 1 }, 'inside TTL: no new probe');
  t += 1; // age exactly 10000ms
  await p.get();
  eq(api.calls, { status: 1, login: 1 }, 'TTL boundary 10000ms still served from cache');
  t += 1; // age 10001ms
  const refreshed = await p.get();
  eq(api.calls, { status: 2, login: 2 }, 'beyond 10s TTL: one refresh probe');
  eq(refreshed.checkedAt, t);
});

test('ACCT-09 TTL refresh/recovery preserves lastHealthyAt and a failure is never healthy', async () => {
  let t = 5_000;
  const api = mutableApi();
  const p = makeProvider(api, { now: () => t, cacheTtlMs: 1_000 });
  eq((await p.get()).status, 'online');
  const healthyAt = t;
  api.state.status = 'offline';
  t = 6_001;
  const offline = await p.get();
  eq(offline.status, 'offline');
  eq(offline.lastHealthyAt, healthyAt, 'past healthy interval is preserved');
  eq(api.calls, { status: 2, login: 2 });
  api.state.status = 'ok';
  t = 7_002;
  const recovered = await p.get();
  eq(recovered.status, 'online');
  eq(recovered.lastHealthyAt, t, 'recovery updates lastHealthyAt from the new observation');
  api.state.login = 'reject';
  t = 8_003;
  const failed = await p.get();
  eq(failed.status, 'unavailable');
  eq(failed.lastHealthyAt, recovered.lastHealthyAt, 'last healthy interval is preserved across a failure, never re-asserted');
  eq(failed.reason, 'rejected');
});

test('ACCT-10 default observation deadline is bounded at <=3s (hung underlying probe)', async () => {
  const api = hangingApi();
  const p = makeProvider(api); // default observationDeadlineMs === 3000
  const started = Date.now();
  const account = await p.get();
  const elapsed = Date.now() - started;
  assertShape(account);
  eq(account.status, 'unavailable');
  eq(account.reason, 'timeout');
  eq(account.stale, false, 'no prior cache existed');
  ok(elapsed >= 2_800, `observation deadline must be honored (elapsed=${elapsed}ms)`);
  ok(elapsed <= 4_500, `unresolved probe must not block forever (elapsed=${elapsed}ms)`);
  const again = await p.get();
  eq(again.status, 'unavailable');
  eq(api.calls, { status: 1, login: 1 }, 'the still-pending flight is reused, not duplicated');
});

test('ACCT-11 repeated hung reads never spawn extra probes (single-flight, bounded flight)', async () => {
  const api = hangingApi();
  const p = makeProvider(api, { observationDeadlineMs: 40 });
  const first = await p.get();
  eq(first.status, 'unavailable');
  ok(first.reason === 'timeout', 'first read reports timeout');
  const results = await Promise.all([
    p.get(), p.get(), p.get(), p.get(),
  ]);
  for (const account of results) {
    assertShape(account);
    eq(account.status, 'unavailable');
    ok(account.reason === 'timeout');
  }
  await p.get();
  await p.get();
  eq(api.calls, { status: 1, login: 1 }, 'underlying flight stays single across repeated reads');
});

test('ACCT-12 expired cache is explicitly unavailable; late success cannot revive green', async () => {
  let t = 10_000;
  const api = mutableApi();
  const p = makeProvider(api, { now: () => t, cacheTtlMs: 1_000, observationDeadlineMs: 25 });
  eq((await p.get()).status, 'online');
  const healthyAt = t;
  eq(api.calls, { status: 1, login: 1 });

  // Underlying probe now hangs; cache is beyond TTL.
  let lateStatus;
  let lateLogin;
  api.getStatus = () => { api.calls.status += 1; return new Promise((resolve) => { lateStatus = resolve; }); };
  api.getLoginInfo = () => { api.calls.login += 1; return new Promise((resolve) => { lateLogin = resolve; }); };
  t += 1_500;
  const staleRead = await p.get();
  assertShape(staleRead);
  eq(staleRead.status, 'unavailable');
  eq(staleRead.reason, 'timeout');
  eq(staleRead.stale, true, 'expired authority must be flagged stale');
  eq(staleRead.checkedAt, null, 'no completed observation for this read');
  eq(staleRead.lastHealthyAt, healthyAt, 'last healthy interval is preserved, not re-asserted');

  // A delayed success that lands after the observation deadline must be discarded.
  lateStatus({ online: true, good: true });
  lateLogin({ user_id: Number(EXPECTED), nickname: 'SECRET-NICKNAME' });
  await sleep(60);
  api.getStatus = () => { api.calls.status += 1; return Promise.reject(new Error('SECRET_SENTINEL_STATUS')); };
  api.getLoginInfo = () => { api.calls.login += 1; return Promise.reject(new Error('SECRET_SENTINEL_LOGIN')); };
  const afterLate = await p.get();
  eq(afterLate.status, 'unavailable', 'late success cannot overwrite the newer failure/newer probe');
  eq(api.calls, { status: 3, login: 3 }, 'a new bounded probe ran; the late success was not cached as green');
  notIncludes(JSON.stringify(staleRead), 'SECRET-NICKNAME');
  notIncludes(JSON.stringify(afterLate), 'SECRET_SENTINEL');
});

test('ACCT-13 cache coalescing and clone isolation: concurrent reads share one probe; returned copies cannot mutate authority', async () => {
  const api = {
    calls: { status: 0, login: 0 },
    async getStatus() { api.calls.status += 1; await sleep(25); return { online: true, good: true }; },
    async getLoginInfo() { api.calls.login += 1; await sleep(5); return { user_id: Number(EXPECTED), nickname: 'SECRET-NICKNAME' }; },
  };
  const p = makeProvider(api);
  eq(Object.keys(p).sort(), ['get'], 'provider exposes only the bounded get() observation API (no timers/start/stop)');
  const results = await Promise.all(Array.from({ length: 6 }, () => p.get()));
  eq(api.calls, { status: 1, login: 1 }, '6 concurrent reads coalesce into one underlying probe');
  for (const account of results) {
    assertShape(account);
    eq(account.status, 'online');
    eq(account.checkedAt, results[0].checkedAt);
  }
  ok(new Set(results).size === results.length, 'each read returns its own copy object');
  // Mutating returned copies (including future API shapes) must not change cached authority.
  results[0].status = 'bad';
  results[0].expectedId = OTHER;
  results[0].stale = true;
  const fresh = await p.get();
  eq(fresh.status, 'online');
  eq(fresh.expectedId, EXPECTED);
  eq(fresh.stale, false);
  eq(fresh.lastHealthyAt, results[1].lastHealthyAt);
});

test('ACCT-14 contract bounds clamp injected options: TTL <=10s, deadline <=3s, lastHealthyAt never regresses', async () => {
  // TTL injection can shorten, never extend, the contractual 10s reuse window.
  let t = 20_000;
  const api = mutableApi();
  const p = makeProvider(api, { now: () => t, cacheTtlMs: 60_000 });
  eq((await p.get()).status, 'online');
  const firstHealthy = t;
  eq(api.calls, { status: 1, login: 1 });
  t += 10_001;
  eq((await p.get()).status, 'online');
  eq(api.calls, { status: 2, login: 2 }, 'injected TTL cannot extend the 10s contract');

  // A backwards clock cannot lower the preserved lastHealthyAt.
  t = 9_000;
  const backwards = await p.get();
  assertShape(backwards);
  eq(backwards.status, 'online');
  eq(api.calls, { status: 3, login: 3 }, 'a backwards clock refreshes instead of trusting a negative age');
  eq(backwards.lastHealthyAt, 30_001, 'lastHealthyAt is monotonic (never regresses)');
  ok(firstHealthy < backwards.lastHealthyAt);

  // Deadline injection can shorten, never extend, the <=3s observation bound.
  const hung = hangingApi();
  const p2 = makeProvider(hung, { observationDeadlineMs: 60_000 });
  const started = Date.now();
  const account = await p2.get();
  const elapsed = Date.now() - started;
  eq(account.status, 'unavailable');
  eq(account.reason, 'timeout');
  ok(elapsed >= 2_800 && elapsed <= 4_500, `deadline capped at <=3s even when 60s is injected (elapsed=${elapsed}ms)`);
});

test('ACCT-15 wall-clock rollback before first observe cannot extend the observation wait past the deadline', async () => {
  const api = countRollbackApi();
  const p = makeProvider(api, { now: api.now, observationDeadlineMs: 20 });
  const started = Date.now();
  const account = await p.get();
  const elapsed = Date.now() - started;
  assertShape(account);
  eq(account.status, 'unavailable');
  eq(account.reason, 'timeout');
  eq(account.stale, false);
  eq(account.lastHealthyAt, null);
  ok(elapsed >= 10 && elapsed <= 250, `a backwards wall clock must not extend the 20ms observation wait (elapsed=${elapsed}ms)`);
  eq(api.calls, { status: 1, login: 1 });
  // Release the deferred APIs AFTER the assertions; a late success must not become cached green.
  api.resolveLate();
  await sleep(30);
  api.rejectNext();
  const after = await p.get();
  eq(after.status, 'unavailable');
  eq(after.lastHealthyAt, null, 'late success is discarded, never hidden healthy');
  eq(api.calls, { status: 2, login: 2 }, 'a fresh bounded probe replaced the discarded flight');
});

test('ACCT-16 reads after the flight guard expires do not renew waits, spawn probes, or accept delayed green', async () => {
  const seen = [];
  const onUnhandled = (reason) => seen.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const api = rollbackApi();
    const p = makeProvider(api, { now: api.now, observationDeadlineMs: 25 });
    const first = await p.get();
    eq(first.status, 'unavailable');
    ok(first.reason === 'timeout');
    await sleep(40); // the flight guard has expired while the hung flight stays retained

    const durations = [];
    for (let i = 0; i < 4; i += 1) {
      const started = Date.now();
      const account = await p.get();
      durations.push({ account, elapsed: Date.now() - started });
    }
    const concurrent = await Promise.all([p.get(), p.get(), p.get()]);
    for (const { account, elapsed } of durations) {
      assertShape(account);
      eq(account.status, 'unavailable');
      ok(account.reason === 'timeout');
      eq(account.stale, false);
      ok(elapsed <= 100, `expired retained flight must return without a renewed long wait (elapsed=${elapsed}ms)`);
    }
    for (const account of concurrent) {
      eq(account.status, 'unavailable');
      ok(account.reason === 'timeout');
    }
    eq(api.calls, { status: 1, login: 1 }, 'repeated reads of the expired retained flight spawn no extra probes');

    // Release deferred promises only after the repeated-read assertions; a late success must never
    // overwrite the timeout observation or revive it as current green.
    api.resolveLate();
    await sleep(50);
    api.rejectNext();
    const after = await p.get();
    eq(after.status, 'unavailable');
    eq(after.lastHealthyAt, null);
    eq(api.calls, { status: 2, login: 2 }, 'the delayed success was not cached; a fresh bounded probe ran');
    await sleep(20);
    eq(seen.length, 0, 'no unhandled rejection across the rollback/late-settle paths');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

await runAll();
