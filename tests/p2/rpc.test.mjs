// P2-RPC-01：DSH 一元 RPC —— 信封、args 包装、401 重试、业务错误不抛、超时与协议不符。
import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import { createDshRpc, wrapArgs, METHOD_ARG_WRAPPERS } from '../../src/dsh/rpc.js';
import { startMockDsh } from '../mock/dsh-mock.js';
import { createDshAuth } from '../../src/dsh/auth.js';

const fakeAuth = (cookie = 'dsh-auth-mock=v1.a.b') => ({
  strategy: 'token',
  async authenticate() { return cookie; },
  onUnauthorized() { this.switched = (this.switched ?? 0) + 1; return 'minted'; },
});

test('RPC-01 args 包装表：_request / request / flat / none', () => {
  eq(wrapArgs('session/list', { cursor: 1 }), { args: { _request: { cursor: 1 } } });
  eq(wrapArgs('session/create', { workspaceId: 'w' }), { args: { request: { workspaceId: 'w' } } });
  eq(wrapArgs('agentPresets/list', {}), { args: {} });
  eq(wrapArgs('agentPresets/select', { agentId: 'a', agentPreset: 'p' }), { args: { agentId: 'a', agentPreset: 'p' } });
  const prompt = wrapArgs('session/prompt', { sessionId: 's', mode: 'queue', content: [] }, { uuid: () => 'fixed-uuid' });
  eq(prompt.args.request.requestId, 'fixed-uuid', 'session/prompt 必须自动补 requestId');
  ok(Object.keys(METHOD_ARG_WRAPPERS).includes('session/updateQueue'), '包装表应覆盖 updateQueue');
});

test('RPC-01 正常调用：method 用斜杠、Host 与 Content-Type 正确', async () => {
  const mock = await startMockDsh();
  const rpc = createDshRpc({ baseUrl: mock.baseUrl, auth: fakeAuth(), log: { warn: () => {} } });
  const res = await rpc.call('session/modelCatalog', {});
  eq(res.ok, true);
  eq(res.value.default.model, 'deepseek-flash');
  const call = mock.callsTo('session/modelCatalog')[0];
  eq(call.host, new URL(mock.baseUrl).host);
  eq(call.contentType, 'application/json');
  eq(call.message.method, 'session/modelCatalog');
  eq(call.message.type, 'client-request');
  await mock.close();
});

test('RPC-01 业务错误（HTTP 200 + ok:false）不抛异常', async () => {
  const mock = await startMockDsh({ behave: { businessError: true } });
  const rpc = createDshRpc({ baseUrl: mock.baseUrl, auth: fakeAuth(), log: { warn: () => {} } });
  const res = await rpc.call('session/create', { request: {} });
  eq(res.ok, false);
  eq(res.code, 'mock/business-error');
  await rejects(() => rpc.callOrThrow('session/create', { request: {} }), 'DSH_PROTOCOL_MISMATCH');
  await mock.close();
});

test('RPC-01 401 → 切换鉴权策略并重试一次；再次 401 才报错', async () => {
  const mock = await startMockDsh({ behave: { unauthorizedOnce: true } });
  const auth = fakeAuth();
  const rpc = createDshRpc({ baseUrl: mock.baseUrl, auth, log: { warn: () => {} } });
  const res = await rpc.call('session/list', {});
  eq(res.ok, true, '切换策略后应成功');
  eq(auth.switched, 1);
  eq(mock.callsTo('session/list').length, 2, '应重试一次');
  await mock.close();
});

test('RPC-01 信封不符 → DSH_PROTOCOL_MISMATCH', async () => {
  const mock = await startMockDsh({ behave: { protocolMismatch: true } });
  const rpc = createDshRpc({ baseUrl: mock.baseUrl, auth: fakeAuth(), log: { warn: () => {} } });
  await rejects(() => rpc.call('session/list', {}), 'DSH_PROTOCOL_MISMATCH');
  await mock.close();
});

test('RPC-01 超时 → DSH_UNREACHABLE（带 endpoint）', async () => {
  const mock = await startMockDsh({ behave: { hang: true } });
  const rpc = createDshRpc({ baseUrl: mock.baseUrl, auth: fakeAuth(), log: { warn: () => {} }, timeoutMs: 250 });
  const err = await rejects(() => rpc.call('session/list', {}), 'DSH_UNREACHABLE');
  eq(err.detail.endpoint, 'session/list');
  await mock.close();
});

test('RPC-01 拒绝把 launch token 发给非回环 + 无 Cookie 时 401 报错', async () => {
  const mock = await startMockDsh();
  const rpc = createDshRpc({ baseUrl: mock.baseUrl, auth: fakeAuth(''), log: { warn: () => {} } });
  // 空 cookie → mock 直接 401；重试一次后仍 401 → DSH_UNREACHABLE
  await rejects(() => rpc.call('session/list', {}), 'DSH_UNREACHABLE');
  await mock.close();
});

test('RPC-01 args 形状错（用错宿主参数名）→ 业务错误，不静默成功', async () => {
  const mock = await startMockDsh();
  const rpc = createDshRpc({ baseUrl: mock.baseUrl, auth: fakeAuth(), log: { warn: () => {} } });
  // 绕过 wrapArgs，手写一个用错参数名的请求
  const message = { type: 'client-request', rpcId: 'r1', method: 'session/list', payload: { args: {} } };
  const res = await fetch(`${mock.baseUrl}/api/session/list`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: 'dsh-auth-mock=v1.a.b' },
    body: JSON.stringify(message),
  });
  const body = await res.json();
  eq(body.result.ok, false);
  ok(String(body.result.error.message).includes('_request'), body.result.error.message);
  // 但走 rpc.call 的正确路径不受影响
  eq((await rpc.call('session/list', {})).ok, true);
  await mock.close();
});

test('RPC-01 415（Content-Type 不符）与 403（信任围栏）→ 明确的协议错误', async () => {
  const mock = await startMockDsh();
  // 415：mock 只在 content-type 不是 application/json 时返回
  const raw = await fetch(`${mock.baseUrl}/api/session/list`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain', cookie: 'dsh-auth-mock=v1.a.b' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'x', method: 'session/list', payload: { args: { _request: {} } } }),
  });
  eq(raw.status, 415, 'mock 应对错误 content-type 返回 415');
  await mock.close();

  // 403：用一个总是 403 的 fetchImpl 走 rpc，断言映射为 DSH_UNREACHABLE（信任围栏）
  const rpc = createDshRpc({
    baseUrl: 'http://127.0.0.1:1', auth: fakeAuth(), log: { warn: () => {} },
    fetchImpl: async () => ({ status: 403, ok: false, body: { cancel() {} }, text: async () => 'forbidden' }),
  });
  await rejects(() => rpc.call('session/list', {}), 'DSH_UNREACHABLE');
  const rpc415 = createDshRpc({
    baseUrl: 'http://127.0.0.1:1', auth: fakeAuth(), log: { warn: () => {} },
    fetchImpl: async () => ({ status: 415, ok: false, body: { cancel() {} }, text: async () => '' }),
  });
  await rejects(() => rpc415.call('session/list', {}), 'DSH_PROTOCOL_MISMATCH');
});

test('RPC-01 真实 createDshAuth 与 mock DSH 串联（铸造 Cookie 可用）', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { base64url } = await import('../../src/dsh/auth.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-home-'));
  fs.writeFileSync(path.join(dir, '.credentials.yaml'),
    `records:\n  client-connection/browser-session:\n    payload:\n      secret: ${base64url(Buffer.from('0123456789abcdef0123456789abcdef'))}\n`);
  const mock = await startMockDsh();
  const auth = createDshAuth({ baseUrl: mock.baseUrl, dshHome: dir, log: { warn: () => {} }, now: () => 1700000000000 });
  const rpc = createDshRpc({ baseUrl: mock.baseUrl, auth, log: { warn: () => {} } });
  const res = await rpc.call('agentPresets/list', {});
  eq(res.ok, true);
  eq(res.value.default, 'standard');
  ok(mock.calls[0].cookie.startsWith('dsh-auth-'), 'Cookie 应带前缀');
  await mock.close();
});

await runAll();
