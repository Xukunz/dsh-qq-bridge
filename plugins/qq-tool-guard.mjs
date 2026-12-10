// QQ 会话的**工具硬边界**（api-spec §5.4）：注册期隐藏 + 执行期白名单。
//
// 由 install-dsh-mcp.mjs 复制到 `$DSH_HOME/profiles/<profile>/qq-tool-guard.mjs`，
// 由 `qq-chat` preset 的 `qq-tool-guard` 行以 `./qq-tool-guard.mjs` 引用
// （preset 子行的 name 按 **profile 目录** 解析）。
//
// 为什么两层都要：
//   · 只在注册期隐藏 → 运行时动态注册的名字照样能进 schema；
//   · 只在执行期拒绝 → 工具名仍会出现在模型 schema 里，既烧 token 又诱导模型去调。
//
// 失败策略（api-spec §5.4.2）：**逐名 restrict**，未知名字抛错就跳过并计数，
// 绝不整批调用（restrict 的 unknown 校验是整批原子性的，一个假名会让整层失效）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'qq-tool-guard';
export const inject = ['tools'];

/** 允许保留的模型侧工具（与 scripts/qq-tool-policy.mjs 的 ALLOWED_TOOLS 保持一致）。 */
export const ALLOWED_TOOLS = new Set(['ask_user_question', 'todo_write']);
/** 允许保留的 MCP 工具前缀。 */
export const ALLOWED_PREFIXES = ['mcp__qq-safe__', 'mcp__web-safe__'];

/** 纯函数：该工具名是否允许（供测试与执行期守卫共用）。 */
export function isAllowed(toolName) {
  if (typeof toolName !== 'string' || toolName.length === 0) return false;
  if (ALLOWED_TOOLS.has(toolName)) return true;
  return ALLOWED_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}

function loadDenyList() {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(dir, 'qq-tool-guard.deny.json'),
    path.join(dir, '..', 'plugins', 'qq-tool-guard.deny.json'),
  ];
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed?.deny)) return { deny: parsed.deny, source: file };
    } catch {
      /* 试下一个 */
    }
  }
  return { deny: null, source: null };
}

export function apply(ctx) {
  const { deny, source } = loadDenyList();
  const report = { restricted: 0, skipped: [] };

  if (deny) {
    for (const toolName of deny) {
      try {
        ctx.tools.restrict({ deny: [toolName] });
        report.restricted += 1;
      } catch (error) {
        // 名字在当前作用域不存在（未装载的包/作用域限定名）→ 跳过并记账，不整批失败。
        report.skipped.push(toolName);
        void error;
      }
    }
  }
  // 不要把 report 挂到 ctx 上：Cordis 对未声明 provide 的服务属性赋值会直接报错
  // （真机报 `cannot set property "qqToolGuard" without provide`），观测信息返回给调用方。
  console.error(JSON.stringify({
    ts: new Date().toISOString(),
    level: 'info',
    event: 'qq-tool-guard.loaded',
    denySource: source ? path.basename(source) : null,
    restricted: report.restricted,
    skipped: report.skipped.length,
  }));

  // 执行期白名单：最终防线（不管第 1 层是否生效）。
  ctx.tools.guard((exec) => {
    const toolName = exec?.name;
    if (isAllowed(toolName)) return undefined;
    return `工具 "${toolName ?? '(空)'}" 不在 QQ 会话白名单内，已拒绝（仅允许 QQ 与后台查询工具）`;
  });
  return report;
}
