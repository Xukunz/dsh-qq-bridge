// DSH 事件流客户端（api-spec §4.3）：一条 `/api/remote.mux` 上复用多条逻辑流。
//
// 关键语义（源码与实机探针都确认过）：
//   · open 帧：{type:'open',streamId,endpoint,payload:{args}}；session/follow 首帧是 snapshot
//   · Host→Client 只有 item / error / end 三种；error 要按 streamId 关联到会话
//   · 订阅集合**跨重连保留**（否则 DSH 重启后所有会话静默失联）
//   · `$events` 是网关保留流（审批/提问）；本模块只在需要时打开
import { randomUUID } from 'node:crypto';
import { BridgeError } from '../errors.js';

/**
 * 模型供应商额度类错误（如 DeepSeek `402 Insufficient Balance`，DSH 报 code=QUOTA）单独归为
 * LLM_QUOTA：此前被归一成 INTERNAL，判别侧又只看空文本，最终误报成 DSH_PROTOCOL_MISMATCH，
 * 余额耗尽好几天都没人看出原因。其余供应商错误码保持原有归一化语义。
 */
export function turnErrorCode(error) {
  const status = Number(error?.status);
  const message = String(error?.message ?? '');
  if (error?.code === 'QUOTA' || status === 402 || /insufficient balance|insufficient_quota|余额不足/i.test(message)) return 'LLM_QUOTA';
  return error?.code ?? 'INTERNAL';
}
import { createWebSocketClient } from './ws-client.js';

export function createDshStream(opts) {
  const {
    baseUrl,
    auth,
    log,
    // 默认用自写客户端：Node 内置 WebSocket 不接受自定义头（没有 Cookie 就过不了 DSH 的信任围栏）
    WebSocketImpl = createWebSocketClient,
    followSnapshotMessages = 200,
    reconnect = { enabled: true, initialDelayMs: 500, maxDelayMs: 30000, jitterRatio: 0.2 },
    uuid = randomUUID,
  } = opts;
  const authority = new URL(baseUrl).host;
  const muxUrl = (() => {
    const url = new URL('/api/remote.mux', baseUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return url.toString();
  })();

  const listeners = { event: new Set(), error: new Set(), open: new Set(), close: new Set() };
  const desiredFollows = new Set();
  const streamToSession = new Map();
  const sessionToStream = new Map();
  let socket = null;
  let eventsStreamId = null;
  let eventsClientId = null;
  // R2-5：`$events` 重开必须**退避**（服务端持续失败时 1Hz 无限重开等于自杀式重连）。
  let eventsReopenAttempt = 0;
  const EVENTS_REOPEN_DELAYS = [1000, 2000, 4000, 8000, 15000, 30000];
  let closed = false;
  let attempt = 0;
  let reconnectTimer = null;
  const stats = { connected: 0, frames: 0, errors: 0, reconnects: 0 };

  const emit = (kind, ...args) => {
    for (const fn of listeners[kind]) {
      try {
        fn(...args);
      } catch (err) {
        log?.error?.('dsh.stream.listener-error', { kind, error: err?.message ?? String(err) });
      }
    }
  };

  function sendOpen(sessionId) {
    if (!socket || socket.readyState !== 1 || sessionToStream.has(sessionId)) return false;
    const streamId = uuid();
    streamToSession.set(streamId, sessionId);
    sessionToStream.set(sessionId, streamId);
    socket.send(JSON.stringify({
      type: 'open',
      streamId,
      endpoint: 'session/follow',
      payload: { args: { request: { address: { kind: 'session', sessionId }, maxMessages: followSnapshotMessages } } },
    }));
    return true;
  }

  /** 退避式重开 `$events`（成功后计数归零）。 */
  function scheduleEventsReopen() {
    const delay = EVENTS_REOPEN_DELAYS[Math.min(eventsReopenAttempt, EVENTS_REOPEN_DELAYS.length - 1)];
    eventsReopenAttempt += 1;
    log?.debug?.('dsh.stream.events-reopen-scheduled', { attempt: eventsReopenAttempt, delayMs: delay });
    setTimeout(() => {
      if (!closed) openEventsStream();
    }, delay).unref?.();
  }

  function openEventsStream() {
    if (!socket || socket.readyState !== 1 || eventsStreamId) return;
    eventsStreamId = uuid();
    socket.send(JSON.stringify({ type: 'open', streamId: eventsStreamId, endpoint: '$events', payload: { args: {} } }));
  }

  function scheduleReconnect() {
    if (closed || !reconnect.enabled || reconnectTimer) return;
    attempt += 1;
    const delay = Math.min(reconnect.initialDelayMs * 2 ** (attempt - 1), reconnect.maxDelayMs);
    stats.reconnects += 1;
    log?.warn?.('dsh.stream.reconnect', { attempt, delayMs: delay });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect().catch((err) => log?.error?.('dsh.stream.reconnect-failed', { error: err?.message ?? String(err) }));
    }, delay);
    reconnectTimer.unref?.();
  }

  function handleFrame(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : String(raw));
    } catch {
      log?.warn?.('dsh.stream.bad-frame', {});
      return;
    }
    if (!msg || typeof msg.streamId !== 'string') {
      log?.warn?.('dsh.stream.bad-frame', { type: msg?.type ?? null });
      return;
    }
    stats.frames += 1;
    if (msg.type === 'error') {
      stats.errors += 1;
      const isEventsStream = msg.streamId === eventsStreamId;
      const sessionId = isEventsStream ? null : (streamToSession.get(msg.streamId) ?? null);
      log?.warn?.('dsh.stream.error-frame', { sessionId, events: isEventsStream, code: msg.error?.code, message: msg.error?.message });
      emit('error', { sessionId, streamId: msg.streamId, code: msg.error?.code ?? 'unknown', message: msg.error?.message ?? '' });
      if (isEventsStream) {
        // `$events` 出错后必须**丢弃 clientId 并重开**：否则回执会用陈旧 clientId
        // 打到不存在的流上（P2 复核 P2-2）。
        eventsStreamId = null;
        eventsClientId = null;
        scheduleEventsReopen();
      } else if (sessionId) {
        sessionToStream.delete(sessionId);
        streamToSession.delete(msg.streamId);
      }
      return;
    }
    if (msg.type === 'end') {
      const isEventsStream = msg.streamId === eventsStreamId;
      const sessionId = isEventsStream ? null : (streamToSession.get(msg.streamId) ?? null);
      if (sessionId) {
        sessionToStream.delete(sessionId);
        streamToSession.delete(msg.streamId);
      }
      if (isEventsStream) {
        eventsStreamId = null;
        eventsClientId = null;
        scheduleEventsReopen();
      }
      return;
    }
    if (msg.type !== 'item') return;
    if (msg.streamId === eventsStreamId) {
      if (msg.value?.type === 'ready') eventsClientId = msg.value.clientId;
      emit('event', { sessionId: null, streamId: msg.streamId, kind: '$events', value: msg.value, clientId: eventsClientId });
      return;
    }
    const sessionId = streamToSession.get(msg.streamId) ?? null;
    emit('event', { sessionId, streamId: msg.streamId, value: msg.value });
  }

  let connecting = null;
  async function connect() {
    if (closed) return;
    // 已连接时直接返回：顺序重复 connect() 会新建 socket → 旧 socket 与其 follow 流变孤儿
    // （服务端流数虚高、事件 sessionId 变 null；G2 复评 R2-6）。
    if (socket?.readyState === 1) return;
    // 并发 connect() 会留下孤儿 mux 连接（P2 复核 P2-6）：同一时刻只允许一个在建连接。
    if (connecting) return connecting;
    connecting = doConnect().finally(() => {
      connecting = null;
    });
    return connecting;
  }

  async function doConnect() {
    if (closed) return;
    const cookie = await auth.authenticate();
    if (closed) return;
    await new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocketImpl(muxUrl, { headers: { cookie, Host: authority } });
      socket = ws;
      const fail = (err) => {
        if (!settled) {
          settled = true;
          reject(err instanceof Error ? err : new BridgeError('DSH_UNREACHABLE', String(err)));
        }
      };
      ws.addEventListener('open', () => {
        settled = true;
        attempt = 0;
        stats.connected += 1;
        streamToSession.clear();
        sessionToStream.clear();
        eventsStreamId = null;
        log?.info?.('dsh.stream.connected', { sessions: desiredFollows.size });
        for (const sessionId of desiredFollows) sendOpen(sessionId);
        openEventsStream();
        emit('open', {});
        resolve();
      });
      ws.addEventListener('message', (ev) => handleFrame(ev.data));
      ws.addEventListener('error', (ev) => {
        log?.warn?.('dsh.stream.socket-error', { message: ev?.message ?? 'unknown' });
        fail(new BridgeError('DSH_UNREACHABLE', `remote.mux 连接失败：${ev?.message ?? 'unknown'}`));
      });
      ws.addEventListener('close', () => {
        if (socket === ws) socket = null;
        streamToSession.clear();
        sessionToStream.clear();
        eventsStreamId = null;
        log?.warn?.('dsh.stream.closed', { sessions: desiredFollows.size });
        emit('close', {});
        scheduleReconnect();
      });
    });
  }

  return {
    connect,
    /** 订阅一个会话（幂等；跨重连保留）。 */
    follow(sessionId) {
      if (!sessionId) return;
      desiredFollows.add(String(sessionId));
      sendOpen(String(sessionId));
    },
    forget(sessionId) {
      const sid = String(sessionId);
      desiredFollows.delete(sid);
      const streamId = sessionToStream.get(sid);
      if (streamId) {
        sessionToStream.delete(sid);
        streamToSession.delete(streamId);
        if (socket?.readyState === 1) socket.send(JSON.stringify({ type: 'cancel', streamId }));
      }
    },
    on(kind, fn) {
      if (!listeners[kind]) throw new Error(`unknown listener kind: ${kind}`);
      listeners[kind].add(fn);
      return () => listeners[kind].delete(fn);
    },
    /**
     * 回执（提问/审批）：走 `/api/$events/result` 一元 RPC。
     * 没有活跃的 `$events` 流时**显式失败**，不返回 `clientId: null` 让调用方猜（P2-2）。
     */
    respond: (payload) => {
      if (!eventsClientId) {
        throw new BridgeError('DSH_UNREACHABLE', '$events 流未就绪（或刚被重建），无法回执提问/审批');
      }
      return { clientId: eventsClientId, ...payload };
    },
    get clientId() {
      return eventsClientId;
    },
    isConnected: () => socket?.readyState === 1,
    /**
     * 等一个会话的这一轮结束（api-spec §10.4 第 ④ 步）。
     * 收集：助手文本、工具调用痕迹、审批/提问、错误；结束条件：`turn/end` 或超时。
     * @param {string} sessionId
     * @param {{timeoutMs?:number, onEvent?:Function}} opts
     * @returns {Promise<{text:string, toolCalls:number, toolSent:number, events:number, timedOut?:boolean}>}
     */
    async awaitTurn(sessionId, opts = {}) {
      const { timeoutMs = 120000, onEvent, signal } = opts;
      const sid = String(sessionId);
      if (signal?.aborted) return { text: '', reasoning: '', toolTrace: [], usages: [], toolCalls: 0, toolSent: 0, events: 0, aborted: true };
      // 注意：这里必须用 `this.follow/this.on` —— 它们是对象字面量上的方法，
      // 不是局部函数。集成测试里把 `follow(sid)` 直接当函数调，抛了 ReferenceError，
      // 表现为"建会话成功但这一轮失败（UNKNOWN）"。
      this.follow(sid);
      return new Promise((resolve) => {
        const texts = [];
        const reasonings = [];
        const toolTrace = [];
        const usages = [];
        let toolCalls = 0;
        let toolSent = 0;
        let events = 0;
        let settled = false;
        let off = () => {};
        let timer = null;
        const onAbort = () => finish({ aborted: true });
        const finish = (extra) => {
          if (settled) return;
          settled = true;
          off();
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve({
            text: texts.join('\n').trim(),
            reasoning: reasonings.join('\n'),
            toolTrace,
            usages,
            toolCalls,
            toolSent,
            events,
            ...extra,
          });
        };
        off = this.on('event', (evt) => {
          if (evt.sessionId !== sid) return;
          events += 1;
          // 帧形状：`session/follow` 的 item 是 `{type:'item', value:{type:'event', event:{type,seq,time,data}}}`
          // 也兼容直接给 `{type:'event', event}` / 平铺 payload 的 mock 形态。
          const outer = evt.value ?? {};
          const payload = outer.event ?? (outer.type === 'event' ? outer : outer);
          onEvent?.(payload);
          const kind = payload.type ?? payload.kind ?? '';
          const data = payload.data ?? {};
          if (kind === 'assistant/message' || kind === 'assistant-message') {
            // 真机形状（0.2.0-rc.2）：`data.message.content[]`，文本块是 `{type:'text', text}`；
            // 同一数组里还有 `{type:'reasoning'}`（思维链）必须**不收**。
            const blocks = data.message?.content ?? data.content ?? [];
            const text = Array.isArray(blocks)
              ? blocks.filter((b) => b && (b.type === 'text' || b.type === 'output_text')).map((b) => b.text ?? b.content ?? '').join('')
              : '';
            if (text) texts.push(String(text));
            // 思维链（reasoning 块）：只给控制台「思考日志」看，绝不进群
            const reasoning = Array.isArray(blocks)
              ? blocks.filter((b) => b && b.type === 'reasoning').map((b) => b.text ?? b.reasoning ?? b.content ?? '').join('')
              : '';
            if (reasoning) reasonings.push(String(reasoning));
            if (data.usage || payload.usage) usages.push(data.usage ?? payload.usage);
          }
          if (kind === 'tool/call' || kind === 'tool-call') {
            toolCalls += 1;
            // 只把**确定会发消息**的 QQ 工具算作"已发送"；失败/澄清/只读查询不算
            // （否则模型解释失败的文本会被当成重复回复丢弃，实测：后台报错时群里完全没声音）。
            const name = data.name ?? data.tool ?? payload.name ?? '';
            if (typeof name === 'string') {
              toolTrace.push({ name, args: String(data.arguments ?? data.args ?? '').slice(0, 300) });
              if (name.endsWith('qq_send_message') || name.endsWith('qq_reply')) toolSent += 1;
            }
          }
          if (kind === 'turn/end' || kind === 'turn-end') {
            // COMPAT-02（生产语义）：turn/end 的 reason.kind==='error' 必须作为 BridgeError 转发给调用方，
            // 同时保留已收集的文本/工具调用/usages；abort/timeout/监听清理与成功路径保持不变。
            const reason = data.reason;
            finish(reason?.kind === 'error'
              ? { error: new BridgeError(turnErrorCode(reason.error), reason.error?.message ?? 'DSH 回合执行失败',
                ...(reason.error?.code || reason.error?.status ? [{ providerCode: reason.error?.code ?? null, status: reason.error?.status ?? null }] : [])) }
              : {});
          }
        });
        timer = setTimeout(() => finish({ timedOut: true }), timeoutMs);
        timer.unref?.();
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
    },
    get followed() {
      return [...desiredFollows];
    },
    stats: () => ({ ...stats, followed: desiredFollows.size, connected: socket?.readyState === 1 }),
    close() {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      if (socket) {
        try {
          socket.close();
        } catch {
          /* 已断开 */
        }
        socket = null;
      }
    },
  };
}
