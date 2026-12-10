// P3-TOOLS-01：qq-safe 工具集 —— 参数契约、本地面回调、错误映射、图片不回传模型。
import http from 'node:http';
import path from 'node:path';
import { test, eq, ok, runAll } from '../harness.mjs';
import { createQqTools } from '../../src/mcp/tools-qq.js';
import { createAgentClient } from '../../src/mcp/agent-client.js';
import { createMcpClient } from '../mock/mcp-client.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const KEY = 'group:20001';
const TOKEN = 'session-token-abcdefgh';

/** 假桥接本地面：记录请求 + 可注入错误。 */
async function startFakeAgentApi() {
  const calls = [];
  const state = { fail: null };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const payload = body ? JSON.parse(body) : {};
      calls.push({ path: req.url, headers: req.headers, payload });
      if (state.fail) {
        res.writeHead(state.fail.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(state.fail.body ?? { error: { code: state.fail.code, message: state.fail.message } }));
        return;
      }
      const respond = (obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.url === '/agent/send') return respond({ ok: true, sent: ['m-1'], imagesSent: (payload.images ?? []).length });
      if (req.url === '/agent/read') {
        if (payload.op === 'group_history') return respond({ ok: true, items: [{ messageId: '1', userId: '3', nickname: '甲', text: 'hi' }] });
        if (payload.op === 'unread') return respond({ ok: true, items: [{ seq: 7, userId: '3', nickname: '乙', text: 'new' }] });
        if (payload.op === 'mark_read') return respond({ ok: true, seq: payload.upToSeq });
        if (payload.op === 'status') return respond({ ok: true, health: { onebot: { connected: true }, dsh: { ok: true } } });
        if (payload.op === 'backend_status') return respond({ ok: true, backend: { ok: true, catalogVersion: 'v1' } });
      }
      if (req.url === '/agent/catalog') return respond({ ok: true, version: 'v1', items: [{ command: 'ww今汐面板', aliases: ['今汐面板'], readonly: true, slots: [] }] });
      if (req.url === '/agent/backend-query') {
        if (payload.confidence === 0.1) return respond({ ok: true, verdict: 'clarify', candidates: [{ command: 'ww今汐面板', score: 0.62 }], question: '你是想问面板还是评分？' });
        return respond({ ok: true, verdict: 'answered', command: payload.command ?? 'ww今汐面板', confidence: { score: 0.93 }, text: '已生成', imagesSent: 1 });
      }
      respond({ ok: false, error: { code: 'NOT_FOUND', message: req.url } });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    calls,
    setFail: (f) => { state.fail = f; },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

test('TOOLS-01 每个工具都要求 key + token（只读工具也不例外）', () => {
  const agent = createAgentClient({ baseUrl: 'http://127.0.0.1:1' });
  const all = [...createQqTools({ agent })];
  eq(all.map((t) => t.name).sort(), ['kb_add','kb_search','qq_get_group_history','qq_get_unread_messages','qq_mark_read','qq_reply','qq_send_message','qq_send_sticker','qq_status','qq_sticker_collect','qq_sticker_search','qq_get_self_profile','qq_update_profile','qq_set_signature','qq_set_avatar','qq_set_online_status','qq_set_group_card','qq_publish_qzone','qq_delete_qzone'].sort());
  for (const tool of all) {
    const required = tool.inputSchema.required ?? [];
    ok(required.includes('key'), `${tool.name} 缺必填 key`);
    ok(required.includes('token'), `${tool.name} 缺必填 token`);
    for (const key of tool.inputSchema.properties ? Object.keys(tool.inputSchema.properties) : []) {
      ok(Object.keys(tool.inputSchema.properties).length > 0, `${tool.name} schema 为空`);
      void key;
    }
  }
});

test('TOOLS-01 send：回调 /agent/send，带 x-agent-call 与令牌，图片只回计数', async () => {
  const api = await startFakeAgentApi();
  const agent = createAgentClient({ baseUrl: api.baseUrl });
  const tools = createQqTools({ agent });
  const send = tools.find((t) => t.name === 'qq_send_message');
  const out = await send.handler({ key: KEY, token: TOKEN, messages: ['你好'], images: [{ kind: 'base64', data: 'base64://AAA' }] });
  eq(out.text.includes('已发送 1 条'), true, out.text);
  eq(out.text.includes('1 张图片'), true, out.text);
  const call = api.calls.find((c) => c.path === '/agent/send');
  eq(call.headers['x-agent-call'], '1');
  eq(call.headers['x-agent-token'], TOKEN);
  eq(call.payload.key, KEY);
  eq(call.payload.messages, ['你好']);
  ok(!JSON.stringify(out).includes('base64://AAA'), '图片数据不得回传模型');
  await api.close();
});

test('TOOLS-01 reply：text → messages[0] + replyToMessageId', async () => {
  const api = await startFakeAgentApi();
  const tools = createQqTools({ agent: createAgentClient({ baseUrl: api.baseUrl }) });
  const reply = tools.find((t) => t.name === 'qq_reply');
  await reply.handler({ key: KEY, token: TOKEN, messageId: '42', text: '收到' });
  const call = api.calls.find((c) => c.path === '/agent/send');
  eq(call.payload.messages, ['收到']);
  eq(call.payload.replyToMessageId, '42');
  await api.close();
});

test('TOOLS-01 只读工具：history/unread/mark_read/status 的 op 与摘要', async () => {
  const api = await startFakeAgentApi();
  const tools = createQqTools({ agent: createAgentClient({ baseUrl: api.baseUrl }) });
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const history = await byName.qq_get_group_history.handler({ key: KEY, token: TOKEN, limit: 5 });
  ok(history.text.includes('[1] 甲: hi'), history.text);
  const unread = await byName.qq_get_unread_messages.handler({ key: KEY, token: TOKEN });
  ok(unread.text.includes('[seq=7] 乙: new'), unread.text);
  const marked = await byName.qq_mark_read.handler({ key: KEY, token: TOKEN, upToSeq: 9 });
  ok(marked.text.includes('9'), marked.text);
  const status = await byName.qq_status.handler({ key: KEY, token: TOKEN });
  ok(status.text.includes('onebot'), status.text);
  eq(api.calls.filter((c) => c.path === '/agent/read').length, 4);
  await api.close();
});

test('TOOLS-01 本地面错误 → 带 code 的异常（MCP 层会包成 isError）', async () => {
  const api = await startFakeAgentApi();
  const tools = createQqTools({ agent: createAgentClient({ baseUrl: api.baseUrl }) });
  const send = tools.find((t) => t.name === 'qq_send_message');
  api.setFail({ status: 403, code: 'SENSITIVE_BLOCKED', message: '命中审计' });
  let code = null;
  try {
    await send.handler({ key: KEY, token: TOKEN, messages: ['x'] });
  } catch (err) {
    code = err.code;
  }
  eq(code, 'SENSITIVE_BLOCKED');
  api.setFail({ status: 200, body: { ok: false, error: { code: 'PERMISSION_DENIED', message: '高危命令' } } });
  let code2 = null;
  try {
    await send.handler({ key: KEY, token: TOKEN, messages: ['x'] });
  } catch (err) {
    code2 = err.code;
  }
  eq(code2, 'PERMISSION_DENIED');
  await api.close();
});

test('TOOLS-01 key/token 缺失或格式错 → 本地面之前就拒绝', async () => {
  const agent = createAgentClient({ baseUrl: 'http://127.0.0.1:1' });
  const send = createQqTools({ agent }).find((t) => t.name === 'qq_send_message');
  const cases = [
    [{ token: TOKEN, messages: ['x'] }, 'INVALID_KEY'],
    [{ key: 'nope', token: TOKEN, messages: ['x'] }, 'INVALID_KEY'],
    [{ key: KEY, messages: ['x'] }, 'AGENT_TOKEN_INVALID'],
  ];
  for (const [args, expected] of cases) {
    let code = null;
    try {
      await send.handler(args);
    } catch (err) {
      code = err.code;
    }
    eq(code, expected, JSON.stringify(args));
  }
  // 官方 bot 的 openid（32 hex）必须通过 key 格式校验（网络失败可以，INVALID_KEY 不行）
  const openidKey = 'group:B43397303EBA75921F23B12A421ABB8B';
  let openidCode = null;
  try {
    await send.handler({ key: openidKey, token: TOKEN, messages: ['x'] });
  } catch (err) {
    openidCode = err.code;
  }
  ok(!['INVALID_KEY'].includes(openidCode), `openid key 不应被判非法（实际 ${openidCode}）`);
});

test('TOOLS-01 端到端：作为 stdio MCP server 起进程，模型视角调用成功', async () => {
  const api = await startFakeAgentApi();
  const client = createMcpClient(path.join(ROOT, 'src/mcp/tools-qq.js'), { env: { QQ_BRIDGE_AGENT_API: api.baseUrl } });
  await client.initialize();
  const list = await client.listTools();
  const names = list.result.tools.map((t) => t.name);
  ok(names.includes('qq_send_message') && names.includes('qq_status'), names.join(','));
  ok(!names.some((n) => n.startsWith('bot_')), '公开版不暴露后台查询工具');
  const res = await client.callTool('qq_status', { key: KEY, token: TOKEN });
  eq(res.result.isError, undefined);
  // 未知工具 → 协议错误
  const bad = await client.callTool('nope', { key: KEY, token: TOKEN });
  eq(bad.error.code, -32602);
  await client.close();
  await api.close();
});

await runAll();
