// 桥接本地面客户端（api-spec §6）：MCP 工具**不直接**碰 QQ/后台，一律回调桥接的
// `http://127.0.0.1:31401/agent/*`，由桥接统一做白名单、审计、限速、去重。
//
// 鉴权头（api-spec §6）：`x-agent-call: 1` + `x-agent-token: <会话令牌>`。
// 所有错误都收敛成带 `code` 的 Error（MCP 层会包成 isError 结果）。
const DEFAULT_BASE = 'http://127.0.0.1:31401';

export class AgentApiError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'AgentApiError';
    this.code = code;
    this.detail = detail;
  }
}

/**
 * @param {{baseUrl?:string, timeoutMs?:number, fetchImpl?:Function, log?:(level:string,msg:string,fields?:object)=>void}} opts
 */
export function createAgentClient(opts = {}) {
  const baseUrl = String(opts.baseUrl ?? process.env.QQ_BRIDGE_AGENT_API ?? DEFAULT_BASE).replace(/\/+$/, '');
  const timeoutMs = opts.timeoutMs ?? 25000;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const log = opts.log ?? (() => {});

  async function post(pathname, { key, token, body = {} }) {
    // 数字 QQ 号（NapCat）或平台式会话 id（官方 bot 的 openid 为 16-64 位 hex）
    if (!key || typeof key !== 'string' || !/^(group|private):(?:\d{5,12}|[0-9a-fA-F]{16,64})$/.test(key)) {
      throw new AgentApiError('INVALID_KEY', `key 必须是 group:<群号|群openid> 或 private:<QQ号|openid>（收到 ${JSON.stringify(key)}）`);
    }
    if (!token || typeof token !== 'string') {
      throw new AgentApiError('AGENT_TOKEN_INVALID', '缺少会话令牌（token）');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetchImpl(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agent-call': '1',
          'x-agent-token': token,
          connection: 'close',
        },
        body: JSON.stringify({ key, ...body }),
        signal: controller.signal,
      });
      const text = await res.text();
      let payload = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        throw new AgentApiError('AGENT_API_PROTOCOL', `桥接本地面返回非 JSON（HTTP ${res.status}）`);
      }
      if (res.status === 401) {
        throw new AgentApiError('AGENT_TOKEN_INVALID', payload?.error?.message ?? '令牌被拒（HTTP 401）');
      }
      if (res.status === 403) {
        // 403 有两种语义：令牌不匹配、或被审计/白名单拦下。有结构化 code 就照实透传
        // （否则模型无法区分"我发不出去"和"这次别发"）。
        throw new AgentApiError(
          payload?.error?.code ?? 'AGENT_TOKEN_INVALID',
          payload?.error?.message ?? `被拒绝（HTTP 403）`,
        );
      }
      if (!res.ok) {
        throw new AgentApiError(payload?.error?.code ?? 'AGENT_API_FAILED', payload?.error?.message ?? `HTTP ${res.status}`);
      }
      if (payload && payload.ok === false) {
        throw new AgentApiError(payload.error?.code ?? 'AGENT_API_FAILED', payload.error?.message ?? '本地面返回 ok:false', payload.error);
      }
      return payload;
    } catch (err) {
      if (err instanceof AgentApiError) throw err;
      const aborted = err?.name === 'AbortError' || controller.signal.aborted;
      throw new AgentApiError(
        'AGENT_API_UNREACHABLE',
        aborted ? `桥接本地面超时（${timeoutMs}ms）` : `桥接本地面不可达：${err?.message ?? err}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    baseUrl,
    post,
    account: (args) => post('/agent/account', args),
    send: (args) => post('/agent/send', args),
    read: (args) => post('/agent/read', args),
    catalog: (args) => post('/agent/catalog', args),
    stickerSearch: (args) => post('/agent/sticker-search', args),
    stickerSend: (args) => post('/agent/sticker', args),
    stickerCollect: (args) => post('/agent/sticker-collect', args),
    kbSearch: (args) => post('/agent/kb-search', args),
    kbAdd: (args) => post('/agent/kb-add', args),
    log,
  };
}
