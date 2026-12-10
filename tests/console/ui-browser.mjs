// CONSOLE31 — meaningful browser acceptance for the refreshed console UI.
//
// Runs ONE cached Chromium (external test tooling, read-only) against the REAL
// createConsoleServer with fake providers (no DSH/QQ/backend/model/network call).
// The only intercepted route is the frozen read-only /api/context contract owned by
// CONSOLE32, fulfilled with synthetic contract fixtures.
//
// Evidence printed as PASS/FAIL lines + JSON summary; screenshots are real browser
// captures written under reports/screenshots (CONSOLE_SHOT_DIR override).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  startFakeConsole, stopFakeConsole,
  DEFAULT_TOKEN, ROTATED_TOKEN,
  KEY_GROUP_A, KEY_GROUP_B, KEY_PRIVATE,
  XSS_TAG, XSS_SCRIPT,
} from './fake-providers.mjs';

const HERE = import.meta.dirname;
const FIXTURE_ROOT = path.resolve(HERE, '../..');
const OWN_ROOT = path.resolve(FIXTURE_ROOT, '..');
const SHOT_DIR = process.env.CONSOLE_SHOT_DIR || path.join(OWN_ROOT, 'reports/screenshots');
const REPORT_DIR = process.env.CONSOLE_REPORT_DIR || path.join(OWN_ROOT, 'reports');
const TOKEN = DEFAULT_TOKEN;
const ACTION_TIMEOUT = Number(process.env.CONSOLE_ACTION_TIMEOUT_MS) || 12000;
const WAIT_TIMEOUT = Number(process.env.CONSOLE_WAIT_TIMEOUT_MS) || 8000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// playwright-core resolution (read-only external tooling; env override + detected fallback)
// ---------------------------------------------------------------------------
function findPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE_DIR,
  ].filter(Boolean);
  for (const dir of candidates) {
    const entry = path.join(dir, 'index.mjs');
    if (fs.existsSync(entry)) return pathToFileURL(entry).href;
    const cjs = path.join(dir, 'index.js');
    if (fs.existsSync(cjs)) return pathToFileURL(cjs).href;
  }
  throw new Error(`playwright-core not found (env PLAYWRIGHT_CORE_DIR). Tried: ${candidates.join(', ')}`);
}

function findChromium() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  ].filter(Boolean);
  for (const exe of candidates) if (fs.existsSync(exe)) return exe;
  throw new Error(`cached chromium not found. Tried: ${candidates.join(', ')}`);
}

// ---------------------------------------------------------------------------
// process-group memory monitor: explicit single-browser aggregate RSS evidence
// ---------------------------------------------------------------------------
function procTable() {
  const table = new Map();
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    let stat;
    try {
      stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch {
      continue;
    }
    const close = stat.lastIndexOf(')');
    const fields = stat.slice(close + 2).split(' ');
    const ppid = Number(fields[1]);
    let rss = 0;
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const m = /VmRSS:\s+(\d+) kB/.exec(status);
      if (m) rss = Number(m[1]) * 1024;
    } catch { /* ignore */ }
    table.set(pid, { ppid, rss });
  }
  return table;
}
const memMonitor = {
  peakRssBytes: 0, peakProcessCount: 0, samples: 0, browserLaunches: 0,
  start() {
    this.timer = setInterval(() => {
      const table = procTable();
      const seen = new Set([process.pid]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const [pid, info] of table) {
          if (!seen.has(pid) && seen.has(info.ppid)) { seen.add(pid); changed = true; }
        }
      }
      let rss = 0; let count = 0;
      for (const pid of seen) { const info = table.get(pid); if (info) { rss += info.rss; count += 1; } }
      this.samples += 1;
      this.peakRssBytes = Math.max(this.peakRssBytes, rss);
      this.peakProcessCount = Math.max(this.peakProcessCount, count);
    }, 150);
    this.timer.unref?.();
  },
  stop() { clearInterval(this.timer); this.timer = null; },
  report() {
    return {
      samples: this.samples,
      peakAggregateRssMB: Math.round((this.peakRssBytes / 1048576) * 10) / 10,
      peakProcessCount: this.peakProcessCount,
      singleBrowserLaunches: this.browserLaunches,
    };
  },
};

// ---------------------------------------------------------------------------
// synthetic frozen /api/context fixtures (contract from CONSOLE30/32, not raw DSH)
// ---------------------------------------------------------------------------
const contextState = { requests: [], preset: 'known', mode: 'ok', delayMs: 0 };

function contextFixture(preset, key, kind) {
  const model = { id: 'deepseek-flash', provider: 'deepseek-official', label: 'DeepSeek V4.1 Flash' };
  const base = {
    ok: true, key, kind, status: 'available', model,
    context: {
      usedTokens: 32100, limitTokens: 128000, remainingTokens: 95900, utilization: 0.25078125,
      metric: 'current', estimated: false, source: 'dsh-session-projection',
      observedAt: Date.now() - 30000, limitSource: 'effective', pending: false,
      inputTokens: 32000, outputTokens: 900,
    },
    compaction: { status: 'not-needed', observedAt: Date.now() - 3600000 },
    notices: ['当前上下文值来自 DSH 当前会话投影，不是账户累计计费。'],
  };
  if (preset === 'unknown') {
    return {
      ...base, status: 'unknown',
      context: {
        usedTokens: null, limitTokens: null, remainingTokens: null, utilization: null,
        metric: 'unknown', estimated: false, source: 'dsh-projection-unavailable',
        observedAt: null, limitSource: 'unknown', pending: false,
      },
      compaction: { status: 'unknown', observedAt: null },
      notices: ['DSH 未返回该会话的上下文投影；未知值不填 0。'],
    };
  }
  if (preset === 'reference') {
    return {
      ...base,
      context: {
        usedTokens: 41234, limitTokens: 65536, remainingTokens: null, utilization: 0.6291046,
        metric: 'latest-input', estimated: true, source: 'last-model-request-usage',
        observedAt: Date.now() - 300000, limitSource: 'adapter-declaration', pending: false,
        inputTokens: 40500, outputTokens: 734,
      },
      compaction: { status: 'not-needed', observedAt: Date.now() - 600000 },
      notices: [
        '容量来自模型声明，仅为参考值，不是生效配置或生产环境准确上限。',
        '用量来自最近一次请求输入（估算），不代表累计计费。',
      ],
    };
  }
  if (preset === 'overlimit') {
    return {
      ...base,
      context: {
        usedTokens: 150000, limitTokens: 128000, remainingTokens: null, utilization: 1.171875,
        metric: 'latest-input', estimated: true, source: 'last-model-request-usage',
        observedAt: Date.now() - 2000, limitSource: 'effective', pending: true,
        inputTokens: 149000, outputTokens: 1000,
      },
      compaction: { status: 'pending', observedAt: null },
      notices: ['最近一次请求输入已超过当前生效窗口容量；数值可能滞后，不代表下一轮可用余额。'],
    };
  }
  if (preset === 'pending') {
    return {
      ...base, status: 'pending',
      context: { ...base.context, usedTokens: null, limitTokens: null, remainingTokens: null, utilization: null, metric: 'unknown', source: 'dsh-request-inflight', observedAt: null, limitSource: 'unknown', pending: true },
      compaction: { status: 'unknown', observedAt: null },
      notices: ['DSH 有进行中的模型请求，上下文快照可能滞后。'],
    };
  }
  return base;
}

function installContextRoute(context) {
  return context.route('**/api/context*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    contextState.requests.push({
      method: request.method(),
      key: url.searchParams.get('key'),
      kind: url.searchParams.get('kind'),
      token: request.headers()['x-console-token'] ?? '',
    });
    if (contextState.mode === 'unauthorized') {
      await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'unauthorized' }) });
      return;
    }
    if (contextState.mode === 'error') {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'context projection failed' }) });
      return;
    }
    if (contextState.mode === 'delay') await sleep(contextState.delayMs);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(contextFixture(contextState.preset, url.searchParams.get('key'), url.searchParams.get('kind'))),
    });
  });
}

// ---------------------------------------------------------------------------
// assertions + runner
// ---------------------------------------------------------------------------
const results = [];
const shots = [];
const pageErrors = [];
const failedRequests = [];
const nativeDialogs = [];
const overflowIssues = [];

function fail(message) { throw new Error(message); }
function eq(actual, expected, message = 'values differ') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) fail(`${message}: expected ${b}, got ${a}`);
}
function ok(cond, message = 'expected truthy') { if (!cond) fail(message); }
function includes(haystack, needle, message = 'missing substring') {
  if (!String(haystack).includes(needle)) fail(`${message}: ${JSON.stringify(String(haystack).slice(0, 300))} !⊃ ${JSON.stringify(needle)}`);
}
function notIncludes(haystack, needle, message = 'unexpected substring') {
  if (String(haystack).includes(needle)) fail(`${message}: found ${JSON.stringify(needle)}`);
}
async function waitFor(fn, { timeout = WAIT_TIMEOUT, interval = 25, message = 'condition not met' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > deadline) fail(`timeout: ${message}`);
    await sleep(interval);
  }
}
async function check(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    process.stdout.write(`PASS ${name} (${Date.now() - started}ms)\n`);
  } catch (error) {
    results.push({ name, ok: false, error: String(error?.message ?? error), ms: Date.now() - started });
    process.stdout.write(`FAIL ${name}\n     ${String(error?.message ?? error)}\n`);
  }
}

// ---------------------------------------------------------------------------
// browser/UI helpers
// ---------------------------------------------------------------------------
let chromiumLib = null;
let browser = null;
let context = null;
let page = null;
let consoleHandle = null;

const VIEW_HASH = {
  overview: '#/overview',
  sessions: '#/conversations/sessions',
  chat: '#/conversations/chat',
  context: '#/conversations/context',
  social: '#/memory/social',
  memory: '#/memory/members',
  initiative: '#/memory/initiative',
  settings: '#/settings',
  stickers: '#/library/stickers',
  kb: '#/library/knowledge',
  approvals: '#/runtime/tools',
  system: '#/runtime/system',
  usage: '#/records/usage',
  turns: '#/records/turns',
  audit: '#/records/audit',
};

async function openApp(hash = '#/overview') {
  await page.goto(`${consoleHandle.url}?token=${encodeURIComponent(TOKEN)}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForSelector('#app', { timeout: 10000 });
  await page.evaluate((h) => { if (location.hash !== h) location.hash = h; }, hash);
  await waitForLoaded(hash);
}

// 旧配置页已并入设置中心：用旧 id 打开对应分区（data-view 都是 settings）。
const SETTINGS_ALIAS = {
  persona: '#/settings/persona', behavior: '#/settings/engines', mode: '#/settings/reply', allow: '#/settings/scope',
};

async function waitForLoaded(hash) {
  const view = viewIdOf(hash);
  await page.waitForSelector(`#view[data-view="${view}"][data-loaded="1"]`, { timeout: 12000 });
}

function viewIdOf(hash) {
  if (/^#\/settings(?:\/|$)/.test(hash)) return 'settings';
  return Object.entries(VIEW_HASH).find(([, h]) => h === hash)?.[0] ?? 'overview';
}

async function gotoView(id) {
  const hash = VIEW_HASH[id] ?? SETTINGS_ALIAS[id];
  ok(hash, `unknown view id: ${id}`);
  if (SETTINGS_ALIAS[id] && (await page.evaluate(() => location.hash)) === hash) {
    await page.evaluate(() => { location.hash = '#/overview'; });
    await waitForLoaded('#/overview');
  }
  const before = await page.getAttribute('#view', 'data-gen').catch(() => null);
  const current = await page.evaluate(() => location.hash);
  if (current === hash) {
    await page.evaluate((h) => { location.hash = h; }, hash); // no-op: keep URL stable
    await page.click('[data-act="reload-view"]');
    await waitFor(async () => (await page.getAttribute('#view', 'data-gen')) !== before, { message: `force refresh ${id}` });
  } else {
    await page.evaluate((h) => { location.hash = h; }, hash);
  }
  await waitForLoaded(hash);
  await assertNoHorizontalOverflow(`view:${id}`);
}

async function currentViewId() {
  return page.evaluate(() => document.querySelector('#view')?.dataset.view ?? null);
}

async function assertNoHorizontalOverflow(label) {
  const dims = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
  if (dims.scrollWidth > dims.clientWidth + 1 || dims.bodyScrollWidth > dims.clientWidth + 1) {
    overflowIssues.push({ label, ...dims });
    fail(`horizontal overflow at ${label}: ${JSON.stringify(dims)}`);
  }
}

async function setTheme(theme) {
  const current = await page.getAttribute('html', 'data-theme');
  if (current !== theme) await page.click('#theme-toggle');
  await page.waitForFunction((t) => document.documentElement.dataset.theme === t, theme, { timeout: 5000 });
}

async function viewText() {
  return page.locator('#view').innerText();
}

async function fill(selector, value) {
  await page.fill(selector, value);
}

async function clickAct(act, extra = '') {
  await page.click(`[data-act="${act}"]${extra}`);
}

async function acceptConfirm() {
  await page.waitForSelector('#confirm-dialog[open]', { timeout: 5000 });
  await page.click('#confirm-ok');
  await waitFor(async () => (await page.evaluate(() => !document.querySelector('#confirm-dialog')?.open)), { message: 'confirm dialog closed' });
}

async function getToast() {
  const el = await page.$('#toast');
  if (!el) return '';
  return (await el.innerText()) || '';
}

async function shot(name, { fullPage = true } = {}) {
  await page.evaluate(async () => { if (document.fonts?.ready) await document.fonts.ready; });
  await sleep(120);
  const file = path.join(SHOT_DIR, name);
  await page.screenshot({ path: file, fullPage });
  shots.push(name);
}

function callsSince(mark, name) {
  return consoleHandle.state.calls.slice(mark).filter((c) => c.name === name);
}

// ---------------------------------------------------------------------------
// test registry
// ---------------------------------------------------------------------------
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function selectedTests() {
  const only = String(process.env.CONSOLE_ONLY || '').split(',').map((v) => v.trim()).filter(Boolean);
  return only.length ? tests.filter((t) => only.some((prefix) => t.name.startsWith(prefix))) : tests;
}

function notIncludesText(text, needle) { ok(!String(text).includes(needle), `页面不应包含：${needle}`); }

test('BX-01 桌面加载：6 个导航分组/16 页（含设置中心）、总览真实数据、无页面错误、无水平溢出', async () => {
  await openApp();
  ok((await currentViewId()) === 'overview', 'default route must be overview');
  const groups = await page.$$eval('#sidebar .nav-group-title', (els) => els.map((e) => e.textContent.trim()));
  eq(groups, ['控制台', '对话', '记忆', '资源', '记录', '系统']);
  const links = await page.$$eval('#sidebar a.nav-link', (els) => els.map((e) => e.dataset.view));
  eq(links.length, 16, `expected 16 page links, got ${links.length}: ${links.join(',')}`);
  ok(links.includes('settings'), 'settings center must be in the sidebar');
  const text = await viewText();
  includes(text, '桥接连接');
  notIncludesText(text, '后台服务');
  includes(text, '运行模式');
  includes(text, '回合健康');
  includes(text, '社交');
  includes(text, '正常回复');
  includes(text, '进行中回合');
  includes(text, '0');
  notIncludes(text, '卡死', 'idle/stalled must not be called an active hung request');
  const quickLinks = await page.$$eval('#view a[data-quick-link]', (els) => els.map((e) => e.dataset.quickLink));
  ok(quickLinks.length >= 4, `overview needs quick links, got ${quickLinks.length}`);
  const stored = await page.evaluate(() => localStorage.getItem('qq-console-token'));
  eq(stored, TOKEN, 'token compatibility storage key must be kept');
  const title = await page.innerText('#view-title');
  includes(title, '运行总览');
  await assertNoHorizontalOverflow('overview');
});

test('BX-02 全导航：16 个页面经点击/哈希可达、标题与 aria-current 正确、深链刷新有效', async () => {
  await gotoView('overview');
  for (const [id, hash] of Object.entries(VIEW_HASH)) {
    await page.evaluate((h) => { location.hash = h; }, hash);
    await waitForLoaded(hash);
    eq(await currentViewId(), id, `view id mismatch for ${hash}`);
    const active = await page.$$eval('#sidebar a.nav-link[aria-current="page"]', (els) => els.map((e) => e.dataset.view));
    eq(active, [id], `aria-current must be exactly the active view (${id})`);
    const title = await page.innerText('#view-title');
    ok(title.trim().length >= 2, `view title missing for ${id}`);
    const loaded = await page.evaluate(() => document.querySelector('#view')?.dataset.loaded);
    eq(loaded, '1');
  }
  // deep link: reload directly on a sub-page hash
  const deepHash = VIEW_HASH.memory;
  await page.goto(`${consoleHandle.url}?token=${encodeURIComponent(TOKEN)}${deepHash}`, { waitUntil: 'domcontentloaded' });
  await waitForLoaded(deepHash);
  eq(await currentViewId(), 'memory');
  const crumbs = await page.innerText('#breadcrumb');
  includes(crumbs, '记忆与关系');
});

test('BX-03 会话列表 / 群聊视图：真实会话 key、消息气泡、旧 chat-key 存储兼容', async () => {
  await gotoView('sessions');
  const rows = await page.$$eval('[data-session-row]', (els) => els.map((e) => e.dataset.key));
  eq(rows, [KEY_GROUP_A, KEY_GROUP_B, KEY_PRIVATE]);
  includes(await viewText(), '鸣潮频道');
  includes(await viewText(), '5,500', 'cumulative token buckets must be shown on sessions page');
  // legacy chat-key preference is honored by the chat view
  await page.evaluate((key) => localStorage.setItem('qq-console-chat-key', key), KEY_GROUP_B);
  await gotoView('chat');
  const selected = await page.inputValue('#chat-key');
  eq(selected, KEY_GROUP_B);
  const bubbles = await page.$$eval('[data-chat-message]', (els) => els.length);
  ok(bubbles >= 2, `chat bubbles expected, got ${bubbles}`);
  const outDir = await page.$$eval('[data-chat-message][data-dir="out"]', (els) => els.length);
  ok(outDir >= 1, 'outgoing message bubble missing');
  // switching conversation must persist the legacy storage key
  await page.selectOption('#chat-key', KEY_GROUP_A);
  await waitFor(async () => (await page.$$eval('[data-chat-message]', (els) => els.length)) >= 4, { message: 'chat reload after key switch' });
  eq(await page.evaluate(() => localStorage.getItem('qq-console-chat-key')), KEY_GROUP_A);
});

test('BX-04 上下文额度（已知）：当前投影/生效容量/利用率真实渲染', async () => {
  contextState.preset = 'known';
  contextState.requests.length = 0;
  await gotoView('context');
  await page.waitForSelector('[data-context-field="used"]', { timeout: 10000 });
  await waitFor(async () => (await page.innerText('[data-context-field="used"]')).includes('32,100'), { message: 'known context rendered' });
  includes(await page.innerText('[data-context-field="used"]'), '32,100');
  includes(await page.innerText('[data-context-field="limit"]'), '128,000');
  includes(await page.innerText('[data-context-status]'), '可用');
  includes(await page.innerText('[data-context-field="metric"]'), '当前');
  includes(await page.innerText('[data-context-field="limitSource"]'), '最近请求记录');
  includes(await viewText(), '25%');
  includes(await viewText(), 'DeepSeek V4.1 Flash');
  const gauge = await page.getAttribute('[data-gauge]', 'data-state');
  eq(gauge, 'known');
  const fillWidth = await page.$eval('[data-gauge-fill]', (el) => el.style.width);
  ok(/2[45](\.\d+)?%/.test(fillWidth), `gauge fill should reflect ~25% utilization, got ${fillWidth}`);
  const reqs = contextState.requests.filter((r) => r.key === KEY_GROUP_A || r.key === KEY_GROUP_B || r.key === KEY_PRIVATE);
  ok(reqs.length >= 1, 'context endpoint must be queried');
  ok(reqs.every((r) => r.method === 'GET'), 'context viewer must be read-only GET');
  ok(reqs.every((r) => r.token === TOKEN), 'context request must carry console token header');
  // never present session cumulative row tokens as context usage
  const sessionRowTotal = 5500;
  notIncludes(await page.innerText('[data-context-field="used"]'), sessionRowTotal.toLocaleString('en-US'));
});

test('BX-05 上下文额度（未知）：未知不为 0、无绿色进度、如实说明', async () => {
  contextState.preset = 'unknown';
  await gotoView('context');
  await waitFor(async () => (await page.innerText('[data-context-status]')).includes('未知'), { message: 'unknown status rendered' });
  const text = await viewText();
  includes(text, '未知');
  notIncludes(text, '0 / 0');
  notIncludes(text, '0%');
  eq(await page.getAttribute('[data-gauge]', 'data-state'), 'unknown');
  eq((await page.$$('[data-gauge-fill]')).length, 0, 'unknown context must not render a fake fill bar');
  includes(await page.innerText('[data-context-field="used"]'), '未知');
  includes(await page.innerText('[data-context-field="limit"]'), '未知');
  includes(await page.innerText('[data-context-field="limitSource"]'), '未知');
});

test('BX-06 上下文额度（模型声明参考容量）：标注估算/参考/最近输入，绝不声称精确剩余', async () => {
  contextState.preset = 'reference';
  await gotoView('context');
  await waitFor(async () => (await page.innerText('[data-context-field="limitSource"]')).includes('模型声明'), { message: 'reference capacity rendered' });
  const text = await viewText();
  includes(text, '模型声明');
  includes(text, '参考');
  includes(text, '估算');
  includes(text, '最近一次请求输入');
  notIncludes(text, '精确剩余');
  notIncludes(text, '下一轮可用');
  includes(await page.innerText('[data-context-field="used"]'), '41,234');
  includes(await page.innerText('[data-context-field="limit"]'), '65,536');
  eq(await page.getAttribute('[data-gauge]', 'data-state'), 'estimated');
  includes(await page.innerText('[data-context-field="observed"]'), '前');
});

test('BX-07 上下文额度（超限/请求进行中）：数值不伪造、超限如实标记', async () => {
  contextState.preset = 'overlimit';
  await gotoView('context');
  await waitFor(async () => (await viewText()).includes('150,000'), { message: 'overlimit numbers rendered' });
  const text = await viewText();
  includes(text, '超出');
  includes(text, '128,000');
  includes(text, '117%');
  includes(text, '等待用量采样');
  notIncludes(text, '精确剩余');
  includes(await page.innerText('[data-context-field="limitSource"]'), '最近请求记录');
});

test('BX-08 上下文额度：kind 选择器与所选会话范围（chat/intent/social、切换会话只查所选 key）', async () => {
  contextState.preset = 'known';
  contextState.requests.length = 0;
  await gotoView('context');
  await waitFor(async () => (await page.innerText('[data-context-field="used"]')).includes('32,100'), { message: 'known context rendered' });
  const initialReq = contextState.requests.at(-1);
  eq(initialReq.kind, 'chat');
  eq(initialReq.key, KEY_GROUP_A);
  await page.click('[data-context-kind="intent"]');
  await waitFor(() => contextState.requests.some((r) => r.kind === 'intent'), { message: 'intent kind requested' });
  await page.click('[data-context-kind="social"]');
  await waitFor(() => contextState.requests.some((r) => r.kind === 'social'), { message: 'social kind requested' });
  const beforeKeys = new Set(contextState.requests.map((r) => r.key));
  eq([...beforeKeys], [KEY_GROUP_A], 'context must only query the selected owned conversation');
  contextState.requests.length = 0;
  await page.selectOption('#context-key', KEY_GROUP_B);
  await waitFor(() => contextState.requests.some((r) => r.key === KEY_GROUP_B), { message: 'context scope follows conversation selection' });
  const afterKeys = new Set(contextState.requests.map((r) => r.key));
  ok(!afterKeys.has(KEY_GROUP_A), 'after switching scope the client must not keep polling the previous conversation');
  eq(await page.getAttribute('[data-context-kind="social"]', 'aria-pressed'), 'true');
  // switching conversations must not silently reset any session
  const resetCalls = consoleHandle.state.calls.filter((c) => c.name === 'sessions.reset');
  eq(resetCalls.length, 0, 'context viewing must never reset/compact a session');
});

test('BX-09 设置中心草稿：保存栏计数/失败保留草稿并标出分区/跨导航不丢/成功后如实显示服务端说明', async () => {
  consoleHandle.state.controls.failPersonaSaveOnce = true;
  await gotoView('persona');
  const box = '[data-setting="persona.text"]';
  const original = await page.inputValue(box);
  includes(original, '鲸鱼娘');
  ok(await page.isHidden('[data-save-bar]'), 'save bar hidden before edit');
  const draft = original + '\n\n草稿标记：未保存的补充';
  await fill(box, draft);
  ok(await page.isVisible('[data-save-bar]'), 'save bar visible after edit');
  includes(await page.innerText('[data-save-summary]'), '1 项');
  await clickAct('save-settings');
  await page.waitForSelector('[data-settings-error="persona"]', { timeout: 8000 });
  includes(await page.innerText('[data-settings-error="persona"]'), '失败');
  eq(await page.inputValue(box), draft, 'draft must survive a failed save');
  ok(await page.isVisible('[data-save-bar]'));
  await gotoView('overview');
  eq((await page.innerText('#nav-settings-dirty')).trim(), '1');
  await gotoView('persona');
  eq(await page.inputValue(box), draft, 'draft must survive navigation');
  await clickAct('save-settings');
  await page.waitForSelector('[data-settings-notice="persona"]', { timeout: 8000 });
  includes(await page.innerText('[data-settings-notice="persona"]'), 'install-dsh-mcp');
  ok(await page.isHidden('[data-save-bar]'), 'save bar hidden after save');
});

test('BX-10 过期响应：旧页面延迟响应不得覆盖新页面', async () => {
  consoleHandle.state.controls.sessionsDelayMs = 600;
  // start loading the sessions page, then leave while /api/sessions is still in flight
  await page.evaluate(() => { location.hash = '#/conversations/sessions'; });
  await sleep(120);
  await page.evaluate(() => { location.hash = '#/overview'; });
  await waitForLoaded('#/overview');
  await sleep(900);
  eq(await currentViewId(), 'overview');
  notIncludes(await viewText(), '鸣潮频道', 'delayed sessions response from the abandoned page must be discarded');
  consoleHandle.state.controls.sessionsDelayMs = 0;
});

test('BX-11 表情库：缩略图/搜索/标签编辑/手动发送（假通道）与空态', async () => {
  await gotoView('stickers');
  await page.waitForSelector('[data-sticker-card]', { timeout: 10000 });
  const cards = await page.$$eval('[data-sticker-card]', (els) => els.length);
  eq(cards, 3);
  await waitFor(async () => page.$eval('[data-sticker-thumb]', (img) => img.complete && img.naturalWidth > 0), { message: 'sticker thumbnail loaded from signed original URL' });
  // 原有管理功能在「管理」视图（斗图视图默认隐藏管理信息）
  if (await page.$('[data-act="sticker-view"][data-mode="detail"][aria-pressed="false"]')) {
    await page.click('[data-act="sticker-view"][data-mode="detail"]');
    await page.waitForSelector('[data-act="sticker-tags"][data-id="sticker-01"]', { timeout: 5000 });
  }
  // tags inline editor -> one POST via real server handler
  const beforeTags = callsSince(0, 'stickers.setTags').length;
  await page.click('[data-act="sticker-tags"][data-id="sticker-01"]');
  await page.waitForSelector('[data-sticker-editor]', { timeout: 5000 });
  await fill('[data-sticker-tags-input]', '无语, 呆滞');
  await page.click('[data-act="sticker-tags-save"]');
  await waitFor(() => callsSince(0, 'stickers.setTags').length === beforeTags + 1, { message: 'sticker tag mutation recorded once' });
  const tagCall = callsSince(0, 'stickers.setTags').at(-1);
  eq(tagCall.args, { id: 'sticker-01', patch: { tags: ['无语', '呆滞'] } });
  // search via existing endpoint
  await fill('#sk-query', '开心');
  await clickAct('sticker-search');
  await waitFor(async () => (await page.innerText('#sk-results')).includes('sticker-01'), { message: 'sticker search results' });
  includes(await page.innerText('#sk-results'), '开心');
  // manual send through fake channel only (browser never talks to QQ)
  const beforeSend = callsSince(0, 'stickers.send').length;
  await fill('#sk-id', 'sticker-01');
  const keyOptions = await page.$$eval('#sk-key option', (els) => els.map((e) => e.value));
  ok(keyOptions.includes(KEY_GROUP_A), 'send form must offer real owned conversation keys');
  await page.selectOption('#sk-key', KEY_GROUP_A);
  await clickAct('sticker-send');
  await acceptConfirm();
  await waitFor(() => callsSince(0, 'stickers.send').length === beforeSend + 1, { message: 'sticker send recorded once' });
  eq(callsSince(0, 'stickers.send').at(-1).args, { key: KEY_GROUP_A, id: 'sticker-01' });
  // empty state
  consoleHandle.state.controls.emptyStickers = true;
  await gotoView('stickers');
  await waitFor(async () => (await viewText()).includes('表情库为空'), { message: 'sticker empty state' });
  consoleHandle.state.controls.emptyStickers = false;
});

test('BX-12 知识库：列表/检索/新增/删除与明确空态、失败重试', async () => {
  await gotoView('kb');
  await page.waitForSelector('[data-kb-row]', { timeout: 10000 });
  eq((await page.$$('[data-kb-row]')).length, 3);
  includes(await viewText(), '窝窝屎');
  // search
  await fill('#kb-q', '窝窝屎');
  await clickAct('kb-search');
  await waitFor(async () => (await page.innerText('#kb-results')).includes('窝窝屎'), { message: 'kb search results' });
  // add exact payload
  const beforeAdd = callsSince(0, 'knowledge.add').length;
  await fill('#kb-term', '爱弥斯');
  await fill('#kb-def', '鸣潮角色，湮灭属性主 C。');
  await fill('#kb-alias', 'Aemis amor');
  await fill('#kb-tags', '鸣潮,角色');
  await fill('#kb-cat', '鸣潮');
  await clickAct('kb-add');
  await waitFor(() => callsSince(0, 'knowledge.add').length === beforeAdd + 1, { message: 'kb add recorded once' });
  eq(callsSince(0, 'knowledge.add').at(-1).args, {
    term: '爱弥斯', definition: '鸣潮角色，湮灭属性主 C。',
    aliases: ['Aemis', 'amor'], tags: ['鸣潮', '角色'], category: '鸣潮',
  });
  // delete exact payload + confirm modal scope wording
  const beforeDel = callsSince(0, 'knowledge.remove').length;
  await page.click('[data-act="kb-del"][data-id="kb-1"]');
  await page.waitForSelector('#confirm-dialog[open]', { timeout: 5000 });
  includes(await page.innerText('#confirm-body'), 'kb-1');
  await page.click('#confirm-ok');
  await waitFor(() => callsSince(0, 'knowledge.remove').length === beforeDel + 1, { message: 'kb delete recorded once' });
  eq(callsSince(0, 'knowledge.remove').at(-1).args, { id: 'kb-1' });
  // failure state with retry
  consoleHandle.state.controls.failKbSearch = true;
  await fill('#kb-q', '爆炸');
  await clickAct('kb-search');
  await page.waitForSelector('[data-error][data-scope="kb-search"]', { timeout: 8000 });
  consoleHandle.state.controls.failKbSearch = false;
  await page.click('[data-retry][data-scope="kb-search"]');
  await waitFor(async () => !(await page.$('[data-error][data-scope="kb-search"]')), { message: 'kb retry clears error' });
  // empty state
  consoleHandle.state.controls.emptyKb = true;
  await gotoView('kb');
  await waitFor(async () => (await viewText()).includes('知识库还没有词条'), { message: 'kb empty state' });
  consoleHandle.state.controls.emptyKb = false;
});

test('BX-13 记忆与关系：范围必填、事实/不确定/关系证据、更正/遗忘/反馈精确载荷', async () => {
  await gotoView('memory');
  includes(await viewText(), '不提供成员名册', 'member id guidance required when no roster exists');
  const beforeSearch = consoleHandle.state.calls.filter((c) => c.name === 'social.memory').length;
  await fill('#skm-key', KEY_GROUP_A);
  await fill('#skm-user', '30001');
  await clickAct('social-search');
  await waitFor(() => consoleHandle.state.calls.filter((c) => c.name === 'social.memory').length === beforeSearch + 1, { message: 'memory read once' });
  eq(consoleHandle.state.calls.filter((c) => c.name === 'social.memory').at(-1).args, { key: KEY_GROUP_A, userId: '30001' });
  await waitFor(async () => (await page.innerText('[data-memory-results]')).includes('长离'), { message: 'facts rendered' });
  includes(await page.innerText('[data-memory-results]'), '不确定');
  const beforeRel = consoleHandle.state.calls.filter((c) => c.name === 'social.relationship').length;
  await clickAct('social-relationship');
  await waitFor(() => consoleHandle.state.calls.filter((c) => c.name === 'social.relationship').length === beforeRel + 1, { message: 'relationship read once' });
  await waitFor(async () => (await page.innerText('[data-relationship-results]')).includes('熟悉'), { message: 'relationship band rendered' });
  includes(await page.innerText('[data-relationship-results]'), 'sharedEvents');
  includes(await page.innerText('[data-relationship-results]'), '不是权限来源');
  // no fabricated consent/authorization claims in this area
  const areaText = await viewText();
  notIncludes(areaText, '用户已同意');
  notIncludes(areaText, '高权限');
  // correction payload (keep existing source/scope contract)
  const beforeCorrect = consoleHandle.state.calls.filter((c) => c.name === 'social.correct').length;
  await fill('#skm-correct', '我喜欢长离');
  await clickAct('social-correct');
  await waitFor(() => consoleHandle.state.calls.filter((c) => c.name === 'social.correct').length === beforeCorrect + 1, { message: 'correction recorded once' });
  eq(consoleHandle.state.calls.filter((c) => c.name === 'social.correct').at(-1).args, {
    key: KEY_GROUP_A, userId: '30001', text: '我喜欢长离', source: 'operator-console', scope: 'member',
  });
  // forget payload, with modal showing the exact member scope
  const beforeForget = consoleHandle.state.calls.filter((c) => c.name === 'social.forget').length;
  await clickAct('social-forget');
  await page.waitForSelector('#confirm-dialog[open]', { timeout: 5000 });
  const body = await page.innerText('#confirm-body');
  includes(body, KEY_GROUP_A);
  includes(body, '30001');
  await page.click('#confirm-ok');
  await waitFor(() => consoleHandle.state.calls.filter((c) => c.name === 'social.forget').length === beforeForget + 1, { message: 'forget recorded once' });
  eq(consoleHandle.state.calls.filter((c) => c.name === 'social.forget').at(-1).args, {
    key: KEY_GROUP_A, userId: '30001', all: true, reason: 'operator-console', source: 'operator-console', scope: 'member',
  });
  // scoped feedback payload
  const beforeFeedback = consoleHandle.state.calls.filter((c) => c.name === 'social.feedback').length;
  await page.selectOption('#skm-scope', 'conversation');
  await fill('#skm-feedback', '少用网络梗');
  await clickAct('social-feedback');
  await waitFor(() => consoleHandle.state.calls.filter((c) => c.name === 'social.feedback').length === beforeFeedback + 1, { message: 'feedback recorded once' });
  eq(consoleHandle.state.calls.filter((c) => c.name === 'social.feedback').at(-1).args, {
    key: KEY_GROUP_A, userId: '30001', scope: 'conversation', hint: '少用网络梗', source: 'operator-console', by: 'operator',
  });
});

test('BX-14 社交状态与主动回访：如实诊断（memory.facts.total）、平台能力、待回访列表', async () => {
  await gotoView('social');
  await page.waitForSelector('[data-memory-total]', { timeout: 10000 });
  eq((await page.innerText('[data-memory-total]')).trim(), '37', 'must read memory.facts.total (old UI read memory.stats.facts)');
  const text = await viewText();
  includes(text, '主动推送');
  includes(text, '不支持');
  includes(text, '只影响表达');
  includes(text, '鸣潮');
  await gotoView('initiative');
  await page.waitForSelector('[data-proposal]', { timeout: 10000 });
  eq((await page.$$('[data-proposal]')).length, 2);
  includes(await page.innerText('[data-initiative-pending]'), '2');
  includes(await viewText(), '未完成的约定');
  includes(await viewText(), '被动窗口');
  notIncludes(await viewText(), '冷启动推送已支持');
});

test('BX-15 运行与工具：模式、接管范围、工具边界、系统信息', async () => {
  await gotoView('mode');
  await page.waitForSelector('.seg-opt[data-setting="runtime.mode"]', { timeout: 10000 });
  eq((await page.$$('.seg-opt[data-setting="runtime.mode"]')).length, 2);
  notIncludesText(await viewText(), '查询游戏后台');
  await gotoView('allow');
  await page.waitForSelector('[data-setting="allow.groups"]', { timeout: 10000 });
  includes(await viewText(), '黑名单');
  await gotoView('approvals');
  await page.waitForSelector('[data-allowed-tools]', { timeout: 10000 });
  const approvals = await viewText();
  includes(approvals, '前置拒绝');
  includes(approvals, 'bash');
  includes(approvals, 'mcp__qq-safe__qq_*');
  await gotoView('system');
  await page.waitForSelector('[data-system-version]', { timeout: 10000 });
  const system = await viewText();
  includes(system, process.version);
  includes(system, '127.0.0.1:3100');
  includes(system, 'bridge.inbound-failed');
  notIncludes(system, '重启服务');
});

test('BX-16 用量与记录：累计计费独立于上下文、思考日志可展开、审计可筛选', async () => {
  await gotoView('usage');
  await page.waitForSelector('[data-usage-total]', { timeout: 10000 });
  const usage = await viewText();
  includes(usage, '累计');
  includes(usage, '¥');
  includes(usage, '2026-11-04');
  includes(usage, '不是当前上下文窗口占用');
  eq((await page.$$('[data-usage-row]')).length, 3);
  await gotoView('turns');
  await page.waitForSelector('[data-turn]', { timeout: 10000 });
  eq((await page.$$('[data-turn]')).length, 2);
  includes(await viewText(), '思维链');
  await page.locator('[data-turn]').first().locator('summary').click();
  await waitFor(async () => (await page.innerText('#view')).includes('用户在问今晚的安排'), { message: 'turn details expand' });
  // client-side filter (no invented endpoint)
  await fill('#turns-filter', 'group:20002');
  await waitFor(async () => (await page.$$('[data-turn]')).length === 1, { message: 'turn filter applies' });
  await gotoView('audit');
  await page.waitForSelector('[data-audit-event]', { timeout: 10000 });
  ok((await page.$$('[data-audit-event]')).length >= 4);
  await fill('#audit-filter', 'bridge.started');
  await waitFor(async () => (await page.$$('[data-audit-event]')).length === 1, { message: 'audit filter applies' });
  // expand row to read long JSON fields
  await page.locator('[data-audit-event]').first().click();
  await waitFor(async () => (await page.innerText('#view')).includes('reverse-ws'), { message: 'audit row expands data' });
});

test('BX-17 主题、移动端抽屉与响应式：浅/深色持久化、390px 无溢出', async () => {
  await gotoView('overview');
  await setTheme('light');
  eq(await page.getAttribute('html', 'data-theme'), 'light');
  eq(await page.evaluate(() => localStorage.getItem('qq-console-theme')), 'light');
  await gotoView('mode');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForLoaded('#/settings/reply');
  eq(await page.getAttribute('html', 'data-theme'), 'light', 'theme must persist across reload');
  await setTheme('dark');
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoView('overview');
  const menuVisible = await page.isVisible('#nav-toggle');
  ok(menuVisible, 'mobile menu button must be visible at 390px');
  eq(await page.getAttribute('#nav-toggle', 'aria-expanded'), 'false');
  await page.click('#nav-toggle');
  await page.waitForSelector('#sidebar[data-open="true"]', { timeout: 5000 });
  eq(await page.getAttribute('#nav-toggle', 'aria-expanded'), 'true');
  await page.click('#sidebar a[data-view="context"]');
  await waitForLoaded(VIEW_HASH.context);
  await waitFor(async () => (await page.getAttribute('#nav-toggle', 'aria-expanded')) === 'false', { message: 'drawer closes after navigation' });
  await assertNoHorizontalOverflow('mobile:context');
  await page.setViewportSize({ width: 1440, height: 1000 });
});

test('BX-18 可访问性与动效：可见焦点、表单可访问名、reduced-motion', async () => {
  await gotoView('persona');
  await page.evaluate(() => document.getElementById('main-content')?.focus());
  let focused = '';
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press('Tab');
    focused = await page.evaluate(() => {
      const el = document.activeElement;
      return el ? `${el.tagName}|${el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 30) ?? ''}` : '';
    });
    if (focused.startsWith('A|') || focused.startsWith('BUTTON|')) break;
  }
  ok(focused.startsWith('A|') || focused.startsWith('BUTTON|'), `keyboard Tab must focus interactive controls, got ${focused}`);
  const outline = await page.evaluate(() => {
    const el = document.activeElement;
    const style = getComputedStyle(el);
    return { width: style.outlineWidth, style: style.outlineStyle, shadow: style.boxShadow };
  });
  ok(parseFloat(outline.width) > 0 || outline.style !== 'none' || outline.shadow !== 'none', `visible focus indicator required, got ${JSON.stringify(outline)}`);
  // every control on the page has an accessible name
  await gotoView('persona');
  const unnamed = await page.$$eval('#view button, #view a, #view input, #view select, #view textarea', (els) => els.filter((el) => {
    const name = el.getAttribute('aria-label') ?? el.getAttribute('title') ?? el.labels?.[0]?.textContent ?? el.textContent ?? '';
    return !String(name).trim();
  }).map((el) => `${el.tagName}#${el.id}`));
  eq(unnamed, [], 'all interactive controls need an accessible name');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await gotoView('overview');
  const transition = await page.$eval('.card', (el) => getComputedStyle(el).transitionDuration);
  eq(transition, '0s', 'reduced-motion must disable transitions on cards');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
});

test('BX-19 截图：桌面/移动、浅色/深色真实界面', async () => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await setTheme('dark');
  await gotoView('overview');
  await shot('01-overview-desktop-dark.png');
  await setTheme('light');
  await shot('02-overview-desktop-light.png');
  await setTheme('dark');
  await gotoView('sessions');
  await shot('03-sessions-desktop-dark.png');
  contextState.preset = 'known';
  await gotoView('context');
  await waitFor(async () => (await page.innerText('[data-context-field="used"]')).includes('32,100'));
  await shot('04-context-known-desktop-dark.png');
  contextState.preset = 'reference';
  await setTheme('light');
  await gotoView('context');
  await waitFor(async () => (await page.innerText('[data-context-field="limitSource"]')).includes('模型声明'));
  await shot('05-context-reference-desktop-light.png');
  await setTheme('dark');
  contextState.preset = 'unknown';
  await gotoView('context');
  await waitFor(async () => (await page.innerText('[data-context-status]')).includes('未知'));
  await shot('06-context-unknown-desktop-dark.png');
  await setTheme('dark');
  await gotoView('memory');
  await fill('#skm-key', KEY_GROUP_A);
  await fill('#skm-user', '30001');
  await clickAct('social-search');
  await clickAct('social-relationship');
  await waitFor(async () => (await page.innerText('[data-memory-results]')).includes('长离'));
  await shot('07-memory-desktop-dark.png');
  await gotoView('persona');
  await shot('08-settings-persona-desktop-dark.png');
  await setTheme('light');
  await gotoView('behavior');
  await shot('09-settings-engines-desktop-light.png');
  await gotoView('stickers');
  await waitFor(async () => page.$eval('[data-sticker-thumb]', (img) => img.complete && img.naturalWidth > 0));
  await shot('10-stickers-desktop-light.png');
  await setTheme('dark');
  await gotoView('kb');
  await shot('11-knowledge-desktop-dark.png');
  await gotoView('usage');
  await shot('12-usage-desktop-dark.png');
  await gotoView('turns');
  await page.locator('[data-turn]').first().locator('summary').click();
  await shot('13-turns-desktop-dark.png');
  await gotoView('audit');
  await shot('14-audit-desktop-dark.png');
  // mobile
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoView('overview');
  await shot('15-mobile-overview-dark.png');
  await page.click('#nav-toggle');
  await page.waitForSelector('#sidebar[data-open="true"]');
  await sleep(200);
  await shot('16-mobile-drawer-dark.png', { fullPage: false });
  await page.click('#sidebar a[data-view="context"]');
  await waitForLoaded(VIEW_HASH.context);
  contextState.preset = 'known';
  await gotoView('context');
  await waitFor(async () => (await page.innerText('[data-context-field="used"]')).includes('32,100'));
  await setTheme('light');
  await shot('17-mobile-context-light.png');
  await setTheme('dark');
  await gotoView('memory');
  await shot('18-mobile-memory-dark.png');
  await page.setViewportSize({ width: 1440, height: 1000 });
  ok(shots.length >= 18, `expected at least 18 screenshots, got ${shots.length}`);
});

test('BX-20 视图只读轮询：仅当前上下文面板、有界、导航后停止、不产生写操作', async () => {
  contextState.preset = 'known';
  contextState.requests.length = 0;
  await page.evaluate(() => document.getElementById('main-content')?.setAttribute('data-context-poll-ms', '350'));
  await gotoView('context');
  await waitFor(async () => (await page.innerText('[data-context-field="used"]')).includes('32,100'));
  const mutationMark = consoleHandle.state.calls.length;
  await waitFor(() => contextState.requests.length >= 3, { timeout: 6000, message: 'bounded context polling repeats' });
  ok(contextState.requests.every((r) => r.method === 'GET'), 'polling must be read-only GET');
  await gotoView('overview');
  await sleep(500);
  const afterNav = contextState.requests.length;
  await sleep(900);
  eq(contextState.requests.length, afterNav, 'polling must stop after leaving the context view');
  const writes = consoleHandle.state.calls.slice(mutationMark).filter((c) => /\.(reset|update|save|add|remove|setTags|send|correct|forget|feedback)$/.test(c.name));
  eq(writes, [], 'polling must never trigger a write operation');
  await page.evaluate(() => document.getElementById('main-content')?.removeAttribute('data-context-poll-ms'));
});

test('BX-21 认证失效可恢复：401 后显示令牌重试面板、不泄漏密钥、恢复后可用', async () => {
  await gotoView('overview');
  const oldPort = consoleHandle.addr.port;
  await stopFakeConsole(consoleHandle);
  let rotated = null;
  for (let attempt = 0; attempt < 10 && !rotated; attempt += 1) {
    try {
      rotated = await startFakeConsole({ token: ROTATED_TOKEN, port: oldPort });
    } catch (error) {
      if (!String(error?.message ?? error).includes('EADDRINUSE')) throw error;
      await sleep(120);
    }
  }
  ok(rotated, 'could not restart fake console on the same private port');
  consoleHandle = rotated;
  // force a real authenticated API refresh -> 401 from the real server auth gate
  await page.evaluate(() => { location.hash = '#/records/audit'; });
  await page.waitForSelector('#auth-panel:not([hidden])', { timeout: 10000 });
  eq(await page.getAttribute('#auth-token', 'type'), 'password');
  const panelText = await page.innerText('#auth-panel');
  includes(panelText, '令牌');
  ok(!panelText.includes(TOKEN) && !panelText.includes(ROTATED_TOKEN), 'auth panel must never print the token value');
  await fill('#auth-token', ROTATED_TOKEN);
  await page.click('#auth-submit');
  await waitFor(async () => (await page.evaluate(() => document.querySelector('#auth-panel')?.hidden === true)), { timeout: 10000, message: 'auth panel closed after token update' });
  await waitForLoaded('#/records/audit');
  eq(await page.evaluate(() => localStorage.getItem('qq-console-token')), ROTATED_TOKEN, 'token compatibility storage updated');
  includes(await viewText(), 'bridge.started');
});

test('BX-22 XSS：恶意文本按文本渲染，不执行、不产生注入元素', async () => {
  await gotoView('sessions');
  includes(await viewText(), XSS_TAG, 'session title XSS sample must render as text');
  await page.evaluate((key) => localStorage.setItem('qq-console-chat-key', key), KEY_GROUP_A);
  await gotoView('chat');
  await waitFor(async () => (await viewText()).includes('<script>'), { message: 'chat XSS sample rendered as text' });
  includes(await viewText(), '<script>window.__xss_chat=1</script>');
  await gotoView('kb');
  await waitFor(async () => (await viewText()).includes('爱弥斯'));
  includes(await viewText(), 'onerror=');
  await gotoView('memory');
  await fill('#skm-key', KEY_GROUP_A);
  await fill('#skm-user', '30001');
  await clickAct('social-search');
  await waitFor(async () => (await page.innerText('[data-memory-results]')).includes('长离'));
  includes(await page.innerText('[data-memory-results]'), '<img src=x');
  await gotoView('persona');
  includes(await page.inputValue('[data-setting="persona.text"]'), '<img src=x onerror=');
  await gotoView('audit');
  await waitFor(async () => (await page.innerText('#view')).includes('bridge.started'));
  const injected = await page.evaluate(() => ({
    xss: window.__xss ?? null,
    xssChat: window.__xss_chat ?? null,
    xssAttr: window.__xss_attr ?? null,
    xssPersona: window.__xss_persona ?? null,
    evilImgs: document.querySelectorAll('img[src="x"]').length,
    scripts: document.querySelectorAll('#view script').length,
  }));
  eq(injected, { xss: null, xssChat: null, xssAttr: null, xssPersona: null, evilImgs: 0, scripts: 0 });
});

test('BX-23 既有写操作全部经真实 server 生效一次且载荷精确（模式/接管/行为/重置）', async () => {
  // runtime modes (settings -> 回复节奏)
  await gotoView('mode');
  await page.waitForSelector('.seg-opt[data-setting="runtime.mode"]', { timeout: 10000 });
  await page.click('.seg-opt[data-setting="runtime.mode"][data-value="mute"]');
  const beforeRuntime = callsSince(0, 'runtime.update').length;
  await clickAct('save-settings');
  await waitFor(() => callsSince(0, 'runtime.update').length === beforeRuntime + 1, { message: 'runtime save once' });
  eq(callsSince(0, 'runtime.update').at(-1).args, { mode: 'mute' });
  await waitFor(async () => (await getToast()).includes('运行模式'), { message: 'runtime save toast' });
  // allow list (settings -> 接管范围)
  await gotoView('allow');
  await page.waitForSelector('[data-setting="allow.groups"]', { timeout: 10000 });
  await fill('[data-setting="allow.groups"]', '20001\n20002');
  await page.uncheck('[data-setting="allow.allowAllWhenEmpty"]');
  await page.check('[data-setting="allow.commandsWithoutMention"]');
  await fill('[data-setting="allow.denyUsers"]', '88888');
  const beforeAllow = callsSince(0, 'allow.update').length;
  await clickAct('save-settings');
  await waitFor(() => callsSince(0, 'allow.update').length === beforeAllow + 1, { message: 'allow save once' });
  eq(callsSince(0, 'allow.update').at(-1).args, {
    groups: ['20001', '20002'], denyUsers: ['88888'], allowAllWhenEmpty: false, commandsWithoutMention: true,
  });
  // behavior: only the changed fields are sent, converted to API units
  await gotoView('mode');
  await page.waitForSelector('[data-setting="behavior.participation"]', { timeout: 10000 });
  await page.$eval('[data-setting="behavior.participation"]', (el) => { el.value = '0.7'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await gotoView('behavior');
  await page.click('.seg-opt[data-setting="behavior.reasoningEffort"][data-value="high"]');
  await fill('[data-setting="behavior.turnTimeoutMs"]', '90');
  const beforeBehavior = callsSince(0, 'behavior.update').length;
  await clickAct('save-settings');
  await waitFor(() => callsSince(0, 'behavior.update').length === beforeBehavior + 1, { message: 'behavior save once' });
  const behaviorArgs = callsSince(0, 'behavior.update').at(-1).args;
  eq(behaviorArgs, { participation: 0.7, reasoningEffort: 'high', turnTimeoutMs: 90000 });
  // session reset with exact selected scope
  await gotoView('sessions');
  await page.waitForSelector('[data-session-row]', { timeout: 10000 });
  const beforeReset = callsSince(0, 'sessions.reset').length;
  await page.click('[data-act="reset-session"][data-key="group:20002"]');
  await page.waitForSelector('#confirm-dialog[open]', { timeout: 5000 });
  includes(await page.innerText('#confirm-body'), 'group:20002');
  await page.click('#confirm-ok');
  await waitFor(() => callsSince(0, 'sessions.reset').length === beforeReset + 1, { message: 'session reset once' });
  eq(callsSince(0, 'sessions.reset').at(-1).args, { key: 'group:20002' });
  // persona save exact payload (last mutation family)
  await gotoView('persona');
  const beforePersona = callsSince(0, 'persona.save').length;
  await fill('[data-setting="persona.text"]', '# 鲸鱼娘人设\n\n浏览器测试保存后的文本。');
  await clickAct('save-settings');
  await waitFor(() => callsSince(0, 'persona.save').length === beforePersona + 1, { message: 'persona save once' });
  eq(callsSince(0, 'persona.save').at(-1).args, { text: '# 鲸鱼娘人设\n\n浏览器测试保存后的文本。' });
});

test('BX-24 真实浏览器卫生：无页面错误、无失败请求、无原生弹窗、无横向溢出', async () => {
  // exercise every route once more after mutations to catch render regressions
  for (const id of Object.keys(VIEW_HASH)) await gotoView(id);
  eq(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`);
  eq(failedRequests, [], `failed requests: ${failedRequests.join(' | ')}`);
  eq(nativeDialogs, [], `unexpected native dialogs (confirm/prompt) were used: ${nativeDialogs.join(' | ')}`);
  eq(overflowIssues, [], `horizontal overflow observed: ${JSON.stringify(overflowIssues)}`);
});

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  if (!process.env.TMPDIR || !TMPDIR_OWNED) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'console-v2-browser-'));
    fs.chmodSync(tmp, 0o700);
    process.env.TMPDIR = tmp;
  }
  const { default: playwright } = await import(findPlaywright());
  chromiumLib = playwright.chromium;
  const executablePath = findChromium();
  process.stdout.write(`BROWSER playwright=${process.env.PLAYWRIGHT_CORE_DIR ?? 'detected'} chromium=${executablePath}\n`);
  memMonitor.start();
  browser = await chromiumLib.launch({
    executablePath,
    headless: true,
    chromiumSandbox: false,
    args: [
      '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run',
      '--no-default-browser-check', '--disable-background-networking', '--disable-extensions',
      '--disable-sync', '--metrics-recording-only', '--mute-audio', '--force-color-profile=srgb',
      '--disable-features=Translate,MediaRouter,OptimizationHints,NetworkPrediction',
      '--js-flags=--max-old-space-size=128',
      ...(process.env.CONSOLE_SINGLE_PROCESS === '0' ? [] : ['--single-process']),
    ],
  });
  memMonitor.browserLaunches = 1;
  context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: 'zh-CN',
    timezoneId: 'America/New_York',
    colorScheme: 'dark',
    serviceWorkers: 'block',
    deviceScaleFactor: 1,
  });
  await installContextRoute(context);
  page = await context.newPage();
  page.setDefaultTimeout(ACTION_TIMEOUT);
  page.on('pageerror', (error) => pageErrors.push(String(error?.message ?? error)));
  page.on('requestfailed', (request) => {
    if (!request.url().includes('/api/context')) failedRequests.push(`${request.method()} ${request.url()} ${request.failure()?.errorText ?? ''}`);
  });
  page.on('dialog', async (dialog) => {
    nativeDialogs.push(`${dialog.type()}: ${dialog.message()}`);
    await dialog.dismiss().catch(() => {});
  });
  consoleHandle = await startFakeConsole({ token: TOKEN });
  try {
    for (const { name, fn } of selectedTests()) await check(name, fn);
  } finally {
    const memory = memMonitor.report();
    memMonitor.stop();
    const summary = {
      token: 'synthetic-test-token-only',
      tests: results,
      passed: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      screenshots: shots,
      pageErrors,
      failedRequests,
      nativeDialogs,
      memory,
      target: consoleHandle?.origin ?? null,
    };
    fs.writeFileSync(path.join(REPORT_DIR, 'browser-summary.json'), JSON.stringify(summary, null, 2));
    process.stdout.write(`\nBROWSER-MEMORY ${JSON.stringify(memory)}\n`);
    process.stdout.write(`SCREENSHOTS ${shots.length}: ${shots.join(', ')}\n`);
    process.stdout.write(`\n${summary.passed}/${results.length} browser checks passed${summary.failed ? `, ${summary.failed} FAILED` : ''}\n`);
    try { await context?.close(); } catch { /* ignore */ }
    try { await browser?.close(); } catch { /* ignore */ }
    try { await stopFakeConsole(consoleHandle); } catch { /* ignore */ }
  }
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

const TMPDIR_OWNED = Boolean(process.env.CONSOLE_TMPDIR_OWNED);
await main();
