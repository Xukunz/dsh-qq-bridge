// CONSOLE32：只读上下文额度查看器 provider（有界、无副作用、纯观察）。
//
// 数据来源只有一个既有 RPC：`session/projections`（rpc.call 会自动包 {request:…}）。
// 只用投影里的 `contextPressure`（projectedTokens / pressureTokens / contextWindow）与
// `modelSelection`；`tokenUsage` 是累计计费，**绝不**作为上下文占用。投影没有采样时间，
// 也没有 compaction 投影，因此本实现恒返回 observedAt=null、compaction=unknown，并用固定
// notice code 明确说明“时间/压缩未知”，不用抓取时刻冒充采样时刻。
//
// 并发/内存边界（不可由客户端刷新绕过）：
//   · 单次 projection RPC 1.5s 超时（同时传 timeout 与 AbortSignal）；
//   · 全局最多 4 个实际 RPC 在途，超限立即降级（有界等待，无队列增长）；
//   · 单 session 单飞；5s TTL；≤30s 陈旧快照显式标记；512 条目 LRU（错误条目同样占容量）；
//   · 每次返回前重新校验 key→sessionId 映射，reset/remap 在途结果一律丢弃。
/** 有界服务常量。测试与评审可导入核对；产品行为不得依赖调用方覆盖。 */
export const CONTEXT_LIMITS = Object.freeze({
  projectionTimeoutMs: 1500,
  maxInflightCalls: 4,
  cacheTtlMs: 5000,
  maxStaleMs: 30000,
  cacheMaxEntries: 512,
  maxNotices: 12,
});

const MAX_ROUTE_PART_LENGTH = 128;
const MAX_SESSION_ID_LENGTH = 256;
const VALID_KINDS = new Set(['chat', 'intent', 'social']);

/**
 * 仅限本审计已经检查过的适配器声明：deepseek-official 的 deepseek-flash / deepseek-v4-pro
 * （后者窗口 1e6）。它们是“参考容量”，永不冒充生产 effective，也永不用于剩余额度计算。
 */
export const ADAPTER_DECLARATIONS = Object.freeze({
  'deepseek-official': Object.freeze({
    'deepseek-flash': Object.freeze({ contextWindow: 1000000, label: 'DeepSeek-V4.1-Flash' }),
    'deepseek-v4-pro': Object.freeze({ contextWindow: 1000000, label: 'DeepSeek-V4-Pro' }),
  }),
});

/** 通知目录（封闭机器码 → severity）；前端负责中文文案，API 不回传自由文本。 */
export const NOTICE_CATALOG = Object.freeze({
  capability_context_projection_missing: 'warn',
  projection_migration_required: 'warn',
  projection_malformed: 'warn',
  session_absent: 'warn',
  dsh_unreachable: 'warn',
  projection_timeout: 'warn',
  stale_observation: 'warn',
  capacity_unknown: 'warn',
  capacity_reference_only: 'info',
  model_changed_capacity_unverified: 'warn',
  model_identity_unverified: 'warn',
  model_from_bridge_config: 'info',
  no_provider_usage_yet: 'info',
  observation_time_unknown: 'warn',
  over_capacity: 'warn',
  last_turn_failed: 'warn',
  session_reset: 'info',
  kind_disabled: 'info',
  map_malformed: 'warn',
  compaction_may_be_stale: 'warn',
  // CONSOLE32 新增：Main freeze 要求“即使容量 effective 也必须有稳定通知”，并要求明确告知
  // 采样时间未知 / compaction 未知 / 本实现只做最后一次请求的估计。
  projection_busy: 'warn',
  session_mapping_changed: 'warn',
  compaction_status_unknown: 'info',
  usage_estimate: 'info',
  context_snapshot_non_atomic: 'info',
  context_capacity_combined_window: 'info',
});

const SEVERITY_RANK = Object.freeze({ warn: 0, info: 1 });

const NULL_MODEL = Object.freeze({ id: null, provider: null, label: null });

function nullContext() {
  return {
    usedTokens: null,
    limitTokens: null,
    remainingTokens: null,
    utilization: null,
    metric: 'unknown',
    estimated: false,
    source: 'none',
    observedAt: null,
    limitSource: 'unknown',
    pending: false,
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validNonNegativeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validPositiveInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function presentButInvalid(value, predicate) {
  return value !== undefined && value !== null && !predicate(value);
}

function roundRatio(value) {
  return Math.round(value * 1e6) / 1e6;
}

function normalizeNotices(codes, limit = CONTEXT_LIMITS.maxNotices) {
  const seen = new Set();
  const out = [];
  for (const code of codes) {
    if (typeof code !== 'string' || seen.has(code)) continue;
    const severity = NOTICE_CATALOG[code];
    if (!severity) continue; // 只允许封闭目录里的机器码，杜绝自由文本
    seen.add(code);
    out.push({ code, severity });
  }
  out.sort((a, b) => (SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
    || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  return out.slice(0, limit);
}

/**
 * 纯函数：从 contextPressure 选择上下文占用。
 * projectedTokens 优先（metric=current，估算）；缺失时回退 pressureTokens（latest-input）；
 * 其余（含 null/缺失/非法）一律 null + unknown，绝不把 tokenUsage 当上下文。
 */
export function selectContextUsage(contextPressure) {
  if (!isPlainObject(contextPressure)) {
    return { usedTokens: null, metric: 'unknown', malformed: contextPressure !== undefined && contextPressure !== null };
  }
  const malformed = presentButInvalid(contextPressure.projectedTokens, validNonNegativeInt)
    || presentButInvalid(contextPressure.pressureTokens, validNonNegativeInt)
    || presentButInvalid(contextPressure.contextWindow, validPositiveInt);
  if (validNonNegativeInt(contextPressure.projectedTokens)) {
    return { usedTokens: contextPressure.projectedTokens, metric: 'current', malformed };
  }
  if (validNonNegativeInt(contextPressure.pressureTokens)) {
    return { usedTokens: contextPressure.pressureTokens, metric: 'latest-input', malformed };
  }
  return { usedTokens: null, metric: 'unknown', malformed };
}

function parseRoute(value) {
  if (!isPlainObject(value)) return null;
  const provider = value.provider;
  const model = value.model;
  if (typeof provider !== 'string' || provider.length === 0 || provider.length > MAX_ROUTE_PART_LENGTH) return null;
  if (typeof model !== 'string' || model.length === 0 || model.length > MAX_ROUTE_PART_LENGTH) return null;
  return { provider, model };
}

/**
 * 纯函数：解析 modelSelection，得到展示模型与容量配对所需的身份信息。
 * displayed = next ?? lastUsed（与审计一致）；next 与 lastUsed 的 provider+model 不同才算路由变更。
 */
export function resolveModelInfo(rawSelection, configRoute = null) {
  const notices = [];
  let malformed = false;
  let last = null;
  let next = null;
  const present = rawSelection !== undefined && rawSelection !== null;
  if (present) {
    if (!isPlainObject(rawSelection)) {
      malformed = true;
    } else {
      if (rawSelection.lastUsed !== undefined && rawSelection.lastUsed !== null) {
        last = parseRoute(rawSelection.lastUsed);
        if (!last) malformed = true;
      }
      if (rawSelection.next !== undefined && rawSelection.next !== null) {
        next = parseRoute(rawSelection.next);
        if (!next) malformed = true;
      }
    }
  }
  if (malformed) notices.push('model_identity_unverified');
  const pendingChange = Boolean(last && next
    && (last.provider !== next.provider || last.model !== next.model));
  let route = next ?? last;
  let provisional = false;
  if (!route && configRoute) {
    route = configRoute;
    provisional = true;
    notices.push('model_from_bridge_config');
  }
  if (!route || provisional) notices.push('model_identity_unverified');
  if (pendingChange) notices.push('model_changed_capacity_unverified');
  const declared = route ? (ADAPTER_DECLARATIONS[route.provider]?.[route.model] ?? null) : null;
  const model = route
    ? { id: route.model, provider: route.provider, label: declared ? declared.label : null }
    : { ...NULL_MODEL };
  // Main R1: capacity can only pair to an identifiable PRIOR request route (lastUsed).
  // next-only is display identity, not proof that the recorded window belongs to that route;
  // when next is absent, lastUsed itself is the SDK fallback pairing and remains eligible.
  const identityVerified = !malformed && last !== null && route !== null && !provisional;
  return { model, route, last, next, pendingChange, provisional, identityVerified, declared, notices };
}

/**
 * 纯函数：容量选择。
 * effective 仅当 sequenced 投影里窗口有效、模型身份可识别且无已知路由变更；窗口是“最后一次
 * durable 请求时适配器解析的合并输入+输出容量”，不是实时配置，也不扣 reserved output。
 * 否则只允许审计过的适配器声明作为参考容量（remaining/utilization 必为 null）。
 */
export function resolveContextCapacity(modelInfo, contextPressure) {
  const windowValid = validPositiveInt(contextPressure?.contextWindow);
  if (windowValid && modelInfo.identityVerified && !modelInfo.pendingChange && modelInfo.route) {
    return { limitTokens: contextPressure.contextWindow, limitSource: 'effective', notices: [] };
  }
  if (modelInfo.declared) {
    return { limitTokens: modelInfo.declared.contextWindow, limitSource: 'adapter-declaration', notices: ['capacity_reference_only'] };
  }
  return { limitTokens: null, limitSource: 'unknown', notices: ['capacity_unknown'] };
}

function configRouteOf(config) {
  const dsh = config?.dsh;
  if (!isPlainObject(dsh)) return null;
  if (typeof dsh.provider !== 'string' || dsh.provider.length === 0 || dsh.provider.length > MAX_ROUTE_PART_LENGTH) return null;
  if (typeof dsh.model !== 'string' || dsh.model.length === 0 || dsh.model.length > MAX_ROUTE_PART_LENGTH) return null;
  return { provider: dsh.provider, model: dsh.model };
}

/** 终态（not-created/unknown/unavailable）响应：所有上下文数值必须 null，unknown 不是 0。 */
export function terminalContextBody({ key, kind, status, notices = [], model = null }) {
  return {
    ok: true,
    key,
    kind,
    status,
    model: model ? { id: model.id, provider: model.provider, label: model.label } : { ...NULL_MODEL },
    context: nullContext(),
    compaction: { status: 'unknown', observedAt: null },
    notices: normalizeNotices(notices),
  };
}

const OBSERVATION_NOTICES = Object.freeze(['observation_time_unknown', 'compaction_status_unknown']);

/**
 * 纯函数：由 sequenced projection values 派生 available/pending 归一化响应。
 * 若 contextPressure 不可用则返回 unknown 终态（model 仍可来自持久 modelSelection）。
 * source 由调用方声明（实时 dsh.contextPressure / cache），observedAt 恒 null（投影无时间）。
 */
export function deriveContextBody({
  key, kind, values, asOfSeq = null, source = 'dsh.contextPressure',
  cached = false, fetchedAt = null, configRoute = null, extraNotices = [],
}) {
  if (!isPlainObject(values)) {
    return terminalContextBody({
      key, kind, status: 'unknown',
      notices: ['projection_malformed', ...OBSERVATION_NOTICES, ...extraNotices],
    });
  }
  const modelInfo = resolveModelInfo(values.modelSelection, configRoute);
  const contextPressure = values.contextPressure;
  if (contextPressure === undefined) {
    return terminalContextBody({
      key, kind, status: 'unknown', model: modelInfo.model,
      notices: ['capability_context_projection_missing', ...modelInfo.notices, ...OBSERVATION_NOTICES, ...extraNotices],
    });
  }
  if (!isPlainObject(contextPressure)) {
    return terminalContextBody({
      key, kind, status: 'unknown', model: modelInfo.model,
      notices: ['projection_malformed', ...modelInfo.notices, ...OBSERVATION_NOTICES, ...extraNotices],
    });
  }
  const usage = selectContextUsage(contextPressure);
  if (usage.usedTokens === null && usage.malformed) {
    return terminalContextBody({
      key, kind, status: 'unknown', model: modelInfo.model,
      notices: ['projection_malformed', ...modelInfo.notices, ...OBSERVATION_NOTICES, ...extraNotices],
    });
  }

  const status = usage.usedTokens === null ? 'pending' : 'available';
  const capacity = resolveContextCapacity(modelInfo, contextPressure);
  const notices = [
    'usage_estimate',
    'context_snapshot_non_atomic',
    'context_capacity_combined_window',
    ...modelInfo.notices,
    ...capacity.notices,
    ...extraNotices,
    ...OBSERVATION_NOTICES,
  ];
  if (usage.malformed) notices.push('projection_malformed');
  if (status === 'pending') notices.push('no_provider_usage_yet');

  let remainingTokens = null;
  let utilization = null;
  if (capacity.limitSource === 'effective' && usage.usedTokens !== null) {
    remainingTokens = Math.max(0, capacity.limitTokens - usage.usedTokens);
    utilization = roundRatio(usage.usedTokens / capacity.limitTokens);
    if (usage.usedTokens > capacity.limitTokens) notices.push('over_capacity');
  }
  const estimated = usage.usedTokens !== null || capacity.limitSource === 'adapter-declaration';
  return {
    ok: true,
    key,
    kind,
    status,
    model: modelInfo.model,
    context: {
      usedTokens: usage.usedTokens,
      limitTokens: capacity.limitTokens,
      remainingTokens,
      utilization,
      metric: usage.metric,
      estimated,
      source: usage.usedTokens !== null ? source : 'none',
      observedAt: null,
      limitSource: capacity.limitSource,
      pending: status === 'pending',
    },
    compaction: { status: 'unknown', observedAt: null },
    notices: normalizeNotices(notices),
    provenance: { asOfSeq, fetchedAt, cached },
  };
}

function transportNotice(code) {
  if (code === 'timeout') return 'projection_timeout';
  if (code === 'busy') return 'projection_busy';
  return 'dsh_unreachable';
}

function classifyRpcError(error) {
  if (error?.name === 'AbortError') return 'timeout';
  const message = String(error?.message ?? '');
  if (/timeout|timed out|aborted/i.test(message)) return 'timeout';
  return 'transport';
}

// Projection values can carry large unrelated content (inbox/questions/permissions/title/…).
// CONSOLE32 only needs contextPressure's three numeric fields and modelSelection's route identity.
// Immediately copy those bounded primitives into a fresh minimal snapshot; never cache the raw
// projection object, arbitrary nesting or custom prototypes. Unknown/invalid present fields map to
// content-free sentinels so the existing malformed-projection notices are preserved without
// retaining user/model content in memory or logs.
const INVALID_FIELD = Symbol('CONSOLE32_INVALID_FIELD');
const MALFORMED_CONTAINER = Object.freeze([]);
const INVALID_ROUTE = Object.freeze({});

function isStrictPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeNumericField(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'number') return value;
  return INVALID_FIELD;
}

function sanitizeRouteValue(value) {
  if (!isStrictPlainObject(value)) return INVALID_ROUTE;
  const provider = value.provider;
  const model = value.model;
  if (typeof provider !== 'string' || provider.length === 0 || provider.length > MAX_ROUTE_PART_LENGTH) return INVALID_ROUTE;
  if (typeof model !== 'string' || model.length === 0 || model.length > MAX_ROUTE_PART_LENGTH) return INVALID_ROUTE;
  return { provider, model };
}

function sanitizeContextPressureValue(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isStrictPlainObject(value)) return MALFORMED_CONTAINER;
  const out = {};
  const projectedTokens = sanitizeNumericField(value.projectedTokens);
  if (projectedTokens !== undefined) out.projectedTokens = projectedTokens;
  const pressureTokens = sanitizeNumericField(value.pressureTokens);
  if (pressureTokens !== undefined) out.pressureTokens = pressureTokens;
  const contextWindow = sanitizeNumericField(value.contextWindow);
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  return out;
}

function sanitizeModelSelectionValue(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isStrictPlainObject(value)) return MALFORMED_CONTAINER;
  const out = {};
  if (value.lastUsed !== undefined) {
    out.lastUsed = value.lastUsed === null ? null : sanitizeRouteValue(value.lastUsed);
  }
  if (value.next !== undefined) {
    out.next = value.next === null ? null : sanitizeRouteValue(value.next);
  }
  return out;
}

function sanitizeProjectionValues(raw) {
  if (!isStrictPlainObject(raw)) return null;
  const out = {};
  const contextPressure = sanitizeContextPressureValue(raw.contextPressure);
  if (contextPressure !== undefined) out.contextPressure = contextPressure;
  const modelSelection = sanitizeModelSelectionValue(raw.modelSelection);
  if (modelSelection !== undefined) out.modelSelection = modelSelection;
  return out;
}

function normalizeRpcOutcome(result) {
  if (!result || result.ok !== true) return { kind: 'error', code: 'transport' };
  const value = result.value;
  if (value === null) return { kind: 'absent' };
  if (!isStrictPlainObject(value)) return { kind: 'malformed' };
  if (value.kind === 'migration-required') return { kind: 'migration' };
  if (value.kind === 'sequenced') {
    const values = sanitizeProjectionValues(value.values);
    if (values === null) return { kind: 'malformed' };
    return {
      kind: 'ok',
      values,
      // Installed semantics: watermark of the block; -1 is a valid empty-log cursor.
      asOfSeq: Number.isSafeInteger(value.asOfSeq) ? value.asOfSeq : null,
    };
  }
  return { kind: 'malformed' };
}

/**
 * 创建只读上下文 provider。
 *
 * @param {{
 *   maps: {chat?:{snapshot:Function}, intent?:{snapshot:Function}, social?:{snapshot:Function}|null},
 *   rpc: {call:Function}, config?:object, log?:object, now?:Function,
 *   recentKeys?:Function, limits?:object,
 * }} opts
 */
export function createContextProvider(opts = {}) {
  const maps = isPlainObject(opts.maps) ? opts.maps : {};
  const rpc = opts.rpc;
  const configRoute = configRouteOf(opts.config);
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const recentKeys = typeof opts.recentKeys === 'function' ? opts.recentKeys : () => [];
  const log = opts.log;
  const limits = Object.freeze({ ...CONTEXT_LIMITS, ...(isPlainObject(opts.limits) ? opts.limits : {}) });

  let activeRpcCalls = 0;
  let rpcCalls = 0;
  let cacheEvictions = 0;
  const cache = new Map(); // `${kind}\0${key}\0${sessionId}` -> {kind,key,sessionId,outcome,fetchedAt}
  const inflight = new Map(); // sessionId -> Promise<outcome>

  function readSessions(map) {
    try {
      const snapshot = map?.snapshot?.();
      if (isPlainObject(snapshot) && isPlainObject(snapshot.sessions)) return { ...snapshot.sessions };
    } catch {
      /* 映射损坏按空处理；不向上抛内部细节 */
    }
    return {};
  }

  function snapshotMaps() {
    return {
      chat: readSessions(maps.chat),
      intent: readSessions(maps.intent),
      social: maps.social == null ? null : readSessions(maps.social),
    };
  }

  function safeRecentKeys() {
    try {
      const value = recentKeys();
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  }

  function isKnownKey(key, snapshots) {
    if (Object.prototype.hasOwnProperty.call(snapshots.chat, key)) return true;
    if (Object.prototype.hasOwnProperty.call(snapshots.intent, key)) return true;
    if (snapshots.social && Object.prototype.hasOwnProperty.call(snapshots.social, key)) return true;
    return safeRecentKeys().includes(key);
  }

  function cacheStoreKey(kind, key, sessionId) {
    return `${kind}\u0000${key}\u0000${sessionId}`;
  }

  function cacheGet(kind, key, sessionId) {
    const storeKey = cacheStoreKey(kind, key, sessionId);
    const entry = cache.get(storeKey);
    if (!entry) return null;
    cache.delete(storeKey); // LRU touch
    cache.set(storeKey, entry);
    return entry;
  }

  function cacheSet(entry) {
    const storeKey = cacheStoreKey(entry.kind, entry.key, entry.sessionId);
    if (cache.has(storeKey)) cache.delete(storeKey);
    cache.set(storeKey, entry);
    while (cache.size > limits.cacheMaxEntries) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
      cacheEvictions += 1;
    }
  }

  function cacheAgeMs(entry) {
    return Math.max(0, now() - entry.fetchedAt);
  }

  /**
   * One actual RPC fetch with a hard caller deadline while the REAL in-flight slot stays charged
   * until the underlying promise settles. Abort is best-effort: an abort-ignoring RPC can never
   * exceed the global cap or free a slot early. The single-flight entry also lives until the
   * underlying settles, so repeated requests cannot start overlapping work for the same session.
   * The race guarantees exactly one caller outcome; late settlements are ignored by the caller and
   * the cache (the race already resolved), and cannot become unhandled rejections.
   */
  function fetchShared(sessionId) {
    const existing = inflight.get(sessionId);
    if (existing) return existing;
    if (activeRpcCalls >= limits.maxInflightCalls) return Promise.resolve({ kind: 'error', code: 'busy' });
    activeRpcCalls += 1;
    rpcCalls += 1;
    const controller = new AbortController();
    let timer = null;
    let released = false;
    let wrapper = null;
    const underlying = Promise.resolve()
      .then(() => rpc.call('session/projections', { sessionId }, {
        timeout: limits.projectionTimeoutMs,
        signal: controller.signal,
      }))
      .then(normalizeRpcOutcome, (error) => ({ kind: 'error', code: classifyRpcError(error) }));
    const settledOutcome = underlying.then((outcome) => {
      if (!released) {
        released = true;
        activeRpcCalls -= 1;
      }
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (inflight.get(sessionId) === wrapper) inflight.delete(sessionId);
      return outcome;
    });
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        try { controller.abort(); } catch { /* best-effort: slot stays charged until settle */ }
        resolve({ kind: 'error', code: 'timeout' });
      }, limits.projectionTimeoutMs);
    });
    wrapper = Promise.race([settledOutcome, deadline]);
    inflight.set(sessionId, wrapper);
    return wrapper;
  }

  function recheckOwnership(kind, key, sessionId) {
    const sessions = readSessions(maps[kind]);
    const current = sessions[key];
    if (current === undefined) return { ok: false, reason: 'removed' };
    if (typeof current !== 'string' || current.length === 0) return { ok: false, reason: 'malformed' };
    if (current !== sessionId) return { ok: false, reason: 'changed' };
    return { ok: true };
  }

  function mappingFailure(reason) {
    if (reason === 'removed') return { status: 'not-created', notices: [] };
    if (reason === 'malformed') {
      return { status: 'unknown', notices: ['map_malformed', ...OBSERVATION_NOTICES] };
    }
    return { status: 'unknown', notices: ['session_mapping_changed', ...OBSERVATION_NOTICES] };
  }

  function renderOutcome({ key, kind, outcome, cached, fetchedAt, source }) {
    if (outcome.kind === 'absent') {
      return terminalContextBody({ key, kind, status: 'unavailable', notices: ['session_absent', ...OBSERVATION_NOTICES] });
    }
    if (outcome.kind === 'migration') {
      return terminalContextBody({ key, kind, status: 'unknown', notices: ['projection_migration_required', ...OBSERVATION_NOTICES] });
    }
    if (outcome.kind === 'malformed') {
      return terminalContextBody({ key, kind, status: 'unknown', notices: ['projection_malformed', ...OBSERVATION_NOTICES] });
    }
    if (outcome.kind === 'error') {
      return terminalContextBody({ key, kind, status: 'unavailable', notices: [transportNotice(outcome.code), ...OBSERVATION_NOTICES] });
    }
    return deriveContextBody({
      key,
      kind,
      values: outcome.values,
      asOfSeq: outcome.asOfSeq,
      source,
      cached,
      fetchedAt,
      configRoute,
    });
  }

  async function get(key, kind) {
    try {
      if (typeof key !== 'string' || key.length === 0 || key.length > 160) return null;
      if (!VALID_KINDS.has(kind)) return null;
      const snapshots = snapshotMaps();
      if (!isKnownKey(key, snapshots)) return null; // 路由层据此返回 404（不触发 RPC、不成为 oracle）
      if (kind === 'social' && maps.social == null) {
        return terminalContextBody({ key, kind, status: 'not-created', notices: ['kind_disabled'] });
      }
      const kindSnapshot = snapshots[kind];
      if (!kindSnapshot) return null;
      const mappedSessionId = kindSnapshot[key];
      if (mappedSessionId === undefined) {
        return terminalContextBody({ key, kind, status: 'not-created', notices: [] });
      }
      if (typeof mappedSessionId !== 'string' || mappedSessionId.length === 0
        || mappedSessionId.length > MAX_SESSION_ID_LENGTH) {
        return terminalContextBody({
          key, kind, status: 'unknown',
          notices: ['map_malformed', ...OBSERVATION_NOTICES],
        });
      }
      const sessionId = mappedSessionId;

      const cachedEntry = cacheGet(kind, key, sessionId);
      if (cachedEntry && cacheAgeMs(cachedEntry) <= limits.cacheTtlMs) {
        const ownership = recheckOwnership(kind, key, sessionId);
        if (!ownership.ok) {
          const failure = mappingFailure(ownership.reason);
          return terminalContextBody({ key, kind, ...failure });
        }
        return renderOutcome({
          key,
          kind,
          outcome: cachedEntry.outcome,
          cached: true,
          fetchedAt: cachedEntry.fetchedAt,
          source: cachedEntry.outcome.kind === 'ok' ? 'cache' : 'none',
        });
      }

      const outcome = await fetchShared(sessionId);
      // RPC/超时返回后、任何数据交给调用方之前，必须重新校验当前映射（reset/remap 竞态）。
      const ownership = recheckOwnership(kind, key, sessionId);
      if (!ownership.ok) {
        const failure = mappingFailure(ownership.reason);
        return terminalContextBody({ key, kind, ...failure });
      }

      if (outcome.kind === 'ok') {
        const fetchedAt = now();
        cacheSet({ kind, key, sessionId, outcome, fetchedAt });
        return renderOutcome({ key, kind, outcome, cached: false, fetchedAt, source: 'dsh.contextPressure' });
      }
      if (outcome.kind === 'absent' || outcome.kind === 'migration' || outcome.kind === 'malformed') {
        cacheSet({ kind, key, sessionId, outcome, fetchedAt: now() });
        return renderOutcome({ key, kind, outcome, cached: false, fetchedAt: null, source: 'none' });
      }

      // 传输失败/超时/繁忙：仅允许用 ≤30s 的旧成功快照服务，并显式标记陈旧。
      const prior = cacheGet(kind, key, sessionId);
      if (prior && prior.outcome.kind === 'ok' && cacheAgeMs(prior) <= limits.maxStaleMs) {
        return deriveContextBody({
          key,
          kind,
          values: prior.outcome.values,
          asOfSeq: prior.outcome.asOfSeq,
          source: 'cache',
          cached: true,
          fetchedAt: prior.fetchedAt,
          configRoute,
          extraNotices: ['stale_observation', transportNotice(outcome.code)],
        });
      }
      cacheSet({ kind, key, sessionId, outcome, fetchedAt: now() });
      return renderOutcome({ key, kind, outcome, cached: false, fetchedAt: null, source: 'none' });
    } catch (error) {
      // 任何意外内部错误都消毒：不向上抛原始消息/ID，按不可用返回，HTTP 仍 200。
      log?.warn?.('console.context-degraded', { code: error?.code ?? 'INTERNAL' });
      return terminalContextBody({
        key, kind, status: 'unavailable',
        notices: ['dsh_unreachable', ...OBSERVATION_NOTICES],
      });
    }
  }

  function stats() {
    return {
      rpcCalls,
      // Actual outstanding projection RPCs (charged until the underlying promise settles).
      inflightRpc: activeRpcCalls,
      inflightFetches: activeRpcCalls,
      inflightSessions: inflight.size,
      cacheEntries: cache.size,
      cacheEvictions,
    };
  }

  return { get, stats };
}
