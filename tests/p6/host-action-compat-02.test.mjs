// COMPAT-PORT-01 / COMPAT-02 focused：默认 host（src/index.js 默认 turnRunner）turn-log action 分类。
// 行为要求：deliveredDelta>0 => 'tool-sent' 优先；否则 turn.error => 'error'；否则 timedOut => 'timeout'；
// 否则 'replied'。传播来的 error 必须进入既有 orchestrator 错误路径（error-voice），
// 绝不能被记成空成功回复。经既有注入缝（intentJudge/onebotApi）+ 真实 mock 流帧 + 真实默认 turnRunner。
import fs from 'node:fs';
import path from 'node:path';
import { test, eq, ok, waitFor, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';
import { startMockDsh } from '../mock/dsh-mock.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const TMP_BASE = path.join(ROOT, '.test-tmp');
fs.mkdirSync(TMP_BASE, { recursive: true, mode: 0o700 });
const queryText = '这套能不能帮我理一理';

async function harness({ turnTimeoutMs = null } = {}) {
  const dir = fs.mkdtempSync(path.join(TMP_BASE, 'host-action-'));
  const state = path.join(dir, 'state');
  fs.mkdirSync(state);
  // 单轮等待超时走 behavior 存储（waitForTurn 取 behavior.get().turnTimeoutMs，
  // BEHAVIOR_DEFAULTS=120000 会盖住 config.dsh.turnTimeoutMs，后者是死旋钮）。
  // behavior 白名单区间 [10000,600000]，用其下限让 timeout 用例真实超时但不拖时长。
  const behaviorCfg = { participation: 0, cooldownSec: 0, maxPerHour: 0 };
  if (turnTimeoutMs !== null) behaviorCfg.turnTimeoutMs = turnTimeoutMs;
  fs.writeFileSync(path.join(state, 'behavior.json'), JSON.stringify(behaviorCfg));
  fs.writeFileSync(path.join(state, 'runtime.json'), JSON.stringify({ mode: 'normal', backendEnabled: true }));
  const mock = await startMockDsh();
  const configPath = path.join(dir, 'config.json');
  const dshCfg = { sessionCwd: state, baseUrl: mock.baseUrl, authToken: 'test-dsh-token' };
  fs.writeFileSync(configPath, JSON.stringify({
    dsh: dshCfg,
    onebot: { selfId: '10001', accessToken: 'test-qq-token', inboundToken: 'test-inbound-token', httpUrl: 'http://127.0.0.1:1' },
    backend: { enabled: true, wsToken: 'test-backend-token', baseUrl: 'http://127.0.0.1:1' },
    voice: { personaFile: path.join(ROOT, 'persona', '鲸鱼娘', 'persona.md') },
    allow: { groups: ['20001'], private: ['30001'], commandsWithoutMention: true, denyUsers: ['30009'], allowAllWhenEmpty: false },
    stickers: { enabled: false, dir: path.join(dir, 'stickers') },
    log: { level: 'error', auditPath: path.join(dir, 'audit.log') },
  }));
  const sent = [];
  // 只注入既有缝：intentJudge / onebot 发送；**不注入 turnRunner**（走默认 host 分类）。
  const bridge = await createBridge({
    configPath,
    env: {},
    deps: { intentJudge: async () => JSON.stringify({ kind: 'query' }) },
  });
  bridge.auth.authenticate = async () => 'test-cookie=fixture';
  await bridge.stream.connect();
  bridge.backend.execute = async () => ({ empty: false, text: '后台结果', images: [], rejectedImages: [] });
  bridge.onebotApi.sendGroupMsg = async (groupId, message) => { sent.push({ groupId, message }); return { message_id: sent.length }; };
  bridge.onebotApi.sendPrivateMsg = async (userId, message) => { sent.push({ userId, message }); return { message_id: sent.length }; };
  let deliveredValue = 0;
  bridge.requests.delivered = () => deliveredValue;
  let sequence = 0;
  const h = {
    dir, state, bridge, mock, sent,
    setDelivered: (v) => { deliveredValue = v; },
    run: (text = queryText, extra = {}) => bridge.onEvent({
      kind: 'group', key: 'group:20001', groupId: '20001', userId: '30001',
      messageId: `m-${++sequence}`, text, nickname: '甲',
      mentionedSelf: false, mentionedOthers: false, atList: [], imageFiles: [], ...extra,
    }),
    /** 等默认 host 真正把 prompt 投给 DSH，返回主会话 id（真实 mock 流帧的注入点）。 */
    mainSession: async () => {
      await waitFor(() => h.mock.callsTo('session/prompt').length >= 1, { timeoutMs: 5000, message: '未投递 session/prompt' });
      const req = h.mock.callsTo('session/prompt')[0].message.payload.args.request;
      await waitFor(() => h.mock.followed.has(req.sessionId), { timeoutMs: 5000, message: '未订阅主会话' });
      return req.sessionId;
    },
    /** 默认 host turn-log 落盘产物（state/turns.json）里最新一条记录。 */
    lastTurn: () => JSON.parse(fs.readFileSync(path.join(h.state, 'turns.json'), 'utf8')).entries.at(-1),
    async close() {
      if (h.closed) return;
      h.closed = true;
      await bridge.stop();
      await mock.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  return h;
}

test('COMPAT-02 turn.error 传播后 turn-log action=error 且走 orchestrator error-voice（非空成功回复）', async () => {
  const h = await harness();
  let pending;
  try {
    pending = h.run();
    pending.catch(() => {});
    const sid = await h.mainSession();
    h.mock.emit(sid, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'reasoning', text: 'HOST-LEAK-MARKER' }, { type: 'text', text: '查到一半的结果' }] }, usage: { input: 2, output: 4 } },
    });
    h.mock.emit(sid, { type: 'tool/call', data: { name: 'mcp__web-safe__web_search', arguments: '{}' } });
    h.mock.emit(sid, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SESSION_EXEC_FAILED', message: '执行中断' } } } });
    const out = await pending;
    eq(out.action, 'error-voice', '传播的 error 必须走 orchestrator 错误路径，而不是成功回复');
    eq(h.sent.length, 1, '错误话术发一条');
    ok(h.sent[0].message.length > 0, '错误话术非空');
    ok(!h.sent[0].message.includes('HOST-LEAK-MARKER'), '思维链不得泄漏到群里');
    const rec = h.lastTurn();
    eq(rec.action, 'error', 'turn-log action 必须是 error');
    ok(!String(rec.reply).includes('HOST-LEAK-MARKER'), 'turn-log reply 不得含思维链');
  } finally {
    if (pending) await Promise.allSettled([pending]);
    await h.close();
  }
});

test('COMPAT-02 空文本 + turn.error 不得被记成空成功回复（action=error / error-voice）', async () => {
  const h = await harness();
  let pending;
  try {
    pending = h.run();
    pending.catch(() => {});
    const sid = await h.mainSession();
    h.mock.emit(sid, { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'DSH_TURN_FAILED', message: '失败' } } } });
    const out = await pending;
    eq(out.action, 'error-voice', '无文本 error 也必须报错出声，不得记 empty/silent 成功');
    eq(h.lastTurn().action, 'error');
  } finally {
    if (pending) await Promise.allSettled([pending]);
    await h.close();
  }
});

test('COMPAT-02 deliveredDelta>0 时保持 tool-sent 优先（即使 turn.error 存在）', async () => {
  const h = await harness();
  let pending;
  try {
    pending = h.run();
    pending.catch(() => {});
    const sid = await h.mainSession();
    h.setDelivered(2); // 模拟回合中真实发进群的消息计数（本地面发送量）
    h.mock.emit(sid, {
      type: 'turn/end',
      data: { reason: { kind: 'error', error: { code: 'E1', message: 'm' } } },
    });
    const out = await pending;
    eq(out.action, 'tool-sent', 'deliveredDelta>0 必须保持 tool-sent 优先');
    eq(h.lastTurn().action, 'tool-sent', 'turn-log action 同样保持 tool-sent 优先');
  } finally {
    if (pending) await Promise.allSettled([pending]);
    await h.close();
  }
});

test('COMPAT-02 timeout 保持 timeout 分类，普通成功保持 replied', async () => {
  const h = await harness({ turnTimeoutMs: 10000 }); // behavior 白名单下限；真实走 awaitTurn 超时路径
  let pending;
  try {
    pending = h.run();
    pending.catch(() => {});
    await h.mainSession(); // 不发任何帧 → awaitTurn 超时
    const out = await pending;
    eq(h.lastTurn().action, 'timeout', '超时必须记 timeout');
    ok(out.action !== 'replied', `超时不是成功回复，实际 ${out.action}`);
    await h.close();

    const h2 = await harness();
    try {
      const p2 = h2.run();
      p2.catch(() => {});
      const sid = await h2.mainSession();
      h2.mock.emit(sid, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好的呀' }] } } });
      h2.mock.emit(sid, { type: 'turn/end', data: {} });
      const out2 = await p2;
      eq(out2.action, 'replied');
      eq(h2.lastTurn().action, 'replied', '普通成功保持 replied');
    } finally {
      await h2.close();
    }
  } finally {
    if (pending) await Promise.allSettled([pending]);
    await h.close();
  }
});
test('SILENCE-31 模型沉默在日志和首页均显示为已处理且无发送，而非成功回复或卡住', async () => {
  const h = await harness();
  let pending;
  try {
    pending = h.run();
    pending.catch(() => {});
    const sid = await h.mainSession();
    h.mock.emit(sid, {type:'assistant/message',data:{message:{content:[{type:'text',text:'<SILENCE>'}]}}});
    h.mock.emit(sid, {type:'turn/end',data:{}});
    eq((await pending).action, 'silent');
    eq(h.lastTurn().action, 'silent');
    eq(h.sent.length, 0);
    const overview = await h.bridge.consoleProviders.overview();
    eq(overview.turnHealth.lastDecision.action, 'silent');
    eq(overview.turnHealth.pending, 0);
    eq(overview.turnHealth.stalled, false);
  } finally {
    if (pending) await Promise.allSettled([pending]);
    await h.close();
  }
});
await runAll();
