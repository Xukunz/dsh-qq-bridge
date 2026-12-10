// CONSOLE32 RED->GREEN：有界只读上下文额度 provider（纯合成夹具 + 假 RPC）。
//
// 覆盖：投影字段选择（projected/pressure/绝不 cumulative billing）、0/畸形/非有限/迁移/待观测、
// 模型与容量配对（effective / adapter-declaration / unknown）、比例 utilization（非百分数）、
// 超限、缓存 TTL/LRU/单飞/并发/超时/陈旧、映射 reset/remap 竞态、通知与输出卫生。
import {
  test, eq, ok, includes, notIncludes, sleep, runAll,
} from '../harness.mjs';
import { CONTEXT_LIMITS, NOTICE_CATALOG } from '../../src/console/context.js';
import {
  TOKEN, K, K2, PRIVATE_K, mapOf, mapsFixture, fakeRpc, projection, migration, absent,
  businessError, configFixture, makeProvider, deferred, pressure, route, noticeCodes,
  modelOf,
} from './context-helpers.mjs';

const FLASH = route('deepseek-official', 'deepseek-flash', 'low');
const FLASH_MAX = route('deepseek-official', 'deepseek-flash', 'max');
const PRO = route('deepseek-official', 'deepseek-v4-pro', 'low');
const FLASH_MODEL = { id: 'deepseek-flash', provider: 'deepseek-official', label: 'DeepSeek-V4.1-Flash' };
const PRO_MODEL = { id: 'deepseek-v4-pro', provider: 'deepseek-official', label: 'DeepSeek-V4-Pro' };

function allNullContext() {
  return {
    usedTokens: null, limitTokens: null, remainingTokens: null, utilization: null,
    metric: 'unknown', estimated: false, source: 'none', observedAt: null,
    limitSource: 'unknown', pending: false,
  };
}

function valuesA(over = {}) {
  return {
    title: '合成会话',
    tokenUsage: { uncachedInputTokens: 9_999_999, outputTokens: 8_888_888, cacheReadTokens: 7_777_777, cacheWriteTokens: 6_666_666 },
    modelSelection: { lastUsed: { ...FLASH }, next: { ...FLASH } },
    contextPressure: pressure({ projectedTokens: 123456, pressureTokens: 120000, contextWindow: 1000000 }),
    ...over,
  };
}

test('CTX-01 只调用 session/projections（既有 args 包装/1.5s 超时），可用投影字段与输出形状正确', async () => {
  // 规格常量：不得被测试/实现悄悄放宽。
  eq(CONTEXT_LIMITS.projectionTimeoutMs, 1500);
  eq(CONTEXT_LIMITS.maxInflightCalls, 4);
  eq(CONTEXT_LIMITS.cacheTtlMs, 5000);
  eq(CONTEXT_LIMITS.maxStaleMs, 30000);
  eq(CONTEXT_LIMITS.cacheMaxEntries, 512);
  eq(CONTEXT_LIMITS.maxNotices, 12);

  const rpc = fakeRpc(() => projection(valuesA(), 42));
  const provider = makeProvider({ maps: mapsFixture({ chat: { [K]: 'session-a' } }), rpc, now: () => 1700000000000 });
  const body = await provider.get(K, 'chat');

  eq(rpc.calls.length, 1);
  eq(rpc.calls[0].method, 'session/projections');
  // 既有 rpc.call 自己会包 {request:{...}}；这里必须只传 {sessionId}，禁止二次包装。
  eq(rpc.calls[0].args, { sessionId: 'session-a' });
  ok(rpc.calls[0].args.request === undefined, '不得传入 request 包装（rpc.call 自动包装）');
  eq(rpc.calls[0].opts.timeout, 1500);
  ok(rpc.calls[0].opts.signal, '必须传 AbortSignal');
  eq(typeof rpc.calls[0].opts.signal.aborted, 'boolean');

  eq(body.ok, true);
  eq(body.key, K);
  eq(body.kind, 'chat');
  eq(body.status, 'available');
  eq(modelOf(body), FLASH_MODEL);
  eq(body.context.usedTokens, 123456);
  eq(body.context.metric, 'current');
  eq(body.context.estimated, true);
  eq(body.context.source, 'dsh.contextPressure');
  eq(body.context.observedAt, null);
  eq(body.context.limitTokens, 1000000);
  eq(body.context.limitSource, 'effective');
  eq(body.context.remainingTokens, 876544);
  eq(body.context.utilization, 123456 / 1000000);
  eq(body.context.pending, false);
  eq(body.compaction, { status: 'unknown', observedAt: null });
  eq(body.provenance, { asOfSeq: 42, fetchedAt: 1700000000000, cached: false });
  eq(noticeCodes(body), [
    'observation_time_unknown',
    'compaction_status_unknown', 'context_capacity_combined_window', 'context_snapshot_non_atomic', 'usage_estimate',
  ]);
  // cumulative tokenUsage 绝不当上下文，也不回显原始计费桶。
  eq(body.context.usedTokens === 9_999_999, false);
  notIncludes(JSON.stringify(body), '9999999');
  notIncludes(JSON.stringify(body), 'tokenUsage');
  notIncludes(JSON.stringify(body), 'session-a');
  // 顶层/子对象字段集封闭。
  eq(Object.keys(body).sort(), ['compaction', 'context', 'key', 'kind', 'model', 'notices', 'ok', 'provenance', 'status']);
  eq(Object.keys(body.context).sort(), ['estimated', 'limitSource', 'limitTokens', 'metric', 'observedAt', 'pending', 'remainingTokens', 'source', 'usedTokens', 'utilization']);
  eq(Object.keys(body.model).sort(), ['id', 'label', 'provider']);
  eq(Object.keys(body.compaction).sort(), ['observedAt', 'status']);
});

test('CTX-02 projectedTokens=估算/current；pressureTokens=latest-input 回退；tokenUsage 永不参与', async () => {
  const rpc = fakeRpc((_m, args) => {
    if (args.sessionId === 'sess-projected') return projection(valuesA(), 1);
    if (args.sessionId === 'sess-pressure') {
      return projection({
        tokenUsage: { uncachedInputTokens: 111_111_111, outputTokens: 99_999_999, cacheReadTokens: 0, cacheWriteTokens: 0 },
        modelSelection: { lastUsed: { ...FLASH }, next: { ...FLASH } },
        contextPressure: pressure({ projectedTokens: null, pressureTokens: 65432 }),
      }, 2);
    }
    // 只有累计计费、没有任何 contextPressure 可用字段：不能猜出上下文。
    return projection({
      tokenUsage: { uncachedInputTokens: 5_000_000, outputTokens: 4_000_000, cacheReadTokens: 3_000_000, cacheWriteTokens: 0 },
      contextPressure: pressure(),
    }, 3);
  });
  const provider = makeProvider({
    maps: mapsFixture({ chat: { 'group:P': 'sess-projected', 'group:Q': 'sess-pressure', 'group:R': 'sess-billing' } }),
    rpc,
  });
  const p = await provider.get('group:P', 'chat');
  eq(p.status, 'available');
  eq(p.context.usedTokens, 123456);
  eq(p.context.metric, 'current');
  eq(p.context.estimated, true);

  const q = await provider.get('group:Q', 'chat');
  eq(q.status, 'available');
  eq(q.context.usedTokens, 65432);
  eq(q.context.metric, 'latest-input');
  eq(q.context.estimated, true);
  eq(q.context.limitSource, 'adapter-declaration');
  eq(q.context.remainingTokens, null);
  eq(q.context.utilization, null);
  includes(noticeCodes(q), 'capacity_reference_only');

  const r = await provider.get('group:R', 'chat');
  eq(r.status, 'pending');
  eq(r.context.usedTokens, null);
  eq(r.context.metric, 'unknown');
  eq(r.context.pending, true);
  includes(noticeCodes(r), 'no_provider_usage_yet');
});

test('CTX-03 合法 0 保留为 0；utilization 是比例（0.5 / >1 不截断），超限 remaining=0', async () => {
  const rpc = fakeRpc((_m, args) => {
    if (args.sessionId === 'sess-zero') {
      return projection({
        modelSelection: { lastUsed: { ...FLASH }, next: { ...FLASH } },
        contextPressure: pressure({ projectedTokens: 0, pressureTokens: 999, contextWindow: 1000 }),
      }, 1);
    }
    if (args.sessionId === 'sess-half') {
      return projection({
        modelSelection: { lastUsed: { ...FLASH }, next: { ...FLASH } },
        contextPressure: pressure({ projectedTokens: 500, pressureTokens: 480, contextWindow: 1000 }),
      }, 2);
    }
    return projection({
      modelSelection: { lastUsed: { ...FLASH }, next: { ...FLASH } },
      contextPressure: pressure({ projectedTokens: 1500, pressureTokens: 1400, contextWindow: 1000 }),
    }, 3);
  });
  const provider = makeProvider({
    maps: mapsFixture({ chat: { 'group:Z': 'sess-zero', 'group:H': 'sess-half', 'group:O': 'sess-over' } }),
    rpc,
  });
  const zero = await provider.get('group:Z', 'chat');
  eq(zero.status, 'available');
  eq(zero.context.usedTokens, 0);
  eq(zero.context.utilization, 0);
  eq(zero.context.remainingTokens, 1000);
  eq(zero.context.metric, 'current');

  const half = await provider.get('group:H', 'chat');
  eq(half.context.usedTokens, 500);
  eq(half.context.utilization, 0.5);

  const over = await provider.get('group:O', 'chat');
  eq(over.status, 'available');
  eq(over.context.usedTokens, 1500);
  eq(over.context.limitTokens, 1000);
  eq(over.context.remainingTokens, 0);
  eq(over.context.utilization, 1.5);
  ok(over.context.utilization > 1, '超限比例必须 >1，不得 clamps');
  includes(noticeCodes(over), 'over_capacity');
});

test('CTX-04 非负整数校验：0/负数/非有限/字符串/0 窗口；畸形投影不伪装成 0', async () => {
  const rpc = fakeRpc((_m, args) => {
    if (args.sessionId === 'sess-bad-all') {
      return projection({
        modelSelection: { lastUsed: { ...FLASH }, next: { ...FLASH } },
        contextPressure: { projectedTokens: '123456', pressureTokens: -3, contextWindow: 0 },
      }, 1);
    }
    if (args.sessionId === 'sess-inf') {
      return projection({
        contextPressure: { projectedTokens: Infinity, pressureTokens: NaN, contextWindow: '1e6' },
      }, 2);
    }
    if (args.sessionId === 'sess-neg-projected') {
      return projection({
        modelSelection: { lastUsed: { ...FLASH }, next: { ...FLASH } },
        contextPressure: { projectedTokens: -5, pressureTokens: 100, contextWindow: 1000 },
      }, 3);
    }
    return projection({
      contextPressure: { projectedTokens: null, pressureTokens: 0, contextWindow: 1000 },
      modelSelection: { lastUsed: { ...FLASH }, next: { ...FLASH } },
    }, 4);
  });
  const provider = makeProvider({
    maps: mapsFixture({
      chat: {
        'group:B1': 'sess-bad-all', 'group:B2': 'sess-inf',
        'group:B3': 'sess-neg-projected', 'group:B4': 'sess-zero-pressure',
      },
    }),
    rpc,
  });

  const bad = await provider.get('group:B1', 'chat');
  eq(bad.status, 'unknown');
  eq(bad.context, allNullContext());
  includes(noticeCodes(bad), 'projection_malformed');

  const inf = await provider.get('group:B2', 'chat');
  eq(inf.status, 'unknown');
  eq(inf.context.usedTokens, null);
  includes(noticeCodes(inf), 'projection_malformed');

  const neg = await provider.get('group:B3', 'chat');
  eq(neg.status, 'available');
  eq(neg.context.usedTokens, 100);
  eq(neg.context.metric, 'latest-input');
  includes(noticeCodes(neg), 'projection_malformed');

  // pressureTokens=0 是合法观测，必须保留 0（未知不等于 0 的反面同样成立）。
  const zero = await provider.get('group:B4', 'chat');
  eq(zero.status, 'available');
  eq(zero.context.usedTokens, 0);
  eq(zero.context.metric, 'latest-input');
});

test('CTX-05 缺 capability / 空对象 / migration-required / session 消失 的明确状态', async () => {
  const rpc = fakeRpc((_m, args) => {
    if (args.sessionId === 'sess-no-cap') {
      return projection({ title: 'x', modelSelection: { lastUsed: { ...FLASH }, next: { ...FLASH } } }, 1);
    }
    if (args.sessionId === 'sess-empty-cp') {
      return projection({ contextPressure: {}, modelSelection: { lastUsed: null, next: { ...FLASH_MAX } } }, 2);
    }
    if (args.sessionId === 'sess-migration') return migration({ contextPressure: pressure({ projectedTokens: 77 }) });
    if (args.sessionId === 'sess-malformed') return { ok: true, value: { kind: 'sequenced', asOfSeq: 3, values: 'nope' } };
    return absent();
  });
  const provider = makeProvider({
    maps: mapsFixture({
      chat: {
        'group:N': 'sess-no-cap', 'group:E': 'sess-empty-cp', 'group:M': 'sess-migration',
        'group:X': 'sess-malformed', 'group:A': 'sess-absent',
      },
    }),
    rpc,
  });

  const noCap = await provider.get('group:N', 'chat');
  eq(noCap.status, 'unknown');
  eq(noCap.context, allNullContext());
  eq(modelOf(noCap), FLASH_MODEL, '畸形状态仍可展示持久 modelSelection（数字必须为空）');
  includes(noticeCodes(noCap), 'capability_context_projection_missing');

  const empty = await provider.get('group:E', 'chat');
  eq(empty.status, 'pending');
  eq(empty.context.usedTokens, null);
  eq(empty.context.metric, 'unknown');
  eq(empty.context.pending, true);
  eq(empty.model.id, 'deepseek-flash');
  includes(noticeCodes(empty), 'no_provider_usage_yet');

  const mig = await provider.get('group:M', 'chat');
  eq(mig.status, 'unknown');
  eq(mig.context, allNullContext());
  eq(modelOf(mig), { id: null, provider: null, label: null });
  includes(noticeCodes(mig), 'projection_migration_required');

  const mal = await provider.get('group:X', 'chat');
  eq(mal.status, 'unknown');
  eq(mal.context, allNullContext());
  includes(noticeCodes(mal), 'projection_malformed');

  const gone = await provider.get('group:A', 'chat');
  eq(gone.status, 'unavailable');
  eq(gone.context, allNullContext());
  includes(noticeCodes(gone), 'session_absent');
});

test('CTX-06 在线形状的聊天 pending（next 已选、lastUsed 为 null、contextPressure 全 null）', async () => {
  const rpc = fakeRpc(() => projection({
    contextPressure: pressure(),
    modelSelection: { lastUsed: null, next: { ...FLASH_MAX } },
  }, 11));
  const provider = makeProvider({ maps: mapsFixture({ chat: { [K]: 'sess-chat' } }), rpc });
  const body = await provider.get(K, 'chat');
  eq(body.status, 'pending');
  eq(body.context.usedTokens, null);
  eq(body.context.metric, 'unknown');
  eq(body.context.pending, true);
  eq(body.context.estimated, true, '仅模型声明容量时 estimated=true');
  eq(body.context.limitTokens, 1000000);
  eq(body.context.limitSource, 'adapter-declaration');
  eq(body.context.remainingTokens, null);
  eq(body.context.utilization, null);
  eq(body.model, FLASH_MODEL);
  includes(noticeCodes(body), 'no_provider_usage_yet');
  includes(noticeCodes(body), 'capacity_reference_only');
});

test('CTX-07 容量配对：需可识别的 lastUsed 且与 next 无路由变更才 effective；next-only 不得 effective', async () => {
  const rpc = fakeRpc((_m, args) => {
    if (args.sessionId === 'sess-same-effort') {
      return projection({
        modelSelection: { lastUsed: { ...FLASH }, next: { ...FLASH_MAX } },
        contextPressure: pressure({ projectedTokens: 1000, contextWindow: 1000000 }),
      }, 1);
    }
    if (args.sessionId === 'sess-change') {
      return projection({
        modelSelection: { lastUsed: { ...FLASH }, next: { ...PRO } },
        contextPressure: pressure({ projectedTokens: 1000, contextWindow: 1000000 }),
      }, 2);
    }
    if (args.sessionId === 'sess-next-only') {
      return projection({
        modelSelection: { lastUsed: null, next: { ...FLASH } },
        contextPressure: pressure({ projectedTokens: 10, contextWindow: 1000000 }),
      }, 3);
    }
    if (args.sessionId === 'sess-last-only') {
      return projection({
        modelSelection: { lastUsed: { ...FLASH }, next: null },
        contextPressure: pressure({ projectedTokens: 1000, contextWindow: 1000000 }),
      }, 7);
    }
    if (args.sessionId === 'sess-malformed-next') {
      return projection({
        modelSelection: { lastUsed: { ...FLASH }, next: { provider: 42, model: 'deepseek-flash' } },
        contextPressure: pressure({ projectedTokens: 10, contextWindow: 1000000 }),
      }, 4);
    }
    if (args.sessionId === 'sess-new-model-window') {
      return projection({
        modelSelection: { lastUsed: route('acme', 'mystery'), next: route('acme', 'mystery') },
        contextPressure: pressure({ projectedTokens: 1000, contextWindow: 500000 }),
      }, 5);
    }
    return projection({
      modelSelection: { lastUsed: route('acme', 'mystery'), next: route('acme', 'mystery') },
      contextPressure: pressure({ projectedTokens: 1000 }),
    }, 6);
  });
  const provider = makeProvider({
    maps: mapsFixture({
      chat: {
        'group:SE': 'sess-same-effort', 'group:MC': 'sess-change', 'group:NO': 'sess-next-only',
        'group:LO': 'sess-last-only',
        'group:MN': 'sess-malformed-next', 'group:NW': 'sess-new-model-window', 'group:NU': 'sess-new-model-limit',
      },
    }),
    rpc,
  });

  // reasoningEffort 不同但 provider+model 相同 → 不算路由变更。
  const same = await provider.get('group:SE', 'chat');
  eq(same.context.limitSource, 'effective');
  eq(same.context.limitTokens, 1000000);
  eq(same.context.remainingTokens, 999000);
  eq(same.context.utilization, 0.001);

  const change = await provider.get('group:MC', 'chat');
  eq(modelOf(change), PRO_MODEL);
  eq(change.context.limitSource, 'adapter-declaration');
  eq(change.context.limitTokens, 1000000);
  eq(change.context.remainingTokens, null);
  eq(change.context.utilization, null);
  includes(noticeCodes(change), 'model_changed_capacity_unverified');
  includes(noticeCodes(change), 'capacity_reference_only');

  // Main R1：next-only 窗口无法与“已存在的上次请求路由”配对 → 只能参考声明，不得 effective。
  const nextOnly = await provider.get('group:NO', 'chat');
  eq(nextOnly.status, 'available');
  eq(nextOnly.context.limitSource, 'adapter-declaration');
  eq(nextOnly.context.limitTokens, 1000000);
  eq(nextOnly.context.remainingTokens, null);
  eq(nextOnly.context.utilization, null);
  includes(noticeCodes(nextOnly), 'capacity_reference_only');

  // lastUsed 可识别、next 缺失 → 按 SDK 语义回退到 lastUsed 配对，effective 允许。
  const lastOnly = await provider.get('group:LO', 'chat');
  eq(lastOnly.context.limitSource, 'effective');
  eq(lastOnly.context.limitTokens, 1000000);
  eq(lastOnly.context.remainingTokens, 999000);

  const malformedNext = await provider.get('group:MN', 'chat');
  eq(malformedNext.context.limitSource, 'adapter-declaration');
  includes(noticeCodes(malformedNext), 'model_identity_unverified');
  includes(noticeCodes(malformedNext), 'capacity_reference_only');

  // 未检查过的“新模型”若有有效窗口：窗口本身是最后一次请求的适配器解析结果，可 effective。
  const newModel = await provider.get('group:NW', 'chat');
  eq(newModel.context.limitSource, 'effective');
  eq(newModel.context.limitTokens, 500000);
  eq(newModel.context.remainingTokens, 499000);
  eq(modelOf(newModel), { id: 'mystery', provider: 'acme', label: null });

  // 未知模型且无窗口：没有可声明容量 → null + unknown，不发明 1e6。
  const noLimit = await provider.get('group:NU', 'chat');
  eq(noLimit.context.limitTokens, null);
  eq(noLimit.context.limitSource, 'unknown');
  includes(noticeCodes(noLimit), 'capacity_unknown');
});

test('CTX-08 bridge config 仅作 provisional 显示标签，绝不被宣称为 selected/effective', async () => {
  const mkRpc = () => fakeRpc(() => projection({
    contextPressure: pressure({ projectedTokens: 100, contextWindow: 1000 }),
  }, 1));
  const known = makeProvider({
    maps: mapsFixture({ chat: { [K]: 'sess-cfg' } }), rpc: mkRpc(),
    config: configFixture(),
  });
  const body = await known.get(K, 'chat');
  eq(body.status, 'available');
  eq(modelOf(body), FLASH_MODEL);
  eq(body.context.limitTokens, 1000000);
  eq(body.context.limitSource, 'adapter-declaration', 'config fallback 不得被标 effective');
  eq(body.context.remainingTokens, null);
  eq(body.context.utilization, null);
  includes(noticeCodes(body), 'model_from_bridge_config');
  includes(noticeCodes(body), 'model_identity_unverified');
  includes(noticeCodes(body), 'capacity_reference_only');

  const unknown = makeProvider({
    maps: mapsFixture({ chat: { [K]: 'sess-cfg2' } }), rpc: mkRpc(),
    config: configFixture({ dsh: { provider: 'acme', model: 'mystery' } }),
  });
  const body2 = await unknown.get(K, 'chat');
  eq(modelOf(body2), { id: 'mystery', provider: 'acme', label: null });
  eq(body2.context.limitTokens, null);
  eq(body2.context.limitSource, 'unknown');
  includes(noticeCodes(body2), 'capacity_unknown');
});

test('CTX-09 只有窗口的 pending：limit 可 effective，但 remaining/utilization 必须 null', async () => {
  const rpc = fakeRpc(() => projection({
    modelSelection: { lastUsed: { ...FLASH }, next: { ...FLASH } },
    contextPressure: { contextWindow: 1000 },
  }, 5));
  const provider = makeProvider({ maps: mapsFixture({ chat: { [K]: 'sess-window-only' } }), rpc });
  const body = await provider.get(K, 'chat');
  eq(body.status, 'pending');
  eq(body.context.pending, true);
  eq(body.context.limitTokens, 1000);
  eq(body.context.limitSource, 'effective');
  eq(body.context.remainingTokens, null);
  eq(body.context.utilization, null);
  eq(body.context.estimated, false);
  includes(noticeCodes(body), 'no_provider_usage_yet');
});

test('CTX-10 not-created/map malformed/social disabled/recent-only/unknown key 与 scope 隔离', async () => {
  const rpc = fakeRpc((_m, args) => projection(valuesA({ contextPressure: pressure({ projectedTokens: args.sessionId === 'sess-intent' ? 222 : 111, contextWindow: 1000 }) }), 1));
  const maps = mapsFixture({
    chat: { [K]: 'sess-chat', 'group:BAD': 42, 'group:CHATONLY': 'sess-chat-only' },
    intent: { [K]: 'sess-intent' },
    social: null,
  });
  const provider = makeProvider({ maps, rpc, recentKeys: () => ['group:recent-only'] });

  const chat = await provider.get(K, 'chat');
  eq(chat.status, 'available');
  eq(chat.context.usedTokens, 111);
  const intent = await provider.get(K, 'intent');
  eq(intent.status, 'available');
  eq(intent.context.usedTokens, 222);
  eq(rpc.calls.map((c) => c.args.sessionId), ['sess-chat', 'sess-intent']);

  const social = await provider.get(K, 'social');
  eq(social.status, 'not-created');
  eq(social.model, { id: null, provider: null, label: null });
  eq(social.context, allNullContext());
  eq(social.compaction, { status: 'unknown', observedAt: null });
  eq(noticeCodes(social), ['kind_disabled']);

  const badMap = await provider.get('group:BAD', 'chat');
  eq(badMap.status, 'unknown');
  eq(badMap.context, allNullContext());
  includes(noticeCodes(badMap), 'map_malformed');

  const crossKind = await provider.get('group:CHATONLY', 'intent');
  eq(crossKind.status, 'not-created');
  eq(noticeCodes(crossKind), []);

  const recent = await provider.get('group:recent-only', 'chat');
  eq(recent.status, 'not-created');
  eq(rpc.calls.length, 2, 'recent-only 不得触发 RPC');

  eq(await provider.get('group:nowhere', 'chat'), null);
  ok(rpc.calls.length === 2, '未知 key 不得触发 RPC');
});

test('CTX-11 5s TTL：命中不外呼且显式 cached；过期才刷新；刷新不能绕过缓存', async () => {
  let t = 1700000000000;
  const rpc = fakeRpc(() => projection(valuesA(), 8));
  const provider = makeProvider({ maps: mapsFixture({ chat: { [K]: 'sess-ttl' } }), rpc, now: () => t });
  const first = await provider.get(K, 'chat');
  eq(first.context.source, 'dsh.contextPressure');
  eq(first.provenance, { asOfSeq: 8, fetchedAt: t, cached: false });
  eq(rpc.calls.length, 1);

  t += 4999;
  const cached = await provider.get(K, 'chat');
  eq(rpc.calls.length, 1, 'TTL 内命中不得再次 RPC');
  eq(cached.context.source, 'cache');
  eq(cached.context.usedTokens, 123456);
  eq(cached.provenance, { asOfSeq: 8, fetchedAt: t - 4999, cached: true });

  t += 2; // age=5001 > 5000
  const refreshed = await provider.get(K, 'chat');
  eq(rpc.calls.length, 2, 'TTL 过期必须刷新');
  eq(refreshed.context.source, 'dsh.contextPressure');
  eq(refreshed.provenance.fetchedAt, t);

  // 客户端高频刷新不能绕过 TTL。
  for (let i = 0; i < 5; i += 1) await provider.get(K, 'chat');
  eq(rpc.calls.length, 2);
  eq(provider.stats().cacheEntries, 1);
  eq(provider.stats().inflightFetches, 0);
});

test('CTX-12 刷新失败可服务 ≤30s 陈旧快照并显式标记；超过 30s 必须 unavailable', async () => {
  let t = 1700000000000;
  let n = 0;
  const rpc = fakeRpc(() => {
    n += 1;
    if (n === 1) return projection(valuesA(), 9);
    throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { code: 'ECONNREFUSED' });
  });
  const provider = makeProvider({ maps: mapsFixture({ chat: { [K]: 'sess-stale' } }), rpc, now: () => t });
  const fresh = await provider.get(K, 'chat');
  eq(fresh.provenance.fetchedAt, t);

  t += 6000;
  const stale = await provider.get(K, 'chat');
  eq(stale.status, 'available');
  eq(stale.context.source, 'cache');
  eq(stale.context.usedTokens, 123456);
  eq(stale.provenance, { asOfSeq: 9, fetchedAt: t - 6000, cached: true });
  includes(noticeCodes(stale), 'stale_observation');
  includes(noticeCodes(stale), 'dsh_unreachable');
  notIncludes(JSON.stringify(stale), 'ECONNREFUSED 127.0.0.1');

  t += 24001; // 距抓取已 30001ms > 30000ms
  const gone = await provider.get(K, 'chat');
  eq(gone.status, 'unavailable');
  eq(gone.context, allNullContext());
  includes(noticeCodes(gone), 'dsh_unreachable');
});

test('CTX-13 单飞：同 session 并发请求只发一次 projection，所有等待者拿到同一结果', async () => {
  const d = deferred();
  const rpc = fakeRpc(() => d.promise);
  const provider = makeProvider({ maps: mapsFixture({ chat: { [K]: 'sess-sf' } }), rpc });
  const a = provider.get(K, 'chat');
  const b = provider.get(K, 'chat');
  await sleep(0);
  eq(rpc.calls.length, 1, '并发必须合并为一次 RPC');
  eq(provider.stats().inflightFetches, 1);
  d.resolve(projection(valuesA(), 10));
  const [ra, rb] = await Promise.all([a, b]);
  eq(ra.context.usedTokens, 123456);
  eq(rb.context.usedTokens, 123456);
  eq(provider.stats().inflightFetches, 0);
  eq(provider.stats().inflightRpc, 0);
});

test('CTX-14 最多 4 个实际 RPC 并发；超时后槽位仍被未结算 RPC 占用，第 5/6 个立即 busy', async () => {
  const pending = [];
  const rpc = fakeRpc(() => {
    const d = deferred();
    pending.push(d);
    return d.promise;
  });
  const maps = mapsFixture({
    chat: Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => [`group:L${i}`, `sess-limit-${i}`])),
  });
  const provider = makeProvider({
    maps, rpc, limits: { projectionTimeoutMs: 60, maxInflightCalls: 4 },
  });
  const results = await Promise.all([1, 2, 3, 4, 5].map((i) => provider.get(`group:L${i}`, 'chat')));
  eq(rpc.calls.length, 4, '第 5 个不得产生实际 RPC');
  const busy = results.filter((b) => noticeCodes(b).includes('projection_busy'));
  eq(busy.length, 1);
  eq(busy[0].status, 'unavailable');
  eq(results.filter((b) => noticeCodes(b).includes('projection_timeout')).length, 4);
  // 4 个底层 RPC 仍未 settle：真实槽位必须继续被占用，stats 如实反映。
  eq(provider.stats().inflightRpc, 4);
  eq(provider.stats().inflightFetches, 4);

  // 第 6 个不同映射仍是 busy（不得因 response promise 提前返回而超出实际上限）。
  const sixth = await provider.get('group:L6', 'chat');
  eq(sixth.status, 'unavailable');
  includes(noticeCodes(sixth), 'projection_busy');
  eq(rpc.calls.length, 4);

  // 底层迟到 resolve：只释放真实槽位，不得把迟到数据写进缓存。
  for (const d of pending) {
    d.resolve(projection(valuesA({ contextPressure: pressure({ projectedTokens: 424242, contextWindow: 1000 }) }), 12));
  }
  await sleep(20);
  eq(provider.stats().inflightRpc, 0);
  eq(provider.stats().inflightFetches, 0);
  const l1again = await provider.get('group:L1', 'chat');
  eq(l1again.status, 'unavailable', '迟到结果不得污染已缓存超时');
  notIncludes(JSON.stringify(l1again), '424242');

  // 槽位释放后新会话可正常查询。
  rpc.setHandler(() => projection(valuesA(), 13));
  maps.chat.set('group:RECOVER', 'sess-recovered');
  const recovered = await provider.get('group:RECOVER', 'chat');
  eq(recovered.status, 'available');
  eq(rpc.calls.length, 5);
});

test('CTX-15 默认超时 1.5s 真正生效；超时仅结束等待，底层未结算前真实槽位仍占用', async () => {
  const d = deferred();
  const rpc = fakeRpc(() => d.promise);
  const provider = makeProvider({ maps: mapsFixture({ chat: { [K]: 'sess-timeout' } }), rpc });
  const started = Date.now();
  const body = await provider.get(K, 'chat');
  const elapsed = Date.now() - started;
  ok(elapsed >= 1350, `超时不得早于 1.5s（实际 ${elapsed}ms）`);
  ok(elapsed <= 3500, `超时不得无界（实际 ${elapsed}ms）`);
  eq(body.status, 'unavailable');
  eq(body.context, allNullContext());
  includes(noticeCodes(body), 'projection_timeout');
  // 假 RPC 忽略 abort：真实槽位必须计费到底层 settle，而不是 response promise 结束。
  eq(provider.stats().inflightRpc, 1);
  eq(provider.stats().inflightFetches, 1);
  d.resolve(projection(valuesA(), 99));
  await sleep(20);
  eq(provider.stats().inflightRpc, 0);
  eq(provider.stats().inflightFetches, 0);
});

test('CTX-16 LRU 有界（512 默认）：淘汰真实条目（含错误条目），不是只淘汰成功条目', async () => {
  eq(CONTEXT_LIMITS.cacheMaxEntries, 512);
  const run = async (mode) => {
    const rpc = fakeRpc(() => {
      if (mode === 'error') throw new Error('down');
      return projection(valuesA(), 1);
    });
    const maps = mapsFixture({
      chat: Object.fromEntries([1, 2, 3, 4].map((i) => [`group:E${i}`, `sess-e${i}`])),
    });
    const provider = makeProvider({ maps, rpc, limits: { cacheMaxEntries: 2 } });
    for (let i = 1; i <= 3; i += 1) await provider.get(`group:E${i}`, 'chat');
    const stats = provider.stats();
    eq(stats.cacheEntries, 2);
    eq(stats.cacheEvictions, 1);
    return { provider, rpc, stats };
  };
  const success = await run('success');
  eq(success.rpc.calls.length, 3);
  // 被淘汰的 E1 再访问必须重新 RPC。
  await success.provider.get('group:E1', 'chat');
  eq(success.rpc.calls.length, 4);

  const failed = await run('error');
  eq(failed.stats.cacheEntries, 2, '错误条目也必须占用并受容量约束');
  eq(failed.stats.cacheEvictions, 1);
});

test('CTX-17 缓存绑定 kind+key+sessionId：跨 kind 不串数据；映射变化后不得服务旧缓存', async () => {
  let n = 0;
  const rpc = fakeRpc(() => {
    n += 1;
    return projection(valuesA({
      contextPressure: pressure({ projectedTokens: n * 111, contextWindow: 1000 }),
    }), n);
  });
  const maps = mapsFixture({
    chat: { [K]: 'sess-shared' },
    intent: { [K]: 'sess-shared' },
  });
  const provider = makeProvider({ maps, rpc });
  const chat = await provider.get(K, 'chat');
  eq(chat.context.usedTokens, 111);
  const intent = await provider.get(K, 'intent');
  eq(intent.context.usedTokens, 222, '同 session 不同 kind 不得复用缓存');
  const chatCached = await provider.get(K, 'chat');
  eq(chatCached.context.usedTokens, 111);
  eq(chatCached.context.source, 'cache');
  eq(rpc.calls.length, 2);

  // remap：同一 key 换 sessionId 后，旧缓存绑定失效，必须查询新 session。
  maps.chat.set(K, 'sess-replaced');
  const replaced = await provider.get(K, 'chat');
  eq(replaced.context.usedTokens, 333);
  eq(rpc.calls.length, 3);
  eq(rpc.calls[2].args.sessionId, 'sess-replaced');
});

test('CTX-18 RPC 在途期间 remap/delete：丢弃旧 session 数据，绝不返回给替换后的会话', async () => {
  const maps = mapsFixture({ chat: { [K]: 'sess-old' } });
  const d = deferred();
  const rpc = fakeRpc(() => d.promise);
  const provider = makeProvider({ maps, rpc });
  const pending = provider.get(K, 'chat');
  maps.chat.set(K, 'sess-new');
  d.resolve(projection(valuesA({ contextPressure: pressure({ projectedTokens: 444444, contextWindow: 1000 }) }), 13));
  const body = await pending;
  eq(body.status, 'unknown');
  eq(body.context, allNullContext());
  includes(noticeCodes(body), 'session_mapping_changed');
  notIncludes(JSON.stringify(body), '444444');

  // 在途删除 → not-created，旧数字同样不得出现。
  const maps2 = mapsFixture({ chat: { [K2]: 'sess-deleted' } });
  const d2 = deferred();
  const rpc2 = fakeRpc(() => d2.promise);
  const provider2 = makeProvider({ maps: maps2, rpc: rpc2 });
  const pending2 = provider2.get(K2, 'chat');
  maps2.chat.remove(K2);
  d2.resolve(projection(valuesA({ contextPressure: pressure({ projectedTokens: 555555, contextWindow: 1000 }) }), 14));
  const body2 = await pending2;
  eq(body2.status, 'not-created');
  notIncludes(JSON.stringify(body2), '555555');
});

test('CTX-19 超时后底层迟到完成/迟到拒绝：槽位按真实结算释放，缓存不污染，无未处理拒绝', async () => {
  const d = deferred();
  const rpc = fakeRpc(() => d.promise);
  const provider = makeProvider({
    maps: mapsFixture({ chat: { [K]: 'sess-late' } }), rpc,
    limits: { projectionTimeoutMs: 25, cacheTtlMs: 5 },
  });
  const body = await provider.get(K, 'chat');
  eq(body.status, 'unavailable');
  includes(noticeCodes(body), 'projection_timeout');
  eq(provider.stats().inflightRpc, 1, '底层未结算前必须如实显示 1');

  // 迟到成功：只释放真实槽位，不得写入缓存。
  d.resolve(projection(valuesA({ contextPressure: pressure({ projectedTokens: 666666, contextWindow: 1000 }) }), 15));
  await sleep(20);
  eq(provider.stats().inflightRpc, 0);
  eq(provider.stats().inflightFetches, 0);

  // 迟到拒绝路径也不能炸进程（负缓存已过期，因此会真正发出第二次 RPC）。
  const d2 = deferred();
  rpc.setHandler(() => d2.promise);
  const timedOut = await provider.get(K, 'chat');
  eq(timedOut.status, 'unavailable');
  eq(provider.stats().inflightRpc, 1);
  d2.reject(new Error('late transport failure'));
  await sleep(20);
  eq(provider.stats().inflightRpc, 0);

  // 下一次正常 RPC 必须拿到新鲜值，而不是迟到值 666666。
  rpc.setHandler(() => projection(valuesA({ contextPressure: pressure({ projectedTokens: 777777, contextWindow: 1000 }) }), 16));
  const fresh = await provider.get(K, 'chat');
  eq(fresh.status, 'available');
  eq(fresh.context.usedTokens, 777777);
  notIncludes(JSON.stringify(fresh), '666666');
});

test('CTX-20 通知目录：封闭 code/severity、warn 优先、去重、≤12、无自由文本', async () => {
  const rpc = fakeRpc(() => projection(valuesA(), 1));
  const provider = makeProvider({ maps: mapsFixture({ chat: { [K]: 'sess-notices' } }), rpc });
  const body = await provider.get(K, 'chat');
  ok(body.notices.length <= 12);
  const codes = noticeCodes(body);
  eq(new Set(codes).size, codes.length, '通知必须去重');
  for (const notice of body.notices) {
    eq(Object.keys(notice).sort(), ['code', 'severity']);
    ok(['info', 'warn'].includes(notice.severity));
    ok(NOTICE_CATALOG[notice.code] === notice.severity, `未知/错级通知码 ${notice.code}`);
    ok(/^[a-z][a-z0-9_]*$/.test(notice.code));
  }
  const severities = body.notices.map((n) => n.severity);
  const firstInfo = severities.indexOf('info');
  ok(firstInfo === -1 || severities.slice(firstInfo).every((s) => s === 'info'), 'warn 必须在 info 之前');
  for (const group of ['warn', 'info']) {
    const inGroup = body.notices.filter((n) => n.severity === group).map((n) => n.code);
    eq(inGroup, [...inGroup].sort(), `${group} 组内必须按 code 升序`);
  }
});

test('CTX-21 内部异常/业务错误被消毒为有界 unavailable，不回显内部消息或会话 ID', async () => {
  const raw = 'secret raw session-abc /root/state internal';
  const throwing = makeProvider({
    maps: mapsFixture({ chat: { [K]: 'sess-throw' } }),
    rpc: fakeRpc(() => { throw new Error(raw); }),
  });
  const body = await throwing.get(K, 'chat');
  eq(body.status, 'unavailable');
  eq(body.context, allNullContext());
  includes(noticeCodes(body), 'dsh_unreachable');
  notIncludes(JSON.stringify(body), 'secret');
  notIncludes(JSON.stringify(body), 'session-abc');
  eq(body.error, undefined);

  const business = makeProvider({
    maps: mapsFixture({ chat: { [K2]: 'sess-biz' } }),
    rpc: fakeRpc(() => businessError('session/not-found')),
  });
  const body2 = await business.get(K2, 'chat');
  eq(body2.status, 'unavailable');
  notIncludes(JSON.stringify(body2), 'raw internal message');
  notIncludes(JSON.stringify(body2), 'session-secret-id');
});

test('CTX-22 asOfSeq 只透传安全整数；非法/缺失为 null；observedAt 永远 null（不伪造采样时间）', async () => {
  const rpc = fakeRpc((_m, args) => {
    if (args.sessionId === 'sess-seq-neg') return projection(valuesA(), -1);
    if (args.sessionId === 'sess-seq-bad') return { ok: true, value: { kind: 'sequenced', asOfSeq: '9', values: valuesA() } };
    return { ok: true, value: { kind: 'sequenced', asOfSeq: 3.5, values: valuesA() } };
  });
  const provider = makeProvider({
    maps: mapsFixture({
      chat: {
        'group:SQ1': 'sess-seq-neg', 'group:SQ2': 'sess-seq-bad', 'group:SQ3': 'sess-seq-float',
      },
    }),
    rpc,
  });
  const neg = await provider.get('group:SQ1', 'chat');
  eq(neg.provenance.asOfSeq, -1, '空日志的 asOfSeq=-1 是合法值');
  eq(neg.context.observedAt, null);
  const bad = await provider.get('group:SQ2', 'chat');
  eq(bad.provenance.asOfSeq, null);
  eq(bad.context.observedAt, null);
  const float = await provider.get('group:SQ3', 'chat');
  eq(float.provenance.asOfSeq, null);
  eq(float.context.observedAt, null);
  eq(float.compaction, { status: 'unknown', observedAt: null });
});

test('CTX-23 单 provider limit1：超时后真实槽位占用到底层结算；≥3 个超时周期实际峰值≤1，resolve/reject 后恢复', async () => {
  const pending = [];
  const rpc = fakeRpc(() => {
    const d = deferred();
    pending.push(d);
    return d.promise;
  });
  const chat = {};
  for (let i = 1; i <= 7; i += 1) chat[`group:P${i}`] = `sess-p${i}`;
  const maps = mapsFixture({ chat });
  const provider = makeProvider({
    maps, rpc, limits: { projectionTimeoutMs: 20, maxInflightCalls: 1 },
  });
  const peaks = [];

  // 周期 1：超时后底层未结算，真实槽位仍为 1；不同映射必须 busy（不得超限）。
  const a = await provider.get('group:P1', 'chat');
  eq(a.status, 'unavailable');
  includes(noticeCodes(a), 'projection_timeout');
  eq(provider.stats().inflightRpc, 1);
  peaks.push(provider.stats().inflightRpc);
  const b = await provider.get('group:P2', 'chat');
  eq(b.status, 'unavailable');
  includes(noticeCodes(b), 'projection_busy');
  eq(rpc.calls.length, 1, '槽位被真实占用时不得发出第 2 个 RPC');
  peaks.push(provider.stats().inflightRpc);

  // resolve → 槽位释放；迟到成功不得改变已缓存的超时状态。
  pending[0].resolve(projection(valuesA({ contextPressure: pressure({ projectedTokens: 818181, contextWindow: 1000 }) }), 20));
  await sleep(0);
  eq(provider.stats().inflightRpc, 0);
  peaks.push(provider.stats().inflightRpc);
  const aCached = await provider.get('group:P1', 'chat');
  eq(aCached.status, 'unavailable');
  notIncludes(JSON.stringify(aCached), '818181');
  eq(rpc.calls.length, 1);

  // 周期 2：超时后 reject 释放。
  const c = await provider.get('group:P3', 'chat');
  eq(c.status, 'unavailable');
  includes(noticeCodes(c), 'projection_timeout');
  eq(provider.stats().inflightRpc, 1);
  peaks.push(provider.stats().inflightRpc);
  const d4 = await provider.get('group:P4', 'chat');
  includes(noticeCodes(d4), 'projection_busy');
  eq(rpc.calls.length, 2);
  pending[1].reject(new Error('late transport failure'));
  await sleep(0);
  eq(provider.stats().inflightRpc, 0);
  peaks.push(provider.stats().inflightRpc);

  // 周期 3：超时后再次 busy，随后 resolve；最终恢复成功。
  const e = await provider.get('group:P5', 'chat');
  eq(e.status, 'unavailable');
  includes(noticeCodes(e), 'projection_timeout');
  eq(provider.stats().inflightRpc, 1);
  peaks.push(provider.stats().inflightRpc);
  const f = await provider.get('group:P6', 'chat');
  includes(noticeCodes(f), 'projection_busy');
  eq(rpc.calls.length, 3);
  pending[2].resolve(projection(valuesA(), 21));
  await sleep(0);
  eq(provider.stats().inflightRpc, 0);
  peaks.push(provider.stats().inflightRpc);

  rpc.setHandler(() => projection(valuesA({ contextPressure: pressure({ projectedTokens: 1234, contextWindow: 1000 }) }), 22));
  const recovered = await provider.get('group:P7', 'chat');
  eq(recovered.status, 'available');
  eq(recovered.context.usedTokens, 1234);
  eq(rpc.calls.length, 4);
  ok(Math.max(...peaks) <= 1, '单 provider limit1 的实际并发峰值必须 ≤1');
});

test('CTX-24 只缓存最小相关字段快照：大无关投影被丢弃、缓存独立于原始嵌套对象、无内容泄漏', async () => {
  const BIG = 'X'.repeat(120000);
  const SECRET = 'secret-inbox-' + BIG.slice(0, 40);
  const rawValues = {
    title: '巨大标题' + BIG,
    inbox: [{ id: SECRET, text: BIG }],
    userQuestions: [{ q: BIG }],
    permissions: { allow: BIG },
    sessionStats: { turns: 999, steps: BIG },
    plan: { text: BIG },
    tokenUsage: { uncachedInputTokens: 4_000_000, outputTokens: 3_000_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 1_000_000 },
    contextPressure: {
      projectedTokens: 1234,
      pressureTokens: 1200,
      contextWindow: 1000000,
      breakdown: { systemTokens: BIG },
      extra: { nested: BIG },
    },
    modelSelection: {
      lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash', extra: { nested: BIG } },
      next: { provider: 'deepseek-official', model: 'deepseek-flash' },
      extra: { nested: BIG },
    },
  };
  const rpc = fakeRpc(() => projection(rawValues, 5));
  const logs = [];
  const log = {
    info: (...args) => logs.push(args), warn: (...args) => logs.push(args),
    debug: (...args) => logs.push(args), error: (...args) => logs.push(args),
  };
  const provider = makeProvider({ maps: mapsFixture({ chat: { [K]: 'sess-sanitize' } }), rpc, log });

  const first = await provider.get(K, 'chat');
  eq(first.status, 'available');
  eq(first.context.usedTokens, 1234);
  eq(first.context.limitTokens, 1000000);
  eq(first.context.limitSource, 'effective');
  eq(modelOf(first), FLASH_MODEL);
  notIncludes(JSON.stringify(first), SECRET);
  notIncludes(JSON.stringify(first), BIG.slice(0, 100));
  notIncludes(JSON.stringify(logs), BIG.slice(0, 100));

  // 响应返回后改坏原始嵌套对象：缓存必须独立（保存的是最小数值/路由快照）。
  rawValues.contextPressure.projectedTokens = 9999;
  rawValues.contextPressure.contextWindow = 42;
  rawValues.modelSelection.lastUsed.provider = 'evil-provider';
  rawValues.modelSelection.lastUsed.model = 'evil-model';
  rawValues.inbox[0].id = 'mutated';
  const second = await provider.get(K, 'chat');
  eq(second.context.source, 'cache');
  eq(second.context.usedTokens, 1234, '缓存不得被原始对象事后续修改污染');
  eq(second.context.limitTokens, 1000000);
  eq(second.context.limitSource, 'effective');
  eq(modelOf(second), FLASH_MODEL);
  notIncludes(JSON.stringify(second), 'evil');

  // 非普通对象/带原型的容器：不得遍历/保留嵌套内容，按畸形投影诚实降级。
  class WeirdPressure {
    constructor() {
      this.projectedTokens = 77;
      this.pressureTokens = 66;
      this.contextWindow = 1000;
      this.payload = BIG;
    }
  }
  const hostileValues = {
    contextPressure: new WeirdPressure(),
    modelSelection: Object.create({ provider: 'deepseek-official', model: 'deepseek-flash' }),
    inbox: [{ text: BIG }],
  };
  const hostileRpc = fakeRpc(() => projection(hostileValues, 6));
  const hostile = makeProvider({ maps: mapsFixture({ chat: { [K2]: 'sess-hostile' } }), rpc: hostileRpc, log });
  const hostileBody = await hostile.get(K2, 'chat');
  eq(hostileBody.status, 'unknown');
  eq(hostileBody.context, allNullContext());
  includes(noticeCodes(hostileBody), 'projection_malformed');
  notIncludes(JSON.stringify(hostileBody), BIG.slice(0, 100));
  notIncludes(JSON.stringify(logs), BIG.slice(0, 100));
});

await runAll();
