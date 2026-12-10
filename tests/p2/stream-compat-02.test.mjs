// COMPAT-PORT-01 / COMPAT-02 focused：awaitTurn 必须在 turn/end（含 turn-end 别名）上把
// reason.kind==='error' 作为 BridgeError(error.code??'INTERNAL', error.message??fallback) 转发，
// 保留已收集的文本/工具调用/usages，abort/timeout/监听清理与成功路径不受影响；
// 中间思维链不得进入 bot 文本。全部用真实 mock 流帧驱动。
import { test, eq, ok, waitFor, sleep, runAll } from '../harness.mjs';
import { createDshStream } from '../../src/dsh/stream.js';
import { BridgeError } from '../../src/errors.js';
import { startMockDsh } from '../mock/dsh-mock.js';

const fakeAuth = () => ({
  async authenticate() { return 'dsh-auth-mock=v1.a.b'; },
  onUnauthorized() { return 'minted'; },
});
const quietLog = { debug() {}, info() {}, warn() {}, error() {} };

async function setup(over = {}) {
  const mock = await startMockDsh(over);
  const stream = createDshStream({
    baseUrl: mock.baseUrl, auth: fakeAuth(), log: quietLog,
    reconnect: { enabled: true, initialDelayMs: 30, maxDelayMs: 100 },
  });
  await stream.connect();
  return { mock, stream };
}

const msgFrame = (text, reasoning = null) => ({
  type: 'assistant/message',
  data: {
    message: {
      role: 'assistant',
      content: [
        ...(reasoning ? [{ type: 'reasoning', text: reasoning }] : []),
        { type: 'text', text },
      ],
    },
    usage: { input: 3, output: 5 },
  },
});

test('COMPAT-02 turn/end 显式 error/code/message 转发为 BridgeError，且保留部分文本/工具/usages', async () => {
  const { mock, stream } = await setup();
  try {
    const p = stream.awaitTurn('s-err-1', { timeoutMs: 3000 });
    await waitFor(() => mock.followed.has('s-err-1'));
    mock.emit('s-err-1', msgFrame('已查到一半', '这是思维链不该外泄'));
    mock.emit('s-err-1', { type: 'tool/call', data: { name: 'mcp__web-safe__web_search', arguments: '{"x":1}' } });
    mock.emit('s-err-1', {
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'DSH_PROTOCOL_MISMATCH', message: '模型执行中断' } } },
    });
    const turn = await p;
    ok(turn.error instanceof BridgeError, `turn/end error 必须转发为 BridgeError，实际：${JSON.stringify(turn.error)}`);
    eq(turn.error.code, 'DSH_PROTOCOL_MISMATCH');
    eq(turn.error.message, '模型执行中断');
    eq(turn.text, '已查到一半', '已收集文本必须保留');
    eq(turn.toolCalls, 1, '工具调用计数保留');
    eq(turn.toolTrace.map((t) => t.name), ['mcp__web-safe__web_search'], '工具轨迹保留');
    eq(turn.usages.length, 1, 'usages 保留');
    eq(turn.timedOut, undefined);
    eq(turn.aborted, undefined);
    ok(!turn.text.includes('这是思维链不该外泄'), '思维链不得进入 bot 文本');
    eq(turn.reasoning, '这是思维链不该外泄', '思维链单独收集');
  } finally {
    stream.close();
    await mock.close();
  }
});

test('COMPAT-02 turn-end 别名 + 缺失 details 兜底为 INTERNAL/DSH 回合执行失败', async () => {
  const { mock, stream } = await setup();
  try {
    const p = stream.awaitTurn('s-err-2', { timeoutMs: 3000 });
    await waitFor(() => mock.followed.has('s-err-2'));
    mock.emit('s-err-2', { type: 'turn-end', data: { reason: { kind: 'error' } } });
    const turn = await p;
    ok(turn.error instanceof BridgeError, 'turn-end 别名也必须转发 error');
    eq(turn.error.code, 'INTERNAL');
    eq(turn.error.message, 'DSH 回合执行失败', '缺 message 用生产同款兜底文案');

    const p2 = stream.awaitTurn('s-err-3', { timeoutMs: 3000 });
    await waitFor(() => mock.followed.has('s-err-3'));
    mock.emit('s-err-3', { type: 'turn/end', data: { reason: { kind: 'error', error: {} } } });
    const turn2 = await p2;
    ok(turn2.error instanceof BridgeError, 'error 空对象同样转发');
    eq(turn2.error.code, 'INTERNAL');
    eq(turn2.error.message, 'DSH 回合执行失败');
  } finally {
    stream.close();
    await mock.close();
  }
});

test('COMPAT-02 普通结束（无 error reason）保持成功语义，不产生 error', async () => {
  const { mock, stream } = await setup();
  try {
    const p = stream.awaitTurn('s-ok-1', { timeoutMs: 3000 });
    await waitFor(() => mock.followed.has('s-ok-1'));
    mock.emit('s-ok-1', msgFrame('好的呀'));
    mock.emit('s-ok-1', { type: 'turn/end', data: { reason: { kind: 'stop' } } });
    const turn = await p;
    eq(turn.error, undefined, '成功结束不得产生 error');
    eq(turn.text, '好的呀');
    eq(turn.timedOut, undefined);

    const p2 = stream.awaitTurn('s-ok-2', { timeoutMs: 3000 });
    await waitFor(() => mock.followed.has('s-ok-2'));
    mock.emit('s-ok-2', { type: 'turn/end', data: {} });
    const turn2 = await p2;
    eq(turn2.error, undefined, '空 data 的 turn/end 也不得产生 error');
  } finally {
    stream.close();
    await mock.close();
  }
});

test('COMPAT-02 abort 路径不受影响：中断即返回 aborted、无 error、监听器清理后下一回合正常', async () => {
  const { mock, stream } = await setup();
  try {
    const controller = new AbortController();
    const p = stream.awaitTurn('s-abort-1', { timeoutMs: 3000, signal: controller.signal });
    await waitFor(() => mock.followed.has('s-abort-1'));
    controller.abort();
    const turn = await p;
    eq(turn.aborted, true);
    eq(turn.error, undefined, 'abort 不得伪装成 error');
    eq(turn.timedOut, undefined);
    // 清理验证：被中止回合的监听器不得消费后续帧；新回合照常收帧并能转发 error
    const p2 = stream.awaitTurn('s-abort-1', { timeoutMs: 3000 });
    mock.emit('s-abort-1', msgFrame('第二回合'));
    mock.emit('s-abort-1', { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'RATE_LIMITED', message: 'y' } } } });
    const turn2 = await p2;
    eq(turn2.text, '第二回合');
    ok(turn2.error instanceof BridgeError, 'abort 清理后 error 转发仍工作');
    eq(turn2.error.code, 'RATE_LIMITED');
  } finally {
    stream.close();
    await mock.close();
  }
});

test('COMPAT-02 timeout 路径不受影响：超时返回 timedOut、无 error，且下一回合正常', async () => {
  const { mock, stream } = await setup();
  try {
    const turn = await stream.awaitTurn('s-timeout-1', { timeoutMs: 250 });
    eq(turn.timedOut, true);
    eq(turn.error, undefined, 'timeout 不得伪装成 error');
    const p2 = stream.awaitTurn('s-timeout-2', { timeoutMs: 3000 });
    await waitFor(() => mock.followed.has('s-timeout-2'));
    mock.emit('s-timeout-2', msgFrame('回来了'));
    mock.emit('s-timeout-2', { type: 'turn/end', data: {} });
    eq((await p2).text, '回来了');
  } finally {
    stream.close();
    await mock.close();
  }
});

test('COMPAT-02 error 转发时思维链也不得泄漏进 text（含部分文本场景）', async () => {
  const { mock, stream } = await setup();
  try {
    const p = stream.awaitTurn('s-leak-1', { timeoutMs: 3000 });
    await waitFor(() => mock.followed.has('s-leak-1'));
    mock.emit('s-leak-1', msgFrame('正文输出', 'LEAK-MARKER-REASONING'));
    mock.emit('s-leak-1', {
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'BACKEND_TIMEOUT', message: 'm' } } },
    });
    const turn = await p;
    ok(turn.error instanceof BridgeError);
    ok(!turn.text.includes('LEAK-MARKER-REASONING'), 'error 场景 text 不得含思维链');
    ok(turn.reasoning.includes('LEAK-MARKER-REASONING'), '思维链只进 reasoning');
  } finally {
    stream.close();
    await mock.close();
  }
});
await runAll();
