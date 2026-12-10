// 2026-11-19 复盘：DeepSeek 余额耗尽（402 Insufficient Balance）被误报成 DSH_PROTOCOL_MISMATCH，
// 群里连续两天失声；以及未点名消息被判 clarify 后机器人对群友乱反问。
import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import { turnErrorCode } from '../../src/dsh/stream.js';
import { createDshIntentJudge } from '../../src/dsh/intent.js';
import { createIntentResolver } from '../../src/pipeline/intent.js';
import { createContextStore } from '../../src/router/context.js';
import { BridgeError } from '../../src/errors.js';

test('QUOTA-01 provider quota errors map to LLM_QUOTA, other provider codes keep old normalisation', () => {
  eq(turnErrorCode({ code: 'QUOTA', status: 402, message: 'Insufficient Balance (request_id: x)' }), 'LLM_QUOTA');
  eq(turnErrorCode({ status: 402, message: 'payment required' }), 'LLM_QUOTA');
  eq(turnErrorCode({ code: 'PROVIDER', message: 'Insufficient Balance' }), 'LLM_QUOTA');
  eq(turnErrorCode({ code: 'DSH_UNREACHABLE', message: 'socket closed' }), 'DSH_UNREACHABLE');
  eq(new BridgeError(turnErrorCode({ code: 'RATE', message: 'slow down' }), 'x').code, 'INTERNAL');
  eq(new BridgeError(turnErrorCode({ code: 'QUOTA' }), 'x').retriable, true);
});

function judgeHarness(turn) {
  const state = { sessions: {} }, retired = [];
  const sessions = {
    snapshot: () => structuredClone(state),
    ensure: async key => { state.sessions[key] = 'intent-session'; return 'intent-session'; },
    deliver: async () => { queueMicrotask(() => resolveTurn?.(turn)); return { ok: true, sessionId: 'intent-session' }; },
    retire: async key => { retired.push(key); delete state.sessions[key]; return { retired: true }; },
  };
  let resolveTurn;
  const stream = { awaitTurn: async () => new Promise(r => { resolveTurn = r; }), forget: () => {} };
  const judge = createDshIntentJudge({ sessions, stream, timeoutMs: 1000, resolveImages: async () => [] });
  return { judge, retired, run: () => judge.judge({ key: 'group:20001', prompt: '{}', message: { userId: '30001', text: 'x' } }) };
}

test('QUOTA-02 a turn that ended with a quota error rejects as LLM_QUOTA instead of an invalid-JSON mismatch', async () => {
  const h = judgeHarness({ text: '', usages: [], toolCalls: 0, error: new BridgeError('LLM_QUOTA', 'Insufficient Balance') });
  try { await rejects(() => h.run(), 'LLM_QUOTA'); eq(h.retired.length, 1); } finally { await h.judge.close(); }
});

test('QUOTA-03 any other turn error is a retriable outage, never DSH_PROTOCOL_MISMATCH', async () => {
  const h = judgeHarness({ text: '', usages: [], toolCalls: 0, error: new BridgeError('INTERNAL', 'provider 500') });
  try { await rejects(() => h.run(), 'DSH_UNREACHABLE'); } finally { await h.judge.close(); }
});

function resolverHarness(kind) {
  const logs = [], context = createContextStore();
  const resolver = createIntentResolver({
    context, isExplicitCommand: () => false, mode: () => 'normal', isInvitation: () => false,
    judge: async () => JSON.stringify({ kind }), log: { audit: (event, data) => logs.push({ event, ...data }) },
  });
  return { resolver, logs, context };
}
const msg = (extra = {}) => ({ key: 'group:20001', message: { userId: '30001', groupId: '20001', text: '你看', mentioned: false, ...extra } });

test('CLARIFY-01 unaddressed group clarify is downgraded to ordinary chat (participation gate decides)', async () => {
  const h = resolverHarness('clarify');
  const out = await h.resolver.resolve(msg());
  eq(out.kind, 'chat'); eq(out.source, 'unaddressed-clarify');
  ok(h.logs.some(l => l.event === 'intent.clarify-downgraded'));
});

test('CLARIFY-04 an unaddressed message that does ask for help keeps its clarification right', async () => {
  eq((await resolverHarness('clarify').resolver.resolve(msg({ text: '帮我看下这个号' }))).kind, 'clarify');
  eq((await resolverHarness('clarify').resolver.resolve(msg({ text: '这个怎么配？' }))).kind, 'clarify');
});

test('CLARIFY-02 a reply to the bot keeps its clarification right', async () => {
  const h = resolverHarness('clarify');
  h.context.push({ key: 'group:20001', isBot: true, messageId: 'bot-1', text: '你要查哪个角色？' });
  eq((await h.resolver.resolve(msg({ replyTo: 'bot-1', text: '那个' }))).kind, 'clarify');
});

test('CLARIFY-03 ordinary query/chat kinds are untouched', async () => {
  eq((await resolverHarness('query').resolver.resolve(msg({ text: '这个号怎么配' }))).kind, 'query');
  eq((await resolverHarness('chat').resolver.resolve(msg())).kind, 'chat');
});

await runAll();
