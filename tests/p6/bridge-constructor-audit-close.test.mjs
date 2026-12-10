// CONSTRUCTOR-CLEANUP-01..08 — createBridge 构造失败时必须释放自己持有的审计 fd，
// 并**原样**（值与身份不变）抛出原始构造错误。
//
// Regressions for the CONSTRUCTOR-AUDIT-01 accepted design (report-revision-02.md §2/§3):
// the audit WriteStream/fd is opened by createLogger during assembly (src/log.js:90) and,
// on any later construction failure, was previously abandoned with no closer reachable
// (log.close() is reachable only from stop() of an instance that is never returned).
//
// Fixture techniques REUSED from the accepted tests/p6/bridge-audit-close.test.mjs
// (no public product test hook, no new dependency):
//   · openAuditFds — kernel view via /proc/self/fd                     (tests/p6:22-33)
//   · fs.createWriteStream capture, filtered to the audit path         (tests/p6:47-53)
//   · explicit audit-stream OPEN barrier (tests/p6:73-79) — extended here to capture the
//     fd SYNCHRONOUSLY at the 'open' event so async pending-open can never fake "no leak"
//   · real fs.close gate (tests/p6:193-198) — release() performs the REAL native close
//   · observeSettlement / closeTurn (tests/p6:215-218)
//   · bounded() failure detectors (tests/p6:208-211) — detectors only: no arbitrary
//     sleeps, no blanket timeout inflation, no retries
//   · known original error object via narrowly filtered fs interception (tests/p6:233-234)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';

const NO_BOT_DEPS = {
  turnRunner: async () => { throw Error('no bot model allowed'); },
  history: { list: async () => [], unread: async () => [], markRead: async () => 0 },
  health: async () => ({ ok: true }),
};
// Self-contained persona fixture: this file never depends on the legacy persona path.
const PERSONA_FIXTURE = '# 构造清理夹具人设\n语气：测试夹具。\n禁止：无。\n';

/** 内核视角：当前进程仍持有的、指向该审计文件的文件描述符。 */
function openAuditFds(auditPath) {
  const found = [];
  let names = [];
  try { names = fs.readdirSync('/proc/self/fd'); } catch { return { supported: false, fds: [] }; }
  for (const name of names) {
    let link = '';
    try { link = fs.readlinkSync(path.join('/proc/self/fd', name)); } catch { continue; }
    const clean = link.replace(/ \(deleted\)$/u, '');
    if (clean === auditPath) found.push(Number(name));
  }
  return { supported: true, fds: found.sort((a, b) => a - b) };
}

/** Failure detector only: trips when a real product event never arrives. */
const bounded = (promise, label) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(label), { code: 'FIXTURE_BOUNDED' })), 2000); }),
  ]).finally(() => clearTimeout(timer));
};

const observeSettlement = (promise) => {
  const state = { settled: false };
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
};
const closeTurn = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Open barrier BEFORE any fd assertion. Resolves on the real 'open' event (fd scan taken
 * synchronously inside the handler) or pending===false; 'close'/'error' before open is a
 * fixture-precondition failure. This is what distinguishes async pending-open from a
 * genuinely released descriptor.
 */
function openBarrier(stream, auditPath) {
  const record = { via: null, pendingAtOpen: null, fdsAtOpen: null };
  const waiter = new Promise((resolve, reject) => {
    const onOpen = () => {
      if (record.via) return;
      record.via = 'open';
      record.pendingAtOpen = stream.pending;
      record.fdsAtOpen = openAuditFds(auditPath).fds;
      resolve(record);
    };
    if (typeof stream.pending === 'boolean' && stream.pending === false) return onOpen();
    stream.prependOnceListener('open', onOpen);
    stream.once('close', () => reject(Object.assign(new Error('audit stream closed before open (fixture precondition failure)'), { code: 'FIXTURE_PRECONDITION' })));
    stream.once('error', () => reject(Object.assign(new Error('audit stream errored before open (fixture precondition failure)'), { code: 'FIXTURE_PRECONDITION' })));
  });
  return { record, waiter: () => bounded(waiter, 'audit stream open barrier never fired') };
}

/**
 * Per-case owned fixture: config + persona + optional corrupt state inside a private
 * 0700 tmp dir (TMPDIR is owned by the guarded runner). All fs interception is narrowly
 * filtered to this case's own paths and restored in finally, including RED runs; every
 * captured stream, gate and fd is released/closed in finally.
 */
async function withCase(opts, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctor-cleanup-'));
  const sessionCwd = path.join(dir, 'sessions');
  const auditPath = path.join(dir, 'audit.log');
  const personaPath = path.join(dir, 'persona.md');
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(personaPath, PERSONA_FIXTURE);
  const payload = {
    catalogFile: '',
    onebot: { accessToken: 'test-out', inboundToken: 'test-in', selfId: '10001', httpUrl: 'http://127.0.0.1:1' },
    backend: { enabled: false, pathMap: {} },
    dsh: { sessionCwd },
    log: { auditPath },
    voice: { personaFile: personaPath, personaFallbackFile: personaPath },
    ...(opts.socialTopics ? { socialTopics: { enabled: true } } : {}),
  };
  fs.writeFileSync(configPath, JSON.stringify(payload));
  if (opts.preAudit !== undefined) fs.writeFileSync(auditPath, opts.preAudit);
  if (opts.corrupt) {
    fs.mkdirSync(sessionCwd, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(sessionCwd, opts.corrupt.name), opts.corrupt.body);
  }
  const streams = [];
  const realCreateWriteStream = fs.createWriteStream;
  const realClose = fs.close;
  const realMkdirSync = fs.mkdirSync;
  const closeReceipt = { realCloseCompleted: false, realCloseError: null };
  const fixture = {
    dir, sessionCwd, auditPath, configPath, streams, closeReceipt, enteredResolve: () => {},
    releaseCloseGate: () => {},
  };
  fs.createWriteStream = function (p, options) {
    if (String(p) !== auditPath) return realCreateWriteStream.call(this, p, options);
    const merged = { ...options };
    if (opts.closeImpl) merged.fs = { ...fs, close: (fd, cb) => opts.closeImpl(fd, cb, realClose, fixture) };
    const stream = realCreateWriteStream.call(this, p, merged);
    // Test-level observer only: intentional fixture errors must not become uncaught
    // exceptions. Product behaviour is asserted through logger close/rethrow instead.
    stream.on('error', () => {});
    stream.__closed = new Promise((resolve) => stream.once('close', resolve));
    streams.push(stream);
    return stream;
  };
  if (opts.throwOnSessionCwd) {
    // Narrowly filtered fs interception: ONLY this case's dsh.sessionCwd mkdir
    // (src/index.js:147) throws; createLogger's audit-dir mkdir (src/log.js:84) and
    // every other mkdir keep working.
    fs.mkdirSync = function (p, ...rest) {
      if (String(p) === sessionCwd) throw opts.throwOnSessionCwd;
      return realMkdirSync.call(this, p, ...rest);
    };
  }
  try {
    await run(fixture);
  } finally {
    fs.createWriteStream = realCreateWriteStream;
    fs.mkdirSync = realMkdirSync;
    for (const stream of streams) {
      try { stream.destroy(); } catch { /* best-effort teardown */ }
      try { fixture.releaseCloseGate(); } catch { /* best-effort teardown */ }
      try { await bounded(stream.__closed, 'teardown: audit stream never closed'); } catch { /* evidence already recorded */ }
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* keep evidence if removal is contested */ }
  }
}

function startConstruction(fixture) {
  const promise = createBridge({ configPath: fixture.configPath, env: {}, deps: NO_BOT_DEPS });
  const state = observeSettlement(promise);
  let resolved = false;
  promise.then(() => { resolved = true; }, () => { /* rejection asserted by the case */ });
  return { promise, state, wasResolved: () => resolved };
}

const corruptSocial = { socialTopics: true, corrupt: { name: 'social-topics.json', body: '{"version":2}' } };
const corruptInteractions = { corrupt: { name: 'interaction-boundaries.json', body: '{"version":1,"members":"x"}' } };
const isConfigInvalid = (error) => error?.code === 'CONFIG_INVALID';
const captureStream = (fx) => {
  const stream = fx.streams[0];
  ok(stream, 'audit stream must be captured synchronously after createBridge()');
  return stream;
};

test('CONSTRUCTOR-CLEANUP-01 corrupt social-topics state: failed construction closes the audit fd it owns', async () => {
  await withCase(corruptSocial, async (fx) => {
    const { promise, wasResolved } = startConstruction(fx);
    const stream = captureStream(fx);
    const barrier = openBarrier(stream, fx.auditPath);
    const opened = await barrier.waiter();
    ok(opened.via === 'open' || opened.pendingAtOpen === false, 'fd assertions require a real open barrier, not a pending open');
    ok(opened.fdsAtOpen.length >= 1, 'the audit fd must really exist at open time (pending-open cannot fake a clean leak check)');
    await rejects(() => promise, isConfigInvalid, 'construction must reject with the corrupt-state CONFIG_INVALID error');
    eq(wasResolved(), false, 'a failed construction must never resolve to a bridge');
    eq(openAuditFds(fx.auditPath).fds, [], 'failed construction must release the audit fd it owns');
    eq(stream.closed, true, 'failed construction must close the audit stream (real close event)');
    await bounded(stream.__closed, 'audit close event never fired');
  });
});

test('CONSTRUCTOR-CLEANUP-02 corrupt interaction-boundaries state: same cleanup with the open barrier first', async () => {
  await withCase(corruptInteractions, async (fx) => {
    const { promise, wasResolved } = startConstruction(fx);
    const stream = captureStream(fx);
    const barrier = openBarrier(stream, fx.auditPath);
    const opened = await barrier.waiter();
    ok(opened.pendingAtOpen === false && opened.via === 'open', 'the captured stream must be open before fd assertions');
    ok(opened.fdsAtOpen.length >= 1, 'the audit fd must really exist at open time');
    await rejects(() => promise, isConfigInvalid, 'construction must reject with the corrupt-state CONFIG_INVALID error');
    eq(wasResolved(), false, 'a failed construction must never resolve to a bridge');
    eq(openAuditFds(fx.auditPath).fds, [], 'failed construction must release the audit fd it owns');
    eq(stream.closed, true, 'the audit stream must reach its real close event');
    await bounded(stream.__closed, 'audit close event never fired');
  });
});

test('CONSTRUCTOR-CLEANUP-03 the rejection is held until the actual fd close completes (real fs.close gate)', async () => {
  let enteredResolve;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  await withCase({
    ...corruptInteractions,
    closeImpl: (fd, cb, realClose, fixture) => {
      let released = false;
      fixture.releaseCloseGate = () => { if (!released) { released = true; realClose(fd, cb); } };
      fixture.enteredResolve();
    },
  }, async (fx) => {
    fx.enteredResolve = enteredResolve;
    const { promise, state, wasResolved } = startConstruction(fx);
    const stream = captureStream(fx);
    const barrier = openBarrier(stream, fx.auditPath);
    await barrier.waiter();
    const first = await bounded(Promise.race([
      entered.then(() => 'close-attempted'),
      promise.then(() => 'settled', () => 'settled'),
    ]), 'neither a real close attempt nor a settlement was observed');
    eq(first, 'close-attempted', 'construction must attempt the real audit fd close before rejecting');
    eq(state.settled, false, 'construction must stay unsettled while the real fs.close is held');
    await closeTurn();
    eq(state.settled, false, 'still unsettled after one full turn with the gate held');
    ok(openAuditFds(fx.auditPath).fds.length >= 1, 'the held gate must keep the real fd open (deterministic leak-proof observation point)');
    // RELEASE the gate BEFORE awaiting the rejection (CONSTRUCTOR-AUDIT-01 note 1).
    fx.releaseCloseGate();
    await rejects(() => promise, isConfigInvalid, 'construction must reject with the original corrupt-state error');
    eq(wasResolved(), false, 'a failed construction must never resolve to a bridge');
    await bounded(stream.__closed, 'audit close event never fired after gate release');
    eq(stream.closed, true, 'the real close event must fire after gate release');
    eq(openAuditFds(fx.auditPath).fds, [], 'the audit fd must be released after the gate release');
  });
});

test('CONSTRUCTOR-CLEANUP-04 the known original construction error object survives cleanup unchanged', async () => {
  const injected = Object.assign(Error('ctor-injected'), { code: 'EACCES' });
  await withCase({ throwOnSessionCwd: injected }, async (fx) => {
    const { promise, wasResolved } = startConstruction(fx);
    const stream = captureStream(fx);
    const barrier = openBarrier(stream, fx.auditPath);
    const opened = await barrier.waiter();
    ok(opened.fdsAtOpen.length >= 1, 'the audit fd must really exist at open time');
    let caught = null;
    try { await promise; } catch (error) { caught = error; }
    ok(caught !== null, 'construction must reject');
    ok(caught === injected, 'the original construction error VALUE and IDENTITY must survive cleanup');
    eq(wasResolved(), false, 'a failed construction must never resolve to a bridge');
    eq(openAuditFds(fx.auditPath).fds, [], 'failed construction must release the audit fd it owns');
    eq(stream.closed, true, 'the audit stream must reach its real close event');
  });
});

test('CONSTRUCTOR-CLEANUP-05 cleanup failure AND diagnostic failure are both droppable; the original error survives', async () => {
  const injected = Object.assign(Error('ctor-injected'), { code: 'EACCES' });
  // The fallible `code` FIELD ACCESS is an accessor: Object.assign would invoke a getter
  // at fixture setup, so it must be defined as a real accessor property.
  const closeError = Error('injected-close-failure');
  Object.defineProperty(closeError, 'code', {
    configurable: true,
    get() { throw Object.assign(Error('code-getter-throws'), { code: 'FIXTURE_FIELD' }); },
  });
  const reached = { diagnostic: false };
  await withCase({
    throwOnSessionCwd: injected,
    // The injected close error is returned ONLY after the REAL native descriptor close.
    closeImpl: (fd, cb, realClose, fixture) => {
      realClose(fd, (realErr) => {
        fixture.closeReceipt.realCloseError = realErr ?? null;
        fixture.closeReceipt.realCloseCompleted = true;
        cb(closeError);
      });
    },
  }, async (fx) => {
    const realWrite = process.stderr.write;
    process.stderr.write = function () {
      reached.diagnostic = true;
      throw Object.assign(Error('diagnostic-emission-throws'), { code: 'FIXTURE_STDERR' });
    };
    try {
      const { promise, wasResolved } = startConstruction(fx);
      const stream = captureStream(fx);
      const barrier = openBarrier(stream, fx.auditPath);
      await barrier.waiter();
      let caught = null;
      try { await promise; } catch (error) { caught = error; }
      ok(caught === injected, 'the original construction error must survive BOTH cleanup and diagnostic failures');
      eq(wasResolved(), false, 'a failed construction must never resolve to a bridge');
      eq(reached.diagnostic, true, 'the injected diagnostic emission path must have been reached (reached flag)');
      eq(fx.closeReceipt.realCloseCompleted, true, 'the real native descriptor close must run before the injected close error is reported');
      eq(fx.closeReceipt.realCloseError, null, 'the real native close itself must succeed');
      eq(openAuditFds(fx.auditPath).fds, [], 'the real fd must be released even when an injected close error is returned');
      eq(stream.closed, true, 'the audit stream must reach its real close event');
    } finally {
      process.stderr.write = realWrite;
    }
  });
});

test('CONSTRUCTOR-CLEANUP-06 cleanup failure is reported as a best-effort diagnostic record', async () => {
  const injected = Object.assign(Error('ctor-injected'), { code: 'EACCES' });
  const closeError = Object.assign(Error('injected-close-failure'), { code: 'EFIXTURE' });
  await withCase({
    throwOnSessionCwd: injected,
    closeImpl: (fd, cb, realClose, fixture) => {
      realClose(fd, (realErr) => {
        fixture.closeReceipt.realCloseError = realErr ?? null;
        fixture.closeReceipt.realCloseCompleted = true;
        cb(closeError);
      });
    },
  }, async (fx) => {
    const records = [];
    const capture = (original) => function (chunk, ...rest) {
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) { try { records.push(JSON.parse(line)); } catch { /* non-JSON output is ignored */ } }
      }
      return true;
    };
    const realOut = process.stdout.write;
    const realErrWrite = process.stderr.write;
    process.stdout.write = capture(realOut);
    process.stderr.write = capture(realErrWrite);
    try {
      const { promise, wasResolved } = startConstruction(fx);
      const stream = captureStream(fx);
      const barrier = openBarrier(stream, fx.auditPath);
      await barrier.waiter();
      let caught = null;
      try { await promise; } catch (error) { caught = error; }
      ok(caught === injected, 'the original construction error must survive the cleanup failure');
      eq(wasResolved(), false, 'a failed construction must never resolve to a bridge');
      const diag = records.filter((r) => r.event === 'bridge.constructor-cleanup-failed');
      eq(diag.length, 1, 'exactly one best-effort cleanup-failed diagnostic record must be emitted');
      eq(diag[0].code, 'EFIXTURE', 'the diagnostic record must carry the close error code');
      eq(fx.closeReceipt.realCloseCompleted, true, 'the real native descriptor close must run before the injected close error is reported');
      eq(openAuditFds(fx.auditPath).fds, [], 'the real fd must be released even when an injected close error is returned');
    } finally {
      process.stdout.write = realOut;
      process.stderr.write = realErrWrite;
    }
  });
});

test('CONSTRUCTOR-CLEANUP-07 close-success path keeps the patched diagnostic UNINVOKED and the original error intact (NOT cleanup-failure coverage)', async () => {
  // CONSTRUCTOR-AUDIT-01 review note 2: with log.close() succeeding there is NO
  // cleanup-failure diagnostic to emit. This case therefore deliberately observes a
  // patched-but-uninvoked diagnostic and is NOT counted as failure coverage; the combined
  // cleanup+diagnostic failure case (05) is the diagnostic-failure coverage, with its
  // reached flag proving the injected diagnostic path executed.
  const injected = Object.assign(Error('ctor-injected'), { code: 'EACCES' });
  const reached = { diagnostic: false };
  await withCase({ throwOnSessionCwd: injected }, async (fx) => {
    const realWrite = process.stderr.write;
    process.stderr.write = function () {
      reached.diagnostic = true;
      throw Object.assign(Error('diagnostic-emission-throws'), { code: 'FIXTURE_STDERR' });
    };
    try {
      const { promise, wasResolved } = startConstruction(fx);
      const stream = captureStream(fx);
      const barrier = openBarrier(stream, fx.auditPath);
      await barrier.waiter();
      let caught = null;
      try { await promise; } catch (error) { caught = error; }
      ok(caught === injected, 'the original construction error must survive a poisoned stderr');
      eq(wasResolved(), false, 'a failed construction must never resolve to a bridge');
      eq(reached.diagnostic, false, 'no cleanup-failure diagnostic exists to emit when close() succeeded (uninvoked by design)');
      eq(openAuditFds(fx.auditPath).fds, [], 'the audit fd must be released (close succeeded for real)');
      eq(stream.closed, true, 'the audit stream must reach its real close event');
    } finally {
      process.stderr.write = realWrite;
    }
  });
});

test('CONSTRUCTOR-CLEANUP-08 normal construction/stop behavior, audit bytes and redaction stay intact', async () => {
  await withCase({
    preAudit: '{"ts":"2026-01-01T00:00:00.000Z","level":"info","event":"preexisting.marker","kind":"audit"}\n',
  }, async (fx) => {
    const { promise, wasResolved } = startConstruction(fx);
    const bridge = await promise;
    eq(wasResolved(), true, 'a healthy construction must resolve');
    const stream = captureStream(fx);
    const barrier = openBarrier(stream, fx.auditPath);
    await barrier.waiter();
    bridge.log.audit('ctor-cleanup.redaction', {
      marker: 'redaction-probe-0003',
      configuredSecret: 'test-out',
      hex: '0123456789abcdef0123456789abcdef',
      tokenish: 'a'.repeat(40),
      base64: 'base64://' + 'A'.repeat(40),
      cookie: 'dsh-auth-session=v1.abcdef0123456789',
    });
    ok(openAuditFds(fx.auditPath).fds.length >= 1, 'the audit fd must be held while the bridge is alive');
    await bridge.stop();
    eq(openAuditFds(fx.auditPath).fds, [], 'stop() must release the audit fd');
    eq(stream.closed, true, 'stop() must close the audit stream');
    const text = fs.readFileSync(fx.auditPath, 'utf8');
    ok(text.includes('preexisting.marker'), 'pre-existing audit bytes must survive');
    ok(text.includes('redaction-probe-0003'), 'new audit bytes must be drained by stop()');
    ok(text.includes('ctor-cleanup.redaction'), 'the audit event name must survive');
    ok(text.includes('"kind":"audit'), 'the audit kind envelope must survive');
    ok(!text.includes('test-out'), 'the configured secret must stay redacted');
    ok(!text.includes('0123456789abcdef0123456789abcdef'), '32-hex must stay redacted');
    ok(!text.includes('a'.repeat(40)), 'token-ish runs must stay redacted');
    ok(!text.includes('base64://' + 'A'.repeat(40)), 'base64 payloads must stay redacted');
    ok(!text.includes('dsh-auth-session=v1.abcdef0123456789'), 'dsh-auth cookies must stay redacted');
    ok(text.includes('[redacted:secret]'), 'configured secrets must use the documented placeholder');
  });
});

await runAll();
