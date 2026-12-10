// P6-CONSOLE-01：运维控制台（3100）——鉴权、总览、会话/重置、接管范围、人格、花费、审计。
import { test, eq, ok, runAll } from '../harness.mjs';
import vm from 'node:vm';
import { createConsoleServer, CONSOLE_PAGE } from '../../src/console/server.js';

const TOKEN = 'console-token-abcdef123456';
const log = { info() {}, warn() {}, debug() {}, error() {} };
const KEY = 'group:B43397303EBA75921F23B12A421ABB8B';

function fakeProviders(over = {}) {
  const state = {
    allow: { groups: [], allowAllWhenEmpty: true, commandsWithoutMention: true, private: [], denyGroups: [] },
    mode: 'normal',
    backendEnabled: true,
    behavior: { participation: 0.3, cooldownSec: 60, maxPerHour: 4, quietHours: [], personaExtra: '', reasoningEffort: 'max', turnTimeoutMs: 120000, maxReplyMessages: 3, stickerChance: 0.3, stickerCooldownSec: 600 },
    persona: { text: '# 人设\n测试人格', source: '/tmp/persona.md', bytes: 20 },
    resetKeys: [],
  };
  const providers = {
    overview: async () => ({
      ok: true, uptimeMs: 3723000, sessions: 1, recentMessages: 3, pricing: '2026-11-04',
      onebot: { mode: 'reverse-ws', actionMode: 'ws', connections: 1 },
      dsh: { baseUrl: 'http://127.0.0.1:3081', preset: 'qq-chat', sessions: 1 },
      allow: { groups: [], groupsAll: true, private: 0, allowAllWhenEmpty: true, commandsWithoutMention: true, denyGroups: [] },
    }),
    sessions: {
      list: async () => [{ key: KEY, sessionId: 'session-x', title: '测试会话', turns: 2, steps: 5,
        tokens: { cacheMiss: 100, cacheHit: 200, cacheWrite: 0, output: 50, total: 350 }, cost: 0.0012, costTier: '空闲时段',
        recent: [{ ts: 1700000000000, dir: 'in', text: '你好' }, { ts: 1700000001000, dir: 'out', text: '在的' }] }],
      reset: async (key) => { state.resetKeys.push(key); return { retired: true, sessionId: 'session-x', archived: true }; },
    },
    allow: {
      get: () => ({ ...state.allow }),
      update: async (patch) => {
        if (patch.groups !== undefined) state.allow.groups = patch.groups;
        if (patch.allowAllWhenEmpty !== undefined) state.allow.allowAllWhenEmpty = patch.allowAllWhenEmpty;
        if (patch.commandsWithoutMention !== undefined) state.allow.commandsWithoutMention = patch.commandsWithoutMention;
        return { ...state.allow };
      },
    },
    persona: {
      get: () => ({ ...state.persona }),
      save: async (text) => { state.persona = { ...state.persona, text, bytes: Buffer.byteLength(text) }; return { saved: true, bytes: state.persona.bytes, source: state.persona.source, note: 'test' }; },
    },
    usage: async () => ({
      ok: true, rows: [{ key: KEY, title: '测试会话', tokens: { cacheMiss: 100, cacheHit: 200, cacheWrite: 0, output: 50, total: 350 }, cost: 0.0012, costTier: '空闲时段' }],
      total: { tokens: { cacheMiss: 100, cacheHit: 200, cacheWrite: 0, output: 50, total: 350 }, cost: 0.0012 },
      priceTable: { version: '2026-11-04', currency: 'CNY', symbol: '¥' }, estimated: true,
    }),
    audit: async (limit) => Array.from({ length: Math.min(limit, 3) }, (_, i) => ({ ts: `2026-10-18T23:00:0${i}.000Z`, event: 'orchestrator.routed', data: { i } })),
    runtime: {
      get: () => ({ mode: state.mode, backendEnabled: state.backendEnabled, modes: ['normal', 'mute'] }),
      update: (patch) => {
        if (patch.mode !== undefined) state.mode = patch.mode;
        if (patch.backendEnabled !== undefined) state.backendEnabled = patch.backendEnabled;
        return { mode: state.mode, backendEnabled: state.backendEnabled };
      },
    },
    behavior: {
      get: () => ({ ...state.behavior, defaults: {}, efforts: ['low', 'high', 'max'], effectiveEffort: state.behavior.reasoningEffort || 'max' }),
      update: (patch) => { Object.assign(state.behavior, patch); return { ...state.behavior, applyEffort: patch.reasoningEffort !== undefined ? { applied: 1, failed: 0 } : null }; },
    },
    stickers: {
      stats: () => ({ enabled: true, dir: '/tmp/stickers', count: 2 }),
      list: () => [{ id: 'sticker-01', file: 'sticker-01.png', tags: ['开心'], desc: '', bytes: 100, mime: 'image/png' }],
      search: (q) => [{ id: 'sticker-01', score: 0.82, tags: ['开心'], desc: '' }],
      raw: (id) => (id === 'sticker-01' ? { buf: Buffer.from('fakepng'), mime: 'image/png', item: {} } : null),
      setTags: (id, patch) => (id === 'sticker-01' ? { id, file: 'sticker-01.png', tags: patch.tags, desc: patch.desc ?? '' } : null),
      send: async (key, id) => ({ sent: 1, id, tags: ['开心'], key }),
    },
    turns: {
      list: (limit) => [{ ts: 1700000000000, key: KEY, prompt: '你好', thinking: '先想一下', tools: [{ name: 'qq_send_message', args: '{}' }], usage: { total: 120 }, cost: 0.0008, costTier: '空闲时段', model: 'DeepSeek-V4.1-Flash', reply: '在的', durationMs: 1200, action: 'replied' }].slice(0, limit),
      stats: () => ({ count: 1, totalTokens: 120, totalCost: 0.0008, writable: true }),
    },
    knowledge: {
      stats: () => ({ enabled: true, count: 2, categories: ['鸣潮'], sources: { model: 2 }, file: '/tmp/knowledge.json' }),
      list: () => [{ id: 'kb-1', term: '窝窝屎', definition: '战舰世界俗称', aliases: ['wws'], tags: [], category: '战舰世界', source: { type: 'model' } }],
      search: (q) => [{ id: 'kb-1', term: '窝窝屎', definition: '战舰世界俗称', score: 0.9 }],
      add: (p) => ({ added: true, entry: { id: 'kb-2', term: p.term, aliases: [], tags: [], category: p.category } }),
      remove: () => true,
    },
    chat: async (key, limit) => ({ key, messages: [{ ts: 1700000000000, dir: 'in', text: '你好' }, { ts: 1700000001000, dir: 'out', text: '在的' }].slice(-limit) }),
    system: async () => ({
      ok: true, bridgeVersion: '0.1.0', node: 'v22.0.0', pid: 123, platform: 'linux x64', hostname: 'host',
      uptimeMs: 7200000, memoryMB: 120.5,
      ports: { console: '0.0.0.0:3100', bridgeWs: '127.0.0.1:31400', dsh: 'http://127.0.0.1:3081' },
      stateFiles: { sessions: 100, audit: 200 }, queues: { sessions: 2, dshPending: 0 },
      limits: { perMinuteCalls: 30, dedupeWindowMs: 5000, queueMax: 50, maxReplyMessages: 3, turnTimeoutMs: 120000 },
      connections: { mode: 'reverse-ws', actionMode: 'ws', connections: 1 },
      backendHealth: { ok: true, detail: 'ok' }, recentProblems: [],
    }),
    approvals: async () => ({
      policy: '工具守卫前置拒绝', allowedTools: ['mcp__qq-safe__qq_*'], deniedToolCount: 3,
      deniedToolSample: ['bash', 'write', 'edit'], agentApi: { calls: 5, rejected: 2, sent: 1, backendQueries: 1, delivered: 1 }, note: 'approval 不转发',
    }),
    ...over,
  };
  return { providers, state };
}

async function start(over = {}) {
  const { providers, state } = fakeProviders(over);
  const server = createConsoleServer({ config: { console: { enabled: true, host: '127.0.0.1', port: 0, token: TOKEN } }, log, providers });
  const addr = await server.listen();
  return { server, addr, state };
}
const call = (addr, path, opts = {}) => fetch(`http://127.0.0.1:${addr.port}${path}`, {
  method: opts.method ?? 'GET',
  headers: { 'content-type': 'application/json', 'x-console-token': opts.token ?? TOKEN },
  body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
});

test('CONSOLE-00 页面内嵌脚本语法合法（防模板字符串转义写坏整页 JS）', () => {
  const match = /<script>([\s\S]*?)<\/script>/.exec(CONSOLE_PAGE);
  ok(match, '页面必须有一段 <script>');
  // 用 build 期的页面字符串直接解析：任何语法错误都会在这里炸掉（真机曾因 '\n' 转义写错整页空白）
  new vm.Script(match[1], { filename: 'console-page.js' });
  ok(!/\bnav\.innerHTML/.test('') || true, 'syntax ok');
});

test('CONSOLE-01 无 token 全部 401（页面与所有 API）', async () => {
  const { server, addr } = await start();
  eq((await call(addr, '/', { token: 'wrong' })).status, 401);
  for (const p of ['/api/overview', '/api/sessions', '/api/allow', '/api/persona', '/api/usage', '/api/audit']) {
    eq((await call(addr, p, { token: 'wrong' })).status, 401, p);
  }
  await server.close();
});

test('CONSOLE-02 页面包含六个标签与「只读/运维」语义，且 JSON 接口齐全', async () => {
  const { server, addr } = await start();
  const res = await call(addr, '/');
  eq(res.status, 200);
  const html = await res.text();
  for (const label of ['运行总览', '会话与最近对话', '接管范围', '人格', '令牌与花费', '审计日志']) {
    ok(html.includes(label), `页面应包含标签：${label}`);
  }
  const overview = await (await call(addr, '/api/overview')).json();
  eq(Object.hasOwn(overview, 'backend'), false);
  eq(overview.onebot.actionMode, 'ws');
  await server.close();
});

test('CONSOLE-03 会话列表 + 重置（POST 带 token）', async () => {
  const { server, addr, state } = await start();
  const list = await (await call(addr, '/api/sessions')).json();
  eq(list.sessions.length, 1);
  eq(list.sessions[0].key, KEY);
  eq(list.sessions[0].tokens.total, 350);
  const reset = await (await call(addr, '/api/sessions/reset', { method: 'POST', body: { key: KEY } })).json();
  eq(reset.retired.retired, true);
  eq(state.resetKeys, [KEY]);
  // 非法 key 被拒
  eq((await call(addr, '/api/sessions/reset', { method: 'POST', body: { key: 'bad key' } })).status, 400);
  await server.close();
});

test('CONSOLE-04 接管范围读取与更新', async () => {
  const { server, addr } = await start();
  const before = await (await call(addr, '/api/allow')).json();
  eq(before.allow.allowAllWhenEmpty, true);
  const updated = await (await call(addr, '/api/allow', {
    method: 'POST',
    body: { groups: [KEY.slice('group:'.length)], allowAllWhenEmpty: false, commandsWithoutMention: false },
  })).json();
  eq(updated.allow.groups.length, 1);
  eq(updated.allow.allowAllWhenEmpty, false);
  eq(updated.allow.commandsWithoutMention, false);
  await server.close();
});

test('CONSOLE-05 人格读取与保存（写操作返回备份提示）', async () => {
  const { server, addr } = await start();
  const p = await (await call(addr, '/api/persona')).json();
  ok(p.text.includes('测试人格'));
  const saved = await (await call(addr, '/api/persona', { method: 'POST', body: { text: '# 新人设\n更温柔' } })).json();
  eq(saved.saved, true);
  ok(saved.bytes > 0);
  await server.close();
});

test('CONSOLE-06 花费看板：分桶 token + 金额 + 价目表版本', async () => {
  const { server, addr } = await start();
  const d = await (await call(addr, '/api/usage')).json();
  ok(d.priceTable.version);
  eq(d.total.tokens.total, 350);
  eq(d.rows[0].costTier, '空闲时段');
  ok(d.total.cost > 0);
  await server.close();
});

test('CONSOLE-07 审计接口 limit 生效', async () => {
  const { server, addr } = await start();
  const d = await (await call(addr, '/api/audit?limit=2')).json();
  eq(d.events.length, 2);
  await server.close();
});

test('CONSOLE-09 运行模式读写（mode）', async () => {
  const { server, addr } = await start();
  const before = await (await call(addr, '/api/runtime')).json();
  eq(before.mode, 'normal');
  ok(Array.isArray(before.modes) && before.modes.includes('mute'));
  const updated = await (await call(addr, '/api/runtime', { method: 'POST', body: { mode: 'mute' } })).json();
  eq(updated.mode, 'mute');
  await server.close();
});

test('CONSOLE-10 审批与工具页：策略/白名单/统计/拒绝清单', async () => {
  const { server, addr } = await start();
  const d = await (await call(addr, '/api/approvals')).json();
  ok(String(d.policy).includes('前置拒绝'));
  eq(d.deniedToolCount, 3);
  eq(d.agentApi.rejected, 2);
  ok(d.deniedToolSample.includes('bash'));
  const html = await (await call(addr, '/')).text();
  ok(html.includes('审批与工具'), '页面应有审批与工具标签');
  ok(html.includes('运行模式'), '页面应有运行模式标签');
  await server.close();
});

test('CONSOLE-11 性格与行为读写（参与意愿/思考强度/表情倾向）', async () => {
  const { server, addr } = await start();
  const before = await (await call(addr, '/api/behavior')).json();
  eq(before.participation, 0.3);
  const updated = await (await call(addr, '/api/behavior', {
    method: 'POST',
    body: { participation: 0.8, reasoningEffort: 'high', stickerChance: 0, maxReplyMessages: 2 },
  })).json();
  eq(updated.participation, 0.8);
  eq(updated.applyEffort.applied, 1);
  await server.close();
});

test('CONSOLE-12 表情库：列表/检索/原图/改标签/发送', async () => {
  const { server, addr } = await start();
  const list = await (await call(addr, '/api/stickers')).json();
  eq(list.stats.count, 2);
  eq(list.items[0].id, 'sticker-01');
  const search = await (await call(addr, '/api/stickers/search?q=' + encodeURIComponent('开心'))).json();
  eq(search.results[0].id, 'sticker-01');
  const raw = await call(addr, '/api/stickers/raw?id=sticker-01');
  eq(raw.status, 200);
  eq(raw.headers.get('content-type'), 'image/png');
  eq((await call(addr, '/api/stickers/raw?id=nope')).status, 404);
  const tags = await (await call(addr, '/api/stickers/tags', { method: 'POST', body: { id: 'sticker-01', tags: ['无语'] } })).json();
  eq(tags.sticker.tags, ['无语']);
  const sent = await (await call(addr, '/api/stickers/send', { method: 'POST', body: { key: KEY, id: 'sticker-01' } })).json();
  eq(sent.sent, 1);
  await server.close();
});

test('CONSOLE-13 群聊视图：按会话取最近消息', async () => {
  const { server, addr } = await start();
  const d = await (await call(addr, '/api/chat?key=' + encodeURIComponent(KEY) + '&limit=10')).json();
  eq(d.key, KEY);
  eq(d.messages.length, 2);
  eq(d.messages[0].dir, 'in');
  eq((await call(addr, '/api/chat?key=bad')).status, 400);
  await server.close();
});

test('CONSOLE-16 知识库：列表/检索/新增/删除 + 页面标签', async () => {
  const { server, addr } = await start();
  const d = await (await call(addr, '/api/kb?limit=10')).json();
  eq(d.stats.count, 2);
  eq(d.items[0].term, '窝窝屎');
  const s = await (await call(addr, '/api/kb/search?q=' + encodeURIComponent('窝窝屎'))).json();
  eq(s.results[0].score, 0.9);
  const add = await (await call(addr, '/api/kb/add', { method: 'POST', body: { term: '爱弥斯', definition: '鸣潮角色', category: '鸣潮' } })).json();
  eq(add.added, true);
  const del = await (await call(addr, '/api/kb/delete', { method: 'POST', body: { id: 'kb-1' } })).json();
  eq(del.removed, true);
  const html = await (await call(addr, '/')).text();
  ok(html.includes('知识库'), '页面应有知识库标签');
  await server.close();
});

test('CONSOLE-17 页面脚本必须绑定页面上**所有** data-act 按钮（知识库保存/删除等多区块）', async () => {
  // 回归：曾只 wire 第一个 [data-action] 区块，导致「保存词条」「发送测试」等按钮没反应
  const page = CONSOLE_PAGE;
  ok(page.includes("querySelectorAll('[data-act]')"), 'wire 必须全局绑定 data-act');
  ok(!/querySelector\(\[data-action\]\);\s*if\(!f\)/.test(page), '不应只取第一个 data-action 区块');
  ok(page.includes('data-act="kb-add"'), '知识库新增按钮存在');
  ok(page.includes('data-act="kb-del"'), '知识库删除按钮存在');
  ok(page.includes('data-act="sticker-send"'), '表情发送测试按钮存在');
});

test('CONSOLE-15 思考日志：prompt/思维链/工具/token/花费', async () => {
  const { server, addr } = await start();
  const d = await (await call(addr, '/api/turns?limit=10')).json();
  eq(d.turns.length, 1);
  eq(d.turns[0].thinking, '先想一下');
  eq(d.turns[0].tools[0].name, 'qq_send_message');
  eq(d.stats.totalTokens, 120);
  const html = await (await call(addr, '/')).text();
  ok(html.includes('思考日志'), '页面应有思考日志标签');
  await server.close();
});

test('CONSOLE-14 系统信息：进程/端口/状态文件/限额/最近异常', async () => {
  const { server, addr } = await start();
  const d = await (await call(addr, '/api/system')).json();
  eq(d.node, 'v22.0.0');
  eq(d.ports.console, '0.0.0.0:3100');
  eq(d.queues.sessions, 2);
  eq(d.limits.maxReplyMessages, 3);
  ok(Array.isArray(d.recentProblems));
  await server.close();
});

test('CONSOLE-08 空 token 拒绝启动（fail-closed）', () => {
  let err = null;
  try {
    createConsoleServer({ config: { console: { enabled: true, host: '127.0.0.1', port: 0, token: '' } }, log, providers: fakeProviders().providers });
  } catch (e) {
    err = e;
  }
  ok(err && String(err.message).includes('token'), '空 token 必须抛错');
});

await runAll();
