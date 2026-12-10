// 零依赖 WebSocket **客户端**（握手 + RFC6455 帧），给 DSH 的 `/api/remote.mux` 用。
//
// 为什么保留自写客户端（**修正过的理由**）：
//   本机 Node v22.22.1 实测 `new WebSocket(url, { headers: { cookie, Host } })` **可以**发出 Cookie，
//   所以"内置实现发不了 Cookie"的说法是错的（G5/P6 复核已证伪，原先的测试标题也是错的）。
//   保留自写实现的理由是"可控性"而不是"能力"：
//     · 明确按 RFC6455 校验 Upgrade/Sec-WebSocket-Accept/RSV/opcode，并对**分片累计长度**设上限；
//     · 自己决定 ping/pong、关闭码回显与超时，不受 undici 版本行为变化影响；
//     · 与 `stream.js` 的接口（open/message/error/close + send/close）一一对应，可离线测试。
//   客户端帧必须**掩码**（RFC6455 §5.3，服务端会拒未掩码帧），复用 ws-server 的
//   `encodeFrame(payload, opcode, {mask:true})` 与 `decodeFrame`。
import http from 'node:http';
import https from 'node:https';
import { randomBytes, createHash } from 'node:crypto';
import { encodeFrame, decodeFrame } from '../onebot/ws-server.js';

const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };
const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

/**
 * 与 WHATWG WebSocket 形状兼容的最小客户端（stream.js 只用 open/message/error/close + send/close）。
 * @param {string} url ws:// 或 wss://
 * @param {{headers?:object, timeoutMs?:number, maxMessageBytes?:number, log?:object}} opts
 */
export function createWebSocketClient(url, opts = {}) {
  const { headers = {}, timeoutMs = 15000, maxMessageBytes = 8 * 1024 * 1024 } = opts;
  const listeners = { open: new Set(), message: new Set(), error: new Set(), close: new Set() };
  const parsed = new URL(url);
  const secure = parsed.protocol === 'wss:';
  const key = randomBytes(16).toString('base64');
  let readyState = CONNECTING;
  let socket = null;
  let buffer = Buffer.alloc(0);
  let fragment = null;
  let closedNotified = false;

  const emit = (kind, ev) => {
    for (const fn of listeners[kind]) {
      try {
        fn(ev);
      } catch {
        /* 监听器异常不影响连接 */
      }
    }
  };
  const closeWith = (ev) => {
    if (closedNotified) return;
    closedNotified = true;
    readyState = CLOSED;
    emit('close', ev);
  };

  const client = {
    get readyState() {
      return readyState;
    },
    get OPEN() {
      return OPEN;
    },
    addEventListener(kind, fn) {
      listeners[kind]?.add(fn);
    },
    removeEventListener(kind, fn) {
      listeners[kind]?.delete(fn);
    },
    send(data) {
      if (readyState !== OPEN || !socket) return false;
      // Buffer → 二进制帧（部分 WS 服务端使用二进制 JSON 帧）；字符串 → 文本帧。
      const opcode = Buffer.isBuffer(data) ? OP.BINARY : OP.TEXT;
      socket.write(encodeFrame(data, opcode, { mask: true }));
      return true;
    },
    close(code = 1000, reason = '') {
      if (readyState === CLOSED || !socket) {
        closeWith({ code, reason, wasClean: true });
        return;
      }
      readyState = CLOSING;
      const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
      payload.writeUInt16BE(code, 0);
      payload.write(reason, 2);
      socket.write(encodeFrame(payload, OP.CLOSE, { mask: true }));
      socket.end();
      setTimeout(() => socket?.destroy(), 1000).unref?.();
    },
  };

  let fragmentBytes = 0;
  const request = (secure ? https : http).request({
    // http(s).request 只接受 http/https 协议（上面已按 wss 选过模块）
    protocol: secure ? 'https:' : 'http:',
    hostname: parsed.hostname,
    port: parsed.port || (secure ? 443 : 80),
    path: `${parsed.pathname}${parsed.search}`,
    method: 'GET',
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
      ...headers,
    },
    timeout: timeoutMs,
  });

  const fail = (err) => {
    emit('error', { message: err?.message ?? String(err) });
    closeWith({ code: 1006, reason: String(err?.message ?? err), wasClean: false });
  };

  request.on('upgrade', (res, sock, head) => {
    // RFC6455 §4.1：Upgrade 必须是 websocket（`h2c` 之类的"等价升级"不接受）
    if (String(res.headers.upgrade ?? '').toLowerCase() !== 'websocket') {
      sock.destroy();
      fail(new Error(`Upgrade 头不是 websocket：${res.headers.upgrade}`));
      return;
    }
    // RFC6455 §4.1：必须校验 Sec-WebSocket-Accept（防止连到了非 WS 端点还当成功）
    const expected = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    if (res.headers['sec-websocket-accept'] !== expected) {
      sock.destroy();
      fail(new Error('Sec-WebSocket-Accept 校验失败'));
      return;
    }
    socket = sock;
    readyState = OPEN;
    socket.setNoDelay?.(true);
    if (head && head.length > 0) buffer = Buffer.concat([buffer, head]);
    emit('open', {});
    consume();
  });
  request.on('response', (res) => {
    fail(new Error(`upgrade 被拒：HTTP ${res.statusCode}`));
    res.resume();
  });
  request.on('timeout', () => {
    request.destroy(new Error('握手超时'));
  });
  request.on('error', fail);
  request.end();

  function consume() {
    while (readyState === OPEN || readyState === CLOSING) {
      // 客户端视角：**服务端**帧不得掩码；返回 null 表示数据还不够一帧
      const frame = decodeFrame(buffer, { forbidMask: true, maxLength: maxMessageBytes });
      if (!frame) return;
      if (frame.error) {
        fail(new Error(`帧解析失败：${frame.error}`));
        return;
      }
      buffer = buffer.subarray(frame.consumed);
      // RFC6455 §5.2：RSV 位必须为 0（没有协商扩展）；未知 opcode 直接断链。
      if (frame.rsv !== 0) {
        fail(new Error(`收到带 RSV 位的帧（rsv=${frame.rsv}），未协商扩展`));
        return;
      }
      if (![OP.CONT, OP.TEXT, OP.BINARY, OP.CLOSE, OP.PING, OP.PONG].includes(frame.opcode)) {
        fail(new Error(`未知 opcode 0x${frame.opcode.toString(16)}`));
        return;
      }
      // 分片累计上限：**用"拼接后的大小"判定**（先前是先判后拼，2×8192 恰好漏过）
      const projected = fragmentBytes + frame.payload.length;
      if ((frame.opcode === OP.CONT || !frame.fin) && projected > maxMessageBytes) {
        fail(new Error(`分片消息超过上限 ${maxMessageBytes} 字节（累计 ${projected}）`));
        return;
      }
      if (frame.opcode === OP.TEXT || frame.opcode === OP.BINARY) {
        const text = frame.payload.toString('utf8');
        if (frame.fin) {
          emit('message', { data: text });
          fragment = null;
          fragmentBytes = 0;
        } else {
          fragment = fragment === null ? text : fragment + text;
          fragmentBytes = Buffer.byteLength(fragment);
        }
      } else if (frame.opcode === OP.CONT) {
        if (fragment === null) {
          // 没有起始帧的续帧是非法的（曾被静默接受）
          fail(new Error('收到没有起始帧的 CONTINUATION 帧'));
          return;
        }
        fragment += frame.payload.toString('utf8');
        fragmentBytes = Buffer.byteLength(fragment);
        if (frame.fin) {
          emit('message', { data: fragment });
          fragment = null;
          fragmentBytes = 0;
          continue;
        }
      } else if (frame.opcode === OP.PING) {
        socket.write(encodeFrame(frame.payload, OP.PONG, { mask: true }));
      } else if (frame.opcode === OP.CLOSE) {
        const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005;
        socket.write(encodeFrame(frame.payload.subarray(0, 2), OP.CLOSE, { mask: true }));
        socket.end();
        closeWith({ code, reason: '', wasClean: true });
        return;
      }
    }
  }

  const onData = (chunk) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    consume();
  };
  request.on('upgrade', (_res, sock) => {
    sock.on('data', onData);
    sock.on('end', () => closeWith({ code: 1006, reason: 'socket end', wasClean: false }));
    sock.on('close', () => closeWith({ code: 1006, reason: 'socket close', wasClean: !closedNotified ? false : true }));
    sock.on('error', fail);
  });

  return client;
}
