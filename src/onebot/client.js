// OneBot 客户端：把两种入站模式（反向 WS / HTTP 推送）与出站动作合成一个门面。
//
// 入站模式（api-spec §2）：
//   · reverse-ws：桥接起 WS 服务端，NapCat 的 websocketClients 连进来
//   · http-push ：桥接起 HTTP 服务端，NapCat 的 httpServers[].postUrls 推过来
// 两种模式共用事件归一化与回调，业务层不感知差异。
import http from 'node:http';
import { BridgeError } from '../errors.js';
import { normalizeEvent } from './events.js';
import { randomUUID } from 'node:crypto';
import { createOneBotApi } from './api.js';
import { createWsActionChannel } from './action-channel.js';
import { createWsServer } from './ws-server.js';

/**
 * @param {{config: object, log: object, onEvent?: (event: object) => void}} opts
 */
export function createOneBotClient(opts) {
  const { config, log } = opts;
  const ob = config.onebot;
  // 动作通道：
  //  · `http`（默认）：POST httpUrl/<action>（NapCat 的 HTTP 入口）
  //  · `ws`：沿反向 WS 连接下发 `{action,params,echo}`（OneBot v11 反向 WS 的标准动作调用；
  //          官方 bot 的 AstrBot 传输插件走这条，生产部署不需要 NapCat/HTTP 端口）
  const actionMode = ob.actionMode === 'ws' ? 'ws' : 'http';
  const actionChannel = createWsActionChannel({ timeoutMs: ob.actionTimeoutMs ?? 10000, log });
  const wsAction = (action, params) => actionChannel.sendAction(action, params);

  const api = createOneBotApi({
    httpUrl: ob.httpUrl,
    accessToken: ob.accessToken,
    timeoutMs: ob.actionTimeoutMs,
    log,
    ...(actionMode === 'ws' ? { wsAction } : {}),
  });
  let selfId = ob.selfId || '';
  let wsServer = null;
  let httpServer = null;
  let started = false;
  let boundPort = null;
  let lastMetaEvent = null;
  const listeners = new Set();
  if (opts.onEvent) listeners.add(opts.onEvent);

  function dispatch(raw, source) {
    const event = normalizeEvent(raw, { selfId });
    if (event.kind === 'ignore') {
      log?.debug?.('onebot.event.ignored', { reason: event.reason, source });
      return event;
    }
    if (event.kind === 'meta') {
      lastMetaEvent = event;
      log?.debug?.('onebot.meta', { metaType: event.metaType, online: event.online, good: event.good });
      return event;
    }
    for (const fn of listeners) {
      // 同步与**异步**异常都要收敛：监听器普遍是 async（编排层），
      // 只 try/catch 同步抛出会变成 unhandledRejection（Node 22 默认直接终止进程）。
      try {
        const result = fn(event);
        if (result && typeof result.then === 'function') {
          result.catch((err) => log?.error?.('onebot.listener.error', { key: event.key, error: err?.message ?? String(err) }));
        }
      } catch (err) {
        log?.error?.('onebot.listener.error', { key: event.key, error: err?.message ?? String(err) });
      }
    }
    return event;
  }

  async function resolveSelfId() {
    if (selfId) return selfId;
    const info = await api.getLoginInfo();
    if (!info?.user_id) {
      throw new BridgeError('CONFIG_INVALID', 'onebot.selfId 为空且 get_login_info 未返回 user_id（拒绝猜测）');
    }
    selfId = String(info.user_id);
    log?.info?.('onebot.self-id.resolved', { selfId, nickname: info.nickname ?? null });
    return selfId;
  }

  async function start() {
    if (started) return { selfId };
    await resolveSelfId();
    if (ob.mode === 'reverse-ws') {
      wsServer = createWsServer({
        host: ob.listenHost,
        port: ob.listenPort,
        path: '/onebot',
        token: ob.inboundToken,
        log,
        onOpen: (conn) => actionChannel.addConn(conn),
        onClose: (conn) => {
          actionChannel.removeConn(conn);
          if (actionChannel.connCount() === 0) actionChannel.failAll();
        },
        onText: (text, conn) => {
          let raw;
          try {
            raw = JSON.parse(text);
          } catch {
            log?.warn?.('onebot.ws.bad-json', { conn: conn.id });
            return;
          }
          // 先看是不是动作回执（带 echo），再当事件处理
          if (actionChannel.consumeResponse(raw)) return;
          dispatch(raw, 'reverse-ws');
        },
      });
      const addr = await wsServer.listen();
      boundPort = addr.port;
      log?.info?.('onebot.listen', { mode: 'reverse-ws', addr: `${addr.host}:${addr.port}` });
    } else {
      httpServer = http.createServer((req, res) => {
        if (req.method !== 'POST' || !req.url?.startsWith('/onebot/report')) {
          res.writeHead(404).end('not found\n');
          return;
        }
        const auth = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
        if (!ob.inboundToken || auth !== ob.inboundToken) {
          log?.warn?.('onebot.http.unauthorized', { remote: req.socket.remoteAddress });
          res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'failed', retcode: 401 }));
          return;
        }
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
          if (body.length > 8 * 1024 * 1024) req.destroy();
        });
        req.on('end', () => {
          // 先回执再处理：NapCat 对上报有超时要求（api-spec §2.2）。
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', retcode: 0 }));
          try {
            dispatch(JSON.parse(body), 'http-push');
          } catch (err) {
            log?.warn?.('onebot.http.bad-json', { error: err?.message ?? String(err) });
          }
        });
      });
      await new Promise((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(ob.listenPort, ob.listenHost, resolve);
      });
      boundPort = httpServer.address().port;
      log?.info?.('onebot.listen', { mode: 'http-push', addr: `${ob.listenHost}:${boundPort}` });
    }
    started = true;
    return { selfId };
  }

  async function stop() {
    if (wsServer) await wsServer.close();
    if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
    wsServer = null;
    httpServer = null;
    started = false;
  }

  return {
    api,
    start,
    stop,
    onEvent: (fn) => listeners.add(fn),
    get selfId() {
      return selfId;
    },
    /** 实际监听端口（配置为 0 时由内核分配，测试与日志都用它）。 */
    get port() {
      return boundPort;
    },
    health: () => ({
      connected: started,
      mode: ob.mode,
      actionMode,
      port: boundPort,
      selfId: selfId || null,
      lastMeta: lastMetaEvent ? { online: lastMetaEvent.online, good: lastMetaEvent.good } : null,
    }),
  };
}
