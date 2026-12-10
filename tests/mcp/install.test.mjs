// P3-INSTALL-01：安装器幂等/备份/check/revert/dry-run，且不碰其它条目（全部在临时 DSH_HOME 里跑）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test, eq, ok, includes, notIncludes, runAll } from '../harness.mjs';
import { planWrite, buildEntries, parsePatchFile } from '../../scripts/install-dsh-mcp.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const installer = path.join(ROOT, 'scripts/install-dsh-mcp.mjs');

const seedProfile = (content) => {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-home-'));
  const dir = path.join(dshHome, 'profiles', 'web');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), content);
  return { dshHome, patch: path.join(dir, 'cordis.patch.yml') };
};

const run = (dshHome, ...args) => execFileSync(process.execPath, [installer, '--dsh-home', dshHome, ...args], { encoding: 'utf8' });

const REAL_LIKE = `# 我的补丁层
- id: ui-settings-general
  name: "@deepseek-ai/dsh-client-ui-settings-general"
  config:
    welcomeNoticeVersion: 2026-09-28.1
- id: locale
  name: "@deepseek-ai/dsh-client-locale"
  config:
    preference: zh
`;

test('INSTALL-01 dry-run 不改文件，且包含三个条目 id', () => {
  const { dshHome, patch } = seedProfile(REAL_LIKE);
  const before = fs.readFileSync(patch, 'utf8');
  const out = run(dshHome, '--dry-run');
  eq(fs.readFileSync(patch, 'utf8'), before, 'dry-run 不得写文件');
  for (const id of ['mcp-qq-safe', 'mcp-web-safe', 'preset-qq-chat']) ok(out.includes(id), `缺少 ${id}`);
  ok(out.includes("name: '@deepseek-ai/dsh-mcp-client'"), 'MCP 行 name 不对');
  ok(out.includes('serverName: \'qq-safe\''), 'serverName 缺失');
});

test('INSTALL-01 安装：保留别人的条目、备份一次、幂等', () => {
  const { dshHome, patch } = seedProfile(REAL_LIKE);
  run(dshHome);
  const after = fs.readFileSync(patch, 'utf8');
  ok(after.includes('ui-settings-general') && after.includes('locale'), '别人的条目被删了');
  ok(fs.existsSync(`${patch}.qq-bridge.bak`), '应生成备份');
  eq(fs.statSync(patch).mode & 0o777, 0o600);
  const once = fs.readFileSync(patch, 'utf8');
  run(dshHome);
  eq(fs.readFileSync(patch, 'utf8'), once, '重复安装必须幂等');
  // 备份应保留「安装前」的内容
  ok(fs.readFileSync(`${patch}.qq-bridge.bak`, 'utf8').includes('ui-settings-general'));
  ok(!fs.readFileSync(`${patch}.qq-bridge.bak`, 'utf8').includes('mcp-qq-safe'));
});

test('INSTALL-01 --check：未安装 FAIL、安装后 PASS', () => {
  const { dshHome } = seedProfile(REAL_LIKE);
  let failed = false;
  try {
    run(dshHome, '--check');
  } catch {
    failed = true;
  }
  ok(failed, '未安装时 --check 应非 0');
  run(dshHome);
  ok(run(dshHome, '--check').includes('PASS'));
});

test('INSTALL-01 --revert：还原到安装前（去掉本项目条目）', () => {
  const { dshHome, patch } = seedProfile(REAL_LIKE);
  const before = fs.readFileSync(patch, 'utf8');
  run(dshHome);
  run(dshHome, '--revert');
  eq(fs.readFileSync(patch, 'utf8'), before, 'revert 应逐字节还原');
});

test('INSTALL-01 空/仅注释文件也能写；未知顶层结构必须拒绝且不写', () => {
  const { dshHome, patch } = seedProfile('# 空补丁\n');
  run(dshHome);
  ok(fs.readFileSync(patch, 'utf8').includes('mcp-qq-safe'));
  // 非数组顶层 → 拒绝
  const bad = seedProfile('not: an array\n');
  let failed = false;
  const badBefore = fs.readFileSync(bad.patch, 'utf8');
  try {
    run(bad.dshHome);
  } catch {
    failed = true;
  }
  ok(failed, '无法解析的结构必须失败');
  eq(fs.readFileSync(bad.patch, 'utf8'), badBefore, '失败时不得写文件');
});

test('INSTALL-01 守卫插件与名单被复制进 profile 目录（preset 用相对名引用）', () => {
  const { dshHome } = seedProfile(REAL_LIKE);
  run(dshHome);
  const dir = path.join(dshHome, 'profiles', 'web');
  ok(fs.existsSync(path.join(dir, 'qq-tool-guard.mjs')), '守卫插件未复制');
  ok(fs.existsSync(path.join(dir, 'qq-tool-guard.deny.json')), '名单未复制');
  eq(fs.statSync(path.join(dir, 'qq-tool-guard.mjs')).mode & 0o777, 0o600);
  const patch = fs.readFileSync(path.join(dir, 'cordis.patch.yml'), 'utf8');
  ok(patch.includes("name: './qq-tool-guard.mjs'"), 'preset 必须用 profile 相对名引用守卫');
});

test('INSTALL-01 preset 注入人设正文 + 版本 md5（人设更新后 --check 会要求重装）', () => {
  const entries = buildEntries({ persona: '# 大肥鱼人设\n语气：嘴贫，爱用短句' });
  const presetEntry = entries.find((e) => e.id === 'preset-qq-chat');
  const prefix = presetEntry.config.plugins.find((p) => p.id === 'persona').config.prefix;
  ok(presetEntry, '必须有 preset 行');
  ok(prefix.includes('大肥鱼人设'), '人设正文应进 preset');
  ok(prefix.includes('嘴贫'), '人设正文细节应在');
  ok(/【人设版本】md5:[0-9a-f]{32}/.test(prefix), '应带人设 md5 版本标记');
  // 不同人设 → 不同 md5（保证重装判定有效）
  const other = buildEntries({ persona: '另一份人设' });
  const otherPrefix = other.find((e) => e.id === 'preset-qq-chat').config.plugins.find((p) => p.id === 'persona').config.prefix;
  ok(prefix.match(/md5:([0-9a-f]{32})/)[1] !== otherPrefix.match(/md5:([0-9a-f]{32})/)[1]);
});

test('INSTALL-01 planWrite 生成的条目键集合符合 api-spec §5.1', () => {
  const entries = buildEntries();
  const ids = entries.map((e) => e.id);
  eq(ids, ['mcp-qq-safe', 'mcp-web-safe', 'preset-qq-chat', 'preset-qq-intent', 'preset-qq-social', 'preset-qq-reflect']);
  const allowedKeys = ['transport', 'serverName', 'command', 'args', 'cwd', 'toolCallTimeoutMs', 'failOnStartupError', 'maxInstructionBytes', 'reconnect'];
  for (const e of entries.filter((x) => x.id.startsWith('mcp-'))) {
    eq(Object.keys(e.config).every((k) => allowedKeys.includes(k)), true, `MCP 行出现未声明键：${Object.keys(e.config)}`);
    ok(e.config.args[0].startsWith(ROOT), 'args 必须指向仓库内脚本');
  }
  const preset = entries.find((e) => e.id === 'preset-qq-chat');
  eq(preset.config.plugins.some((p) => p.id === 'qq-tool-guard'), true, 'preset 必须带工具守卫行');
  const rendered = planWrite('[]\n', entries);
  eq(parsePatchFile(rendered).length, 1, '应合并为一个 insert 块');
});

test('INSTALL-01 全新 profile（连 cordis.patch.yml 都没有）也能安装', () => {
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fresh-'));
  fs.mkdirSync(path.join(dshHome, 'profiles', 'web'), { recursive: true });
  const patch = path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml');
  eq(fs.existsSync(patch), false, '前置：文件确实不存在');
  const out = run(dshHome);
  ok(out.includes('已写入'), out);
  ok(fs.readFileSync(patch, 'utf8').includes('mcp-qq-safe'));
  ok(fs.existsSync(`${patch}.qq-bridge.bak`), '备份也要生成（空内容）');
  eq(fs.readFileSync(`${patch}.qq-bridge.bak`, 'utf8'), '', '备份应为空文件而不是报错');
});

test('INSTALL-01 产物是**合法 YAML**：多行 persona 前缀不得被折叠/破坏', async () => {
  const { execFileSync } = await import('node:child_process');
  const { dshHome } = seedProfile(REAL_LIKE);
  run(dshHome);
  const patch = path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml');
  // 用目标环境真实使用的解析器（js-yaml，DSH 依赖它）解析产物
  // 可选：DSH_JS_YAML_PATH 指向 DSH 依赖的 js-yaml（未设置时跳过这段真实解析器校验）
  const jsYamlPath = process.env.DSH_JS_YAML_PATH || '';
  let parsed;
  if (fs.existsSync(jsYamlPath)) {
    parsed = execFileSync(process.execPath, ['-e', `
      const yaml = require(${JSON.stringify(jsYamlPath)});
      const fs = require('fs');
      const doc = yaml.load(fs.readFileSync(${JSON.stringify(patch)}, 'utf8'));
      const block = doc.find((entry) => entry && Array.isArray(entry.insert));
      const preset = block.insert.find((e) => e.id === 'preset-qq-chat');
      const prefix = preset.config.plugins.find((p) => p.id === 'persona').config.prefix;
      process.stdout.write(JSON.stringify({
        topIsArray: Array.isArray(doc),
        blockCount: doc.filter((e) => e && Array.isArray(e.insert)).length,
        mcpRows: block.insert.filter((e) => e.name === '@deepseek-ai/dsh-mcp-client').length,
        lines: prefix.split('\\n').length,
        hasNewline: prefix.includes('\\n'),
      }));
    `], { encoding: 'utf8' });
    const info = JSON.parse(parsed);
    eq(info.topIsArray, true, '顶层必须是数组');
    eq(info.blockCount, 1, '应只有一个 insert 块（幂等）');
    eq(info.mcpRows, 2, '应有两行 MCP 客户端（qq-safe/web-safe）');
    ok(info.hasNewline && info.lines >= 5, `persona 前缀的换行必须保留（实际 ${info.lines} 行）`);
  } else {
    // 没装 js-yaml 时至少校验：产物里不出现"裸多行单引号字符串"
    const text = fs.readFileSync(patch, 'utf8');
    ok(!/prefix: '\n/.test(text), '不应使用裸多行单引号');
  }
});

test('INSTALL-01 已安装 profile 的 dry-run 不修改补丁或守卫文件（隔离夹具）', () => {
  const { dshHome } = seedProfile(REAL_LIKE);
  run(dshHome);
  const dir = path.join(dshHome, 'profiles', 'web');
  const snapshot = () => Object.fromEntries(fs.readdirSync(dir).sort().map(name =>
    [name, fs.readFileSync(path.join(dir, name)).toString('base64')]));
  const before = snapshot();
  const out = run(dshHome, '--dry-run');
  ok(out.includes('preset-qq-chat'), '必须实际完成 dry-run，不能跳过或吞错');
  eq(snapshot(), before, '已安装 profile 的 dry-run 不得改动任何文件');
});

test('INSTALL-INTENT-01 isolated classifier preset and guard install idempotently without restricting qq-chat',()=>{
 const entries=buildEntries();const chat=entries.find(e=>e.id==='preset-qq-chat'),intent=entries.find(e=>e.id==='preset-qq-intent');ok(intent,'classifier preset missing');eq(intent.config.id,'qq-intent');ok(intent.config.plugins.some(p=>p.name==='./qq-intent-guard.mjs'));ok(!chat.config.plugins.some(p=>p.name==='./qq-intent-guard.mjs'));ok(chat.config.plugins.some(p=>p.name==='./qq-tool-guard.mjs'));
 const {dshHome,patch}=seedProfile(REAL_LIKE);run(dshHome);const first=fs.readFileSync(patch,'utf8');run(dshHome);eq(fs.readFileSync(patch,'utf8'),first);ok(run(dshHome,'--check').includes('PASS'));const guard=path.join(dshHome,'profiles','web','qq-intent-guard.mjs');ok(fs.existsSync(guard));eq(fs.statSync(guard).mode&0o777,0o600);run(dshHome,'--revert');ok(!fs.existsSync(guard));eq(fs.readFileSync(patch,'utf8'),REAL_LIKE);
});
test('INSTALL-SOCIAL-01 qq-social 有界无工具预设注册；qq-chat 修复同意/人设优先级/60字矛盾', () => {
  const entries = buildEntries();
  const chat = entries.find((e) => e.id === 'preset-qq-chat');
  const social = entries.find((e) => e.id === 'preset-qq-social');
  ok(social, 'qq-social 预设必须注册');
  eq(social.config.id, 'qq-social');
  // 复用 qq-intent-guard 的 agent 作用域零工具机制，不新增工具能力
  ok(social.config.plugins.some((p) => p.name === './qq-intent-guard.mjs'), 'qq-social 必须挂零工具守卫');
  eq(social.config.plugins.some((p) => p.name === './qq-tool-guard.mjs'), false, 'qq-social 不得引入聊天工具面');
  const socialRole = social.config.plugins.find((p) => p.id === 'social-role').config.prefix;
  includes(socialRole, '不调用工具', '社交分析必须无工具');
  notIncludes(socialRole, 'ww面板', '分析预设不得携带命令样例');
  // qq-chat：矛盾指令修复（内容与运行时一致）
  const prefix = chat.config.plugins.find((p) => p.id === 'persona').config.prefix;
  notIncludes(prefix, '收藏不需要征求同意', '不得再写“收藏不需要征求同意”');
  includes(prefix, '宿主已确认可复用', '收藏必须以宿主复用同意为前提');
  notIncludes(prefix, '以人设为准', '人设不得凌驾身份/隐私/权限/安全');
  includes(prefix, '这些边界始终优先', '人设优先级必须改写为边界优先');
  notIncludes(prefix, '建议 ≤60 字', '不得再用一刀切 60 字');
  includes(prefix, '完整交付不受字数限制', '必要结果完整性优先于聊天字数');
  // 人设仍走既有 QQ_BRIDGE_PERSONA_FILE 机制（不烤死 demo/兜底人设）
  const env = process.env.QQ_BRIDGE_PERSONA_FILE;
  process.env.QQ_BRIDGE_PERSONA_FILE = path.join(ROOT, 'persona/鲸鱼娘/persona.md');
  try {
    const withEnv = buildEntries();
    const envPrefix = withEnv.find((e) => e.id === 'preset-qq-chat').config.plugins.find((p) => p.id === 'persona').config.prefix;
    ok(/【人设版本】md5:[0-9a-f]{32}/.test(envPrefix), '人设版本标记保留');
  } finally {
    if (env === undefined) delete process.env.QQ_BRIDGE_PERSONA_FILE; else process.env.QQ_BRIDGE_PERSONA_FILE = env;
  }
  const { dshHome, patch } = seedProfile(REAL_LIKE);
  run(dshHome);
  const text = fs.readFileSync(patch, 'utf8');
  ok(text.includes('preset-qq-social'), '安装产物必须含 qq-social');
  ok(text.includes("id: 'qq-social'"), 'qq-social preset id 必须写入');
});
await runAll();
