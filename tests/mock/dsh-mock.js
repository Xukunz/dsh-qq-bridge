// 离线 mock DSH：HTTP 一元 RPC + `/api/remote.mux` 事件流（用自研 WS 服务端实现）。
//
// 覆盖 P2 需要的全部行为：正常返回、业务错误（HTTP 200 + ok:false）、401 一次后成功、
// 信封不符、超时挂起，以及 `session/follow` 首帧 snapshot + 后续 event 帧、per-stream error 帧。
import http from 'node:http';
import { createWsServer } from '../../src/onebot/ws-server.js';

const ok = (value) => ({ ok: true, value });
const err = (code, message) => ({ ok: false, error: { code, message } });

/**
 * @param {{behave?: Partial<{ createPresetMissing:boolean, protocolMismatch:boolean, businessError:boolean,
 *   hang:boolean, unauthorizedOnce:boolean, projectionsInbox:object }>}} opts
 */
export async function startMockDsh(opts = {}) {
  const behave = {
    createPresetMissing: false,
    protocolMismatch: false,
    businessError: false,
    businessErrorFor: null, // 只让指定方法业务失败（如 ['session/prompt']）
    hang: false,
    unauthorizedOnce: false,
    projectionsInbox: null,
    ...opts.behave,
  };
  const calls = [];
  const streams = new Map(); // streamId -> {endpoint, sessionId, conn}
  const followed = new Set();
  let muxSend = null;
  let unauthorizedLeft = behave.unauthorizedOnce ? 1 : 0;
  const sessions = new Map();
  let sessionCounter = 0;

  /**
   * 与真实 DSH 对齐的**方法表**（api-spec §4.2）。mock 必须像真机一样：
   *   ① 按 **body.method** 路由，URL 与 method 不一致 → `gateway/bad-request`（R2-8）
   *   ② 宿主参数名用错 → `gateway/arguments-invalid`
   *   ③ no-arg 方法多传包装 → arguments-invalid
   * 覆盖全部我们实际调用的方法，别只覆盖子集（否则包装表回归测不出来）。
   */
  const METHOD_TABLE = {
    'session/list': '_request',
    'session/create': 'request',
    'session/prompt': 'request',
    'session/cancel': 'request',
    'session/selectModel': 'request',
    'session/projections': 'request',
    'session/updateQueue': 'request',
    'session/rename': 'request',
    'session/fork': 'request',
    'workspace/create': 'request',
    'workspace/rename': 'request',
    'workspace/archiveSession': 'request',
    'session/modelCatalog': null,
    'agentPresets/list': null,
    'agentPresets/select': 'flat',
  };
  function validateArgsShape(method, args) {
    if (!(method in METHOD_TABLE)) return null; // 未知方法由 handler 决定
    const wrapper = METHOD_TABLE[method];
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'args must be an object';
    if (wrapper === null) {
      const keys = Object.keys(args);
      return keys.length === 0 ? null : `unexpected args: ${keys.join(',')}`;
    }
    if (wrapper === 'flat') {
      return 'agentId' in args || 'agentPreset' in args ? null : 'missing agentId/agentPreset';
    }
    if (!(wrapper in args)) return `missing "${wrapper}"`;
    if (args[wrapper] === null || typeof args[wrapper] !== 'object') return `"${wrapper}" must be an object`;
    const extra = Object.keys(args).filter((k) => k !== wrapper);
    return extra.length > 0 ? `unexpected args: ${extra.join(',')}` : null;
  }

  const handler = (method, args) => {
    switch (method) {
      case 'session/modelCatalog':
        return ok({ default: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' }, routableProviders: ['deepseek-official'], groups: [], failures: [] });
      case 'session/list':
        return ok({ items: [...sessions.values()].map((s) => ({ sessionId: s.sessionId, agentPreset: s.agentPreset, parentSessionId: null, blank: s.blank, running: false, cwd: '/tmp' })) });
      case 'session/create': {
        if (behave.createPresetMissing) return err('agent-preset/not-found', 'agent preset qq-chat not found');
        sessionCounter += 1;
        const sessionId = `session-mock-${sessionCounter}`;
        sessions.set(sessionId, { sessionId, agentPreset: args?.request?.agentPreset ?? null, blank: true });
        return ok({ sessionId, agentPreset: args?.request?.agentPreset ?? null });
      }
      case 'session/prompt': {
        if (!args?.request?.requestId) return err('gateway/arguments-invalid', 'missing "requestId"');
        if (!sessions.has(args.request.sessionId)) return err('session/not-found', 'no such session');
        sessions.get(args.request.sessionId).blank = false;
        return ok({ accepted: true });
      }
      case 'session/cancel':
        return ok({ accepted: true });
      case 'session/projections':
        return behave.projectionsInbox == null
          ? ok(null)
          : ok({ asOfSeq: 1, values: { inbox: behave.projectionsInbox } });
      case 'session/updateQueue':
        return ok({ accepted: true });
      case 'workspace/create':
        return ok({ created: !globalThis.__mockWorkspaceCreated, workspace: { workspaceId: 'ws-mock', path: args?.request?.path } });
      case 'workspace/rename':
        return ok({ workspaceId: 'ws-mock', title: args?.request?.title });
      case 'workspace/archiveSession':
        sessions.delete(args?.request?.sessionId);
        return ok({ archived: true });
      case 'agentPresets/list':
        return ok({ presets: behave.presets ?? [{ id: 'qq-chat', name: 'QQ' }, { id: 'standard', name: 'Standard' }], default: 'standard' });
      case 'agentPresets/select':
        // 平铺参数（api-spec §4.2：不是 request 包装，且用 agentId 而不是 sessionId）
        return ok(typeof args?.agentPreset === 'string' ? args.agentPreset : 'standard');
      default:
        return err('gateway/method-not-found', `unknown method ${method}`);
    }
  };

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const endpointMethod = (req.url ?? '').replace(/^\/api\//, '');
      let message = null;
      try {
        message = body ? JSON.parse(body) : null;
      } catch {
        message = null;
      }
      // 真机按 **body.method** 路由（不是 URL）：两者不一致时报 gateway/bad-request。
      const method = typeof message?.method === 'string' && message.method ? message.method : endpointMethod;
      calls.push({ method, message, cookie: req.headers.cookie ?? null, host: req.headers.host ?? null, contentType: req.headers['content-type'] ?? null });
      if (behave.hang) return; // 不回应 → 触发超时
      const respond = (payload, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (!req.headers.cookie) return respond({ error: 'unauthorized' }, 401);
      if (unauthorizedLeft > 0) {
        unauthorizedLeft -= 1;
        return respond({ error: 'unauthorized' }, 401);
      }
      if (behave.protocolMismatch) return respond({ type: 'garbage' });
      const targeted = Array.isArray(behave.businessErrorFor) && behave.businessErrorFor.includes(method);
      if (behave.businessError || targeted) {
        return respond({ type: 'server-response', rpcId: message?.rpcId, result: err('mock/business-error', 'injected business error') });
      }
      if (!message || message.type !== 'client-request' || typeof message.rpcId !== 'string') {
        return respond({ type: 'server-response', rpcId: message?.rpcId ?? 'x', result: err('gateway/arguments-invalid', 'bad envelope') });
      }
      // P2-4：像真实 DSH 一样校验 Content-Type 与**参数形状**（args 的宿主参数名）。
      if ((req.headers['content-type'] ?? '') !== 'application/json') {
        return respond({ error: 'unsupported media type' }, 415);
      }
      // ① URL 与 body.method 必须一致（真机报 gateway/bad-request）
      if (method !== endpointMethod) {
        return respond({ type: 'server-response', rpcId: message.rpcId, result: err('gateway/bad-request', `method ${method} does not match endpoint ${endpointMethod}`) });
      }
      const shapeProblem = validateArgsShape(method, message.payload?.args);
      if (shapeProblem) return respond({ type: 'server-response', rpcId: message.rpcId, result: err('gateway/arguments-invalid', shapeProblem) });
      const result = handler(method, message.payload?.args);
      return respond({ type: 'server-response', rpcId: message.rpcId, result });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const ws = createWsServer({
    server, // 与 RPC 同端口（与真实 DSH 一致）
    host: '127.0.0.1',
    port: 0,
    path: '/api/remote.mux',
    authorize: (req) => (req.headers.cookie ? true : { ok: false, code: 401, message: 'Unauthorized' }),
    heartbeatMs: 0,
    log: { warn: () => {}, info: () => {} },
    onText: (text, conn) => {
      let frame;
      try {
        frame = JSON.parse(text);
      } catch {
        return;
      }
      muxSend = (payload) => conn.send(JSON.stringify(payload));
      if (frame.type === 'open') {
        const sessionId = frame.payload?.args?.request?.address?.sessionId ?? null;
        streams.set(frame.streamId, { endpoint: frame.endpoint, sessionId, conn });
        if (frame.endpoint === 'session/follow') {
          followed.add(sessionId);
          const missing = opts.followMissing?.includes(sessionId);
          if (missing) {
            conn.send(JSON.stringify({ type: 'error', streamId: frame.streamId, error: { code: 'session/agent-busy', message: 'mock: subagent session' } }));
            return;
          }
          conn.send(JSON.stringify({
            type: 'item',
            streamId: frame.streamId,
            value: { type: 'snapshot', cursor: 1, records: [], hasMore: false, projections: { values: {} } },
          }));
        } else if (frame.endpoint === '$events') {
          conn.send(JSON.stringify({ type: 'item', streamId: frame.streamId, value: { type: 'ready', clientId: 'mock-client' } }));
        }
      } else if (frame.type === 'cancel') {
        streams.delete(frame.streamId);
      }
    },
  });
  const wsAddr = await ws.listen();

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    muxUrl: `ws://127.0.0.1:${port}/api/remote.mux`,
    calls,
    sessions,
    streams,
    followed,
    behave,
    setBehave: (patch) => Object.assign(behave, patch),
    callsTo: (method) => calls.filter((c) => c.method === method),
    /** 仅 session/follow 的流（$events 流单独统计，避免"forget 后应为 0"这类断言被它干扰）。 */
    followStreams: () => [...streams.values()].filter((s) => s.endpoint === 'session/follow'),
    eventsStreams: () => [...streams.values()].filter((s) => s.endpoint === '$events'),
    /** 向某个被 follow 的会话推送一条事件帧。 */
    emit(sessionId, event) {
      let sent = 0;
      for (const [streamId, s] of streams) {
        if (s.endpoint === 'session/follow' && s.sessionId === sessionId) {
          s.conn.send(JSON.stringify({ type: 'item', streamId, value: { type: 'event', event: { type: event.type, seq: event.seq ?? 1, time: Date.now(), data: event.data } } }));
          sent += 1;
        }
      }
      return sent;
    },
    rawSend: (payload) => muxSend?.(payload),
    close: async () => {
      await ws.close();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
