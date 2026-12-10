// P3-MCP-01：MCP stdio server 框架一致性（握手/列表/调用/错误码/帧洁净）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, runAll } from '../harness.mjs';
import { createMcpServer, DEFAULT_PROTOCOL_VERSION } from '../../src/mcp/server.js';

const ROOT = path.resolve(import.meta.dirname, '../..');

// 把内联工具集写成临时 server 脚本，用子进程走真实 stdio 帧
const tmpServer = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-srv-'));
  const file = path.join(dir, 'server.mjs');
  fs.writeFileSync(file, `
import { createMcpServer } from ${JSON.stringify(path.join(ROOT, 'src/mcp/server.js'))};
const server = createMcpServer({
  name: 'test-server', version: '0.0.1',
  tools: [
    { name: 'echo', description: 'echo back', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      handler: ({ text }) => ({ text: 'echo:' + text }) },
    { name: 'boom', description: 'always throws', inputSchema: { type: 'object', properties: {} },
      handler: () => { const e = new Error('kaput'); e.code = 'BACKEND_TIMEOUT'; throw e; } },
  ],
});
server.serve();
`);
  return file;
};

const spawnClient = async () => {
  const { createMcpClient } = await import('../mock/mcp-client.mjs');
  return createMcpClient(tmpServer());
};

test('MCP-01 握手：回显客户端协议版本 + 声明 tools 能力 + serverInfo', async () => {
  const c = await spawnClient();
  const res = await c.initialize('2025-11-25');
  eq(res.jsonrpc, '2.0');
  eq(res.result.protocolVersion, '2025-11-25');
  eq(res.result.capabilities.tools.listChanged, false);
  eq(res.result.serverInfo.name, 'test-server');
  eq(res.result.serverInfo.version, '0.0.1');
  await c.close();
});

test('MCP-01 握手：非法/缺失协议版本回落到默认值', async () => {
  const c = await spawnClient();
  const res = await c.request('initialize', { protocolVersion: 'nonsense', capabilities: {} });
  eq(res.result.protocolVersion, DEFAULT_PROTOCOL_VERSION);
  await c.close();
});

test('MCP-01 tools/list：返回 name/description/inputSchema', async () => {
  const c = await spawnClient();
  await c.initialize();
  const res = await c.listTools();
  const names = res.result.tools.map((t) => t.name).sort();
  eq(names, ['boom', 'echo']);
  const echo = res.result.tools.find((t) => t.name === 'echo');
  eq(echo.inputSchema.required, ['text']);
  eq(echo.inputSchema.additionalProperties, false);
  await c.close();
});

test('MCP-01 tools/call：成功结果为 content[].text', async () => {
  const c = await spawnClient();
  await c.initialize();
  const res = await c.callTool('echo', { text: 'hi' });
  eq(res.result.content, [{ type: 'text', text: 'echo:hi' }]);
  eq(res.result.isError, undefined);
  await c.close();
});

test('MCP-01 工具抛错 → isError:true 的结构化结果（不是协议错误）', async () => {
  const c = await spawnClient();
  await c.initialize();
  const res = await c.callTool('boom', {});
  ok(!res.error, '不应是 JSON-RPC 错误');
  eq(res.result.isError, true);
  const payload = JSON.parse(res.result.content[0].text);
  eq(payload.ok, false);
  eq(payload.error.code, 'BACKEND_TIMEOUT');
  eq(payload.error.message, 'kaput');
  await c.close();
});

test('MCP-01 未知工具 → -32602；未知方法 → -32601；坏参数 → -32602', async () => {
  const c = await spawnClient();
  await c.initialize();
  const unknownTool = await c.callTool('nope', {});
  eq(unknownTool.error.code, -32602);
  const unknownMethod = await c.request('does/not/exist', {});
  eq(unknownMethod.error.code, -32601);
  const badArgs = await c.callTool('echo', {});
  eq(badArgs.error.code, -32602);
  ok(badArgs.error.message.includes('text'), `应指出缺哪个参数：${badArgs.error.message}`);
  const wrongType = await c.callTool('echo', { text: 42 });
  eq(wrongType.error.code, -32602);
  await c.close();
});

test('MCP-01 schema 声明即执行：additionalProperties/enum/pattern/min 必须生效且字段被收敛', async () => {
  const { createMcpServer: createServer } = await import('../../src/mcp/server.js');
  const seen = [];
  const server = createServer({
    name: 'schema-server', version: '1',
    tools: [{
      name: 'strict',
      description: 'strict schema',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string', pattern: '^(group|private):\\d+$' },
          limit: { type: 'integer', minimum: 1, maximum: 10 },
          mode: { type: 'string', enum: ['a', 'b'] },
          tags: { type: 'array', items: { type: 'string' }, minItems: 1 },
          messages: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1 }] },
        },
        required: ['key'],
        additionalProperties: false,
      },
      handler: (args) => { seen.push(args); return { text: 'ok' }; },
    }, {
      // 没写 additionalProperties:false：多余字段允许传，但**不得**转发给 handler
      name: 'lax',
      description: 'lax schema',
      inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
      handler: (args) => { seen.push(args); return { text: 'ok' }; },
    }],
  });
  const call = async (args, name = 'strict') => {
    const lines = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
    try {
      await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
    } finally {
      process.stdout.write = orig;
    }
    return JSON.parse(lines.join('').trim().split('\n').pop());
  };
  eq((await call({ key: 'group:1' })).error, undefined, '合法参数应通过');
  eq(seen[0].key, 'group:1');
  // 未声明字段必须被丢弃（不转发给 handler）—— 用没有 additionalProperties:false 的工具验证
  await call({ key: 'group:1', evil: 'x', extra: 1 }, 'lax');
  eq('evil' in seen[1], false, '未声明字段不得转发');
  eq(seen[1].key, 'group:1');
  eq((await call({ key: 'group:1', evil: 'x' })).error.code, -32602, 'additionalProperties:false 必须生效');
  eq((await call({ key: 'nope' })).error.code, -32602, 'pattern 必须生效');
  eq((await call({ key: 'group:1', limit: 0 })).error.code, -32602, 'minimum 必须生效');
  eq((await call({ key: 'group:1', limit: 11 })).error.code, -32602, 'maximum 必须生效');
  eq((await call({ key: 'group:1', mode: 'c' })).error.code, -32602, 'enum 必须生效');
  eq((await call({ key: 'group:1', tags: [] })).error.code, -32602, 'minItems 必须生效');
  eq((await call({ key: 'group:1', tags: [1] })).error.code, -32602, 'items 类型必须生效');
  eq((await call({ key: 'group:1', messages: 42 })).error.code, -32602, 'anyOf 必须生效');
  eq((await call({ key: 'group:1', messages: ['x'] })).error, undefined, 'anyOf 合法分支应通过');
  eq((await call({})).error.code, -32602, 'required 必须生效');
});

test('MCP-01 帧洁净：stdout 只出现合法 JSON-RPC，日志走 stderr', async () => {
  const c = await spawnClient();
  await c.initialize();
  await c.callTool('echo', { text: 'x' });
  await c.callTool('boom', {});
  await c.request('does/not/exist', {});
  const bad = c.notifications.filter((n) => n.parseError !== undefined);
  eq(bad, [], 'stdout 出现了非 JSON 行');
  eq(c.notifications.filter((n) => n.unmatched !== undefined), [], '出现无法归因的响应');
  ok(c.stdoutLines() >= 3);
  await c.close();
});

test('MCP-01 通知不产生响应', async () => {
  const c = await spawnClient();
  await c.initialize();
  const before = c.stdoutLines();
  c.notify('notifications/initialized', {});
  c.notify('notifications/cancelled', { requestId: 1 });
  await new Promise((r) => setTimeout(r, 100));
  eq(c.stdoutLines(), before, '通知不应写响应');
  await c.close();
});

await runAll();
