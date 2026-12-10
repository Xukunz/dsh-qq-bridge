// DSH 工具名抽取：**唯一实现**，供 scripts/scan-dsh-tool-names.mjs 与 P3 的
// qq-tool-guard 名单对账共用。
//
// 为什么需要它：`tools.restrict({ deny: [name] })` 对**不存在的工具名会抛错**，
// 而守卫是逐个 try/catch 的 ⇒ 拼错/过期的名字 = 静默 no-op，安全边界无声少一层；
// 反过来 DSH 升级新增的工具若没进名单，就会留在 QQ 会话的 schema 里。
// 两类漂移都只能靠「拿安装包重新对账」发现。
//
// 抽取规则（就近锚定，避免把 systemPrompt.section({name:'tool:read'}) 当工具名）：
//   ① `.register(defineTool({ … name: "X" … }))` —— DSH 工具包的注册形状
//   ② `toolName: "X"` / `toolName: ….default("X")` —— 配置化工具名
//   ③ `*.patch.yml` 里的 `toolName: X` 行
//
// 移植自 Derpyu520/qq-bridge `scripts/dsh-tool-names.mjs`（MIT License,
// Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors），
// 按本项目需要改写：Linux/Darwin 路径、DSH_HOME 取值、去掉 Windows 分支。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 名字形态：小写字母开头，允许下划线与连字符，长度合理。 */
export const TOOL_NAME_RE = /^[a-z][a-z0-9_-]{1,40}$/;

/** DSH 安装包目录（`<checkout>/node_modules/@deepseek-ai`）。 */
export function dshPackagesDir() {
  if (process.env.DSH_TOOL_PACKAGES) return process.env.DSH_TOOL_PACKAGES;
  const modulesDir = process.env.DSH_MODULES_DIR || defaultModulesDir();
  return path.join(modulesDir, '@deepseek-ai');
}

/** 依次尝试：显式 npx 缓存目录 → `dsh` 可执行文件所在包 → 常见全局路径。 */
function defaultModulesDir() {
  const candidates = [];
  const dshBin = process.env.DSH_BIN;
  if (dshBin) candidates.push(path.resolve(path.dirname(dshBin), '..'));
  // npx 缓存：~/.npm/_npx/<hash>/node_modules
  const npxRoot = path.join(os.homedir(), '.npm', '_npx');
  if (fs.existsSync(npxRoot)) {
    for (const entry of fs.readdirSync(npxRoot)) {
      const dir = path.join(npxRoot, entry, 'node_modules');
      if (fs.existsSync(path.join(dir, '@deepseek-ai', 'dsh', 'package.json'))) candidates.push(dir);
    }
  }
  candidates.push(path.join(os.homedir(), '.local', 'share', 'pnpm', 'global', '5', 'node_modules'));
  candidates.push('/usr/local/lib/node_modules', '/usr/lib/node_modules');
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, '@deepseek-ai', 'dsh', 'package.json'))) return dir;
  }
  return candidates[0] ?? path.join(process.cwd(), 'node_modules');
}

/** DSH home（用户插件目录在这里）。 */
export function resolveDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

/** 用户安装的第三方插件目录（也会注册工具）。 */
export function dshPluginDirs() {
  const dir = path.join(resolveDshHome(), 'plugins');
  return fs.existsSync(dir) ? [dir] : [];
}

function walkFiles(dir, out = [], depth = 0, maxDepth = 5) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth < maxDepth) walkFiles(full, out, depth + 1, maxDepth);
    } else {
      out.push(full);
    }
  }
  return out;
}

function extractFromSource(text, source, add) {
  for (const m of text.matchAll(/\.register\(\s*defineTool\(\{[\s\S]{0,400}?\bname:\s*["']([^"']+)["']/g)) {
    add(m[1], source);
  }
  for (const m of text.matchAll(/\btoolName:\s*["']([^"']+)["']/g)) add(m[1], source);
  for (const m of text.matchAll(/\btoolName:\s*[^;\n]*?\.default\(\s*["']([^"']+)["']/g)) add(m[1], source);
  for (const m of text.matchAll(/defineTool\(\{[\s\S]{0,200}?\bname:\s*["']([^"']+)["']/g)) {
    add(m[1], source);
  }
  // 常量化注册名：`defineTool({ name: SOME_CONST })` + `const SOME_CONST = 'exit_plan_mode'`。
  // 这一路是首个版本漏掉 `exit_plan_mode` 的原因（dsh-plan-mode 用常量注册）。
  // 收敛条件（避免把 provider / skill / schema 名当工具名）：
  //   ① 常量标识符含 TOOL 或 MODE（EXIT_PLAN_MODE / PTC_TOOL_NAME / STRUCTURED_OUTPUT_TOOL）
  //   ② 同文件里出现 defineTool( 或 register(  ——即该文件确实在注册工具
  const looksLikeToolFile = /\bdefineTool\(|\bregister\(/.test(text);
  const consts = new Map();
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*["']([^"']+)["']/g)) {
    if (!/TOOL|MODE/.test(m[1])) continue;
    consts.set(m[1], m[2]);
  }
  if (consts.size > 0 && looksLikeToolFile) {
    for (const m of text.matchAll(/\bname:\s*([A-Za-z_$][\w$]*)\s*[,}]/g)) {
      const literal = consts.get(m[1]);
      if (literal) add(literal, `${source} (const ${m[1]})`);
    }
  }
}

function extractFromPatch(text, source, add) {
  for (const m of text.matchAll(/^\s*(?:-\s*)?toolName:\s*([^\s#]+)\s*$/gm)) {
    add(m[1].replace(/^['"]|['"]$/g, ''), source);
  }
}

/**
 * 抽取已安装 DSH（及其插件）里出现的全部工具名。
 * @returns `{ names: Map<name, Set<source>>, packages: string[], roots: string[] }`
 */
export function collectDshToolNames({ packagesDir, pluginDirs } = {}) {
  const names = new Map();
  const packages = [];
  const roots = [];
  const add = (name, source) => {
    if (!TOOL_NAME_RE.test(name)) return;
    if (!names.has(name)) names.set(name, new Set());
    names.get(name).add(source);
  };

  const pkgRoot = packagesDir ?? dshPackagesDir();
  if (fs.existsSync(pkgRoot)) roots.push({ dir: pkgRoot, filter: /^dsh-/, label: pkgRoot });
  for (const dir of pluginDirs ?? dshPluginDirs()) roots.push({ dir, filter: null, label: dir });

  for (const { dir, filter } of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (filter && !filter.test(e.name)) continue;
      const pkgDir = path.join(dir, e.name);
      packages.push(e.name);
      for (const f of walkFiles(pkgDir)) {
        let text = '';
        try {
          text = fs.readFileSync(f, 'utf8');
        } catch {
          continue;
        }
        if (/\.(js|mjs|cjs)$/.test(f) || f.endsWith('.d.ts')) extractFromSource(text, e.name, add);
        else if (/\.patch\.ya?ml$/.test(f)) extractFromPatch(text, e.name, add);
      }
    }
  }
  return { names, packages, roots: roots.map((r) => r.label) };
}

/** 便利包装：只要名字集合。 */
export function dshToolNameSet(options) {
  return new Set(collectDshToolNames(options).names.keys());
}
