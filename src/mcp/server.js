// 零依赖 MCP stdio server 框架（api-spec §5.3）。
//
// 协议：JSON-RPC 2.0，**行分隔 JSON**（stdio 传输的约定）。
// 实现子集：initialize / notifications/initialized / tools/list / tools/call / ping。
// 关键约定：
//   · 只往 stdout 写 JSON-RPC 消息，日志一律走 stderr（否则污染帧流）
//   · 工具异常 → `isError:true` 的**正常结果**（不抛协议级错误，避免上层丢上下文）
//   · 未知方法 → -32601；参数非法/未知工具 → -32602；解析失败 → -32700
//   · `initialize` 回显客户端请求的 protocolVersion（我们只依赖 tools 子集，版本无关）
import { createInterface } from 'node:readline';

export const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const ERR = { PARSE: -32700, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601, INVALID_PARAMS: -32602, INTERNAL: -32603 };

/**
 * @param {{name:string, version:string, tools:Array<{name:string,description:string,inputSchema:object,handler:Function}>,
 *          log?:(level:string,msg:string,fields?:object)=>void}} opts
 */
export function createMcpServer(opts) {
  const { name, version, tools } = opts;
  const log = opts.log ?? (() => {});
  const byName = new Map(tools.map((t) => [t.name, t]));
  let initialized = false;

  const write = (msg) => {
    process.stdout.write(JSON.stringify(msg) + '\n');
  };
  const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message, data) => write({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });

  /**
   * 校验工具入参，并把入参**收敛到 schema 声明的字段**（G3 复核 P3-1 的整改）。
   *
   * 之前的问题：schema 里写了 `additionalProperties:false`/`pattern`/`enum`/`minimum`，
   * 但服务端只校验 required+type，还把这些约束之外的字段通过 `...rest` 转发给下游 —— 
   * 等于"声明的契约是装饰品"。现在：声明的约束**必须执行**，未声明的字段一律丢弃。
   *
   * @returns {{problems:string[], value:object}}
   */
  function validateArgs(tool, args) {
    const schema = tool.inputSchema ?? { type: 'object' };
    const problems = [];
    const raw = args === undefined || args === null ? {} : args;
    if (schema.type === 'object' && (typeof raw !== 'object' || Array.isArray(raw))) {
      return { problems: ['arguments 必须是对象'], value: {} };
    }
    for (const key of schema.required ?? []) {
      if (raw[key] === undefined) problems.push(`缺少必填参数 ${key}`);
    }
    const value = {};
    const known = Object.keys(schema.properties ?? {});
    for (const [key, spec] of Object.entries(schema.properties ?? {})) {
      const v = raw[key];
      if (v === undefined) continue;
      problems.push(...checkType(key, spec, v));
      if (problems.length > 0 && problems[problems.length - 1].startsWith(`参数 ${key}`)) continue;
      value[key] = v;
    }
    if (schema.additionalProperties === false) {
      const extra = Object.keys(raw).filter((k) => !known.includes(k));
      if (extra.length > 0) problems.push(`不允许的额外参数：${extra.join(',')}`);
    }
    return { problems, value };
  }

  /** JSON Schema 子集校验（type/enum/pattern/minLength/maxLength/minimum/maximum/anyOf/items/required）。 */
  function checkType(key, spec, v) {
    const problems = [];
    const actual = Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
    if (spec.anyOf) {
      const ok = spec.anyOf.some((sub) => checkType(key, sub, v).length === 0);
      if (!ok) problems.push(`参数 ${key} 不满足 anyOf 中的任何分支`);
      return problems;
    }
    if (spec.type) {
      const okType = spec.type === 'integer' ? Number.isInteger(v)
        : spec.type === 'number' ? typeof v === 'number'
          : spec.type === 'array' ? Array.isArray(v)
            : spec.type === 'object' ? (v !== null && typeof v === 'object' && !Array.isArray(v))
              : actual === spec.type;
      if (!okType) {
        problems.push(`参数 ${key} 类型应为 ${spec.type}，实际 ${actual}`);
        return problems;
      }
    }
    if (spec.enum && !spec.enum.includes(v)) problems.push(`参数 ${key} 必须是 ${spec.enum.join('|')} 之一`);
    if (typeof v === 'string') {
      if (spec.pattern && !new RegExp(spec.pattern).test(v)) problems.push(`参数 ${key} 不符合格式 ${spec.pattern}`);
      if (spec.minLength !== undefined && v.length < spec.minLength) problems.push(`参数 ${key} 长度不足 ${spec.minLength}`);
      if (spec.maxLength !== undefined && v.length > spec.maxLength) problems.push(`参数 ${key} 超过最大长度 ${spec.maxLength}`);
    }
    if (typeof v === 'number') {
      if (spec.minimum !== undefined && v < spec.minimum) problems.push(`参数 ${key} 小于最小值 ${spec.minimum}`);
      if (spec.maximum !== undefined && v > spec.maximum) problems.push(`参数 ${key} 大于最大值 ${spec.maximum}`);
    }
    if (Array.isArray(v)) {
      if (spec.minItems !== undefined && v.length < spec.minItems) problems.push(`参数 ${key} 至少 ${spec.minItems} 项`);
      if (spec.maxItems !== undefined && v.length > spec.maxItems) problems.push(`参数 ${key} 最多 ${spec.maxItems} 项`);
      if (spec.items) {
        v.forEach((item, i) => {
          problems.push(...checkType(`${key}[${i}]`, spec.items, item).map((p) => p));
        });
      }
    }
    return problems;
  }

  async function handle(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return fail(msg?.id ?? null, ERR.INVALID_REQUEST, 'invalid JSON-RPC request');
    }
    const { id, method, params } = msg;
    // JSON-RPC：只有**缺少** id 才是通知；显式 `id: null` 是请求（必须回帧，G3 复核 P3-7）
    const isNotification = id === undefined;
    if (isNotification) {
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        log('debug', 'mcp.notification', { method });
        return undefined;
      }
      log('warn', 'mcp.unknown-notification', { method });
      return undefined;
    }
    switch (method) {
      case 'initialize': {
        initialized = true;
        const requested = params?.protocolVersion;
        return reply(id, {
          protocolVersion: typeof requested === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name, version },
          instructions: opts.instructions,
        });
      }
      case 'ping':
        return reply(id, {});
      case 'tools/list': {
        if (!initialized) log('warn', 'mcp.tools-list-before-initialize', {});
        return reply(id, { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
      }
      case 'tools/call': {
        const toolName = params?.name;
        const tool = byName.get(toolName);
        if (!tool) return fail(id, ERR.INVALID_PARAMS, `unknown tool: ${toolName}`);
        const { problems, value: args } = validateArgs(tool, params?.arguments ?? {});
        if (problems.length > 0) return fail(id, ERR.INVALID_PARAMS, problems.join('; '));
        try {
          // 只把 schema 声明过的字段交给 handler（未声明字段已被丢弃）
          const value = await tool.handler(args, { log });
          const text = typeof value === 'string' ? value : (value?.text ?? JSON.stringify(value));
          return reply(id, { content: [{ type: 'text', text }], ...(value?.isError ? { isError: true } : {}) });
        } catch (err) {
          log('error', 'mcp.tool-error', { tool: toolName, error: err?.message ?? String(err) });
          return reply(id, {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: err?.code ?? 'INTERNAL', message: err?.message ?? String(err) } }) }],
            isError: true,
          });
        }
      }
      default:
        return fail(id, ERR.METHOD_NOT_FOUND, `method not found: ${method}`);
    }
  }

  /** 处理一行输入（导出以便测试直接喂帧）。 */
  async function handleLine(line) {
    const text = String(line).trim();
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return fail(null, ERR.PARSE, 'parse error');
    }
    return handle(msg);
  }

  function serve(input = process.stdin, output = process.stdout) {
    const rl = createInterface({ input, crlfDelay: Infinity });
    let chain = Promise.resolve();
    rl.on('line', (line) => {
      // 串行处理：MCP 允许并发，但串行更可预测（工具调用本身是 I/O 受限）。
      chain = chain.then(() => handleLine(line)).catch((err) => {
        log('error', 'mcp.unhandled', { error: err?.message ?? String(err) });
      });
    });
    return { close: () => rl.close(), done: chain };
  }

  return { handle, handleLine, serve, tools, write };
}
