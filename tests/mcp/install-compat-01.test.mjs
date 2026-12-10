// COMPAT-PORT-01 / COMPAT-01 focused：QQ 聊天 persona 的 suffix 不得引用未注册的 {{cwd}}，
// 复用生产的空 suffix，同时保留允许的 {{model}}、全部 QQ/chat+intent preset 与工具守卫。
// 静态生成配置断言 + 显式假 DSH_HOME/TMPDIR（均在本任务根内）跑安装器；绝不安装真实 profile。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test, eq, ok, runAll } from '../harness.mjs';
import { buildEntries, planWrite } from '../../scripts/install-dsh-mcp.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const installer = path.join(ROOT, 'scripts', 'install-dsh-mcp.mjs');
// 显式 per-test 假 TMPDIR/DSH_HOME 基址：必须落在本任务私有根内（compat-port-01）。
const TMP_BASE = path.join(ROOT, '.test-tmp');
fs.mkdirSync(TMP_BASE, { recursive: true, mode: 0o700 });

const PERSONA = '# 测试人设\n语气：短句';

function seedExplicit(label) {
  const dir = fs.mkdtempSync(path.join(TMP_BASE, `${label}-`));
  const fakeTmp = path.join(dir, 'tmp');
  const dshHome = path.join(dir, 'dsh-home');
  fs.mkdirSync(fakeTmp, { recursive: true, mode: 0o700 });
  const profile = path.join(dshHome, 'profiles', 'web');
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const patch = path.join(profile, 'cordis.patch.yml');
  fs.writeFileSync(patch, '# 我的补丁层\n- id: locale\n  name: "@deepseek-ai/dsh-client-locale"\n  config:\n    preference: zh\n');
  ok(dshHome.startsWith(TMP_BASE + path.sep), 'DSH_HOME 必须显式落在任务根内');
  ok(fakeTmp.startsWith(TMP_BASE + path.sep), 'TMPDIR 必须显式落在任务根内');
  return { dir, fakeTmp, dshHome, patch, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function runExplicit(fx, ...args) {
  return execFileSync(process.execPath, [installer, '--dsh-home', fx.dshHome, '--profile', 'web', ...args], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: fx.dshHome, TMPDIR: fx.fakeTmp },
    timeout: 60000,
  });
}

test('COMPAT-01 persona suffix 是生产同款空 suffix，且不引用 {{cwd}}', () => {
  const entries = buildEntries({ persona: PERSONA });
  const chat = entries.find((e) => e.id === 'preset-qq-chat');
  const personaCfg = chat.config.plugins.find((p) => p.id === 'persona').config;
  eq(personaCfg.suffix, '', 'suffix 必须是生产同款空串（QQ preset 未注册 {{cwd}}）');
  ok(!JSON.stringify(entries).includes('{{cwd}}'), '生成条目不得出现 {{cwd}}');
  ok(!JSON.stringify(entries).includes('Your working directory'), '旧 {{cwd}} 后缀文案必须移除');
});

test('COMPAT-01 允许的 {{model}} 模板变量保留在 QQ 聊天前缀里', () => {
  const entries = buildEntries({ persona: PERSONA });
  const prefix = entries.find((e) => e.id === 'preset-qq-chat').config.plugins.find((p) => p.id === 'persona').config.prefix;
  ok(prefix.includes('{{model}}'), '允许的 {{model}} 必须保留');
  // 除 {{model}} 外不应再出现任何 {{...}} 模板引用（防止再引入未注册变量）
  const refs = [...String(prefix).matchAll(/\{\{([a-zA-Z0-9_]+)\}\}/g)].map((m) => m[1]);
  eq([...new Set(refs)], ['model'], `前缀只允许 {{model}} 模板引用，实际：${refs}`);
});

test('COMPAT-01 全部 QQ/chat+intent preset 与工具守卫保持不变', () => {
  const entries = buildEntries({ persona: PERSONA });
  // FUNCTIONAL-RUNTIME-23：新增 qq-social 分析预设是**加法注册**；qq-chat/qq-intent/工具守卫不变。
  eq(entries.map((e) => e.id), ['mcp-qq-safe', 'mcp-web-safe', 'preset-qq-chat', 'preset-qq-intent', 'preset-qq-social']);
  eq(entries.filter((e) => e.id.startsWith('mcp-')).map((e) => e.config.serverName), ['qq-safe', 'web-safe']);
  const chat = entries.find((e) => e.id === 'preset-qq-chat');
  const intent = entries.find((e) => e.id === 'preset-qq-intent');
  eq(chat.config.id, 'qq-chat');
  eq(intent.config.id, 'qq-intent');
  ok(chat.config.plugins.some((p) => p.name === './qq-tool-guard.mjs'), 'chat preset 工具守卫必须保留');
  ok(intent.config.plugins.some((p) => p.name === './qq-intent-guard.mjs'), 'intent preset 守卫必须保留');
  ok(!chat.config.plugins.some((p) => p.name === './qq-intent-guard.mjs'), 'chat preset 不得挂 intent 守卫');
  const social = entries.find((e) => e.id === 'preset-qq-social');
  eq(social.config.id, 'qq-social');
  eq(social.config.plugins.some((p) => p.name === './qq-tool-guard.mjs'), false, 'qq-social 不得引入聊天工具面');
  ok(social.config.plugins.some((p) => p.name === './qq-intent-guard.mjs'), 'qq-social 复用零工具守卫机制');
  eq(social.config.plugins.filter((p) => p.name.startsWith('./')).map((p) => p.name), ['./qq-intent-guard.mjs'], 'qq-social 只挂零工具守卫');
});

test('COMPAT-01 planWrite 生成配置文本含空 suffix、不含 {{cwd}}', () => {
  const rendered = planWrite('[]\n', buildEntries({ persona: PERSONA }));
  ok(rendered.includes("suffix: ''"), '生成配置必须是空 suffix');
  ok(!rendered.includes('{{cwd}}'), '生成配置不得包含 {{cwd}}');
  ok(!rendered.includes('Your working directory'), '生成配置不得包含旧后缀文案');
  ok(rendered.includes('{{model}}'), '生成配置保留 {{model}}');
});

test('COMPAT-01 安装器在显式假 DSH_HOME/TMPDIR 内写出的 profile 不含 {{cwd}}，--check 通过', () => {
  const fx = seedExplicit('install-compat');
  try {
    runExplicit(fx);
    const after = fs.readFileSync(fx.patch, 'utf8');
    ok(after.includes('preset-qq-chat'), '应写入 qq-chat preset');
    ok(after.includes('preset-qq-intent'), 'intent preset 必须保留');
    ok(after.includes("suffix: ''"), '落盘 suffix 必须为空');
    ok(!after.includes('{{cwd}}'), '落盘配置不得引用 {{cwd}}');
    ok(!after.includes('Your working directory'), '落盘配置不得含旧后缀文案');
    ok(after.includes('{{model}}'), '落盘配置保留 {{model}}');
    ok(runExplicit(fx, '--check').includes('PASS'), '安装后 --check 必须通过');
  } finally {
    fx.cleanup();
  }
});
await runAll();
