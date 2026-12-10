// 错误码与可重试性：**唯一真相源**是 docs/api-spec.md §9 的表。
// 本文件由该表逐条落地；改码先改文档，再改这里，并同步 tests/p1/errors.test.mjs。

/**
 * code → { retry, userAction }
 *   retry: 'yes'（可重试） | 'no'（不可重试） | 'read'（**仅读类动作**可重试，发送类不可）
 * `retriable` 由 `retry` 派生（'yes' 或 'read' → true），禁止在别处再定义一遍重试语义。
 */
export const ERRORS = {
  CONFIG_INVALID: { retry: 'no', userAction: '（管理端）配置错误，启动被拒绝' },
  PERSONA_MISSING: { retry: 'no', userAction: '（管理端）人设文件缺失，启动被拒绝' },
  INTERNAL: { retry: 'yes', userAction: '稍后再试' },
  ONEBOT_NOT_CONNECTED: { retry: 'yes', userAction: '连接不上 QQ 网关，稍后再试' },
  ONEBOT_AUTH_FAILED: { retry: 'no', userAction: '（管理端）QQ 网关令牌不匹配' },
  ONEBOT_ACTION_FAILED: { retry: 'read', userAction: '稍后再试' },
  DSH_UNREACHABLE: { retry: 'yes', userAction: '消息已排队，稍后补投' },
  DSH_PROTOCOL_MISMATCH: { retry: 'no', userAction: '（管理端）DSH 协议对账失败' },
  LLM_QUOTA: { retry: 'yes', userAction: '（管理端）模型账户余额不足，充值后自动恢复' },
  SESSION_PRESET_MISSING: { retry: 'no', userAction: '（管理端）QQ 会话 preset 不可用，已拒绝建会话' },
  AGENT_TOKEN_INVALID: { retry: 'no', userAction: '（内部）工具调用令牌缺失或不匹配' },
  SENSITIVE_BLOCKED: { retry: 'no', userAction: '这条内容我发不出去' },
  RATE_LIMITED: { retry: 'yes', userAction: '慢一点，稍后再试' },
  QUEUE_OVERFLOW: { retry: 'yes', userAction: '积压太多，部分消息没能补投' },
  BACKEND_DISABLED: { retry: 'no', userAction: '后台查询功能未开启' },
  BACKEND_UNREACHABLE: { retry: 'yes', userAction: '后台查询服务没开' },
  BACKEND_401: { retry: 'no', userAction: '（管理端）后台令牌不匹配' },
  BACKEND_404: { retry: 'no', userAction: '（管理端）后台未开启 HTTP 入口' },
  BACKEND_TIMEOUT: { retry: 'yes', userAction: '后台太慢，稍后再试' },
  BACKEND_EMPTY: { retry: 'no', userAction: '没查到结果，换种问法' },
  BACKEND_IMAGE_UNRESOLVED: { retry: 'no', userAction: '图没取到' },
  IMAGE_UNRESOLVED: { retry: 'no', userAction: '图片没取到，先不说了' },
  IMAGE_TOO_LARGE: { retry: 'no', userAction: '图片太大了，发不进去' },
  IMAGE_UNSUPPORTED: { retry: 'no', userAction: '这个图片格式我看不了' },
  KNOWLEDGE_DISABLED: { retry: 'no', userAction: '（管理端）知识库未启用' },
  KNOWLEDGE_INVALID: { retry: 'no', userAction: '（内部）知识词条格式不对' },
  NO_COMMAND_MATCH: { retry: 'no', userAction: '换个说法，或从候选里挑' },
  COMMAND_NOT_ALLOWED: { retry: 'no', userAction: '这类操作我做不了，你自己来吧' },
  PERMISSION_DENIED: { retry: 'no', userAction: '这类操作我做不了，你自己来吧' },
};

export const ERROR_CODES = Object.freeze(Object.keys(ERRORS));

/** retry → retriable 的派生表（单一真相源）。 */
const RETRY_TO_RETRIABLE = { yes: true, read: true, no: false };

/** 该错误码在**一般情况**下是否可重试（读/写动作的区分见 `retryPolicyOf`）。 */
export function isRetriable(code) {
  return RETRY_TO_RETRIABLE[ERRORS[normalizeCode(code)].retry] === true;
}

/** 该错误码对**读类动作**是否可重试（发送类一律 false，见 api-spec §1/§3）。 */
export function isRetriableForRead(code) {
  return ERRORS[normalizeCode(code)].retry === 'read' || ERRORS[normalizeCode(code)].retry === 'yes';
}

/** 该错误码对**发送类动作**是否可重试（'read' 明确表示发送类不可重试）。 */
export function isRetriableForSend(code) {
  return ERRORS[normalizeCode(code)].retry === 'yes';
}

/** 未知码一律落 INTERNAL（不抛错，避免"注释里才有的码"变成运行时崩溃）。 */
export function normalizeCode(code) {
  return typeof code === 'string' && Object.hasOwn(ERRORS, code) ? code : 'INTERNAL';
}

export function userActionOf(code) {
  return ERRORS[normalizeCode(code)].userAction;
}

/** 桥接统一异常：带结构化 code / detail / cause。 */
export class BridgeError extends Error {
  constructor(code, message, detail) {
    const safe = normalizeCode(code);
    super(message ?? safe);
    this.name = 'BridgeError';
    this.code = safe;
    this.detail = detail;
    this.retry = ERRORS[safe].retry;
    this.retriable = RETRY_TO_RETRIABLE[ERRORS[safe].retry] === true;
  }

  /** 序列化成可进日志/工具返回值的普通对象（不含 stack）。 */
  toJSON() {
    return { code: this.code, message: this.message, retry: this.retry, retriable: this.retriable, ...(this.detail ? { detail: this.detail } : {}) };
  }
}

/** 把任意异常收敛成 BridgeError。 */
export function toBridgeError(err, fallbackCode = 'INTERNAL') {
  if (err instanceof BridgeError) return err;
  if (err && typeof err === 'object' && typeof err.code === 'string' && Object.hasOwn(ERRORS, err.code)) {
    return new BridgeError(err.code, err.message ?? err.code, err.detail);
  }
  const message = err instanceof Error ? err.message : String(err);
  return new BridgeError(fallbackCode, message);
}
