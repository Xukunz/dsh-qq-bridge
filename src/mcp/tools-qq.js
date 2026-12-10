// qq-safe 工具集（api-spec §5.2）：给 DSH agent 的 QQ 动作面。
//
// 设计要点：
//   · **所有工具都要 key + token**（只读工具也一样）：MCP server 是无状态的单进程，
//     无法从调用上下文推断会话，所以统一显式传递，由桥接本地面按会话校验。
//   · 只读动作（history/unread/status）与写动作（send/reply/mark_read）都回调本地面，
//     白名单/审计/限速/去重全部在桥接侧收口，MCP 侧不做"自己判断能不能发"。
//   · 返回值给模型的是**文本摘要**；图片不回流（省 token，由桥接直接发群）。
import path from 'node:path';
import {createAccountTools} from './tools-account.js';
import { pathToFileURL } from 'node:url';

export const KEY_SCHEMA = {
  type: 'string',
  pattern: '^(group|private):(\\d{5,12}|[0-9a-fA-F]{16,64})$',
  description: '会话 key，格式 group:<群号/群openid> 或 private:<QQ号/openid>',
};
export const TOKEN_SCHEMA = {
  type: 'string',
  minLength: 8,
  description: '会话令牌（提示词里的【会话令牌】字段，原样回传）',
};

const IMAGE_SCHEMA = {
  type: 'array',
  description: '要发送的图片：base64://<b64> 或 http(s) URL（桥接不下载 URL，交给 QQ 网关）',
  items: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['base64', 'url'] },
      data: { type: 'string' },
    },
    required: ['kind', 'data'],
  },
};

/**
 * @param {{agent:ReturnType<import('./agent-client.js').createAgentClient>}} deps
 * @returns {Array<{name:string,description:string,inputSchema:object,handler:Function}>}
 */
export function createQqTools(deps) {
  const { agent } = deps;

  const summarize = (payload) => {
    const parts = [];
    if (payload?.sent?.length) parts.push(`已发送 ${payload.sent.length} 条（messageId: ${payload.sent.join(', ')}）`);
    if (typeof payload?.imagesSent === 'number' && payload.imagesSent > 0) parts.push(`含 ${payload.imagesSent} 张图片`);
    if (payload?.items) parts.push(`共 ${payload.items.length} 条`);
    if (payload?.text) parts.push(String(payload.text).slice(0, 400));
    // 兜底摘要也必须**脱敏**：任何 base64/URL/超长字段都不得回传模型（G3 复核 P3-9）
    const fallback = JSON.stringify(payload ?? {})
      .replace(/base64:\/\/[A-Za-z0-9+/=]{16,}/g, 'base64://<省略>')
      .replace(/https?:\/\/[^"\s]{16,}/g, '<url 省略>');
    return parts.join('；') || fallback.slice(0, 400);
  };

  return [
    ...createAccountTools({agent,keySchema:KEY_SCHEMA,tokenSchema:TOKEN_SCHEMA}),
    {
      name: 'qq_send_message',
      description: '往指定 QQ 会话发送一条或多条文本（可带图片、可引用回复、可 @ 某人）。目标必须在桥接白名单内。',
      inputSchema: {
        type: 'object',
        properties: {
          key: KEY_SCHEMA,
          token: TOKEN_SCHEMA,
          messages: {
            anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1 }],
            description: '字符串=发一条；数组=按顺序发多条',
          },
          images: IMAGE_SCHEMA,
          replyToMessageId: { type: 'string', description: '要引用回复的消息 id（可选）' },
          atUserId: { type: 'string', description: '要 @ 的群成员 QQ 号（可选）' },
        },
        required: ['key', 'token', 'messages'],
        additionalProperties: false,
      },
      handler: async ({ key, token, ...rest }) => {
        const payload = await agent.send({ key, token, body: rest });
        return { text: summarize(payload) };
      },
    },
    {
      name: 'qq_reply',
      description: '引用某条消息回复（需要先用 qq_get_group_history 拿到真实 messageId）。',
      inputSchema: {
        type: 'object',
        properties: {
          key: KEY_SCHEMA,
          token: TOKEN_SCHEMA,
          messageId: { type: 'string', description: '被引用的消息 id' },
          text: { type: 'string', description: '要发送的纯文本（不要 Markdown / CQ 码）' },
          images: IMAGE_SCHEMA,
        },
        required: ['key', 'token', 'messageId', 'text'],
        additionalProperties: false,
      },
      handler: async ({ key, token, ...rest }) => {
        const payload = await agent.send({ key, token, body: { ...rest, messages: [rest.text], replyToMessageId: rest.messageId } });
        return { text: summarize(payload) };
      },
    },
    {
      name: 'qq_get_group_history',
      description: '读取群历史消息（只读）。默认 20 条，最多 100 条。',
      inputSchema: {
        type: 'object',
        properties: { key: KEY_SCHEMA, token: TOKEN_SCHEMA, limit: { type: 'integer', minimum: 1, maximum: 100 } },
        required: ['key', 'token'],
        additionalProperties: false,
      },
      handler: async ({ key, token, limit }) => {
        const payload = await agent.read({ key, token, body: { op: 'group_history', limit } });
        const lines = (payload?.items ?? []).map((m) => `[${m.messageId}] ${m.nickname ?? m.userId}: ${m.text}`);
        return { text: lines.length ? lines.join('\n') : '（没有历史消息）' };
      },
    },
    {
      name: 'qq_get_unread_messages',
      description: '读取自上次水位以来的新消息（只读，不会自动标记已读）。',
      inputSchema: {
        type: 'object',
        properties: { key: KEY_SCHEMA, token: TOKEN_SCHEMA, limit: { type: 'integer', minimum: 1, maximum: 100 }, afterSeq: { type: 'integer', minimum: 0 } },
        required: ['key', 'token'],
        additionalProperties: false,
      },
      handler: async ({ key, token, limit, afterSeq }) => {
        const payload = await agent.read({ key, token, body: { op: 'unread', limit, afterSeq } });
        const lines = (payload?.items ?? []).map((m) => `[seq=${m.seq}] ${m.nickname ?? m.userId}: ${m.text}`);
        return { text: lines.length ? lines.join('\n') : '（没有未读消息）' };
      },
    },
    {
      name: 'qq_mark_read',
      description: '把已读水位推进到指定 seq（只前进）。',
      inputSchema: {
        type: 'object',
        properties: { key: KEY_SCHEMA, token: TOKEN_SCHEMA, upToSeq: { type: 'integer', minimum: 0 } },
        required: ['key', 'token', 'upToSeq'],
        additionalProperties: false,
      },
      handler: async ({ key, token, upToSeq }) => {
        const payload = await agent.read({ key, token, body: { op: 'mark_read', upToSeq } });
        return { text: `水位已推进到 seq=${payload?.seq ?? upToSeq}` };
      },
    },
    {
      name: 'qq_status',
      description: '查询桥接健康状态（QQ 网关连接、DSH 兼容、后台可达性、队列积压）。只读。',
      inputSchema: {
        type: 'object',
        properties: { key: KEY_SCHEMA, token: TOKEN_SCHEMA },
        required: ['key', 'token'],
        additionalProperties: false,
      },
      handler: async ({ key, token }) => {
        const payload = await agent.read({ key, token, body: { op: 'status' } });
        return { text: JSON.stringify(payload?.health ?? payload ?? {}, null, 0).slice(0, 600) };
      },
    },
    {
      name: 'qq_sticker_search',
      description: '按情绪/场景/关键词在本地表情包里检索候选（轻量向量检索）。只读，不发送。',
      inputSchema: {
        type: 'object',
        properties: {
          key: KEY_SCHEMA,
          token: TOKEN_SCHEMA,
          query: { type: 'string', minLength: 1, maxLength: 100, description: '情绪/场景关键词，如「开心」「无语」「安慰」' },
          limit: { type: 'number', minimum: 1, maximum: 10 },
        },
        required: ['key', 'token', 'query'],
        additionalProperties: false,
      },
      handler: async ({ key, token, query, limit }) => {
        const payload = await agent.stickerSearch({ key, token, body: { query, limit } });
        const items = (payload?.results ?? []).map((it) => ({ id: it.id, tags: it.tags, desc: it.desc, score: it.score }));
        return { text: items.length ? JSON.stringify({ results: items }) : '表情库里没有匹配项，正常用文字回复即可。' };
      },
    },
    {
      name: 'kb_search',
      description: '检索业务知识库（游戏术语/黑话/业务词）。遇到听不懂的词先查这里。只读。',
      inputSchema: {
        type: 'object',
        properties: {
          key: KEY_SCHEMA,
          token: TOKEN_SCHEMA,
          query: { type: 'string', minLength: 1, maxLength: 100 },
          limit: { type: 'number', minimum: 1, maximum: 10 },
        },
        required: ['key', 'token', 'query'],
        additionalProperties: false,
      },
      handler: async ({ key, token, query, limit }) => {
        const payload = await agent.kbSearch({ key, token, body: { query, limit } });
        const rows = (payload?.results ?? []).map((r) => ({ term: r.term, definition: r.definition, tags: r.tags, category: r.category, score: r.score }));
        return { text: rows.length ? JSON.stringify({ results: rows }) : '知识库里没有相关词条。' };
      },
    },
    {
      name: 'kb_add',
      description: '把新学到的业务词/黑话写进知识库（term + definition 必填；可带 aliases/tags/category）。同词条会自动合并。',
      inputSchema: {
        type: 'object',
        properties: {
          key: KEY_SCHEMA,
          token: TOKEN_SCHEMA,
          term: { type: 'string', minLength: 1, maxLength: 80, description: '词条名，如「窝窝屎」「爱弥斯」' },
          definition: { type: 'string', minLength: 1, maxLength: 600, description: '一句话解释（是什么/怎么用/在哪个游戏）' },
          aliases: { type: 'array', items: { type: 'string' }, maxItems: 8, description: '别名/俗称' },
          tags: { type: 'array', items: { type: 'string' }, maxItems: 8 },
          category: { type: 'string', maxLength: 40, description: '分类，如 鸣潮/崩铁/异环/战舰世界/群黑话' },
        },
        required: ['key', 'token', 'term', 'definition'],
        additionalProperties: false,
      },
      handler: async ({ key, token, term, definition, aliases, tags, category }) => {
        const payload = await agent.kbAdd({ key, token, body: { term, definition, aliases, tags, category } });
        return { text: `${payload?.added ? '已新增' : '已合并'}知识词条：${payload?.entry?.term ?? term}` };
      },
    },
    {
      name: 'qq_sticker_collect',
      description: '把当前这条消息里的图片收藏进本地表情库（自动打标签/向量化；下次可用 qq_sticker_search 找到并发送）。',
      inputSchema: {
        type: 'object',
        properties: {
          key: KEY_SCHEMA,
          token: TOKEN_SCHEMA,
          tags: { type: 'array', items: { type: 'string' }, maxItems: 8, description: '2~4 个情绪/场景标签，如 ["无语","翻白眼"]' },
          desc: { type: 'string', maxLength: 200, description: '一句话描述这张表情，便于检索' },
        },
        required: ['key', 'token'],
        additionalProperties: false,
      },
      handler: async ({ key, token, tags, desc }) => {
        const payload = await agent.stickerCollect({ key, token, body: { tags, desc } });
        const items = (payload?.collected ?? []).map((it) => ({ id: it.id, tags: it.tags, added: it.added }));
        return { text: items.length ? JSON.stringify({ collected: items }) : '这条消息没有图片可收藏。' };
      },
    },
    {
      name: 'qq_send_sticker',
      description: '发送一张表情包到当前会话（每轮最多一张；有冷却，被限流就改用文字）。',
      inputSchema: {
        type: 'object',
        properties: {
          key: KEY_SCHEMA,
          token: TOKEN_SCHEMA,
          id: { type: 'string', minLength: 1, maxLength: 100, description: 'qq_sticker_search 返回的 id' },
        },
        required: ['key', 'token', 'id'],
        additionalProperties: false,
      },
      handler: async ({ key, token, id }) => {
        const payload = await agent.stickerSend({ key, token, body: { id } });
        return { text: `已发送表情 ${payload?.id ?? id}（tags: ${(payload?.tags ?? []).join('/') || '-'}）` };
      },
    },
  ];
}

// ── 作为可执行 MCP server 运行（安装行的 args 直接指向本文件）──────────────
// 用法：QQ_BRIDGE_AGENT_API=http://127.0.0.1:31401 node src/mcp/tools-{qq,backend}.js
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { createMcpServer } = await import('./server.js');
  const { createAgentClient } = await import('./agent-client.js');
  const agent = createAgentClient({});
  const server = createMcpServer({
    name: 'qq-safe',
    version: '0.1.0',
    tools: createQqTools({ agent }),
    log: (level, msg, fields) => process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level, msg, ...(fields ?? {}) })}\n`),
  });
  server.serve();
}
