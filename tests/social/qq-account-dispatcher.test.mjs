// QQ-ACCOUNT Task1 — bounded initiative dispatcher RED/GREEN tests (qq-account).
// Dispatcher is isolated: getHost/send/reserve/recheck/settle are injected, so these tests prove
// lifecycle, single-due-per-tick, non-overlap, stop suppression, real-ACK-only delivery, cooldown
// and budget without any network/QQ/model/backend/tool call or fabricated inbound event.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, ok, eq, includes, notIncludes, sleep, waitFor, runAll } from '../harness.mjs';
import { createInitiativeDispatcher } from '../../src/social/initiative-dispatcher.js';
import { createSocialRuntime } from '../../src/social/runtime.js';
import { createOneBotApi } from '../../src/onebot/api.js';
import { BridgeError } from '../../src/errors.js';

const KEY = 'group:900000001';
const USER = '30001';
const CONTENT = '之前那个配装问题后来怎么样了';

function silentLog() { return { info() {}, warn() {}, debug() {}, audit() {}, error() {} }; }

function fakes(over = {}) {
  const ck = over.clock ?? { t: 1_700_000_000_000 };
  const state = { sent: [], settled: [], reserveCalls: 0, hostCalls: [], hostSeen: [], recheckCount: 0 };
  const reservationBase = {
    reserved: true, id: 'init-1', handle: { handleId: 1 }, key: KEY, target: USER,
    content: CONTENT, sourceMessageId: 'source-message-must-not-leak',
  };
  const reserve = async (opts = {}) => {
    state.reserveCalls += 1;
    if (over.reserveImpl) return over.reserveImpl({ opts, state, ck });
    if (state.reserveCalls > (over.reservations ?? 1)) return { reserved: false, reason: 'no-due-followup' };
    if (opts.getHost) {
      const h = await opts.getHost({ key: KEY, userId: USER });
      state.hostSeen.push(h);
      const blocked = over.hostBlock?.(h, ck);
      if (blocked) return { reserved: false, reason: blocked };
    }
    return over.reservation ?? reservationBase;
  };
  const getHost = async (ctx = {}) => {
    state.hostCalls.push(ctx);
    if (over.hostImpl) return over.hostImpl(ctx, state, ck);
    return { mode: 'normal', allow: true, platformSupportsProactive: true, maxPerHour: 6 };
  };
  const recheck = async (args) => {
    state.recheckCount += 1;
    if (over.recheckImpl) return over.recheckImpl(args, state);
    return over.gate ?? { allow: true };
  };
  const send = async (args) => {
    state.sent.push(args);
    if (over.sendImpl) return over.sendImpl(args, state);
    return over.ack ?? { ok: true, messageId: 'ack-1' };
  };
  const settle = async (args) => {
    state.settled.push(args);
    if (over.settleImpl) return over.settleImpl(args, state);
    return { ok: true, persisted: true };
  };
  const dispatcher = createInitiativeDispatcher({
    getHost, send, reserve, recheck, settle,
    intervalMs: over.intervalMs ?? 60000,
    cooldownMs: over.cooldownMs ?? 60000,
    budgetPerHour: over.budgetPerHour ?? 6,
    onDelivered: over.onDelivered,
    now: () => ck.t,
    log: silentLog(),
  });
  return { dispatcher, state, ck, reservationBase };
}

function apiFullHost(over = {}) {
  return {
    mode: 'normal', allow: true, keyAllowed: true, denied: false, quiet: false,
    memberRestricted: false, topicClosed: false, activeDiscussion: false,
    semanticWillingness: true, behaviorAllowed: true, behaviorReason: null,
    budgetRemaining: 3, cooldownUntil: 0, maxPerHour: 6,
    ...over,
  };
}

function apiRuntime(baseDir) {
  const config = {
    onebot: { platform: 'qq-account', selfId: '1000000001' },
    social: {
      enabled: true, stateDir: path.join(baseDir, 'social'),
      analysis: { enabled: false }, initiative: { enabled: true, followupDelayMs: 1, followupTtlMs: 3600000, maxPending: 8 },
      styleFeedback: { enabled: true }, stickerConsent: { enabled: true }, personaInterests: [],
    },
    dsh: { sessionCwd: path.join(baseDir, 'state') },
    allow: { denyUsers: [] },
  };
  return createSocialRuntime({ config, log: silentLog(), botUserId: '1000000001' });
}

function seedApiProposal(social) {
  const ev = {
    kind: 'group', key: KEY, userId: USER, groupId: '900000001', text: '我那个配装问题还没解决',
    messageId: 'm-15', nickname: '甲', time: null, mentionedSelf: true, mentionedOthers: false, atList: [], imageFiles: [],
  };
  social.observe(ev, { eligible: true });
  const source = social.normalizeSource(ev);
  const proposal = social.proposeFollowup({
    source, content: CONTENT, kind: 'followup', dueAt: Date.now() - 1, expiresAt: Date.now() + 600000,
  });
  eq(proposal.accepted, true);
  return proposal;
}

function apiDispatcher(social, onebotApi) {
  return createInitiativeDispatcher({
    getHost: () => apiFullHost(),
    reserve: (opts = {}) => social.reserveSourcedDue(opts),
    recheck: ({ reservation, host }) => social.recheckSourcedDue({ id: reservation.id, handle: reservation.handle, key: reservation.key, userId: reservation.target, host }),
    settle: ({ reservation, outcome }) => social.settleSourcedFollowup({ id: reservation.id, handle: reservation.handle, outcome }),
    send: async ({ content }) => onebotApi.sendGroupMsg('900000001', [{ type: 'text', data: { text: content } }]),
    log: silentLog(),
  });
}

test('QQDSP-01 一次 tick 只发有界 proposal.content，一个 text 段，不泄露原始来源细节', async () => {
  const { dispatcher, state } = fakes();
  const result = await dispatcher.tick();
  eq(result.sent, true, `tick must send: ${JSON.stringify(result)}`);
  eq(state.sent.length, 1);
  const args = state.sent[0];
  eq(Object.keys(args).sort(), ['content', 'key', 'proposalId', 'segments', 'target'].sort(), 'send surface must be minimal');
  eq(args.content, CONTENT);
  eq(Array.isArray(args.segments) && args.segments.length, 1, 'exactly one bounded text segment');
  eq(args.segments[0], { type: 'text', data: { text: CONTENT } });
  notIncludes(JSON.stringify(args), 'source-message-must-not-leak', 'raw source id must never reach the send surface');
  eq(state.settled.length, 1);
  eq(state.settled[0].outcome, 'delivered', 'a real platform message id is a true delivery ACK');
  eq(dispatcher.stats().delivered, 1);
});

test('QQDSP-02 无到期来源不发、不预留、不结算', async () => {
  const { dispatcher, state } = fakes({ reserveImpl: async () => ({ reserved: false, reason: 'no-due-followup' }) });
  const result = await dispatcher.tick();
  eq(result.skipped, 'no-due-followup');
  eq(state.sent.length, 0, 'no source => no send');
  eq(state.settled.length, 0, 'no reservation => no ACK mutation');
  eq(dispatcher.stats().reserved, 0);
});

test('QQDSP-03 每 tick 最多处理一个到期提议；逐 tick 推进而不叠加', async () => {
  const { dispatcher, state, reservationBase } = fakes({
    reserveImpl: async ({ state: s }) => ({ ...reservationBase, id: `init-${s.reserveCalls}` }),
  });
  await dispatcher.tick();
  await dispatcher.tick();
  eq(state.reserveCalls, 2, 'exactly one reserve attempt per tick');
  eq(state.sent.length, 2, 'max one due proposal per tick');
  eq(state.sent[0].proposalId, 'init-1');
  eq(state.sent[1].proposalId, 'init-2');
});

test('QQDSP-04 tick 不重叠：慢 tick 在途时下一次 tick 明确跳过', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let first = true;
  const { dispatcher, state } = fakes({
    reserveImpl: async ({ reservationBase: _r } = {}) => {
      if (first) { first = false; await gate; }
      return { reserved: false, reason: 'no-due-followup' };
    },
  });
  const tick1 = dispatcher.tick();
  await sleep(10);
  const tick2 = await dispatcher.tick();
  eq(tick2.skipped, 'busy', 'overlapping tick must be skipped');
  eq(state.reserveCalls, 1);
  release();
  await tick1;
  eq(state.reserveCalls, 1, 'released tick still only performed one reserve');
});

test('QQDSP-05 stop 在等待宿主期间抑制发送：不发送，预留被安全释放', async () => {
  let release;
  const pendingHost = new Promise((resolve) => { release = resolve; });
  const { dispatcher, state } = fakes({ hostImpl: () => pendingHost });
  const tickP = dispatcher.tick();
  await sleep(10);
  const stopP = dispatcher.stop();
  release({ mode: 'normal', allow: true });
  const result = await tickP;
  await stopP;
  eq(result.skipped, 'stopped', 'work stopped while awaiting host');
  eq(state.sent.length, 0, 'no send after stop');
  eq(state.settled.length, 1);
  eq(state.settled[0].outcome, 'failed', 'un-sent reservation is released (never claimed delivery)');
  eq((await dispatcher.tick()).skipped, 'stopped');
  eq(state.reserveCalls, 1, 'stopped dispatcher reserves nothing new');
});

test('QQDSP-06 stop 在等待发送期间：不重发；已取得真实 ACK 则如实记录送达', async () => {
  let releaseSend;
  const pendingSend = new Promise((resolve) => { releaseSend = resolve; });
  const { dispatcher, state } = fakes({ sendImpl: () => pendingSend });
  const tickP = dispatcher.tick();
  await waitFor(() => state.sent.length === 1, { message: 'send should be in flight' });
  const stopP = dispatcher.stop();
  releaseSend({ ok: true, messageId: 'real-ack-9' });
  await tickP;
  await stopP;
  eq(state.sent.length, 1, 'no duplicate send after stop');
  eq(state.settled.length, 1);
  eq(state.settled[0].outcome, 'delivered', 'actual platform ACK must be recorded truthfully even during stop');
  eq(dispatcher.stats().delivered, 1);
  eq((await dispatcher.tick()).skipped, 'stopped');
  eq(state.reserveCalls, 1);
});

test('QQDSP-07 冷却只在真实 ACK 后生效；冷却期内不预留发送，冷却过后恢复', async () => {
  const ck = { t: 1_700_000_000_000 };
  const { dispatcher, state } = fakes({
    clock: ck, cooldownMs: 60000, reservations: 5,
    hostBlock: (h, clock) => (h.cooldownUntil > clock.t ? 'cooldown' : null),
  });
  await dispatcher.tick();
  eq(state.sent.length, 1);
  ck.t += 1000;
  const blocked = await dispatcher.tick();
  eq(blocked.skipped, 'cooldown', `tracked ACK cooldown must block next due proposal: ${JSON.stringify(blocked)}`);
  eq(state.sent.length, 1);
  ok(state.hostSeen.at(-1).cooldownUntil >= ck.t + 50000, 'tracked cooldown must be exposed to the host gate');
  ck.t += 61000;
  await dispatcher.tick();
  eq(state.sent.length, 2, 'after cooldown a different due proposal may send');
});

test('QQDSP-08 预算按真实 ACK 计数；耗尽后不发送', async () => {
  const ck = { t: 1_700_000_000_000 };
  const { dispatcher, state } = fakes({
    clock: ck, budgetPerHour: 1, reservations: 5,
    hostImpl: () => ({ mode: 'normal', allow: true, maxPerHour: 1 }),
    hostBlock: (h) => (h.budgetRemaining <= 0 ? 'budget' : null),
  });
  await dispatcher.tick();
  eq(state.sent.length, 1);
  ck.t += 1000;
  const blocked = await dispatcher.tick();
  eq(blocked.skipped, 'budget');
  eq(state.sent.length, 1);
  eq(state.hostSeen.at(-1).budgetRemaining, 0);
});

test('QQDSP-09 未知 ACK 挂起、不伪造送达、不建立冷却；缺真实 ID 同样挂起', async () => {
  const ck = { t: 1_700_000_000_000 };
  const { dispatcher, state } = fakes({ clock: ck, ack: { ok: false, unknown: true } });
  await dispatcher.tick();
  eq(state.settled.at(-1).outcome, 'unknown', 'unknown delivery held, never claimed delivered');
  eq(dispatcher.stats().unknown, 1);
  eq(dispatcher.stats().delivered, 0);
  ck.t += 1000;
  await dispatcher.tick();
  eq(state.hostSeen.length >= 1 && state.hostSeen.at(-1).cooldownUntil, 0, 'unknown ACK must not create cooldown');

  const missingId = fakes({ ack: { ok: true } });
  await missingId.dispatcher.tick();
  eq(missingId.state.settled.at(-1).outcome, 'unknown', 'no fabricated message id is accepted as delivery');
  eq(missingId.state.settled.length, 1);
});

test('QQDSP-10 发送异常分类：只有权威的送达前拒绝才可重试，其余一律 unknown/held', async () => {
  const timeout = fakes({ sendImpl: async () => { throw Object.assign(new Error('timeout'), { code: 'ONEBOT_NOT_CONNECTED' }); } });
  await timeout.dispatcher.tick();
  eq(timeout.state.settled.at(-1).outcome, 'unknown');
  eq(timeout.dispatcher.stats().unknown, 1);

  // api.js 用同一个 ONEBOT_ACTION_FAILED 表示 HTTP200 非 JSON / HTTP 非 2xx / retcode≠0：
  // 无结构化 retcode 的异常不能当作“已明确拒绝”，必须按 unknown 挂起。
  const ambiguous = fakes({ sendImpl: async () => { throw new BridgeError('ONEBOT_ACTION_FAILED', 'HTTP 200 返回非 JSON', { action: 'send_group_msg' }); } });
  await ambiguous.dispatcher.tick();
  eq(ambiguous.state.settled.at(-1).outcome, 'unknown', 'ONEBOT_ACTION_FAILED without retcode must be held');
  eq(ambiguous.dispatcher.stats().failed, 0);
  eq(ambiguous.dispatcher.stats().unknown, 1);

  const non2xx = fakes({ sendImpl: async () => { throw new BridgeError('ONEBOT_ACTION_FAILED', 'HTTP 502', { action: 'send_group_msg', status: 502 }); } });
  await non2xx.dispatcher.tick();
  eq(non2xx.state.settled.at(-1).outcome, 'unknown', 'non-2xx could have executed; held');

  const auth = fakes({ sendImpl: async () => { throw new BridgeError('ONEBOT_AUTH_FAILED', '鉴权失败', { action: 'send_group_msg', status: 401 }); } });
  await auth.dispatcher.tick();
  eq(auth.state.settled.at(-1).outcome, 'failed', 'auth rejection cannot have delivered');

  const rejected = fakes({ sendImpl: async () => { throw new BridgeError('ONEBOT_ACTION_FAILED', '平台拒绝', { action: 'send_group_msg', retcode: 1200 }); } });
  await rejected.dispatcher.tick();
  eq(rejected.state.settled.at(-1).outcome, 'failed', 'authoritative non-zero OneBot retcode is a pre-delivery rejection');
  eq(rejected.dispatcher.stats().failed, 1);
});

test('QQDSP-11 发送前重查不通过就不发送；空内容也不发送', async () => {
  const denied = fakes({ gate: { allow: false, reason: 'cooldown' } });
  await denied.dispatcher.tick();
  eq(denied.state.sent.length, 0, 'current-state recheck denies send');
  eq(denied.state.settled.at(-1).outcome, 'failed');

  const empty = fakes({ reservation: { reserved: true, id: 'init-e', handle: {}, key: KEY, target: USER, content: '   ' } });
  await empty.dispatcher.tick();
  eq(empty.state.sent.length, 0);
  eq(empty.state.settled.at(-1).outcome, 'failed');
});

test('QQDSP-12 start/stop 生命周期：真实有界定时器，不重复启动，stop 后无残留工作', async () => {
  const { dispatcher, state } = fakes({ intervalMs: 100 });
  eq(dispatcher.stats().timerActive, false, 'no timer before start');
  eq(dispatcher.start().started, true);
  eq(dispatcher.start().already, true, 'start is idempotent (bounded dispatcher)');
  eq(dispatcher.stats().timerActive, true);
  await waitFor(() => state.sent.length === 1, { timeoutMs: 3000, message: 'dispatcher timer should dispatch one due proposal' });
  eq(await dispatcher.stop().then((r) => r.stopped), true);
  eq(dispatcher.stats().timerActive, false, 'stop must clear the timer');
  const reservationsAtStop = state.reserveCalls;
  await sleep(300);
  eq(state.reserveCalls, reservationsAtStop, 'stopped dispatcher must not tick again');
  eq(state.sent.length, 1, 'stop suppresses further sends');
  eq(await dispatcher.stop().then((r) => r.stopped), true, 'stop is idempotent');
});

test('QQDSP-13 构造缺依赖立即失败（不允许半接线调度器）', () => {
  for (const missing of ['getHost', 'send', 'reserve', 'recheck', 'settle']) {
    const deps = { getHost: () => ({}), send: () => ({}), reserve: () => ({}), recheck: () => ({}), settle: () => ({}) };
    delete deps[missing];
    let threw = null;
    try { createInitiativeDispatcher(deps); } catch (err) { threw = err; }
    ok(threw instanceof TypeError, `${missing} missing must throw TypeError`);
  }
});

test('QQDSP-14 生产 OneBot API：HTTP200 非 JSON => unknown 挂起；不重试、重启也不重发', async () => {
  let serverHits = 0;
  const server = http.createServer((req, res) => {
    serverHits += 1;
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('definitely-not-json'); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsp-api-'));
  const onebotApi = createOneBotApi({ httpUrl: `http://127.0.0.1:${port}`, accessToken: 'tok-1234567890', timeoutMs: 2000, log: silentLog() });
  try {
    const social = apiRuntime(baseDir);
    const proposal = seedApiProposal(social);
    const first = apiDispatcher(social, onebotApi);
    await first.tick();
    eq(first.stats().unknown, 1, 'malformed 200 body must be unknown/held');
    eq(first.stats().delivered, 0);
    eq(serverHits, 1);
    eq(social.initiative.get(proposal.id).status, 'held', 'unknown delivery is persisted as held');
    await first.tick();
    eq(serverHits, 1, 'same process must not retry an unknown delivery');

    const restartedSocial = apiRuntime(baseDir);
    eq(restartedSocial.initiative.get(proposal.id).status, 'held', 'held survives restart');
    const restarted = apiDispatcher(restartedSocial, onebotApi);
    await restarted.tick();
    eq(serverHits, 1, 'restart must not resend an unknown delivery');
    eq(restartedSocial.initiative.history().length, 0, 'no delivery claimed');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('QQDSP-15 真实送达 ACK 后 onDelivered 恰好一次并携带持久化事实；unknown/失败/未发送不记', async () => {
  let marks = 0;
  let last = null;
  const delivered = fakes({ onDelivered: (info) => { marks += 1; last = info; } });
  await delivered.dispatcher.tick();
  eq(delivered.state.settled.at(-1).outcome, 'delivered');
  eq(marks, 1, 'confirmed ACK marks exactly once');
  eq(last && last.persisted, true, 'durable delivered ACK is reported as persisted');
  eq(last.messageId, 'ack-1');
  ok(typeof last.sentText !== 'string' || last.sentText.length > 0);

  let notDurableMarks = 0;
  let notDurableInfo = null;
  const notDurable = fakes({
    settleImpl: async () => ({ ok: false, reason: 'not-durable', persisted: false }),
    onDelivered: (info) => { notDurableMarks += 1; notDurableInfo = info; },
  });
  await notDurable.dispatcher.tick();
  eq(notDurableMarks, 1, 'actual ACK still notifies exactly once when the ledger cannot persist');
  eq(notDurableInfo.persisted, false, 'non-durable ACK must be reported honestly');

  const unknown = fakes({ ack: { ok: false, unknown: true }, onDelivered: () => { marks += 1; } });
  await unknown.dispatcher.tick();
  eq(marks, 1, 'unknown ACK must not mark');

  const failed = fakes({ gate: { allow: false, reason: 'mode-mute' }, onDelivered: () => { marks += 1; } });
  await failed.dispatcher.tick();
  eq(marks, 1, 'denied / not-sent reservation must not mark');

  const thrown = fakes({ sendImpl: async () => { throw Object.assign(new Error('timeout'), { code: 'ONEBOT_NOT_CONNECTED' }); }, onDelivered: () => { marks += 1; } });
  await thrown.dispatcher.tick();
  eq(marks, 1, 'unknown send error must not mark');
});

test('QQDSP-17 出站策略明确拒绝是终态（rejected），不是可重试 failed', async () => {
  const blocked = fakes({ sendImpl: async () => { const e = new BridgeError('SENSITIVE_BLOCKED', '出站策略拒绝'); e.definitive = true; throw e; } });
  await blocked.dispatcher.tick();
  eq(blocked.state.settled.at(-1).outcome, 'rejected');
  eq(blocked.dispatcher.stats().rejected, 1);
  eq(blocked.dispatcher.stats().failed, 0);
  eq(blocked.dispatcher.stats().unknown, 0);

  const plainSensitive = fakes({ sendImpl: async () => { throw new BridgeError('SENSITIVE_BLOCKED', '出站策略拒绝'); } });
  await plainSensitive.dispatcher.tick();
  eq(plainSensitive.state.settled.at(-1).outcome, 'rejected', 'SENSITIVE_BLOCKED is terminal even without the flag');
});

test('QQDSP-16 零预算不被钳成 1：maxPerHour=0 与 budgetPerHour=0 都保持零', async () => {
  const ck = { t: 1_700_000_000_000 };
  const { dispatcher, state } = fakes({
    clock: ck, budgetPerHour: 0, reservations: 3,
    hostImpl: () => ({ mode: 'normal', allow: true, maxPerHour: 0 }),
    hostBlock: (h) => (h.budgetRemaining <= 0 ? 'budget' : null),
  });
  await dispatcher.tick();
  eq(state.sent.length, 0, 'zero budget must prevent any send');
  eq(state.hostSeen.at(-1).budgetRemaining, 0, 'zero limit must not be clamped to 1');
  eq(dispatcher.stats().skipped >= 1, true);
});

await runAll();
