#!/usr/bin/env node
// DSH 兼容对账（api-spec §4.4 + §5.4.1）。**只读**：只发一元 RPC 探针，不建会话、不发 prompt、不改任何状态。
//
// 用法：node scripts/check-dsh-compat.mjs [--config config.json] [--json]
// 退出码：0 = 全部通过；1 = 有失败项（桥接启动时应据此把 dshCompat 置 false 并拒绝建会话）。
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { createDshAuth, readBrowserSessionSecret } from '../src/dsh/auth.js';
import { createDshRpc } from '../src/dsh/rpc.js';
import { createLogger } from '../src/log.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPECTED_DSH = '0.2.1-rc.2';

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}\n`);
};

const args = process.argv.slice(2);
const cfgIdx = args.indexOf('--config');
const configPath = cfgIdx >= 0 ? args[cfgIdx + 1] : path.join(ROOT, 'config.json');

let config;
try {
  ({ config } = loadConfig({ configPath }));
} catch (err) {
  // 配置不全（例如还没填密钥）不应阻止"仅对账 DSH"——用 example 的地址兜底。
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  config = { dsh: { ...example.dsh, sessionCwd: path.join(ROOT, 'state/agents') }, backend: {}, onebot: {}, send: {}, allow: {} };
  record('config 加载', false, `${err.code}: ${err.message}（已用 config.example.json 的地址继续对账）`);
}

const log = createLogger({ level: args.includes('--verbose') ? 'debug' : 'error' });

// ① 签名密钥可读（离线铸造的前提）
const secret = readBrowserSessionSecret();
record('凭据密钥可读（~/.dsh/.credentials.yaml）', Boolean(secret), secret ? `${secret.byteLength} 字节` : '读不到 → 只能回退 launch token');

// ② RPC 探针（全部只读）
const auth = createDshAuth({ baseUrl: config.dsh.baseUrl, authToken: config.dsh.authToken, log });
const rpc = createDshRpc({ baseUrl: config.dsh.baseUrl, auth, log, timeoutMs: 8000 });

const catalog = await rpc.call('session/modelCatalog', {});
if (catalog.ok) {
  const d = catalog.value?.default ?? {};
  record('session/modelCatalog', true, `default=${d.provider}/${d.model}/${d.reasoningEffort}`);
  const wanted = `${config.dsh.provider}/${config.dsh.model}`;
  record('配置的模型在可用列表里', `${d.provider}/${d.model}` === wanted, `期望 ${wanted}，实际 ${d.provider}/${d.model}`);
} else {
  record('session/modelCatalog', false, `${catalog.code}: ${catalog.message}`);
}

const list = await rpc.call('session/list', { _request: {} });
record('session/list（args 用 _request）', list.ok, list.ok ? `${list.value?.items?.length ?? 0} 个会话` : `${list.code}: ${list.message}`);

const presets = await rpc.call('agentPresets/list', {});
const presetIds = presets.ok ? (presets.value?.presets ?? presets.value?.items ?? []).map((p) => p.id ?? p) : [];
record('agentPresets/list', presets.ok, presets.ok ? `可用 preset: ${presetIds.join(', ') || '(空)'}` : `${presets.code}: ${presets.message}`);
record(`agent preset "${config.dsh.agentPreset}" 存在`, presetIds.includes(config.dsh.agentPreset), presetIds.length ? `实际: ${presetIds.join(', ')}` : '拿不到 preset 列表');

// ③ 工具名边界对账（子进程，只读）
const scan = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'scan-dsh-tool-names.mjs'), '--check'], { encoding: 'utf8' });
record('工具名边界对账（--check）', scan.status === 0, (scan.stdout ?? '').trim().split('\n').slice(-1)[0] ?? '');

// ④ 安装包版本（从扫描器解析出的包目录读 dsh 的 package.json）
try {
  const { dshPackagesDir } = await import('./dsh-tool-names.mjs');
  const pkg = JSON.parse(fs.readFileSync(path.join(dshPackagesDir(), 'dsh', 'package.json'), 'utf8'));
  record('DSH 版本对账', pkg.version === EXPECTED_DSH, `期望 ${EXPECTED_DSH}，实际 ${pkg.version}`);
} catch (err) {
  record('DSH 版本对账', false, `读不到已安装 dsh 的 package.json：${err?.message ?? err}`);
}

const failed = results.filter((r) => !r.ok);
if (args.includes('--json')) {
  process.stdout.write(JSON.stringify({ expected: EXPECTED_DSH, results, ok: failed.length === 0 }, null, 2) + '\n');
} else {
  process.stdout.write(`\n${results.length - failed.length}/${results.length} 项通过${failed.length ? `，${failed.length} 项失败` : ''}\n`);
}
process.exitCode = failed.length === 0 ? 0 : 1;
