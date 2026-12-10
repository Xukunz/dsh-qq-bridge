// P2-STREAM-01：remote.mux 事件流 —— 订阅/首帧/事件/错误帧/重连重放/forget。
import { test, eq, ok, waitFor, sleep, runAll } from '../harness.mjs';
import { createDshStream } from '../../src/dsh/stream.js';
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
  const events = [];
  const errors = [];
  stream.on('event', (e) => events.push(e));
  stream.on('error', (e) => errors.push(e));
  await stream.connect();
  return { mock, stream, events, errors };
}

test('STREAM-01 订阅后收到 snapshot 首帧', async () => {
  const { mock, stream, events } = await setup();
  stream.follow('session-1');
  await waitFor(() => events.some((e) => e.value?.type === 'snapshot'), { message: '未收到 snapshot' });
  const snap = events.find((e) => e.value?.type === 'snapshot');
  eq(snap.sessionId, 'session-1');
  ok(mock.followed.has('session-1'), 'mock 侧应记录订阅');
  stream.close();
  await mock.close();
});

test('STREAM-01 事件帧按会话分发（assistant/message 文本）', async () => {
  const { mock, stream, events } = await setup();
  stream.follow('session-1');
  stream.follow('session-2');
  await waitFor(() => events.filter((e) => e.value?.type === 'snapshot').length === 2, { message: '两个订阅未就绪' });
  eq(mock.emit('session-1', { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'hi' }] } } }), 1);
  await waitFor(() => events.some((e) => e.value?.type === 'event' && e.sessionId === 'session-1'), { message: '未收到事件' });
  const evt = events.find((e) => e.value?.type === 'event');
  eq(evt.value.event.type, 'assistant/message');
  eq(evt.value.event.data.message.content[0].text, 'hi');
  stream.close();
  await mock.close();
});

test('STREAM-01 错误帧按 streamId 关联到会话并解除订阅', async () => {
  const { mock, stream, events, errors } = await setup({ followMissing: ['sub-1'] });
  stream.follow('sub-1');
  await waitFor(() => errors.length === 1, { message: '未收到 error 帧' });
  eq(errors[0].sessionId, 'sub-1');
  eq(errors[0].code, 'session/agent-busy');
  stream.follow('sub-1'); // 允许重试订阅
  await sleep(50);
  ok(stream.followed.includes('sub-1'), 'desiredFollows 不应因错误帧被清除');
  stream.close();
  await mock.close();
});

test('STREAM-01 forget 会发 cancel 并停止跟踪', async () => {
  const { mock, stream, events } = await setup();
  stream.follow('session-1');
  await waitFor(() => events.some((e) => e.value?.type === 'snapshot'), { message: '订阅未就绪' });
  stream.forget('session-1');
  await waitFor(() => mock.followStreams().length === 0, { message: 'mock 侧未收到 cancel' });
  ok(mock.eventsStreams().length >= 1, '$events 流不受 forget 影响');
  eq(stream.followed, []);
  stream.close();
  await mock.close();
});

test('STREAM-01 断线后自动重连并重放订阅', async () => {
  const { mock, stream, events } = await setup();
  stream.follow('session-1');
  await waitFor(() => events.some((e) => e.value?.type === 'snapshot'), { message: '首次订阅未就绪' });
  const before = events.filter((e) => e.value?.type === 'snapshot').length;
  // 服务端主动断开所有连接 → 客户端应重连并重新 follow
  for (const conn of mock.streams.values()) conn.conn.close(1001);
  await waitFor(() => events.filter((e) => e.value?.type === 'snapshot').length > before, {
    timeoutMs: 4000, message: '重连后未重新订阅',
  });
  ok(stream.stats().reconnects >= 1, '应记录重连次数');
  stream.close();
  await mock.close();
});

test('STREAM-01 close 后不再重连', async () => {
  const { mock, stream } = await setup();
  stream.follow('session-1');
  await sleep(30);
  stream.close();
  const before = stream.stats().reconnects;
  await sleep(200);
  eq(stream.stats().reconnects, before, 'close 后不应再重连');
  await mock.close();
});

test('STREAM-01 $events 出错后清理 clientId 并在同 socket 重开', async () => {
  const { mock, stream } = await setup();
  stream.follow('session-1');
  await sleep(50);
  // 等 $events 就绪（mock 会回 ready + clientId）
  await waitFor(() => stream.clientId !== null, { message: '$events 未就绪' });
  const readyClientId = stream.clientId;
  eq(mock.eventsStreams().length, 1);
  // Host 侧对 $events 流发 error → 客户端必须清 clientId、并在 1s 后重开
  const eventsStream = mock.eventsStreams()[0];
  const streamId = [...mock.streams.entries()].find(([, v]) => v === eventsStream)[0];
  mock.rawSend({ type: 'error', streamId, error: { code: 'gateway/stream-failed', message: 'mock' } });
  await waitFor(() => stream.clientId === null || stream.clientId !== readyClientId, { message: 'clientId 未清理' });
  // 清理期间回执必须显式失败，而不是回一个 null clientId
  let code = null;
  try {
    stream.respond({ eventId: 'e1', outcome: {} });
  } catch (err) {
    code = err.code;
  }
  eq(code, 'DSH_UNREACHABLE');
  await waitFor(() => mock.eventsStreams().length >= 2, { timeoutMs: 3000, message: '$events 未重开' });
  stream.close();
  await mock.close();
});

test('STREAM-01 并发 connect() 不产生孤儿连接', async () => {
  const { mock, stream } = await setup();
  await waitFor(() => mock.streams.size === 1, { message: '初始 $events 未建立' });
  const before = mock.streams.size;
  // 3 个并发 connect()：守卫只允许一个在建连接 → 最多多出一条 socket（含其 $events 流）
  await Promise.all([stream.connect(), stream.connect(), stream.connect()]);
  await waitFor(() => mock.streams.size >= before, { message: '连接未生效' });
  await sleep(150);
  ok(mock.streams.size <= before + 1, `孤儿连接：${mock.streams.size} vs before=${before}`);
  stream.close();
  await mock.close();
});

test('STREAM-01 awaitTurn：按 follow 帧形状收集助手文本/工具调用，turn/end 结束', async () => {
  const { mock, stream } = await setup();
  const p = stream.awaitTurn('session-at-1', { timeoutMs: 3000 });
  // 真机形状：data.message.content[]，且 reasoning 块必须被忽略
  setTimeout(() => mock.emit('session-at-1', { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '不该出现' }, { type: 'text', text: '第一段' }] } } }), 60);
  setTimeout(() => mock.emit('session-at-1', { type: 'tool/call', data: { name: 'mcp__web-safe__web_search' } }), 120);
  setTimeout(() => mock.emit('session-at-1', { type: 'tool/call', data: { name: 'mcp__qq-safe__qq_send_message' } }), 140);
  setTimeout(() => mock.emit('session-at-1', { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '第二段' }] } } }), 160);
  setTimeout(() => mock.emit('session-at-1', { type: 'turn/end', data: {} }), 220);
  const turn = await p;
  eq(turn.timedOut, undefined, '应在 turn/end 结束而不是超时');
  eq(turn.text, '第一段\n第二段', '应收集全部助手文本');
  eq(turn.toolSent, 1, '只有确定发消息的 QQ 工具计入 toolSent（web_search 不计）');
  stream.close();
  await mock.close();
});

test('STREAM-01 awaitTurn：超时返回 timedOut，不抛异常（集成缺陷回归）', async () => {
  const { mock, stream } = await setup();
  const turn = await stream.awaitTurn('session-at-2', { timeoutMs: 300 });
  eq(turn.timedOut, true);
  eq(turn.text, '');
  stream.close();
  await mock.close();
});

test('STREAM-CANCEL-01 abort settles current wait and removes its callback before subsequent frames', async () => {
  const {mock,stream}=await setup();const controller=new AbortController();let oldEvents=0;
  try{const pending=stream.awaitTurn('cancel-test',{signal:controller.signal,timeoutMs:1000,onEvent:()=>oldEvents++});await waitFor(()=>mock.followed.has('cancel-test'));controller.abort();const result=await pending;eq(result.aborted,true);const before=oldEvents;const next=stream.awaitTurn('cancel-test',{timeoutMs:1000});mock.emit('cancel-test',{type:'assistant/message',data:{message:{content:[{type:'text',text:'new response'}]}}});mock.emit('cancel-test',{type:'turn/end',data:{}});eq((await next).text,'new response');eq(oldEvents,before,'aborted listener must not consume later frames');}finally{stream.close();await mock.close();}
});
test('STREAM-CANCEL-02 already aborted wait does not open a follow subscription', async () => {
  const {mock,stream}=await setup();const controller=new AbortController();controller.abort();try{eq((await stream.awaitTurn('never-follow',{signal:controller.signal,timeoutMs:50})).aborted,true);eq(mock.followed.has('never-follow'),false);}finally{stream.close();await mock.close();}
});
await runAll();
