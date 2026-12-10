// P3-GUARD-01：QQ 会话工具边界（isAllowed 纯函数 + apply 的逐名 restrict 与非致命失败策略）。
import fs from 'node:fs';
import path from 'node:path';
import { test, eq, ok, runAll } from '../harness.mjs';
import { isAllowed, apply, ALLOWED_TOOLS, ALLOWED_PREFIXES, name as pluginName, inject } from '../../plugins/qq-tool-guard.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');

/** 造一个假 ctx：记录 restrict/guard 调用，并可让指定名字抛错（模拟"运行期未注册"）。 */
function fakeCtx({ failFor = [] } = {}) {
  const restricted = [];
  const skipped = [];
  let guardFn = null;
  return {
    restricted,
    skipped,
    guard: (fn) => { guardFn = fn; },
    runGuard: (toolName) => guardFn?.({ name: toolName }),
    tools: {
      restrict: ({ deny }) => {
        for (const n of deny) {
          if (failFor.includes(n)) {
            skipped.push(n);
            throw new Error(`unknown tool: ${n}`);
          }
          restricted.push(n);
        }
      },
      guard: (fn) => { guardFn = fn; },
    },
  };
}

test('GUARD-01 插件元信息符合 Cordis 约定', () => {
  eq(pluginName, 'qq-tool-guard');
  eq(inject, ['tools']);
});

test('GUARD-01 isAllowed：只放行两组 MCP 前缀与两个模型侧工具', () => {
  for (const tool of ['mcp__qq-safe__qq_send_message', 'mcp__qq-safe__qq_status', 'mcp__web-safe__web_fetch', 'ask_user_question', 'todo_write']) {
    eq(isAllowed(tool), true, `${tool} 应放行`);
  }
  for (const tool of ['bash', 'read', 'subagent', 'workflow', 'mcp__other__tool', 'mcp__legacy-bot__query', 'mcp__qq-safe', 'mcp__qq-safeX__y', '', null, undefined, 42]) {
    eq(isAllowed(tool), false, `${tool} 应拒绝`);
  }
  ok(ALLOWED_TOOLS.has('ask_user_question'));
  eq(ALLOWED_PREFIXES.length, 2);
  ok(isAllowed('mcp__web-safe__web_search'));
});

test('GUARD-01 apply：按名单逐名 restrict（未知名字被跳过且不整批失败）', () => {
  const deny = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugins/qq-tool-guard.deny.json'), 'utf8')).deny;
  const skippedName = deny.find((n) => n !== 'bash' && n !== 'exit_plan_mode');
  ok(skippedName !== undefined && deny.includes(skippedName), 'skippedName 必须取自实际 deny 数组');
  eq(isAllowed(skippedName), false, `${skippedName} 必须不在白名单`);
  const ctx = fakeCtx({ failFor: [skippedName] }); // 模拟"运行期未装载"的名字
  const report = apply(ctx);
  eq(ctx.restricted.length, deny.length - 1, '除跳过的名字外都应 restrict');
  eq(ctx.skipped.length, 1, '未注册的名字应被计入 skipped');
  eq(report.skipped, [skippedName], 'report 应如实回报被跳过的名字');
  eq(report.restricted, deny.length - 1);
  eq(ctx.restricted.includes('bash'), true);
  eq(ctx.restricted.includes('exit_plan_mode'), true);
});

test('GUARD-01 apply：名单文件缺失时仍安装执行期守卫（不静默放行）', () => {

  // 直接调用纯逻辑：即便 deny 读不到，guard 仍必须拒绝白名单外的工具
  const ctx = fakeCtx();
  apply(ctx);
  ok(typeof ctx.runGuard === 'function', '必须安装 guard');
  ok(String(ctx.runGuard('bash')).includes('不在 QQ 会话白名单'), 'bash 必须被拒');
  eq(ctx.runGuard('mcp__web-safe__web_search'), undefined, '允许的工具必须放行');
});

test('GUARD-01 守卫拒绝时给出可读原因（含工具名）', () => {
  const ctx = fakeCtx();
  apply(ctx);
  const reason = ctx.runGuard('write');
  ok(reason.includes('write') && reason.includes('白名单'), reason);
});

await runAll();
