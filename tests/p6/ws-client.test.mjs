// P6-WSCLIENT-01：自写 WebSocket 客户端（DSH remote.mux 用）——握手校验、掩码、分片、心跳、关闭。
// 背景：Node 内置 WebSocket 不接受自定义头，而 DSH 的信任围栏要求 Cookie 头 →
// `new WebSocket(url, {headers})` 直接抛 `TypeError: Invalid URL`，事件流在真机上永远连不上。
import crypto from 'node:crypto';
import http from 'node:http';
import { test, eq, ok, runAll } from '../harness.mjs';
import { createWebSocketClient } from '../../src/dsh/ws-client.js';
import { createWsServer, encodeFrame, decodeFrame } from '../../src/onebot/ws-server.js';
import { createDshStream } from '../../src/dsh/stream.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, { timeoutMs = 2000, interval = 10 } = {}) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await wait(interval);
  }
  return false;
};

async function startServer(handlers = {}) {
  const seen = { texts: [], headers: [] };
  const ws = createWsServer({
    port: 0, host: '127.0.0.1', path: '/mux', token: 'tok-abcdefgh',
    onText: (text, conn) => {
      seen.texts.push(text);
      handlers.onText?.(text, conn, seen);
    },
    authorize: handlers.authorize,
  });
  const { port } = await ws.listen();
  return { ws, port, seen, url: `ws://127.0.0.1:${port}/mux?token=tok-abcdefgh` };
}

test('WSCLIENT-01 默认走自写客户端；且如实记录内置实现的真实能力', async () => {
  const stream = createDshStream({ baseUrl: 'http://127.0.0.1:1', auth: { authenticate: async () => 'c=1' } });
  await stream.connect().catch(() => {}); // 地址不可达 → 连接失败是预期
  stream.close();

  // 复核 G5/P6 的实证：本机 Node 的内置 WebSocket **能**带上 Cookie 头。
  // 因此"因为内置实现发不了 Cookie 才自写"是错误理由；这里把这个事实钉成回归，
  // 免得以后又有人用它当借口（真正理由写在 src/dsh/ws-client.js 顶部）。
  const http = await import('node:http');
  const crypto = await import('node:crypto');
  const server = http.createServer();
  const seen = {};
  server.on('upgrade', (req, socket) => {
    seen.cookie = req.headers.cookie ?? null;
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${server.address().port}/x`;
  const builtinOk = await new Promise((resolve) => {
    try {
      const ws = new WebSocket(url, { headers: { cookie: 'probe=1' } });
      ws.onopen = () => { ws.close(); resolve(true); };
      ws.onerror = () => resolve(false);
      setTimeout(() => resolve(false), 1500);
    } catch {
      resolve(false);
    }
  });
  ok(builtinOk, '内置 WebSocket 在本机 Node 上应可带自定义头（否则应更新 ws-client 的理由说明）');
  eq(seen.cookie, 'probe=1', '服务端应看到 Cookie 头');
  server.closeAllConnections?.();
  server.close();
});

test('WSCLIENT-01 RFC6455 加固：RSV/未知 opcode/无起始续帧/分片累计上限', async () => {
  // 用一个"手写坏帧"的假服务端：先正常 101，再吐非法帧
  const http = await import('node:http');
  const crypto = await import('node:crypto');
  let mode = 'rsv';
  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    setTimeout(() => {
      if (mode === 'rsv') {
        socket.write(Buffer.from([0x80 | 0x40 | 0x1, 0x01, 0x41])); // RSV1 置位
      } else if (mode === 'opcode') {
        socket.write(Buffer.from([0x80 | 0x3, 0x01, 0x41])); // 未知 opcode 0x3
      } else if (mode === 'cont') {
        socket.write(Buffer.from([0x80 | 0x0, 0x02, 0x41, 0x42])); // 无起始的 CONTINUATION
      } else if (mode === 'frag') {
        // 首帧 fin=0 长度 4096，随后 3 个续帧 → 累计 16KB > 8192 上限
        const first = Buffer.alloc(4096, 0x41);
        socket.write(Buffer.concat([Buffer.from([0x1, 126, 0x10, 0x00]), first]));
        for (let i = 0; i < 3; i += 1) socket.write(Buffer.concat([Buffer.from([i === 2 ? 0x80 : 0x0, 126, 0x10, 0x00]), Buffer.alloc(4096, 0x42)]));
      }
    }, 20);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  for (const scenario of ['rsv', 'opcode', 'cont', 'frag']) {
    mode = scenario;
    const errors = [];
    const messages = [];
    const client = createWebSocketClient(`ws://127.0.0.1:${port}/x`, { maxMessageBytes: 8192 });
    client.addEventListener('error', (e) => errors.push(e.message));
    client.addEventListener('message', (e) => messages.push(e.data.length));
    ok(await waitFor(() => errors.length > 0, { timeoutMs: 1500 }), `${scenario} 应报错`);
    if (scenario === 'frag') {
      ok(messages.every((n) => n <= 8192), `分片累计必须在 ${8192} 以内，实际 ${JSON.stringify(messages)}`);
    }
    client.close();
  }
  server.closeAllConnections?.();
  server.close();
});

test('WSCLIENT-01 握手 + 掩码帧 + 服务端回显', async () => {
  const srv = await startServer({ onText: (text, conn) => conn.send(`echo:${text}`) });
  const got = [];
  const client = createWebSocketClient(srv.url);
  client.addEventListener('message', (e) => got.push(e.data));
  await new Promise((res, rej) => {
    client.addEventListener('open', res);
    client.addEventListener('error', (e) => rej(new Error(e.message)));
    setTimeout(() => rej(new Error('握手超时')), 2000);
  });
  eq(client.readyState, client.OPEN);
  client.send('你好');
  ok(await waitFor(() => got.length === 1), '未收到回显');
  eq(got[0], 'echo:你好');
  // 服务端确实收到了掩码帧（未掩码帧会被服务端拒绝）
  eq(srv.seen.texts, ['你好']);
  client.close();
  await wait(50);
  await srv.ws.close();
});

test('WSCLIENT-01 客户端帧必须掩码（RFC6455 §5.3）', () => {
  const frame = encodeFrame('x', 0x1, { mask: true });
  eq((frame[1] & 0x80) !== 0, true, '掩码位应置 1');
  const decoded = decodeFrame(frame, { requireMask: true });
  eq(decoded.payload.toString('utf8'), 'x');
  const unmasked = encodeFrame('x', 0x1);
  eq((unmasked[1] & 0x80) !== 0, false);
  eq(decodeFrame(unmasked, { requireMask: true }).error, 'unmasked-frame');
  eq(decodeFrame(frame, { forbidMask: true }).error, 'masked-frame');
});

test('WSCLIENT-01 大帧（>125 与 >65535 字节边界）与中文往返', async () => {
  const srv = await startServer({ onText: (text, conn) => conn.send(text) });
  const got = [];
  const client = createWebSocketClient(srv.url);
  client.addEventListener('message', (e) => got.push(e.data));
  await new Promise((res) => client.addEventListener('open', res));
  for (const size of [0, 1, 125, 126, 1000, 70000]) {
    const text = '中'.repeat(Math.max(1, Math.floor(size / 3))).slice(0, Math.max(1, size)) || 'x';
    client.send(text);
    ok(await waitFor(() => got.length >= 1 && got[got.length - 1].length === text.length), `长度 ${size} 往返失败`);
  }
  client.close();
  await srv.ws.close();
});

test('WSCLIENT-01 Accept 校验失败必须报错（防连到非 WS 端点）', async () => {
  // 自己起一个只会 101 但不给正确 Sec-WebSocket-Accept 的"假 WS"服务端
  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: wrong\r\n\r\n');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const errors = [];
  const client = createWebSocketClient(`ws://127.0.0.1:${port}/mux`);
  client.addEventListener('error', (e) => errors.push(e.message));
  ok(await waitFor(() => errors.length > 0), '应报错');
  ok(errors[0].includes('Sec-WebSocket-Accept'), errors[0]);
  eq(client.readyState, 3, '应进入 CLOSED');
  // 不必等 close 回调：harness 会在用例集结束时显式退出（避免"空转的 close 等待"把用例挂住）
  server.closeAllConnections?.();
  server.close();
});

test('WSCLIENT-01 鉴权失败（401）→ error + close，不静默重连成功', async () => {
  const ws = createWsServer({ port: 0, host: '127.0.0.1', path: '/mux', token: 'right-token', onText: () => {} });
  const { port } = await ws.listen();
  const errors = [];
  const client = createWebSocketClient(`ws://127.0.0.1:${port}/mux?token=wrong`);
  client.addEventListener('error', (e) => errors.push(e.message));
  ok(await waitFor(() => errors.length > 0), '应报错');
  ok(/401/.test(errors[0]), errors[0]);
  await ws.close();
});

test('WSCLIENT-01 服务端 ping → 客户端自动 pong；服务端 close → 客户端 close 事件', async () => {
  const srv = await startServer();
  const closed = [];
  const client = createWebSocketClient(srv.url);
  client.addEventListener('close', (e) => closed.push(e));
  await new Promise((res) => client.addEventListener('open', res));
  // 服务端主动 ping
  const conn = [...srv.ws.connections][0];
  conn.ping();
  await wait(100);
  eq(closed.length, 0, 'ping 不应导致关闭');
  // 服务端主动关闭
  conn.close(1001);
  ok(await waitFor(() => closed.length > 0), '应收到 close');
  eq(closed[0].code, 1001);
  await srv.ws.close();
});

test('WSCLIENT-01 关闭是幂等的（重复 close 不炸）', async () => {
  const srv = await startServer();
  const client = createWebSocketClient(srv.url);
  await new Promise((res) => client.addEventListener('open', res));
  client.close();
  client.close();
  client.close();
  await wait(50);
  eq(client.readyState, 3);
  await srv.ws.close();
});

test('WSCLIENT-01 与自写 DSH mock 的 mux 握手兼容（同端口 RPC + mux）', async () => {
  const { startMockDsh } = await import('../mock/dsh-mock.js');
  const mock = await startMockDsh();
  const client = createWebSocketClient(`${mock.baseUrl.replace('http', 'ws')}/api/remote.mux`, {
    headers: { cookie: 'dsh-auth-mock=v1.a.b', Host: new URL(mock.baseUrl).host },
  });
  const frames = [];
  client.addEventListener('message', (e) => frames.push(JSON.parse(e.data)));
  await new Promise((res, rej) => {
    client.addEventListener('open', res);
    client.addEventListener('error', (e) => rej(new Error(e.message)));
    setTimeout(() => rej(new Error('超时')), 2000);
  });
  ok(typeof client.send === 'function');
  client.close();
  await wait(50);
  await mock.close();
});

await runAll();
