// P1-WS-01/02：反向 WS 服务端握手、鉴权、帧编解码与安全反例。
import { test, eq, ok, waitFor, sleep, runAll } from '../harness.mjs';
import { createWsServer, encodeFrame, decodeFrame } from '../../src/onebot/ws-server.js';
import { connectMockWs, connectRawWs } from '../mock/onebot-mock.js';

const TOKEN = 'inbound-token-abcdef0123456789';

function startServer(over = {}) {
  const received = [];
  const opened = [];
  const closed = [];
  const server = createWsServer({
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    heartbeatMs: 0,
    onText: (text, conn) => received.push({ text, conn: conn.id }),
    onOpen: (conn) => opened.push(conn.id),
    onClose: (conn, code) => closed.push({ conn: conn.id, code }),
    ...over,
  });
  return { server, received, opened, closed };
}

async function withServer(fn, over) {
  const ctx = startServer(over);
  const addr = await ctx.server.listen();
  try {
    await fn({ ...ctx, port: addr.port });
  } finally {
    await ctx.server.close();
  }
}

test('WS-02 帧编解码往返（含 126/65536 边界长度）', () => {
  for (const size of [0, 1, 125, 126, 65535, 70000]) {
    const payload = 'x'.repeat(size);
    const frame = encodeFrame(payload, 0x1);
    const decoded = decodeFrame(frame);
    ok(decoded, `size=${size} 解码失败`);
    eq(decoded.payload.toString('utf8'), payload, `size=${size} 载荷不一致`);
    eq(decoded.opcode, 0x1);
    eq(decoded.fin, true);
  }
  eq(decodeFrame(Buffer.from([0x81])), null, '半个头应返回 null');
});

test('WS-01 握手成功 + 文本帧往返（正确令牌）', async () => {
  await withServer(async ({ port, received }) => {
    const client = connectMockWs({ port, token: TOKEN });
    await client.open();
    client.send({ post_type: 'meta_event', meta_event_type: 'lifecycle' });
    await waitFor(() => received.length === 1, { message: '服务端未收到帧' });
    eq(JSON.parse(received[0].text).post_type, 'meta_event');
    client.close();
  });
});

test('WS-01 令牌错误 → 401 且不升级', async () => {
  await withServer(async ({ port }) => {
    const raw = connectRawWs({ port, token: 'wrong-token' });
    const handshake = await raw.handshake();
    ok(handshake.startsWith('HTTP/1.1 401'), `期望 401，实际：${handshake.split('\r\n')[0]}`);
    raw.close();
  });
});

test('WS-01 路径不对 → 404', async () => {
  await withServer(async ({ port }) => {
    const raw = connectRawWs({ port, path: '/nope', token: TOKEN });
    const handshake = await raw.handshake();
    ok(handshake.startsWith('HTTP/1.1 404'), `期望 404，实际：${handshake.split('\r\n')[0]}`);
    raw.close();
  });
});

test('WS-01 未掩码的客户端帧必须被拒（close 1002）', async () => {
  await withServer(async ({ port, received, closed }) => {
    const raw = connectRawWs({ port, token: TOKEN });
    const handshake = await raw.handshake();
    ok(handshake.startsWith('HTTP/1.1 101'), '握手应成功');
    raw.rawFrame('{"post_type":"meta_event"}', { masked: false });
    await waitFor(() => closed.length === 1, { message: '未触发关闭' });
    eq(received.length, 0, '未掩码帧不得进入业务回调');
    raw.close();
  });
});

test('WS-02 分片帧重组后回调一次', async () => {
  await withServer(async ({ port, received }) => {
    const raw = connectRawWs({ port, token: TOKEN });
    await raw.handshake();
    // 手工分片：第一片 FIN=0 opcode=TEXT，第二片 FIN=1 opcode=CONT
    const part1 = Buffer.from('{"post_type":', 'utf8');
    const part2 = Buffer.from('"meta_event"}', 'utf8');
    const mask = Buffer.from([9, 9, 9, 9]);
    const mk = (buf, fin, opcode) => {
      const header = Buffer.alloc(6);
      header[0] = (fin ? 0x80 : 0) | opcode;
      header[1] = 0x80 | buf.length;
      mask.copy(header, 2);
      const out = Buffer.from(buf);
      for (let i = 0; i < out.length; i += 1) out[i] ^= mask[i % 4];
      return Buffer.concat([header, out]);
    };
    raw.socket.write(mk(part1, false, 0x1));
    raw.socket.write(mk(part2, true, 0x0));
    await waitFor(() => received.length === 1, { message: '分片未重组' });
    eq(JSON.parse(received[0].text).post_type, 'meta_event');
    raw.close();
  });
});

test('WS-02 超大消息 → 关闭（1009），不进业务', async () => {
  await withServer(async ({ port, received, closed }) => {
    const raw = connectRawWs({ port, token: TOKEN });
    await raw.handshake();
    const big = `{"x":"${'y'.repeat(4096)}"}`;
    raw.rawFrame(big, { masked: true });
    await waitFor(() => closed.length === 1, { message: '超限未关闭' });
    eq(received.length, 0);
    raw.close();
  }, { maxMessageBytes: 1024 });
});

test('WS-02 非法 JSON 帧被记录但不崩（业务回调收到原文）', async () => {
  await withServer(async ({ port, received }) => {
    const client = connectMockWs({ port, token: TOKEN });
    await client.open();
    client.send('not-json');
    await waitFor(() => received.length === 1, { message: '回调未触发' });
    eq(received[0].text, 'not-json', '服务端只负责解帧，JSON 解析交给上层');
    client.close();
  });
});

test('WS-02 心跳：不回应 ping 的连接在两次心跳后被断开', async () => {
  await withServer(async ({ port, closed }) => {
    const raw = connectRawWs({ port, token: TOKEN });
    await raw.handshake();
    await waitFor(() => closed.length === 1, { timeoutMs: 2000, message: '未因心跳超时断开' });
    raw.close();
  }, { heartbeatMs: 40 });
});

test('WS-02 心跳：正常客户端（自动 pong）不会被误断', async () => {
  await withServer(async ({ port, closed, received }) => {
    const client = connectMockWs({ port, token: TOKEN });
    await client.open();
    const before = closed.length;
    await sleep(200); // > 4 个心跳周期
    client.send({ post_type: 'meta_event', meta_event_type: 'heartbeat' });
    await waitFor(() => received.length === 1, { message: '连接被误断或事件未到达' });
    eq(closed.length, before, '正常客户端不应被断开');
    client.close();
  }, { heartbeatMs: 40 });
});

await runAll();
