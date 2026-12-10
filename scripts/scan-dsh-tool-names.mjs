#!/usr/bin/env node
// DSH 工具名对账 CLI（只读）。
//
// 用法：
//   node scripts/scan-dsh-tool-names.mjs                 # 打印全部候选 + 分类
//   node scripts/scan-dsh-tool-names.mjs --write-deny    # 生成 plugins/qq-tool-guard.deny.json
//   node scripts/scan-dsh-tool-names.mjs --check         # 与已生成的 deny 名单对账；漂移则退出码 1
//   node scripts/scan-dsh-tool-names.mjs --json          # 机器可读输出
//
// 为什么是 P0/P3 的必备产物：`tools.restrict({deny:[...]})` 对未知名字抛错，而守卫逐个
// try/catch ⇒ 假名 = 静默失效；新版本新增的工具名漏掉 = 危险能力留在 QQ 会话里。
// 本脚本把「名单 ↔ 安装包实际工具名」做成可复现的对账，取代手抄清单。
//
// 移植自 Derpyu520/qq-bridge `scripts/scan-dsh-tool-names.mjs`（MIT），按本项目改写。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectDshToolNames, dshPackagesDir, TOOL_NAME_RE } from './dsh-tool-names.mjs';
import { ALLOWED_TOOLS, ALLOWED_MCP_PREFIXES, classify } from './qq-tool-policy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DENY_PATH = path.join(ROOT, 'plugins', 'qq-tool-guard.deny.json');

const args = new Set(process.argv.slice(2));
const { names, packages, roots } = collectDshToolNames();
const candidates = [...names.keys()].sort();
const deny = candidates.filter((n) => !ALLOWED_TOOLS.includes(n));

if (args.has('--json')) {
  console.log(JSON.stringify({
    packagesDir: dshPackagesDir(),
    roots,
    packageCount: packages.length,
    candidates,
    allowed: ALLOWED_TOOLS,
    allowedMcpPrefixes: ALLOWED_MCP_PREFIXES,
    deny,
    classification: Object.fromEntries(candidates.map((n) => [n, classify(n)])),
  }, null, 2));
  process.exit(0);
}

if (args.has('--write-deny')) {
  const payload = {
    _doc: '由 scripts/scan-dsh-tool-names.mjs --write-deny 生成；QQ 会话中必须隐藏的工具名。',
    _source: `scan of <DSH packages dir>/@deepseek-ai (${packages.length} packages)`,
    allowed: ALLOWED_TOOLS,
    allowedMcpPrefixes: ALLOWED_MCP_PREFIXES,
    deny,
  };
  fs.mkdirSync(path.dirname(DENY_PATH), { recursive: true });
  fs.writeFileSync(DENY_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`已写入 ${path.relative(ROOT, DENY_PATH)}（deny ${deny.length} 个名字，候选 ${candidates.length} 个）`);
  process.exit(0);
}

if (args.has('--check')) {
  if (!fs.existsSync(DENY_PATH)) {
    console.error(`FAIL 名单文件不存在：${path.relative(ROOT, DENY_PATH)}（先跑 --write-deny）`);
    process.exit(1);
  }
  const saved = JSON.parse(fs.readFileSync(DENY_PATH, 'utf8'));
  const savedDeny = new Set(Array.isArray(saved.deny) ? saved.deny : []);
  // ① 名单里不能有安装包中不存在的名字（restrict 会抛错 → 静默失效）
  const fabricated = [...savedDeny].filter((n) => TOOL_NAME_RE.test(n) && !names.has(n));
  // ② 安装包里有、名单没覆盖的名字（新能力漏隐藏）
  const missing = candidates.filter((n) => !savedDeny.has(n) && !ALLOWED_TOOLS.includes(n));
  // ③ 名单文件里的允许名单必须与脚本常量一致（否则 JSON 与实现会漂移）
  const allowedDrift = [];
  const savedAllowed = Array.isArray(saved.allowed) ? [...saved.allowed].sort() : [];
  if (JSON.stringify(savedAllowed) !== JSON.stringify([...ALLOWED_TOOLS].sort())) {
    allowedDrift.push(`allowed: json=${JSON.stringify(savedAllowed)} script=${JSON.stringify(ALLOWED_TOOLS)}`);
  }
  const savedPrefixes = Array.isArray(saved.allowedMcpPrefixes) ? [...saved.allowedMcpPrefixes].sort() : [];
  if (JSON.stringify(savedPrefixes) !== JSON.stringify([...ALLOWED_MCP_PREFIXES].sort())) {
    allowedDrift.push(`allowedMcpPrefixes: json=${JSON.stringify(savedPrefixes)} script=${JSON.stringify(ALLOWED_MCP_PREFIXES)}`);
  }
  const counts = {};
  for (const n of candidates) counts[classify(n)] = (counts[classify(n)] ?? 0) + 1;
  console.log(`包目录：${dshPackagesDir()}`);
  console.log(`扫描根：${roots.join(' | ')}`);
  console.log(`扫描包数：${packages.length}；候选工具名：${candidates.length}；名单：${savedDeny.size}`);
  console.log(`扫描口径内的分类计数：${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  console.log(`① 名单中的假名（restrict 会抛错并静默失效）：${fabricated.length ? fabricated.join(', ') : '(无)'}`);
  console.log(`② 未覆盖的真实工具名（可能漏隐藏）：${missing.length ? missing.join(', ') : '(无)'}`);
  console.log(`③ 名单文件与脚本常量的允许名单漂移：${allowedDrift.length ? allowedDrift.join(' ; ') : '(无)'}`);
  const ok = fabricated.length === 0 && missing.length === 0 && allowedDrift.length === 0;
  console.log(ok ? 'PASS（范围：本次扫描抽取口径；未识别的动态注册名由 tools.guard 兜底）' : 'FAIL');
  process.exit(ok ? 0 : 1);
}

console.log(`DSH 包目录：${dshPackagesDir()}`);
console.log(`扫描根：${roots.join(' | ')}`);
console.log(`扫描包数：${packages.length}；候选工具名：${candidates.length}`);
console.log(`允许保留：${ALLOWED_TOOLS.join(', ')} + ${ALLOWED_MCP_PREFIXES.map((p) => p + '*').join(', ')}\n`);
console.log('=== 全部候选（来源包） ===');
for (const n of candidates) {
  const tag = ALLOWED_TOOLS.includes(n) ? '[允许]' : '[隐藏]';
  console.log(`  ${tag} ${n.padEnd(30)} ${classify(n).padEnd(12)} ← ${[...names.get(n)].join(', ')}`);
}
console.log(`\n隐藏名单（deny）共 ${deny.length} 个名字。用 --write-deny 生成 plugins/qq-tool-guard.deny.json。`);
