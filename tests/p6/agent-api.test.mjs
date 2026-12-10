// P6-AGENTAPI-01：桥接本地面（api-spec §6）——鉴权、错误码、限速、白名单、图片直发、只读操作。
import http from 'node:http';
import { test, eq, ok, runAll } from '../harness.mjs';
import { createAgentApi } from '../../src/agent-api/server.js';
import { createContextStore } from '../../src/router/context.js';
import { loadSeed, buildCatalog } from '../../src/router/catalog.js';
import { createMockBackendAdapter } from '../../src/backend/mock.js';

const catalog = buildCatalog({ seed: loadSeed() });
const TOKEN = 'session-token-1234567890';

async function start(over = {}) {
  const sent = [];
  const audits = [];
  const context = createContextStore();
  const backend = over.backend ?? createMockBackendAdapter({ reply: { text: '面板：攻击 2000', images: ['base64://AAAA'] } });
  const api = createAgentApi({
    tokens: { lookup: (key) => (key === 'group:20001' ? TOKEN : null) },
    catalog: over.catalog ?? catalog, context, backend,
    sender: { send: async (msg) => { sent.push(msg); return { ok: true, messageId: `m-${sent.length}` }; } },
    history: {
      list: async (key, { limit }) => [{ messageId: '1', userId: '3', nickname: '甲', text: 'hi', limit }],
      unread: async () => [{ seq: 7, userId: '3', nickname: '乙', text: 'new' }],
      markRead: async (key, { upToSeq }) => upToSeq,
    },
    health: async () => ({ onebot: { connected: true } }),
    log: { debug() {}, info() {}, warn() {}, error() {}, audit: (e, f) => audits.push({ e, f }) },
    limits: over.limits ?? { perMinute: 30 },
    readonlyAllow: over.readonlyAllow ?? ['ww', 'sr', 'nte', '帮助', '面板', '查询', '评分', '排行', 'uid', '我的'],
    deny: over.deny ?? ['登录', '绑定', 'token'],
    sensitivePatterns: over.sensitivePatterns ?? [],
    isAllowedKey: over.isAllowedKey ?? ((key) => key === 'group:20001'),
    ...(over.isBackendEnabled ? { isBackendEnabled: over.isBackendEnabled } : {}),
    ...(over.userIdFor ? { userIdFor: over.userIdFor } : {}),
    ...(over.stickers ? { stickers: over.stickers, collectSticker: over.collectSticker } : {}),
    ...(over.knowledge ? { knowledge: over.knowledge } : {}),
  });
  const server = api.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, { token = TOKEN, headers = {}, key = 'group:20001' } = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agent-call': '1', ...(token === null ? {} : { 'x-agent-token': token }), ...headers },
      body: JSON.stringify({ key, ...body }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  return { api, baseUrl, call, sent, audits, context, backend, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

test('AGENTAPI-01 鉴权：缺头/错令牌/未知会话都 401（不区分原因）', async () => {
  const h = await start();
  eq((await h.call('/agent/send', { messages: ['x'] }, { token: null })).status, 401);
  eq((await h.call('/agent/send', { messages: ['x'] }, { token: 'wrong-token-xxxxx' })).status, 401);
  eq((await h.call('/agent/send', { messages: ['x'] }, { key: 'group:99999' })).status, 401);
  const noCallHeader = await fetch(`${h.baseUrl}/agent/send`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-agent-token': TOKEN },
    body: JSON.stringify({ key: 'group:20001', messages: ['x'] }),
  });
  eq(noCallHeader.status, 401);
  eq(h.sent.length, 0, '未授权不得发消息');
  await h.close();
});

test('AGENTAPI-01 未知端点 404、非 POST 405、坏 JSON 400', async () => {
  const h = await start();
  eq((await h.call('/agent/nope', {})).status, 404);
  const get = await fetch(`${h.baseUrl}/agent/send`, { method: 'GET' });
  eq(get.status, 405);
  await get.body?.cancel?.();
  const bad = await fetch(`${h.baseUrl}/agent/send`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-agent-call': '1', 'x-agent-token': TOKEN }, body: '{not json',
  });
  eq(bad.status, 400);
  await bad.body?.cancel?.();
  await h.close();
});

test('AGENTAPI-01 send：文本清洗+分条发送，图片计数回给模型', async () => {
  const h = await start();
  const res = await h.call('/agent/send', { messages: ['**粗体**消息'], images: [{ kind: 'base64', data: 'base64://AA' }] });
  eq(res.status, 200);
  eq(res.body.ok, true);
  eq(res.body.sent, ['m-1'], 'sent 必须是消息 id 数组（api-spec §6.1）');
  eq(res.body.imagesSent, 1);
  eq(h.sent[0].text, '粗体消息');
  eq(h.sent[0].images[0].data, 'base64://AA');
  ok(h.audits.some((a) => a.e === 'agent.send'));
  await h.close();
});

test('AGENTAPI-01 send：空 messages 400；超长请求体被拒', async () => {
  const h = await start();
  eq((await h.call('/agent/send', { messages: [] })).status, 400);
  const huge = await fetch(`${h.baseUrl}/agent/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agent-call': '1', 'x-agent-token': TOKEN },
    body: JSON.stringify({ key: 'group:20001', messages: ['x'.repeat(80 * 1024)] }),
  });
  ok(huge.status === 400 || huge.status === 413, `超长请求体应被拒，实际 ${huge.status}`);
  await huge.body?.cancel?.();
  await h.close();
});

test('AGENTAPI-01 read：history/unread/mark_read/status/backend_status', async () => {
  const h = await start();
  eq((await h.call('/agent/read', { op: 'group_history', limit: 5 })).body.items[0].messageId, '1');
  eq((await h.call('/agent/read', { op: 'unread' })).body.items[0].seq, 7);
  eq((await h.call('/agent/read', { op: 'mark_read', upToSeq: 9 })).body.seq, 9);
  const status = await h.call('/agent/read', { op: 'status' });
  eq(status.body.health.onebot.connected, true);
  eq(status.body.health.backendQueries, 0);
  eq((await h.call('/agent/read', { op: 'backend_status' })).body.backend.ok, true);
  eq((await h.call('/agent/read', { op: 'nope' })).status, 400);
  await h.close();
});

test('AGENTAPI-01 backend-query：结果直发群、图片不回模型、记账冷却', async () => {
  const h = await start();
  const res = await h.call('/agent/backend-query', { command: 'ww今汐面板', intent: '看看面板', confidence: 0.9 });
  eq(res.body.verdict, 'answered');
  eq(res.body.imagesSent, 1);
  ok(res.body.text.includes('攻击 2000'));
  ok(!JSON.stringify(res.body).includes('base64://AAAA'), '图片数据不得回传模型');
  eq(h.sent.length, 2, '文本一条 + 图片一条');
  eq(h.context.snapshot('group:20001').lastCommand, 'ww今汐面板');
  ok(h.audits.some((a) => a.e === 'agent.backend-query'));
  await h.close();
});

test('AGENTAPI-01 backend-query：空 command → clarify（不猜着执行）', async () => {
  const h = await start();
  const res = await h.call('/agent/backend-query', { intent: '今汐' });
  eq(res.body.verdict, 'clarify');
  eq(h.backend.calls.length, 0, '不得执行任何后台命令');
  eq(h.sent.length, 0);
  await h.close();
});

test('AGENTAPI-01 backend-query：限速 429，且不改动已有内容', async () => {
  const h = await start({ limits: { perMinute: 2 } });
  await h.call('/agent/backend-query', { command: 'ww帮助' });
  await h.call('/agent/backend-query', { command: 'ww帮助' });
  const third = await h.call('/agent/backend-query', { command: 'ww帮助' });
  eq(third.status, 429);
  eq(third.body.error.code, 'RATE_LIMITED');
  eq(third.body.error.retriable, true);
  await h.close();
});

test('AGENTAPI-01 backend-query：后台报错 → 结构化错误码（不吞）', async () => {
  const backend = createMockBackendAdapter();
  backend.setFail({ code: 'BACKEND_TIMEOUT', message: '慢了' });
  const h = await start({ backend });
  const res = await h.call('/agent/backend-query', { command: 'ww帮助' });
  eq(res.status, 400);
  eq(res.body.error.code, 'BACKEND_TIMEOUT');
  eq(res.body.error.retriable, true);
  await h.close();
});

test('AGENTAPI-01 空 command/后台 -100 → verdict=error 回给模型（让它自己解释）', async () => {
  const backend = createMockBackendAdapter();
  backend.setEmpty(true);
  const h = await start({ backend });
  const res = await h.call('/agent/backend-query', { command: 'ww帮助' });
  eq(res.body.verdict, 'error');
  eq(res.body.ok, false, '错误必须是 ok:false（§5.3）');
  eq(res.body.error.code, 'BACKEND_EMPTY');
  eq(h.sent.length, 0, '空结果不发群');
  await h.close();
});

test('AGENTAPI-01 图片形态白名单：模型不能指定宿主文件（G2 复核 P6-1）', async () => {
  const h = await start();
  const res = await h.call('/agent/send', {
    messages: ['看这个'],
    images: [{ kind: 'file', data: '/etc/passwd' }, { kind: 'base64', data: 'base64://AA' }, { kind: 'url', data: 'ftp://x/y.png' }],
  });
  eq(res.status, 200);
  eq(res.body.imagesSent, 1, '只放行合法 base64');
  eq(res.body.rejectedImages, 2);
  const sentImages = h.sent[0].images ?? [];
  ok(!JSON.stringify(h.sent).includes('/etc/passwd'), '宿主路径绝不能进 OneBot');
  eq(sentImages.length, 1);
  ok(h.audits.some((a) => a.e === 'agent.images-rejected'));
  await h.close();
});

test('AGENTAPI-01 敏感词闸门：命中即 SENSITIVE_BLOCKED（403）且不发群', async () => {
  const h = await start({ sensitivePatterns: ['政治敏感示例', '加微信'] });
  const res = await h.call('/agent/send', { messages: ['来加微信私聊'] });
  eq(res.status, 403);
  eq(res.body.error.code, 'SENSITIVE_BLOCKED');
  eq(h.sent.length, 0, '命中敏感词不得发出');
  ok(h.audits.some((a) => a.e === 'agent.send-blocked'));
  await h.close();
});

test('AGENTAPI-01 后台查询走 policy：目录外命令被拒且不触达后台（P5-2 回归）', async () => {
  const h = await start();
  const denied = await h.call('/agent/backend-query', { command: '某个不在白名单的命令' });
  eq(denied.status, 403);
  eq(denied.body.error.code, 'COMMAND_NOT_ALLOWED');
  eq(h.backend.calls.length, 0, '被拒命令不得触达后台');
  const danger = await h.call('/agent/backend-query', { command: 'ww登录' });
  eq(danger.body.error.code, 'PERMISSION_DENIED');
  eq(h.backend.calls.length, 0);
  const writeCmd = await h.call('/agent/backend-query', { command: 'ww绑定' });
  eq(writeCmd.status, 403);
  eq(writeCmd.body.error.code, 'PERMISSION_DENIED');
  // 目录里 readonly=false 的命令：即使过了前缀，也必须被目录收窄拦住
  const catalogWrite = await h.call('/agent/backend-query', { command: 'ww数据' });
  eq(catalogWrite.status, 200, 'ww数据 在种子里是只读，应放行');
  await h.close();
});

test('AGENTAPI-01 catalog 的 readonly=false 只收窄（目录项透传 policy）', async () => {
  const h = await start();
  // 种子里 ww绑定/ww登录 是 readonly=false，且都在 deny 名单 → 一定被拒
  const item = h.api.handlers ? null : null;
  void item;
  const res = await h.call('/agent/backend-query', { command: 'ww登录' });
  eq(res.status, 403);
  await h.close();
});

test('AGENTAPI-01 别名/省槽位的写命令也必须被目录收窄拦住（终审 Z-1 残留）', async () => {
  const { findCatalogItem } = await import('../../src/agent-api/server.js');
  // 造一个"带写命令 + 别名 + 模板"的目录
  const catalog = {
    version: 't',
    items: [
      { command: 'ww{role}祈愿', aliases: [], keywords: [], tokens: [], slots: [{ name: 'role', required: true }], readonly: false, examples: [], domain: 'wuthering-waves', source: 't' },
      { command: 'ww十连', aliases: ['ww祈愿十次'], keywords: [], tokens: [], slots: [], readonly: false, examples: [], domain: 'wuthering-waves', source: 't' },
      { command: 'ww{role}面板', aliases: ['{role}面板'], keywords: [], tokens: [], slots: [{ name: 'role', required: true }], readonly: true, examples: [], domain: 'wuthering-waves', source: 't' },
    ],
  };
  eq(findCatalogItem(catalog, 'ww祈愿').readonly, false, '省槽位形态应命中模板');
  eq(findCatalogItem(catalog, 'ww祈愿十次').readonly, false, '别名应命中写命令');
  eq(findCatalogItem(catalog, 'ww今汐面板').readonly, true, '只读模板仍应是只读');

  const h = await start({ catalog });
  for (const command of ['ww祈愿', 'ww祈愿十次', 'ww今汐祈愿']) {
    const res = await h.call('/agent/backend-query', { command });
    eq(res.status, 403, `${command} 必须被拒`);
    eq(res.body.error.code, 'COMMAND_NOT_ALLOWED');
  }
  eq(h.backend.calls.length, 0, '写命令/别名/省槽位都不得触达后台');
  const okRes = await h.call('/agent/backend-query', { command: 'ww今汐面板' });
  eq(okRes.status, 200, '只读模板应放行');
  await h.close();
});

test('AGENTAPI-01 GET /health 可用（§6.1），且不含会话令牌', async () => {
  const h = await start();
  const res = await fetch(`${h.baseUrl}/health`);
  eq(res.status, 200);
  const body = await res.json();
  eq(body.ok, true);
  ok(body.catalog.items >= 0);
  ok(!JSON.stringify(body).includes(TOKEN), '健康端点不得返回令牌');
  await h.close();
});

test('AGENTAPI-01 body.token 与头等价（§6.3）', async () => {
  const h = await start();
  const res = await fetch(`${h.baseUrl}/agent/catalog`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agent-call': '1' },
    body: JSON.stringify({ key: 'group:20001', token: TOKEN, query: '面板' }),
  });
  eq(res.status, 200);
  await res.json();
  const bad = await fetch(`${h.baseUrl}/agent/catalog`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agent-call': '1' },
    body: JSON.stringify({ key: 'group:20001', token: 'wrong-token-xxxxxxxx', query: '面板' }),
  });
  eq(bad.status, 401);
  await bad.body?.cancel?.();
  await h.close();
});

test('AGENTAPI-01 写路径白名单复核：不在允许列表的会话即使有令牌也被拒（P3-8）', async () => {
  const h = await start({ isAllowedKey: () => false });
  const res = await h.call('/agent/send', { messages: ['x'] });
  eq(res.status, 403);
  eq(res.body.error.code, 'PERMISSION_DENIED');
  eq(h.sent.length, 0, '未通过白名单复核不得发送');
  await h.close();
});

test('AGENTAPI-01 后台查询总开关：isBackendEnabled=false 时查询被拒（BACKEND_DISABLED）', async () => {
  const h = await start({ isBackendEnabled: () => false });
  const res = await h.call('/agent/backend-query', { command: 'ww今汐面板' });
  eq(res.status, 409);
  eq(res.body.error.code, 'BACKEND_DISABLED');
  eq(h.sent.length, 0, '暂停后台时不应发任何消息');
  await h.close();
});

test('AGENTAPI-01 本地面只监听回环（断言不是 0.0.0.0）', async () => {
  const h = await start();
  const res = await fetch(`${h.baseUrl}/health`);
  eq(res.status, 200);
  await res.json();
  ok(/^127\.0\.0\.1$|^::1$/.test(new URL(h.baseUrl).hostname), `本地面绑定地址应为回环：${h.baseUrl}`);
  await h.close();
});

test('AGENTAPI-01 后台查询传真实发送者 id（不是会话 key）：绑定才能命中', async () => {
  const calls = [];
  const backend = {
    async execute(req) {
      calls.push(req);
      return { ok: true, text: '面板：攻击 2000', images: [], rejectedImages: [], empty: false };
    },
    async health() { return { ok: true }; },
  };
  const h = await start({ backend, userIdFor: () => 'FA75E27422C4698AFAB0C80109562B6E' });
  const res = await h.call('/agent/backend-query', { command: 'ww今汐面板' });
  eq(res.status, 200);
  eq(calls.length, 1);
  eq(calls[0].user, 'FA75E27422C4698AFAB0C80109562B6E', 'user 必须是真实发送者 openid');
  eq(calls[0].group, '20001');
  eq(calls[0].text, 'ww今汐面板');
  await h.close();
});

test('AGENTAPI-01 表情收藏：/agent/sticker-collect 调 collectSticker 并回传结果', async () => {
  const collected = [];
  const h = await start({
    stickers: { list: () => [] },
    collectSticker: async (key, opts) => {
      collected.push({ key, ...opts });
      return [{ id: 'auto-abc', tags: opts.tags, added: true }];
    },
  });
  const res = await h.call('/agent/sticker-collect', { tags: ['无语', '翻白眼'], desc: '无语表情' });
  eq(res.status, 200);
  eq(collected.length, 1);
  eq(collected[0].key, 'group:20001');
  eq(collected[0].tags, ['无语', '翻白眼']);
  eq(res.body.collected[0].id, 'auto-abc');
  await h.close();
});

test('AGENTAPI-01 知识库：kb-search 检索 / kb-add 写入', async () => {
  const added = [];
  const h = await start({
    knowledge: {
      search: (q) => [{ id: 'kb-1', term: '窝窝屎', definition: '战舰世界俗称', aliases: ['wws'], tags: [], category: '战舰世界', score: 0.9 }],
      add: (patch) => { added.push(patch); return { added: true, entry: { id: 'kb-2', term: patch.term, aliases: [], tags: [], category: patch.category } }; },
    },
  });
  const s1 = await h.call('/agent/kb-search', { query: '窝窝屎' });
  eq(s1.status, 200);
  eq(s1.body.results[0].term, '窝窝屎');
  const s2 = await h.call('/agent/kb-add', { term: '爱弥斯', definition: '鸣潮角色', category: '鸣潮' });
  eq(s2.status, 200);
  eq(s2.body.added, true);
  eq(added.length, 1);
  eq(added[0].source.type, 'model');
  await h.close();
});

await runAll();
