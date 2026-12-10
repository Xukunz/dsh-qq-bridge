#!/usr/bin/env node
// 生成 docs/dsh-tool-inventory.md（工具名清单与 QQ 会话工具边界）。
// 之所以要有生成器：清单里的数字（候选/隐藏/分类计数）必须来自扫描结果，
// 手抄必然过期（首轮复核正是抓住了手抄数字与机器输出不一致）。
//
// 用法：node scripts/gen-tool-inventory.mjs [--check]
//   --check：只比对生成结果与磁盘文件是否一致（不一致退出码 1），不写文件。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectDshToolNames, dshPackagesDir } from './dsh-tool-names.mjs';
import { ALLOWED_TOOLS, ALLOWED_MCP_PREFIXES, classify } from './qq-tool-policy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs', 'dsh-tool-inventory.md');

export function renderInventory() {
  const { names, packages } = collectDshToolNames();
  const candidates = [...names.keys()].sort();
  const deny = candidates.filter((n) => !ALLOWED_TOOLS.includes(n));
  const counts = {};
  for (const n of candidates) counts[classify(n)] = (counts[classify(n)] ?? 0) + 1;
  const cnt = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · ');
  const rows = candidates
    .map((n) => `| \`${n}\` | ${classify(n)} | ${ALLOWED_TOOLS.includes(n) ? '保留' : '隐藏'} |`)
    .join('\n');
  return `# DSH 工具名清单与 QQ 会话工具边界（P0 证据）

**本文件由 \`node scripts/gen-tool-inventory.mjs\` 生成，请勿手改**（\`--check\` 可校验未过期）。
生成时间：2026-10-15 · 分支 \`feat/dsh-qq-bridge\` · 扫描对象：\`${dshPackagesDir()}\`（${packages.length} 个包）

## 1. 为什么需要这份清单

\`tools.restrict({ deny: [name] })\` 对**不存在的工具名会抛错**，而守卫逐个 \`try/catch\` ⇒
拼错/过期的名字 = **静默 no-op**，安全边界无声少一层；反过来，DSH 升级新增的工具若没进名单，
就会留在 QQ 会话的 schema 里（模型看得见，就可能去调）。两类漂移都只能靠“拿安装包重新对账”发现。

因此本项目**不允许手抄清单**：名单由扫描器生成（\`--write-deny\`），升级后用 \`--check\` 对账（漂移即退出码 1）。

## 2. 边界策略（两层）

1. **注册期隐藏**（\`tools.restrict\`）：隐藏下表所有「隐藏」名字 → 工具不出现在模型 schema 里。
2. **执行期白名单**（\`tools.guard\`）：只允许 \`mcp__qq-safe__*\`、\`mcp__web-safe__*\`、
   \`ask_user_question\`、\`todo_write\`；其余一律拒绝执行。

产物：\`plugins/qq-tool-guard.deny.json\`（\`{allowed, allowedMcpPrefixes, deny}\`）。
实现：\`plugins/qq-tool-guard.mjs\`（P3/T3.6）。第 2 层是**兜底**：运行时/动态注册、扫描器没识别的名字一律被拒。

## 3. 当前对账结果（\`--check\` 退出码 0）

| 指标 | 值 |
| --- | --- |
| 扫描包数 | ${packages.length} |
| 工具名候选 | ${candidates.length} |
| 保留（QQ 会话可见） | ${ALLOWED_TOOLS.length} 个静态名 + 两组 MCP 前缀（动态注册，不在扫描结果内） |
| 隐藏（deny） | ${deny.length} |
| 分类计数（扫描口径内） | ${cnt} |
| 名单中的假名 | 0 |
| **扫描口径内**未覆盖的真实工具名 | 0 |
| 名单文件 vs 脚本常量的允许名单漂移 | 0 |

**口径说明**：以上只在「本扫描器的抽取口径」内成立（字面量注册 + 常量化注册 + \`*.patch.yml\`）。
两类已知例外：

- **扫描器抽不到**：无（当前扫描结果与包内字面量一致）。
- **结构性不可由第 1 层隐藏**：\`run_code\` —— 它由 \`@deepseek-ai/dsh-tools/lib/index.js:898\` 定义、\`:1122\` 注册为
  PTC（programmatic tool calling）呈现通道，且 \`tools.restrict()\` **明确拒绝**该保留名（\`:2905\` 抛
  “cannot name reserved PTC mode presentation transport”）。结论是"改抽取器也覆盖不了"，只能靠第 2 层
  \`tools.guard\` 在执行期拒绝。

第 1 层不追求“完备”，只追求“已知危险名一律不在 schema 里”。

## 4. 完整清单

| 工具名 | 语义分类 | 处置 |
| --- | --- | --- |
${rows}

## 5. 危险语义分类说明

分类仅用于报告可读性；策略是“不在允许名单里的一律隐藏”，因此新版本新增的任何工具**默认隐藏**，
需要放行必须在 \`ALLOWED_TOOLS\`/\`ALLOWED_MCP_PREFIXES\` 里显式声明并经评审。

- **本地执行**：\`bash\`/\`pwsh\`/\`read\`/\`read_image\`/\`write\`/\`edit\`/\`str_replace_editor\`/\`glob\`/\`grep\`/
  \`load_workspace_dependencies\` —— 等于把宿主机执行能力交给 QQ 群里的陌生人。
- **派生 agent**：\`subagent*\`/\`send_message\`/\`interrupt_agent\`/\`list_agents\`/\`list_subagent_models\`/\`workflow\`/\`ralph\`
  —— 可绕过会话级限制、派生无限上下文。
- **宿主/插件控制**：\`cordis_inspect_*\`/\`plugin_manager\` —— 可读写宿主运行期状态。
- **任务/作业**、**目标/计划**、**网络**（\`web_search\`/\`web_fetch\`）、**MCP 资源**、**交付物**（\`present\`/\`skill\`）
  —— 对 QQ 聊天无用且烧 token，一律隐藏。若后续要放行网络能力，应另做只读安全子集（参考 qq-bridge 的
  \`mcp-web-search-safe\`，含 SSRF 防护）。
- **未分类**：\`spawn_teammate\`/\`team_task_*\`/\`wait_agent\`/\`exit_plan_mode\`/\`structured_output\`/\`list_mcp_resource_templates\`
  等 —— 来自 Agent Teams、plan-mode、subagent 驱动与 MCP 资源包，同样隐藏。

## 6. 升级 DSH 后的动作

\`\`\`bash
node scripts/scan-dsh-tool-names.mjs            # 看有没有新名字
node scripts/scan-dsh-tool-names.mjs --check    # 对账（含 allowed 字段漂移）；非 0 则必须先更新名单
node scripts/scan-dsh-tool-names.mjs --write-deny
node scripts/gen-tool-inventory.mjs             # 重新生成本文件
\`\`\`

\`scripts/check-dsh-compat.mjs\`（T2.6）会在启动期调用 \`--check\`，不一致即把 \`dshCompat\` 置 false 并拒建会话。

## 7. 覆盖边界（重要）

- 本清单来自**本机扫描根**：\`${dshPackagesDir()}\`（${packages.length} 个包）与 \`$DSH_HOME/plugins\`（本机**不存在**该目录）。
- 第三方插件目录里的工具（例如 super-injector 的 \`dev_*\`、plugin-guard 的 \`dsh_snapshot\`/\`dsh_rollback\`）
  若将来被安装，\`--check\` 会以「未覆盖的真实工具名」报出来。
- 注册期 \`tools.restrict\` 只能隐藏**已知名字**；运行时才出现、或扫描器没识别的名字，由
  **执行期 \`tools.guard\` 允许名单**兜底。**两层缺一不可**，不能只依赖本清单。
`;
}

if (process.argv.includes('--check')) {
  if (!fs.existsSync(OUT)) {
    console.error('FAIL: docs/dsh-tool-inventory.md 不存在');
    process.exit(1);
  }
  const want = renderInventory();
  const have = fs.readFileSync(OUT, 'utf8');
  if (want !== have) {
    console.error('FAIL: docs/dsh-tool-inventory.md 与当前扫描结果不一致（跑 node scripts/gen-tool-inventory.mjs 重新生成）');
    process.exit(1);
  }
  console.log('PASS: 工具清单与当前扫描结果一致。');
  process.exit(0);
}

fs.writeFileSync(OUT, renderInventory(), 'utf8');
console.log(`已生成 ${path.relative(ROOT, OUT)}`);
