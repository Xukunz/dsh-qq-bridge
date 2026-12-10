#!/usr/bin/env node
// 进程入口（api-spec §8.4）：加载配置 → 组装 → 启动 → 等信号优雅退出。
//
//   node src/main.js                 # 正常启动
//   node src/main.js --selftest      # 只做接线自检（不监听、不连接外部服务）
import process from 'node:process';
import { createBridge } from './index.js';

async function main() {
  const selftest = process.argv.includes('--selftest');
  let bridge;
  try {
    bridge = await createBridge({ configPath: process.env.QQ_BRIDGE_CONFIG ?? undefined });
  } catch (err) {
    // 启动失败必须**可见且非零退出**（fail-closed）：配置错、人设缺失、密钥缺失都走这里。
    process.stderr.write(`FAIL 启动失败：${err?.code ?? 'INTERNAL'} ${err?.message ?? err}\n`);
    process.exit(2);
  }

  if (selftest) {
    // ENTRYPOINT-28: the selftest constructs the full bridge (all enabled delivery/offline/
    // social layers own durable workers + the audit stream), so it MUST release those
    // resources before returning. Without an awaited stop() the process can outlive the PASS
    // line indefinitely and the deployment selftest gate never exits. Awaited try/finally
    // releases the successfully constructed bridge on BOTH success and health-failure paths.
    //
    // 自检结束后释放桥接持有的资源；适配器若实现了可选的 close() 也一并关闭（幂等）。
    try {
      try {
        const health = await bridge.health();
        process.stdout.write(`PASS 接线自检：catalog=${health.catalog.version}（${health.catalog.total} 条）`
          + ` persona=${bridge.persona.bytes}B agentApi=${bridge.config.agentApi.host}:${bridge.config.agentApi.port}\n`);
      } finally {
        await bridge.stop();
      }
    } finally {
      await bridge.backend?.close?.();
    }
    return;
  }

  await bridge.start();
  process.stdout.write(`桥接已启动：OneBot WS ws://${bridge.config.agentApi.host}:${bridge.config.onebot.listenPort}/onebot/v11/ws`
    + ` · 本地面 http://${bridge.config.agentApi.host}:${bridge.config.agentApi.port}/agent/*\n`);

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    bridge.log?.info?.('bridge.signal', { signal });
    await bridge.stop().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  process.stderr.write(`FAIL 未捕获异常：${err?.stack ?? err}\n`);
  process.exit(1);
});
