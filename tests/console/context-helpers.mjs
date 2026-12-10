// CONSOLE32 test helper：合成 DSH projection 夹具、可变会话映射替身、假 RPC 与本地 HTTP 壳。
//
// 这些夹具是**合成数据**，不是线上观察值；任何测试都不得从真实 DSH/QQ/生产状态取值。
// 约定：只有 tests/console/context*.test.mjs 引用本文件（run_all 只发现 *.test.mjs）。
import { createContextProvider } from '../../src/console/context.js';
import { createConsoleServer } from '../../src/console/server.js';

export const TOKEN = 'console-context-token-0123456789abcdef';
export const K = 'group:B43397303EBA75921F23B12A421ABB8B';
export const K2 = 'group:CC00112233DEADBEEF';
export const PRIVATE_K = 'private:30001';

/** 可变 DSH 会话映射替身：snapshot() 每次返回浅拷贝，便于测试 reset/remap。 */
export function mapOf(initial = {}) {
  const sessions = { ...initial };
  return {
    snapshot: () => ({ sessions: { ...sessions }, policies: {} }),
    set(key, sessionId) { sessions[key] = sessionId; },
    remove(key) { delete sessions[key]; },
    has(key) { return Object.prototype.hasOwnProperty.call(sessions, key); },
    get(key) { return sessions[key]; },
  };
}

export function mapsFixture({ chat = {}, intent = {}, social = null } = {}) {
  return {
    chat: mapOf(chat),
    intent: mapOf(intent),
    social: social === null ? null : mapOf(social),
  };
}

/** 记录全部实际 RPC 方法/参数/选项；handler 可热替换（超时后恢复用）。 */
export function fakeRpc(handler) {
  const calls = [];
  const rpc = {
    calls,
    handler,
    setHandler(next) { rpc.handler = next; },
    async call(method, args, opts) {
      calls.push({ method, args, opts });
      return rpc.handler(method, args, opts, calls.length);
    },
  };
  return rpc;
}

export function projection(values, asOfSeq = 7) {
  return { ok: true, value: { kind: 'sequenced', asOfSeq, values } };
}
export function migration(values = {}) {
  return { ok: true, value: { kind: 'migration-required', values } };
}
export function absent() {
  return { ok: true, value: null };
}
export function businessError(code = 'session/not-found') {
  return { ok: false, code, message: 'raw internal message session-secret-id' };
}

export function configFixture(over = {}) {
  return {
    dsh: { provider: 'deepseek-official', model: 'deepseek-flash', ...(over.dsh ?? {}) },
  };
}

export function makeProvider({
  maps = mapsFixture(), rpc = fakeRpc(() => absent()), config = configFixture(),
  now, limits, recentKeys, log,
} = {}) {
  return createContextProvider({
    maps, rpc, config, now, limits, recentKeys,
    log: log ?? { info() {}, warn() {}, debug() {}, error() {} },
  });
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** 投影 values 构造器：默认字段为 null（与真机 contextPressure 的空样本形状一致）。 */
export function pressure({ projectedTokens = null, pressureTokens = null, contextWindow = null } = {}) {
  return { pressureTokens, projectedTokens, contextWindow };
}

export function route(provider, model, reasoningEffort) {
  return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
}

export function noticeCodes(body) {
  return body.notices.map((item) => item.code);
}

export function modelOf(body) {
  return { id: body.model.id, provider: body.model.provider, label: body.model.label };
}

export async function startHttp(provider, { token = TOKEN } = {}) {
  const log = { info() {}, warn() {}, debug() {}, error() {} };
  const server = createConsoleServer({
    config: { console: { enabled: true, host: '127.0.0.1', port: 0, token } },
    log,
    providers: { context: { get: (key, kind) => provider.get(key, kind) } },
  });
  const addr = await server.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  return {
    base,
    port: addr.port,
    close: () => server.close(),
    get: async (pathname, opts = {}) => {
      const headers = {};
      if (opts.token !== null) headers['x-console-token'] = opts.token ?? token;
      const res = await fetch(base + pathname, { method: opts.method ?? 'GET', headers });
      let body = null;
      try { body = await res.json(); } catch { body = null; }
      return { status: res.status, headers: res.headers, body };
    },
  };
}
