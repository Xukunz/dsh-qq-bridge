import { randomBytes } from 'node:crypto';
// 最小 RFC6455 WebSocket **服务端**（反向 WS 模式用）。
//
// Node 只内置 WebSocket 客户端，没有服务端实现，而桥接要接收 NapCat 的
// `websocketClients` 连接，所以这里实现协议子集：
//   · 握手（Sec-WebSocket-Accept）、路径与令牌/自定义授权校验（fail-closed）
//   · 文本/二进制帧、分片重组、ping/pong、close（**回显对端状态码**）
//   · 客户端帧**必须掩码**（否则 1002）；控制帧 FIN=1 且载荷 ≤125；长度必须最短编码
//   · **声明长度在头解析阶段就与上限比较**（防止只发头就无限灌数据撑爆内存）
//   · 心跳：服务端主动 ping，连续两次未收到 pong 即断开
//   · `end`/`close`/`error` 都会走到 finish（硬断不泄漏连接对象）
// 不支持：扩展协商（permessage-deflate）、RSV 位、子协议。
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_CONTROL_PAYLOAD = 125;
const OP = { CONT: 0x0, TEXT: 0x1, BIN: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };
const HEADER_MAX_BYTES = 14; // 2 + 8（64 位长度）+ 4（掩码）
const EMPTY = Buffer.alloc(0);

function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** 编码一个服务端帧（不掩码）。 */
/**
 * 编码一帧。
 * @param {Buffer|string} payload
 * @param {number} opcode
 * @param {{mask?:boolean}} [opts] `mask:true` 生成**客户端**帧（RFC6455 §5.3 要求客户端必须掩码）
 */
export function encodeFrame(payload, opcode = OP.TEXT, opts = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = data.length;
  const maskBit = opts.mask ? 0x80 : 0;
  const maskLen = opts.mask ? 4 : 0;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2 + maskLen);
    header[1] = maskBit | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4 + maskLen);
    header[1] = maskBit | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10 + maskLen);
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  if (!opts.mask) return Buffer.concat([header, data]);
  const key = randomBytes(4);
  key.copy(header, header.length - 4);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) masked[i] = data[i] ^ key[i % 4];
  return Buffer.concat([header, masked]);
}

/**
 * 从缓冲区头部尝试解析一帧；不足则返回 null。
 * @param {Buffer} buffer
 * @param {{maxLength?: number}} opts `maxLength`：声明长度超过即拒绝（头解析阶段，不缓冲数据）
 */
export function decodeFrame(buffer, opts = {}) {
  const maxLength = opts.maxLength ?? Number.MAX_SAFE_INTEGER;
  if (buffer.length < 2) return null;
  const fin = (buffer[0] & 0x80) !== 0;
  const rsv = buffer[0] & 0x70;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let length = buffer[1] & 0x7f;
  let offset = 2;
  let minimal = true;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
    if (length < 126) minimal = false;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    const big = buffer.readBigUInt64BE(2);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return { error: 'too-large' };
    length = Number(big);
    offset = 10;
    if (length < 65536) minimal = false;
  }
  if (!minimal) return { error: 'non-minimal-length' };
  if (opts.requireMask === true && !masked) return { error: 'unmasked-frame' };
  if (opts.forbidMask === true && masked) return { error: 'masked-frame' };
  if (length > maxLength) return { error: 'too-large' };
  const isControl = opcode === OP.CLOSE || opcode === OP.PING || opcode === OP.PONG;
  if (isControl && (length > MAX_CONTROL_PAYLOAD || !fin)) return { error: 'bad-control-frame' };
  let maskKey = null;
  if (masked) {
    if (buffer.length < offset + 4) return null;
    maskKey = buffer.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buffer.length < offset + length) return null;
  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (masked) for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i % 4];
  return { fin, rsv, opcode, masked, payload, consumed: offset + length };
}

/**
 * 创建反向 WS 服务端。
 * @param {{host?:string, port:number, path?:string, token?:string, authorize?:Function,
 *          maxMessageBytes?:number, heartbeatMs?:number, onText:(text:string, conn:object)=>void,
 *          onOpen?:(conn:object)=>void, onClose?:(conn:object, code:number)=>void, log?:object}} opts
 */
export function createWsServer(opts) {
  const {
    host = '127.0.0.1',
    port,
    path: wsPath = '/onebot',
    token,
    authorize,
    maxMessageBytes = 8 * 1024 * 1024,
    heartbeatMs = 30000,
    onText,
    onOpen,
    onClose,
    log,
  } = opts;
  if (!token && typeof authorize !== 'function') {
    throw new Error('createWsServer: 必须提供 token 或 authorize（不允许无鉴权服务端）');
  }
  const connections = new Set();

  // 可以复用外部 HTTP server（真实 DSH 就是 HTTP + WS 同端口；
  // 测试里 mock DSH 也用同一个 server 挂 RPC 与 mux，避免端口语义与线上不一致）。
  const external = opts.server ?? null;
  const server = external ?? http.createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found\n');
  });

  const upgradeHandler = (req, socket) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const deny = (code, message) => {
      socket.write(`HTTP/1.1 ${code} ${message}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      log?.warn?.('onebot.ws.reject', { reason: message, path: url.pathname });
    };
    if (url.pathname !== wsPath) return deny(404, 'Not Found');
    if (typeof authorize === 'function') {
      const verdict = authorize(req, url);
      const okAuth = verdict === true || verdict?.ok === true;
      if (!okAuth) return deny(verdict?.code ?? 401, verdict?.message ?? 'Unauthorized');
    } else {
      const provided = url.searchParams.get('token') ?? (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      if (!provided || !safeEqual(provided, token)) return deny(401, 'Unauthorized');
    }
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || !key) return deny(400, 'Bad Request');
    if (req.headers['sec-websocket-version'] !== '13') return deny(426, 'Upgrade Required');

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
    );
    socket.setNoDelay(true);

    let finished = false;
    const conn = {
      id: `${req.socket.remoteAddress}:${req.socket.remotePort}`,
      closed: false,
      send: (text) => !conn.closed && socket.write(encodeFrame(text, OP.TEXT)),
      ping: () => !conn.closed && socket.write(encodeFrame(Buffer.alloc(0), OP.PING)),
      /** 发 close 帧（回显给定码）并结束连接。 */
      close: (code = 1000) => {
        if (conn.closed) return;
        const payload = Buffer.alloc(2);
        payload.writeUInt16BE(code, 0);
        socket.write(encodeFrame(payload, OP.CLOSE));
        socket.end();
      },
    };
    connections.add(conn);
    log?.info?.('onebot.ws.open', { conn: conn.id });
    onOpen?.(conn);

    let buffer = Buffer.alloc(0);
    let fragments = [];
    let fragmentBytes = 0;
    let fragmentOpcode = null;
    let missedPongs = 0;
    const timer = heartbeatMs > 0
      ? setInterval(() => {
          if (missedPongs >= 2) {
            log?.warn?.('onebot.ws.heartbeat-timeout', { conn: conn.id });
            conn.close(1001);
            return;
          }
          missedPongs += 1;
          conn.ping();
        }, heartbeatMs)
      : null;
    timer?.unref?.();

    function hardStop(code, reason) {
      log?.warn?.('onebot.ws.protocol-error', { conn: conn.id, reason });
      conn.close(code);
    }

    function finish(code, echoPeer = false) {
      if (finished) return;
      finished = true;
      conn.closed = true;
      connections.delete(conn);
      if (timer) clearInterval(timer);
      if (echoPeer) {
        // RFC6455：收到 close 应先回 close（回显对端码，保留码除外）。
        const reply = code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code) ? code : 1000;
        try {
          const payload = Buffer.alloc(2);
          payload.writeUInt16BE(reply, 0);
          socket.write(encodeFrame(payload, OP.CLOSE));
        } catch {
          /* 对端已走 */
        }
        socket.end();
      }
      log?.info?.('onebot.ws.close', { conn: conn.id, code });
      onClose?.(conn, code);
    }

    socket.on('data', (chunk) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      let offset = 0;
      for (;;) {
        const frame = decodeFrame(buffer.subarray(offset), { maxLength: Math.max(maxMessageBytes, MAX_CONTROL_PAYLOAD) });
        if (!frame) break;
        if (frame.error) {
          hardStop(frame.error === 'too-large' ? 1009 : 1002, frame.error);
          return;
        }
        // 用偏移消费（零拷贝）：整段 Buffer.from 会在批量小帧时把吞吐拉低近一个数量级（P1 复核 R2）。
        offset += frame.consumed;
        if (frame.rsv !== 0) return hardStop(1002, 'rsv-set');
        if (!frame.masked) return hardStop(1002, 'unmasked-client-frame');

        if (frame.opcode === OP.CLOSE) {
          const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1000;
          finish(code, true);
          return;
        }
        if (frame.opcode === OP.PING) {
          socket.write(encodeFrame(frame.payload, OP.PONG));
          continue;
        }
        if (frame.opcode === OP.PONG) {
          missedPongs = 0;
          continue;
        }
        if (frame.opcode === OP.TEXT || frame.opcode === OP.BIN) {
          if (fragmentOpcode !== null) return hardStop(1002, 'data-frame-during-fragmentation');
          if (frame.payload.length > maxMessageBytes) return hardStop(1009, 'message-too-large');
          if (frame.fin) {
            if (frame.payload.length > 0) onText(frame.payload.toString('utf8'), conn);
            continue;
          }
          fragmentOpcode = frame.opcode;
          fragments = [frame.payload];
          fragmentBytes = frame.payload.length;
          continue;
        }
        if (frame.opcode === OP.CONT) {
          if (fragmentOpcode === null) return hardStop(1002, 'continuation-without-start');
          if (fragmentBytes + frame.payload.length > maxMessageBytes) return hardStop(1009, 'fragmented-message-too-large');
          fragments.push(frame.payload);
          fragmentBytes += frame.payload.length;
          if (frame.fin) {
            const payload = Buffer.concat(fragments);
            fragmentOpcode = null;
            fragments = [];
            fragmentBytes = 0;
            if (payload.length > 0) onText(payload.toString('utf8'), conn);
          }
          continue;
        }
        return hardStop(1003, `unsupported-opcode-${frame.opcode}`);
      }
      if (offset === buffer.length) {
        buffer = EMPTY;
      } else if (offset > 0) {
        buffer = buffer.subarray(offset); // 视图，不复制；下一个 chunk 到达时会被 concat 替换
      }
      // 防御性上限：正常情况下声明长度已在上限内被拒，这里兜住"声明合法但一直不到齐"的极慢灌包。
      if (buffer.length > maxMessageBytes + HEADER_MAX_BYTES) {
        hardStop(1009, 'buffered-too-large');
      }
    });

    socket.on('close', () => finish(1006));
    socket.on('end', () => {
      // 半开连接：对端发了 FIN 但 socket 不会自己 close → 主动收尾（否则连接对象泄漏）。
      finish(1006);
      socket.destroy();
    });
    socket.on('error', (err) => {
      log?.warn?.('onebot.ws.socket-error', { conn: conn.id, error: err.message });
      finish(1006);
    });
  };
  server.on('upgrade', upgradeHandler);

  return {
    server,
    connections,
    listen: () => new Promise((resolve, reject) => {
      if (external) {
        const addr = external.address();
        if (addr && typeof addr === 'object') return resolve({ host: addr.address, port: addr.port });
        return reject(new Error('外部 server 尚未 listen'));
      }
      server.once('error', reject);
      server.listen(port, host, () => {
        const addr = server.address();
        resolve({ host: addr.address, port: addr.port });
      });
    }),
    close: () => new Promise((resolve) => {
      for (const conn of connections) conn.close(1001);
      // **所有权**：外部传入的 server 由调用方负责关闭（P1 复核 R8：这里曾把调用方的
      // HTTP server 一起关掉，mock DSH 因此无法继续服务其它端点）。
      if (external) {
        server.removeListener('upgrade', upgradeHandler);
        return resolve();
      }
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

export { OP as WS_OPCODES, MAX_CONTROL_PAYLOAD, HEADER_MAX_BYTES };
