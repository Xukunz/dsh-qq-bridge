// 极简 MCP 客户端：把「桥接作为 stdio MCP server」当子进程跑，按行收发 JSON-RPC。
// 用于一致性回归（tests/mcp/*.test.mjs），也可手动起一个 server 观察握手。
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export function createMcpClient(scriptPath, { args = [], env = {}, cwd } = {}) {
  const child = spawn(process.execPath, [scriptPath, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const responses = new Map();
  const stderr = [];
  const notifications = [];
  let nextId = 1;
  let stdoutLines = 0;

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    stdoutLines += 1;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      notifications.push({ parseError: line });
      return;
    }
    if (msg.id === undefined || msg.id === null) {
      notifications.push(msg);
      return;
    }
    const waiter = responses.get(msg.id);
    if (waiter) {
      responses.delete(msg.id);
      waiter(msg);
    } else {
      notifications.push({ unmatched: msg });
    }
  });
  const errRl = createInterface({ input: child.stderr, crlfDelay: Infinity });
  errRl.on('line', (line) => stderr.push(line));

  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId;
    nextId += 1;
    const timer = setTimeout(() => reject(new Error(`MCP request timeout: ${method}`)), 10000);
    responses.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');

  return {
    child,
    request,
    notify,
    stderr,
    notifications,
    stdoutLines: () => stdoutLines,
    /** 握手 + 列出工具。 */
    async initialize(protocolVersion = '2025-06-18') {
      const res = await request('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'test-client', version: '1.0.0' } });
      notify('notifications/initialized', {});
      return res;
    },
    listTools: () => request('tools/list', {}),
    callTool: (name, args) => request('tools/call', { name, arguments: args }),
    close: () => new Promise((resolve) => {
      child.stdin.end();
      child.once('exit', () => resolve(child.exitCode));
      setTimeout(() => {
        child.kill('SIGKILL');
        resolve(null);
      }, 2000).unref?.();
    }),
  };
}
