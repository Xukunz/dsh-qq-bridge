import {CONSOLE_PAGE} from '../../src/console/server.js';
// CONSOLE32 HTTP 层：既有 token 鉴权不变、严格 query 校验、404/200 语义、no-store 与输出卫生。
import { test, eq, ok, includes, notIncludes, runAll } from '../harness.mjs';
import {
  TOKEN, K, mapsFixture, fakeRpc, projection, pressure, route, configFixture,
  makeProvider, startHttp, noticeCodes,
} from './context-helpers.mjs';

const FLASH = route('deepseek-official', 'deepseek-flash', 'low');

function values() {
  return {
    modelSelection: { lastUsed: { ...FLASH }, next: { ...FLASH } },
    tokenUsage: { uncachedInputTokens: 4_321_000, outputTokens: 3_210_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    contextPressure: pressure({ projectedTokens: 250000, pressureTokens: 240000, contextWindow: 1000000 }),
  };
}

async function providerFixture(over = {}) {
  const rpc = fakeRpc(() => projection(values(), 21));
  const maps = mapsFixture({ chat: { [K]: 'session-http-a' } });
  const provider = makeProvider({ maps, rpc, config: configFixture(), ...over });
  const http = await startHttp(provider);
  return { provider, rpc, maps, http };
}

function url(key, kind, extra = '') {
  return `/api/context?key=${encodeURIComponent(key)}&kind=${encodeURIComponent(kind)}${extra}`;
}

test('CTXHTTP-01 鉴权保持原样：页面与 /api/context 无/错 token 一律 401，正确 token 可用', async () => {
  const { http } = await providerFixture();
  try {
    eq((await http.get(url(K, 'chat'), { token: null })).status, 401);
    eq((await http.get(url(K, 'chat'), { token: 'wrong-token' })).status, 401);
    eq((await http.get('/', { token: null })).status, 401, '页面同样必须 token 保护');
    const page = await http.get('/', { token: TOKEN });
    eq(page.status, 200);
    const pageRes = await fetch(`${http.base}/`, { headers: { 'x-console-token': TOKEN } });
    const html = await pageRes.text();
    eq(html, CONSOLE_PAGE, '服务端返回当前已组装页面，鉴权边界不变');
    eq((await http.get(url(K, 'chat'))).status, 200);
  } finally {
    await http.close();
  }
});

test('CTXHTTP-02 严格 query：缺失/重复/非法 key/kind/未知参数/sessionId/refresh 均 400', async () => {
  const { http } = await providerFixture();
  try {
    const cases = [
      ['/api/context', ['key_missing', 'kind_missing']],
      ['/api/context?key=' + encodeURIComponent(K), ['kind_missing']],
      ['/api/context?kind=chat', ['key_missing']],
      [`/api/context?key=${encodeURIComponent(K)}&key=${encodeURIComponent(K)}&kind=chat`, ['key_duplicate']],
      [`/api/context?key=${encodeURIComponent(K)}&kind=chat&kind=intent`, ['kind_duplicate']],
      [`/api/context?key=${encodeURIComponent('bad key')}&kind=chat`, ['key_invalid']],
      [`/api/context?key=${encodeURIComponent(K)}&kind=bogus`, ['kind_invalid']],
      [`/api/context?key=${encodeURIComponent(K)}&kind=chat&sessionId=SECRET-SESSION-ID`, ['unknown_parameter']],
      [`/api/context?key=${encodeURIComponent(K)}&kind=chat&refresh=1`, ['unknown_parameter']],
    ];
    for (const [pathname, expectedDetails] of cases) {
      const res = await http.get(pathname);
      eq(res.status, 400, `${pathname} 必须 400`);
      eq(res.body.ok, false);
      eq(res.body.code, 'CONTEXT_QUERY_INVALID');
      eq(res.body.details, expectedDetails);
      ok(Array.isArray(res.body.details) && res.body.details.length <= 8, 'details 必须有界');
      notIncludes(JSON.stringify(res.body), 'SECRET-SESSION-ID');
      eq(res.headers.get('cache-control'), 'no-store');
    }
    // 既有全局 token query 参数仍然可被接受（不是新增字段）。
    const viaQueryToken = await http.get(url(K, 'chat', `&token=${encodeURIComponent(TOKEN)}`));
    eq(viaQueryToken.status, 200);
  } finally {
    await http.close();
  }
});

test('CTXHTTP-03 语法合法但未知会话 → 404 CONTEXT_KEY_UNKNOWN，且不触发任何 RPC', async () => {
  const { http, rpc } = await providerFixture();
  try {
    const res = await http.get(url('group:NEVERSEEN', 'chat'));
    eq(res.status, 404);
    eq(res.body.ok, false);
    eq(res.body.code, 'CONTEXT_KEY_UNKNOWN');
    notIncludes(JSON.stringify(res.body), 'NEVERSEEN');
    eq(rpc.calls.length, 0);
    eq(res.headers.get('cache-control'), 'no-store');
  } finally {
    await http.close();
  }
});

test('CTXHTTP-04 可用会话 200：完整归一化响应、no-store、无 ID/计费/内部字段泄漏', async () => {
  const { http } = await providerFixture();
  try {
    const res = await http.get(url(K, 'chat'));
    eq(res.status, 200);
    eq(res.headers.get('cache-control'), 'no-store');
    includes(res.headers.get('content-type') ?? '', 'application/json');
    const body = res.body;
    eq(body.ok, true);
    eq(body.key, K);
    eq(body.kind, 'chat');
    eq(body.status, 'available');
    eq(body.context.usedTokens, 250000);
    eq(body.context.metric, 'current');
    eq(body.context.limitSource, 'effective');
    eq(body.context.observedAt, null);
    eq(body.compaction, { status: 'unknown', observedAt: null });
    eq(Object.keys(body).sort(), ['compaction', 'context', 'key', 'kind', 'model', 'notices', 'ok', 'provenance', 'status']);
    for (const value of [body.context.usedTokens, body.context.limitTokens, body.context.remainingTokens,
      body.context.utilization, body.provenance.fetchedAt, body.provenance.asOfSeq]) {
      ok(Number.isFinite(value), '数值必须有限');
    }
    const raw = JSON.stringify(body);
    notIncludes(raw, 'session-http-a');
    notIncludes(raw, 'tokenUsage');
    notIncludes(raw, 'uncachedInputTokens');
    notIncludes(raw, '4321000');
    notIncludes(raw, 'inputTokens');
    notIncludes(raw, 'outputTokens');
    ok(body.notices.every((n) => typeof n.code === 'string' && (n.severity === 'info' || n.severity === 'warn')));
  } finally {
    await http.close();
  }
});

test('CTXHTTP-05 未创建/禁用/畸形映射仍 200，并保持 null 未知语义', async () => {
  const rpc = fakeRpc(() => projection(values(), 2));
  const maps = mapsFixture({ chat: { 'group:REAL': 'session-real', 'group:BADMAP': 123 }, social: null });
  const provider = makeProvider({ maps, rpc, recentKeys: () => ['group:RECENTONLY'] });
  const http = await startHttp(provider);
  try {
    const recent = await http.get(url('group:RECENTONLY', 'chat'));
    eq(recent.status, 200);
    eq(recent.body.status, 'not-created');
    eq(recent.body.context.usedTokens, null);
    eq(recent.body.model, { id: null, provider: null, label: null });

    const social = await http.get(url('group:REAL', 'social'));
    eq(social.status, 200);
    eq(social.body.status, 'not-created');
    eq(noticeCodes(social.body), ['kind_disabled'], 'social 管理器为 null 时必须 kind_disabled');
    eq(rpc.calls.length, 0);

    const bad = await http.get(url('group:BADMAP', 'chat'));
    eq(bad.status, 200);
    eq(bad.body.status, 'unknown');
    eq(bad.body.context.usedTokens, null);
    eq(rpc.calls.length, 0);

    const real = await http.get(url('group:REAL', 'chat'));
    eq(real.status, 200);
    eq(real.body.status, 'available');
    eq(rpc.calls.length, 1);
  } finally {
    await http.close();
  }
});

test('CTXHTTP-06 非 GET 保持既有 404 fallback；400/404/200 全部 no-store', async () => {
  const { http } = await providerFixture();
  try {
    const post = await http.get(url(K, 'chat'), { method: 'POST' });
    eq(post.status, 404);
    const okRes = await http.get(url(K, 'chat'));
    const badRes = await http.get('/api/context');
    const missing = await http.get(url('group:MISSING', 'chat'));
    eq(okRes.headers.get('cache-control'), 'no-store');
    eq(badRes.headers.get('cache-control'), 'no-store');
    eq(missing.headers.get('cache-control'), 'no-store');
  } finally {
    await http.close();
  }
});

test('CTXHTTP-07 意外 provider 异常 → 500 消毒错误（不回显原始消息），不破坏服务器', async () => {
  const throwing = { get: async () => { throw new Error('raw secret session-zzz /root'); } };
  const http = await startHttp(throwing);
  try {
    const res = await http.get(url(K, 'chat'));
    eq(res.status, 500);
    eq(res.body.ok, false);
    eq(res.body.code, 'CONTEXT_INTERNAL');
    eq(res.body.error, 'context query failed');
    notIncludes(JSON.stringify(res.body), 'raw secret');
    notIncludes(JSON.stringify(res.body), 'session-zzz');
  } finally {
    await http.close();
  }
});

test('CTXHTTP-08 成功与失败路径都不泄漏 401/内部字符串；未知 status 不出现', async () => {
  const { http } = await providerFixture();
  try {
    const res = await http.get(url(K, 'chat'));
    ok(['available', 'pending', 'not-created', 'unknown', 'unavailable'].includes(res.body.status));
    notIncludes(JSON.stringify(res.body), 'DSH_UNREACHABLE');
    notIncludes(JSON.stringify(res.body), 'BridgeError');
    notIncludes(JSON.stringify(res.body), '/api/');
  } finally {
    await http.close();
  }
});

await runAll();
