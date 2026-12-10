// QQ 会话工具边界的**策略常量**（唯一来源）：
//   · tools.restrict 的隐藏名单由 `scan-dsh-tool-names.mjs --write-deny` 依据本文件生成
//   · `gen-tool-inventory.mjs` 的清单文档与本文件保持一致
//   · P3 的 plugins/qq-tool-guard.mjs 读取 `plugins/qq-tool-guard.deny.json`（本策略的产物）
// 改策略 = 改这里 + 重新生成名单与清单文档 + 跑测试（不要手改生成物）。

/** QQ 会话**允许**保留的模型侧工具（其余一律隐藏）。 */
export const ALLOWED_TOOLS = ['ask_user_question', 'todo_write'];

/** QQ 会话**允许**保留的 MCP 工具前缀（桥接自带的两组工具，动态注册，不在安装包扫描结果里）。 */
export const ALLOWED_MCP_PREFIXES = ['mcp__qq-safe__', 'mcp__web-safe__'];

/** 危险语义分类（仅用于报告可读性；策略是"不在允许名单里的一律隐藏"）。 */
export const DANGER_CLASSES = [
  ['本地执行', /^(bash|pwsh|read|read_image|write|edit|str_replace_editor|glob|grep|load_workspace_dependencies|terminal|shell)$/],
  ['派生 agent', /^(subagent|subagent_fork|subagent_codex|subagent_claude_code|send_message|interrupt_agent|list_agents|list_subagent_models|workflow|ralph)$/],
  ['宿主/插件控制', /^(cordis_|plugin_manager|dsh_snapshot|dsh_rollback|incident_resolved)/],
  ['任务/作业', /^(job_|schedule)/],
  ['目标/计划', /^(create_goal|update_goal|get_goal)$/],
  ['网络', /^(web_search|web_fetch)$/],
  ['MCP 资源', /^(list_mcp_resources|list_mcp_resource_templates|read_mcp_resource)$/],
  ['交付物', /^(present|skill)$/],
  ['计划模式', /^(exit_plan_mode)$/],
];

/** 按语义给工具名分类；未命中返回「未分类」。 */
export function classify(name) {
  for (const [label, re] of DANGER_CLASSES) if (re.test(name)) return label;
  return '未分类';
}
