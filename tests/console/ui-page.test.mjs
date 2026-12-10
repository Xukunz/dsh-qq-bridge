// CONSOLE31 — console page assembly / preserved-server contract tests (Node only, offline).
//
// These tests are intentionally independent of implementation strings where possible:
//  * the assembled page is really served through the REAL createConsoleServer (auth first);
//  * the inline script is compiled with vm.Script (the old template-escape regression guard);
//  * every API path referenced by the browser client must be an existing server endpoint
//    (plus the frozen /api/context contract owned by CONSOLE32);
//  * the integrated context route remains behind the original token gate.
import vm from 'node:vm';
import { test, ok, eq, includes, notIncludes, runAll } from '../harness.mjs';
import { CONSOLE_PAGE } from '../../src/console/server.js';
import { DEFAULT_TOKEN, startFakeConsole, stopFakeConsole } from './fake-providers.mjs';

const PAGE = CONSOLE_PAGE;

function scriptBody() {
  const match = /<script>([\s\S]*?)<\/script>/.exec(PAGE);
  ok(match, 'assembled page must contain one inline <script>');
  return match[1];
}

test('UI-PAGE-01 自包含页面：单段内嵌脚本 vm 语法合法、无外部资源、无 </script> 截断', () => {
  ok(PAGE.startsWith('<!doctype html>'), '页面必须以 doctype 开头');
  ok(/<html lang="zh-CN"/.test(PAGE), '页面必须声明中文语言');
  includes(PAGE, 'name="viewport"');
  includes(PAGE, '<style>');
  const scripts = PAGE.match(/<script>/gi) ?? [];
  eq(scripts.length, 1, '页面必须只有一段内嵌脚本（无额外脚本入口）');
  const closes = PAGE.match(/<\/script>/gi) ?? [];
  eq(closes.length, 1, '字面量 </script> 不得出现在客户端脚本里');
  const body = scriptBody();
  ok(body.length > 4000, `客户端脚本应有实质内容，实际 ${body.length} 字符`);
  new vm.Script(body, { filename: 'console-page-inline.js' });
  // 自包含：不引用任何外部 CDN/字体/样式；原生 SVG 与系统字体即可。
  notIncludes(PAGE, 'http://');
  notIncludes(PAGE, 'https://');
  notIncludes(PAGE, '<link rel="stylesheet"');
  notIncludes(PAGE, '<iframe');
  notIncludes(PAGE, 'srcset=');
  ok(!/src=["']\/\//i.test(PAGE), '不得出现协议相对外部资源');
});

test('UI-PAGE-02 七个主分区与全部旧视图入口都在页面里（p6 旧文案断言兼容）', () => {
  for (const group of ['总览', '会话与上下文', '记忆与关系', '人格与表达', '表情与知识', '运行与工具', '用量与记录']) {
    includes(PAGE, group, `缺少主分区：${group}`);
  }
  const legacy = [
    '运行总览', '会话与最近对话', '群聊视图', '社交状态', '人格', '性格与行为', '表情库', '知识库',
    '运行模式', '接管范围', '审批与工具', '系统信息', '令牌与花费', '思考日志', '审计日志',
  ];
  for (const label of legacy) includes(PAGE, label, `缺少旧视图入口：${label}`);
  includes(PAGE, '上下文额度', '缺少上下文额度查看器入口');
  includes(PAGE, '成员记忆与关系');
  includes(PAGE, '主动回访');
});

test('UI-PAGE-03 既有写操作按钮家族与页面自检标记保留', () => {
  const acts = [
    'reset-session', 'save-allow', 'save-behavior', 'save-runtime', 'save-persona',
    'kb-search', 'kb-add', 'kb-del', 'sticker-search', 'sticker-tags', 'sticker-send',
    'social-search', 'social-correct', 'social-forget', 'social-feedback',
  ];
  for (const act of acts) includes(PAGE, `data-act="${act}"`, `缺少既有操作：${act}`);
  // 旧回归断言兼容（p6 CONSOLE-17 / 知识库多区块按钮）
  includes(PAGE, "querySelectorAll('[data-act]')");
});

test('UI-PAGE-04 前端只调用既有 API + 冻结的 /api/context 契约（无发明端点）', () => {
  const body = scriptBody();
  const allowed = new Set([
    'overview', 'sessions', 'sessions/reset', 'chat', 'runtime', 'allow', 'persona', 'behavior',
    'usage', 'turns', 'audit', 'system', 'approvals',
    'stickers', 'stickers/search', 'stickers/raw', 'stickers/tags', 'stickers/send', 'stickers/browse', 'stickers/prefs',
    'kb', 'kb/search', 'kb/add', 'kb/delete',
    'social/status', 'social/memory', 'social/relationship', 'social/affect', 'social/initiative',
    'social/correct', 'social/forget', 'social/feedback',
    'context',
  ]);
  const found = new Set();
  const re = /api(?:Raw)?\(\s*'([a-z][a-z0-9/-]*)/g;
  let m;
  while ((m = re.exec(body))) found.add(m[1]);
  ok(found.size >= 20, `应覆盖大部分既有接口，实际 ${found.size}: ${[...found].join(',')}`);
  for (const path of found) ok(allowed.has(path), `发现未登记/发明端点：${path}`);
  for (const required of ['context', 'sessions/reset', 'persona', 'behavior', 'social/forget', 'kb/delete']) {
    ok(found.has(required), `前端必须使用既有端点：${required}`);
  }
});

test('UI-PAGE-05 兼容既有 localStorage 键：token / chat-key / 主题（+ 表情库视图偏好）', () => {
  const body = scriptBody();
  const legacy = ['qq-console-token', 'qq-console-chat-key', 'qq-console-theme'];
  // 表情库「斗图 / 管理」视图偏好：只存 'compact' | 'detail'，不含任何敏感数据
  const allowed = [...legacy, 'qq-console-sticker-view'];
  for (const key of legacy) includes(body, `'${key}'`, `必须保留既有存储键：${key}`);
  const named = new Set();
  let m;
  const re = /'(qq-console-[a-z-]+)'/g;
  while ((m = re.exec(body))) named.add(m[1]);
  for (const key of named) ok(allowed.includes(key), `未登记的 qq-console 存储键：${key}`);
  // 所有 localStorage 访问都必须经过上面三个常量，不出现其它存储命名空间
  ok(!/localStorage\.(?:getItem|setItem|removeItem)\(\s*'(?!qq-console-(?:token|chat-key|theme)')/.test(body), '出现未登记 localStorage 字面量键');
});

test('UI-PAGE-06 真实 server 服务自包含页面：鉴权先于页面/API，页面不泄漏 token', async () => {
  const handle = await startFakeConsole();
  try {
    const origin = handle.origin;
    eq((await fetch(`${origin}/?token=wrong`)).status, 401);
    eq((await fetch(`${origin}/api/overview?token=wrong`)).status, 401);
    eq((await fetch(`${origin}/api/context?token=wrong&key=group:20001&kind=chat`)).status, 401);
    const pageRes = await fetch(`${origin}/?token=${encodeURIComponent(DEFAULT_TOKEN)}`);
    eq(pageRes.status, 200);
    includes(String(pageRes.headers.get('content-type')), 'text/html');
    eq(pageRes.headers.get('cache-control'), 'no-store');
    const html = await pageRes.text();
    eq(html, PAGE, '服务端必须原样输出组装后的 CONSOLE_PAGE');
    notIncludes(html, DEFAULT_TOKEN, '页面 HTML 不得包含鉴权 token 明文');
    // Integrated route: synthetic context provider, authentication unchanged.
    handle.providers.context = { get: async (key, kind) => ({ ok: true, key, kind, status: 'not-created' }) };
    const ctxRes = await fetch(`${origin}/api/context?token=${encodeURIComponent(DEFAULT_TOKEN)}&key=group:20001&kind=chat`);
    eq(ctxRes.status, 200);
    eq((await ctxRes.json()).status, 'not-created');
  } finally {
    await stopFakeConsole(handle);
  }
});

await runAll();
