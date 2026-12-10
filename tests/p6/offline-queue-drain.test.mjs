// SPEECH38 regression tests (new): offline backlog drain, bounded continuations, auditable outcomes.
//
// These tests exercise the real host wiring (`createBridge`) against a loopback mock DSH and
// seeded durable offline work. They are the RED evidence for the silent-bot incident:
//   · a ready backlog behind one unhandled job must drain FIFO without waiting for the 6-minute watchdog;
//   · a new arrival deferred behind the backlog must itself trigger recovery;
//   · aged chat classifications keep the TTL (no late reply) but expire cleanly + persistently + audited;
//   · unavailable/permission/held work must not spin forever in the same ready state;
//   · non-executable intents (external/unknown/muted) retire without any prompt or send, and the next
//     eligible work progresses;
//   · index audits runOne outcomes and the intent audit keeps the real kind (reserved `kind` loses it).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { test, eq, ok, waitFor, sleep, runAll } from '../harness.mjs';
import { BridgeError } from '../../src/errors.js';
import { createBridge } from '../../src/index.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const KEY = 'group:20001', KEY_B = 'group:20002', USER = '30001', BOT = '10001';
let sequence = 0;

const fingerprint = (key, userId, messageId, text, replyTo = null, atList = []) =>
  createHash('sha256').update(JSON.stringify([key, userId, messageId, text, replyTo, atList])).digest('hex');

/** Build one durable ready job in the same shape offline-work.js persists. */
function readyJob({ key = KEY, userId = USER, messageId, text, ageMs = 0, seq = 0, mentioned = true, at = Date.now() }) {
  return {
    actionId: `action-${messageId}`, key, userId, messageId,
    fingerprint: fingerprint(key, userId, messageId, text),
    createdAt: at - ageMs, seq, revision: 1, state: 'ready',
    message: { text, userId, messageId, groupId: key.slice(6), mentioned, mentionedOthers: false, atList: [] },
    images: [], unavailableImages: [], background: [],
    dependencies: [{ kind: 'message', key, userId, messageId }],
    interpretation: null, attempts: [], attemptsTotal: 0, rejections: 0, resultAction: null, lastCode: null,
  };
}

async function harness({ seed = [], mode = null, behavior = {}, allow = {}, judge = null, continuationNow } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qdr-'));
  const state = path.join(dir, 'state');
  fs.mkdirSync(state, { recursive: true });
  if (mode) fs.writeFileSync(path.join(state, 'runtime.json'), JSON.stringify({ mode, backendEnabled: true }));
  fs.writeFileSync(path.join(state, 'behavior.json'), JSON.stringify({ participation: 0.9, maxPerHour: 60, cooldownSec: 2, ...behavior }));
  if (seed.length > 0) fs.writeFileSync(path.join(state, 'offline-work.json'), JSON.stringify({ version: 1, jobs: seed, revocations: [] }));

  const turns = new Map(), prompts = [], sent = [], judged = [], modelErrors = [], rpcCalls = [];
  let model = async () => ({ text: '<SILENCE>' });
  let judgeImpl = judge ?? (async () => JSON.stringify({ kind: 'chat', newTopic: true }));
  const remote = { nextSession: 0 };
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (x) => { text += x; });
    req.on('end', async () => {
      const wire = JSON.parse(text), method = wire.method, args = wire.payload?.args;
      rpcCalls.push(wire);
      res.setHeader('content-type', 'application/json');
      const respond = (value) => res.end(JSON.stringify({ type: 'server-response', rpcId: wire.rpcId, result: { ok: true, value } }));
      if (method === 'agentPresets/list') return respond({ presets: [{ id: 'qq-chat' }, { id: 'qq-intent' }], default: 'qq-chat' });
      if (method === 'workspace/create') return respond({ created: true, workspace: { workspaceId: 'workspace-fixture', path: state } });
      if (method === 'session/create') return respond({ sessionId: `session-${++remote.nextSession}`, agentPreset: args.request.agentPreset });
      if (method === 'session/prompt') {
        const data = args.request;
        prompts.push(data);
        const turn = turns.get(data.sessionId);
        respond({ accepted: true });
        setImmediate(async () => {
          try { turn?.resolve(await model(data)); } catch (error) { modelErrors.push(error); turn?.reject(error); }
        });
        return;
      }
      if (method === 'session/projections') {
        const history = remote.history?.get?.(args.request.sessionId) ?? [];
        return respond({ asOfSeq: history.length - 1, values: { inbox: { 'next-turn': [], 'next-step': [] } } });
      }
      if (method === 'session/page') return respond({ records: [], hasMore: false });
      respond({ accepted: true });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    offlineRecovery: { enabled: true }, deliveryRecovery: { enabled: true },
    socialTopics: { enabled: true }, social: { enabled: true, analysis: { enabled: false } },
    send: { gapMs: 1, queueMax: 50 },
    dsh: { baseUrl: `http://127.0.0.1:${server.address().port}`, sessionCwd: state, authToken: 'fixture-dsh-token' },
    onebot: { selfId: BOT, accessToken: 'fixture-qq-token', inboundToken: 'fixture-inbound-token', httpUrl: 'http://127.0.0.1:1' },
    backend: { enabled: true, wsToken: 'fixture-backend-token', baseUrl: 'http://127.0.0.1:1' },
    voice: { personaFile: path.join(ROOT, 'persona/鲸鱼娘/persona.md') },
    allow: { groups: ['20001', '20002'], private: ['30001'], commandsWithoutMention: true, ...allow },
    stickers: { enabled: false, dir: path.join(dir, 'stickers') },
    log: { level: 'error', auditPath: path.join(dir, 'audit.log') },
  }));
  const bridge = await createBridge({
    configPath, env: {},
    deps: { continuationNow, intentJudge: async (input) => { judged.push(input); return judgeImpl(input); } },
  });
  bridge.auth.authenticate = async () => 'fixture-cookie=1';
  bridge.stream.awaitTurn = (sessionId, { signal }) => new Promise((resolve, reject) => {
    turns.set(sessionId, { resolve, reject });
    signal?.addEventListener('abort', () => resolve({ text: '', timedOut: true }), { once: true });
  });
  bridge.onebotApi.sendGroupMsg = async (groupId, message) => { const id = `ack-${++sequence}`; sent.push({ groupId, message, messageId: id }); return { message_id: id }; };
  bridge.onebotApi.sendPrivateMsg = async (userId, message) => { const id = `ack-${++sequence}`; sent.push({ userId, message, messageId: id }); return { message_id: id }; };
  await new Promise((resolve) => bridge.agentApiServer.listen(0, '127.0.0.1', resolve));
  const h = {
    dir, state, bridge, prompts, sent, judged, rpcCalls,
    model: (fn) => { model = fn; },
    judge: (fn) => { judgeImpl = fn; },
    disk: () => JSON.parse(fs.readFileSync(path.join(state, 'offline-work.json'), 'utf8')),
    run: (text = 'live-message', extra = {}) => bridge.onEvent({
      kind: 'group', key: KEY, groupId: '20001', userId: USER, messageId: `human-${++sequence}`,
      text, nickname: '同名', mentionedSelf: true, mentionedOthers: false, atList: [], imageFiles: [], ...extra,
    }),
    async close() {
      if (h.closed) return;
      h.closed = true;
      try { bridge.agentApiServer.closeAllConnections(); await bridge.stop(); } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
      }
      if (modelErrors.length) throw modelErrors[0];
    },
  };
  return h;
}

const states = (h) => h.bridge.offlineWork.snapshot().map((j) => [j.actionId, j.state, j.kind]);
const diskStates = (h) => h.disk().jobs.map((j) => [j.actionId, j.state, j.interpretation?.kind ?? null, j.resultAction]);
const auditTail = async (h, limit = 300) => h.bridge.consoleProviders.audit(limit);

test('QDR-01 ready backlog drains FIFO through bounded asynchronous continuations', async () => {
  const at = Date.now();
  const seed = Array.from({ length: 6 }, (_, i) => readyJob({ messageId: `backlog-${i}`, text: `backlog-${i}`, ageMs: 5000 - i * 500, seq: i, at }));
  const h = await harness({ seed });
  try {
    const reports = await h.bridge.flushOffline();
    ok(reports.length >= 1, 'first flush must report the attempted job');
    await waitFor(() => states(h).every(([, state]) => state === 'completed'), { timeoutMs: 20000, message: 'backlog not drained' });
    eq(h.judged.length, 6);
    eq(h.prompts.length, 6);
    const order = h.prompts.map((p) => (p.content[0].text.match(/backlog-\d/) ?? [''])[0]);
    eq(order, ['backlog-0', 'backlog-1', 'backlog-2', 'backlog-3', 'backlog-4', 'backlog-5']);
    await waitFor(async () => (await auditTail(h, 400)).filter((a) => a.event === 'offline.outcome' && a.data.status === 'handled').length === 6, { timeoutMs: 5000 });
    eq(diskStates(h).every(([, state]) => state === 'completed'), true);
  } finally {
    await h.close();
  }
});

test('QDR-02 aged chat backlog expires cleanly (persisted + audited) and fresh messages get their turn', async () => {
  const at = Date.now();
  const seed = [];
  for (let i = 0; i < 4; i++) seed.push(readyJob({ messageId: `old-${i}`, text: `old-chat-${i}`, ageMs: 37 * 60_000 + i * 1000, seq: i, at }));
  for (let i = 0; i < 2; i++) seed.push(readyJob({ messageId: `fresh-${i}`, text: `fresh-chat-${i}`, ageMs: 20_000 + i * 1000, seq: 10 + i, at }));
  const h = await harness({ seed });
  try {
    await h.bridge.flushOffline();
    await waitFor(() => h.bridge.offlineWork.selectReady({ limit: 10 }).length === 0, { timeoutMs: 20000, message: 'ready backlog did not drain' });
    // TTL is not relaxed: aged chats are never answered.
    ok(h.prompts.length <= 2, `aged chats must not reach the model, got ${h.prompts.length}`);
    await waitFor(() => h.prompts.length === 2, { timeoutMs: 20000, message: 'fresh messages never got their turn' });
    eq(h.prompts.map((p) => (p.content[0].text.match(/fresh-chat-\d/) ?? [''])[0]).sort(), ['fresh-chat-0', 'fresh-chat-1']);
    await waitFor(() => states(h).every(([, state]) => state === 'completed'), { timeoutMs: 20000, message: 'fresh messages never finished' });
    await waitFor(() => h.disk().jobs.every((job) => job.state === 'completed'), { timeoutMs: 10000, message: 'fresh completions were not persisted' });
    // In-memory expiry is persisted: no stale ready ghosts on disk.
    const disk = h.disk().jobs;
    eq(disk.filter((j) => j.state === 'ready').length, 0);
    eq(disk.length, 2);
    eq(disk.every((j) => j.state === 'completed'), true, `disk=${JSON.stringify(disk.map((j) => [j.actionId, j.state, j.interpretation?.kind ?? null]))}`);
    // Expiry remains an auditable terminal outcome with the classified kind.
    await waitFor(async () => (await auditTail(h, 400)).filter((a) => a.event === 'offline.outcome' && a.data.status === 'expired' && a.data.intentKind === 'chat').length === 4, { timeoutMs: 5000, message: 'expired outcomes were not audited' });
  } finally {
    await h.close();
  }
});

test('QDR-03 a queued arrival itself triggers recovery (no watchdog / no manual flush needed)', async () => {
  const at = Date.now();
  const seed = [readyJob({ messageId: 'seed-0', text: 'seed-0', seq: 0, at }), readyJob({ messageId: 'seed-1', text: 'seed-1', seq: 1, at })];
  const h = await harness({ seed });
  try {
    const out = await h.run('live-new');
    eq(out.action, 'queued');
    await waitFor(() => h.bridge.offlineWork.snapshot().every((j) => j.state === 'completed'), { timeoutMs: 20000, message: 'queued arrival did not trigger recovery' });
    eq(h.prompts.length, 3);
    eq(h.prompts.map((p) => (p.content[0].text.match(/(seed-\d|live-new)/) ?? [''])[0]), ['seed-0', 'seed-1', 'live-new']);
  } finally {
    await h.close();
  }
});

test('QDR-04 unavailable classification parks the head without infinite same-ready retry, then recovers', async () => {
  const at = Date.now();
  const seed = [readyJob({ messageId: 'parked-0', text: 'parked-0', seq: 0, at })];
  let calls = 0;
  const h = await harness({
    seed,
    judge: async () => { calls += 1; if (calls === 1) throw new BridgeError('DSH_UNREACHABLE', 'fixture auxiliary offline'); return JSON.stringify({ kind: 'chat', newTopic: true }); },
  });
  try {
    await h.bridge.flushOffline();
    await sleep(150);
    eq(calls, 1, 'same ready job must not be retried in a tight loop');
    eq(h.bridge.offlineWork.snapshot()[0].state, 'ready');
    eq(h.bridge.offlineWork.snapshot()[0].lastCode, 'DSH_UNREACHABLE');
    // Classifier recovers; a new arrival behind the parked head must wake the drain and process both.
    const out = await h.run('after-recovery');
    eq(out.action, 'queued');
    await waitFor(() => h.bridge.offlineWork.snapshot().every((j) => j.state === 'completed'), { timeoutMs: 20000, message: 'parked head never recovered' });
    eq(calls, 3);
    eq(h.prompts.map((p) => (p.content[0].text.match(/(parked-0|after-recovery)/) ?? [''])[0]), ['parked-0', 'after-recovery']);
  } finally {
    await h.close();
  }
});

test('QDR-05 recovered external/unknown retire without prompt or send and the next job progresses', async () => {
  const at = Date.now();
  const seed = [readyJob({ messageId: 'ext-0', text: 'external-0', seq: 0, at }), readyJob({ messageId: 'ext-1', text: 'external-1', seq: 1, at })];
  const h = await harness({ seed, judge: async () => JSON.stringify({ kind: 'external' }) });
  try {
    await h.bridge.flushOffline();
    await waitFor(() => h.bridge.offlineWork.snapshot().every((j) => j.state === 'completed'), { timeoutMs: 20000, message: 'external intents did not retire' });
    eq(h.prompts.length, 0);
    eq(h.sent.length, 0);
    await waitFor(async () => (await auditTail(h, 300)).filter((a) => a.event === 'offline.outcome' && a.data.intentKind === 'external' && a.data.status === 'handled').length === 2, { timeoutMs: 5000 });
    await waitFor(() => h.disk().jobs.every((j) => j.state === 'completed' && j.interpretation === null), { timeoutMs: 10000, message: 'external retirement was not persisted' });
  } finally {
    await h.close();
  }
});

test('QDR-06 recovered muted intent retires without prompt/send and is audited with its kind', async () => {
  const at = Date.now();
  const seed = [readyJob({ messageId: 'muted-0', text: 'muted-0', seq: 0, at })];
  const h = await harness({ seed, mode: 'mute' });
  try {
    await h.bridge.flushOffline();
    await waitFor(() => h.bridge.offlineWork.snapshot().every((j) => j.state === 'completed'), { timeoutMs: 10000 });
    eq(h.prompts.length, 0);
    eq(h.sent.length, 0);
    await waitFor(async () => (await auditTail(h, 300)).some((a) => a.event === 'offline.outcome' && a.data.intentKind === 'muted' && a.data.status === 'handled'), { timeoutMs: 5000 });
  } finally {
    await h.close();
  }
});

test('QDR-07 revoked permission retires the original work and the next same-key job still runs', async () => {
  const at = Date.now();
  const seed = [
    readyJob({ messageId: 'denied-0', text: 'denied-0', userId: '30009', seq: 0, at }),
    readyJob({ messageId: 'allowed-1', text: 'allowed-1', seq: 1, at }),
  ];
  const h = await harness({ seed, allow: { denyUsers: ['30009'] } });
  try {
    await h.bridge.flushOffline();
    await waitFor(() => h.bridge.offlineWork.snapshot().every((j) => j.state === 'completed'), { timeoutMs: 20000, message: 'permission-denied job blocked later work' });
    eq(h.prompts.map((p) => (p.content[0].text.match(/(denied-0|allowed-1)/) ?? [''])[0]), ['allowed-1']);
    await waitFor(() => h.disk().jobs.every((j) => j.state === 'completed'), { timeoutMs: 10000, message: 'permission outcome was not persisted' });
    const disk = h.disk().jobs;
    eq(disk.find((j) => j.actionId === 'action-denied-0').resultAction, 'permission-denied');
    eq(disk.find((j) => j.actionId === 'action-allowed-1').state, 'completed');
  } finally {
    await h.close();
  }
});

test('QDR-08 intent audit keeps intentKind (reserved kind is audit-only) and flush outcomes are audited', async () => {
  const h = await harness();
  try {
    await h.run('audit-kind-probe');
    await waitFor(async () => (await auditTail(h, 300)).some((a) => a.event === 'intent.result' && a.data.intentKind === 'chat'), { timeoutMs: 5000, message: 'intent kind was lost in audit' });
    const intentRecord = (await auditTail(h, 300)).find((a) => a.event === 'intent.result');
    eq(intentRecord.data.kind, 'audit');
    eq(intentRecord.data.intentKind, 'chat');
    ok(!Object.hasOwn(intentRecord.data, 'text'), 'intent audit must not carry message text');
    ok(!Object.hasOwn(intentRecord.data, 'message'), 'intent audit must not carry message payload');
  } finally {
    await h.close();
  }
});

test('QDR-09 runOne failures are audited by the host with bounded structured fields', async () => {
  const at = Date.now();
  const seed = [readyJob({ messageId: 'fail-0', text: 'fail-0', seq: 0, at })];
  const h = await harness({ seed });
  try {
    const original = h.bridge.orchestrator.handle;
    h.bridge.orchestrator.handle = async () => { throw new BridgeError('INTERNAL', 'fixture dispatch failure'); };
    let report;
    try {
      report = await h.bridge.flushOffline();
      eq(report[0].status, 'error');
      eq(report[0].code, 'INTERNAL');
    } finally {
      h.bridge.orchestrator.handle = original;
    }
    await waitFor(async () => (await auditTail(h, 300)).some((a) => a.event === 'offline.outcome' && a.data.status === 'error' && a.data.code === 'INTERNAL' && a.data.actionId === 'action-fail-0'), { timeoutMs: 5000, message: 'runOne failure was not audited by index' });
    const record = (await auditTail(h, 300)).find((a) => a.event === 'offline.outcome');
    ok(!Object.hasOwn(record.data, 'text'), 'outcome audit must not carry message text');
    ok(!Object.hasOwn(record.data, 'token'), 'outcome audit must not carry tokens');
    ok(!Object.hasOwn(record.data, 'prompt'), 'outcome audit must not carry prompts');
    eq(h.bridge.offlineWork.snapshot()[0].state, 'ready');
  } finally {
    await h.close();
  }
});

test('QDR-10 continuations yield to the event loop while draining', async () => {
  const at = Date.now();
  const seed = Array.from({ length: 8 }, (_, i) => readyJob({ messageId: `yield-${i}`, text: `yield-${i}`, seq: i, ageMs: 8000 - i * 400, at }));
  const h = await harness({ seed });
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 1);
  try {
    const flushing = h.bridge.flushOffline();
    await waitFor(() => h.bridge.offlineWork.snapshot().every((j) => j.state === 'completed'), { timeoutMs: 20000, message: 'yield backlog did not drain' });
    await flushing;
    ok(ticks > 0, 'drain continuations must yield to the event loop (a tight sync loop would starve timers)');
  } finally {
    clearInterval(timer);
    await h.close();
  }
});

test('QDR-11 stop during drain clears continuations and resolves without hanging', async () => {
  const at = Date.now();
  const seed = Array.from({ length: 12 }, (_, i) => readyJob({ messageId: `stop-${i}`, text: `stop-${i}`, seq: i, ageMs: 20000 - i * 500, at }));
  const h = await harness({ seed });
  let closed = false;
  try {
    void h.bridge.flushOffline().catch(() => {});
    await sleep(30);
    await Promise.race([
      h.close().then(() => { closed = true; }),
      sleep(10000).then(() => { throw new Error('stop hung while offline drain was running'); }),
    ]);
    ok(closed, 'bridge.stop must resolve while drain continuations are pending');
  } finally {
    if (!closed) await h.close().catch(() => {});
  }
});

test('QDR-12 denied old account key retires without prompt and the healthy key still progresses', async () => {
  const at = Date.now();
  const seed = [
    readyJob({ key: KEY_B, messageId: 'old-key-0', text: 'old-key-0', seq: 0, at }),
    readyJob({ messageId: 'health-1', text: 'health-1', seq: 1, at }),
  ];
  const h = await harness({ seed });
  try {
    // The old account key is no longer in the current allow list (live: retired official openid key).
    h.bridge.config.allow.groups.splice(0, h.bridge.config.allow.groups.length, '20001');
    await h.bridge.flushOffline();
    await waitFor(() => h.bridge.offlineWork.snapshot().every((j) => j.state === 'completed'), { timeoutMs: 20000, message: 'denied key blocked the healthy key' });
    eq(h.prompts.map((p) => (p.content[0].text.match(/(old-key-0|health-1)/) ?? [''])[0]), ['health-1']);
    await waitFor(() => h.disk().jobs.every((j) => j.state === 'completed'), { timeoutMs: 10000, message: 'denied-key retirement was not persisted' });
    eq(h.disk().jobs.find((j) => j.actionId === 'action-old-key-0').resultAction, 'permission-denied');
    await waitFor(async () => (await auditTail(h, 300)).some((a) => a.event === 'offline.outcome' && a.data.actionId === 'action-old-key-0' && a.data.status === 'handled'), { timeoutMs: 5000 });
  } finally {
    await h.close();
  }
});

test('QDR-13 原始连续输入时间有效时，判别跨过边界不能将请求挂回离线队列', async () => {
  let time = 0;
  const h = await harness({ behavior: { participation: 0 }, continuationNow: () => time });
  try {
    await h.run('肯恰那', { mentionedSelf: false, messageId: 'source' });
    time = 13500;
    h.judge(async () => { time = 15500; return JSON.stringify({ kind: 'query', contextIds: ['source'] }); });
    h.model(async () => ({ text: '韩语里是没关系的意思' }));
    const result = await h.run('肯恰那是什么意思', { messageId: 'question' });
    eq(result.action, 'replied');
    eq(h.sent.length, 1);
    eq(h.prompts.length, 1);
    eq(h.judged.length, 2);
    const job = h.disk().jobs.find(job => job.messageId === 'question');
    eq(job.state, 'completed');
    eq(job.resultAction, 'replied');
  } finally { await h.close(); }
});

await runAll();
