// 离线 mock OneBot：HTTP API 服务端（出站对象）+ WS 连接工具（入站客户端）。
// 不联网、不接触真实 NapCat；所有动作调用被记录，供断言"调用了几次/发了什么"。
import http from 'node:http';
import net from 'node:net';
import { randomUUID } from 'node:crypto';

/**
 * 启动 mock OneBot HTTP API。
 * @param {{port?:number, token?:string, selfId?:string, failMode?: 'none'|'401'|'retcode'|'500'|'hang'}} opts
 */
export async function startMockOneBot(opts = {}) {
  const token = opts.token ?? 'mock-token-0123456789abcdef';
  const selfId = opts.selfId ?? '10001';
  const calls = [];
  const state = { failMode: opts.failMode ?? 'none', failAction: opts.failAction ?? null };

  const server = http.createServer((req, res) => {
    const action = (req.url ?? '/').replace(/^\//, '').split('?')[0];
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const auth = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      const params = body ? JSON.parse(body) : {};
      calls.push({ action, params, auth });
      const failing = state.failMode !== 'none' && (state.failAction == null || state.failAction === action);
      if (auth !== token) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'failed', retcode: 1403 }));
        return;
      }
      if (failing && state.failMode === '401') {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'failed', retcode: 1403 }));
        return;
      }
      if (failing && state.failMode === '500') {
        res.writeHead(500, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      if (failing && state.failMode === 'retcode') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'failed', retcode: 1404, wording: 'mock failure' }));
        return;
      }
      if (failing && state.failMode === 'hang') return; // 不回应 → 触发超时

      const data = (() => {
        switch (action) {
          case 'get_login_info':
            return { user_id: Number(selfId), nickname: 'mock-bot' };
          case 'get_status':
            return { online: true, good: true, stat: {} };
          case 'send_group_msg':
            return { message_id: Math.floor(Math.random() * 100000) };
          case 'send_private_msg':
            return { message_id: Math.floor(Math.random() * 100000) };
          case 'get_group_msg_history':
            return { messages: [{ message_id: 1, raw_message: 'hi' }] };
          case 'get_group_member_info':
            return { user_id: params.user_id, nickname: 'mock-user', role: 'member' };
          case 'get_group_list':
            return [{ group_id: 20001, group_name: 'mock-group' }];
          default:
            return {};
        }
      })();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', retcode: 0, data }));
    });
  });
  await new Promise((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    selfId,
    calls,
    setFailMode: (mode, action = null) => {
      state.failMode = mode;
      state.failAction = action;
    },
    callsTo: (action) => calls.filter((c) => c.action === action),
    // 必须主动断开 keep-alive 连接：`server.close()` 只停止接受新连接，会一直等现有连接结束
  // （undici 的连接池默认保持几分钟），测试会因此挂住。
  close: () => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }),
  };
}

/** 用全局 WebSocket（自动掩码）连到桥接的反向 WS 服务端。 */
export function connectMockWs({ port, host = '127.0.0.1', path = '/onebot', token }) {
  const url = `ws://${host}:${port}${path}?token=${encodeURIComponent(token)}`;
  const ws = new WebSocket(url);
  const received = [];
  ws.addEventListener('message', (ev) => received.push(ev.data));
  return {
    ws,
    received,
    open: () => new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', (err) => reject(new Error(`ws error: ${err?.message ?? 'unknown'}`)), { once: true });
      ws.addEventListener('close', (ev) => reject(new Error(`ws closed before open: ${ev.code}`)), { once: true });
    }),
    send: (obj) => ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)),
    close: () => ws.close(),
  };
}

/**
 * 原始 TCP 版 WS 客户端：用于发**未掩码**帧等反例（全局 WebSocket 会自动掩码，做不到）。
 * 只实现握手 + 发送原始帧，够测试用。
 */
export function connectRawWs({ port, host = '127.0.0.1', path = '/onebot', token }) {
  const key = Buffer.from(randomUUID()).toString('base64');
  const socket = net.connect(port, host);
  const state = { handshake: '', handshakeDone: false, received: Buffer.alloc(0), errors: [] };
  socket.on('error', (err) => {
    state.errors.push(err.code ?? err.message);
  });
  socket.on('data', (chunk) => {
    if (!state.handshakeDone) {
      state.handshake += chunk.toString('latin1');
      if (state.handshake.includes('\r\n\r\n')) {
        state.handshakeDone = true;
        state.received = Buffer.from(chunk.subarray(state.handshake.indexOf('\r\n\r\n') + 4));
      }
      return;
    }
    state.received = Buffer.concat([state.received, chunk]);
  });
  return {
    socket,
    state,
    handshake: () => new Promise((resolve, reject) => {
      socket.write(
        `GET ${path}?token=${encodeURIComponent(token)} HTTP/1.1\r\n` +
        `Host: ${host}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
      const deadline = Date.now() + 3000;
      const poll = () => {
        if (state.handshakeDone) return resolve(state.handshake);
        if (Date.now() > deadline) return reject(new Error('handshake timeout'));
        setTimeout(poll, 20);
      };
      poll();
    }),
    /** 写一个原始帧（masked=false 时故意违反 RFC，用于反例）。支持 7/16/64 位长度。 */
    rawFrame: (payload, { opcode = 0x1, masked = true, fin = true } = {}) => {
      const data = Buffer.from(payload, 'utf8');
      const len = data.length;
      let header;
      if (len < 126) {
        header = Buffer.alloc(2);
        header[1] = len;
      } else if (len < 65536) {
        header = Buffer.alloc(4);
        header[1] = 126;
        header.writeUInt16BE(len, 2);
      } else {
        header = Buffer.alloc(10);
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
      }
      header[0] = (fin ? 0x80 : 0) | opcode;
      const mask = masked ? Buffer.from([1, 2, 3, 4]) : null;
      if (masked) {
        // RFC6455 顺序：byte0 | byte1(len|0x80) | 扩展长度 | mask | payload
        header[1] |= 0x80;
        const out = Buffer.from(data);
        for (let i = 0; i < out.length; i += 1) out[i] ^= mask[i % 4];
        socket.write(Buffer.concat([header, mask, out]));
      } else {
        socket.write(Buffer.concat([header, data]));
      }
    },
    close: () => socket.destroy(),
  };
}
