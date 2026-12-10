// P1-WATCHDOG-01：卡死自愈看门狗——只在"有入站、无 inflight、久无成功回合"时触发，且有冷却。
import { test, eq, ok, runAll } from '../harness.mjs';
import { createStallWatchdog } from '../../src/pipeline/watchdog.js';

const T0 = 1_700_000_000_000;
const mk = (over = {}) => {
  const stalls = [];
  const warns = [];
  const wd = createStallWatchdog({
    inboundWindowMs: 10 * 60_000,
    stallMs: 5 * 60_000,
    now: () => T0,
    getLastInboundAt: () => T0 - 60_000,
    getLastTurnAt: () => T0 - 6 * 60_000,
    isInflight: () => false,
    getPendingCount: () => 1,
    onStall: (info) => stalls.push(info),
    log: { warn: (e) => warns.push(e) },
    ...over,
  });
  return { wd, stalls, warns };
};

test('WATCHDOG-01 长时间无成功回合 + 有入站 → 触发自愈并告警', () => {
  const { wd, stalls, warns } = mk();
  const r = wd.checkNow();
  eq(r.stall, true);
  eq(stalls.length, 1);
  ok(warns.includes('bridge.stall-detected'));
});

test('WATCHDOG-02 最近成功回合未超阈值 / 无入站 / 空闲 → 不触发', () => {
  eq(mk({ getLastTurnAt: () => T0 - 60_000 }).wd.checkNow().stall, false);
  eq(mk({ getLastInboundAt: () => 0 }).wd.checkNow().stall, false);
  eq(mk({ getLastInboundAt: () => T0 - 20 * 60_000 }).wd.checkNow().stall, false);
});

test('WATCHDOG-03 有 inflight 回合 → 不触发（等它自己超时）', () => {
  eq(mk({ isInflight: () => true }).wd.checkNow().stall, false);
});

test('WATCHDOG-04 冷却：同一问题不会每分钟反复自愈', () => {
  let now = T0;
  const { wd, stalls } = mk({ now: () => now });
  eq(wd.checkNow().stall, true);
  now += 60_000;
  eq(wd.checkNow().stall, false);
  eq(wd.checkNow().reason, 'cooldown');
  now += 6 * 60_000;
  eq(wd.checkNow().stall, true);
  eq(stalls.length, 2);
});

test('WATCHDOG-05 onStall 抛错不影响看门狗（记录告警）', () => {
  const warns = [];
  const wd = createStallWatchdog({ now: () => T0, getLastInboundAt: () => T0 - 60_000, getLastTurnAt: () => T0 - 6 * 60_000, getPendingCount: () => 1, onStall: () => { throw new Error('boom'); }, log: { warn: (e) => warns.push(e) } });
  eq(wd.checkNow().stall, true);
  ok(warns.includes('bridge.stall-recovery-failed'));
});

test('WATCHDOG-06 已处理完的沉默回合，空闲六分钟也不触发恢复', () => {
  const { wd, stalls } = mk({ getPendingCount: () => 0, getLastInboundAt: () => T0 - 6 * 60_000 });
  eq(wd.checkNow().stall, false);
  eq(stalls.length, 0);
});

test('WATCHDOG-07 首页读取状态不执行恢复，也不消耗恢复冷却', () => {
  const { wd, stalls } = mk();
  eq(wd.status().stall, true);
  eq(wd.status().stall, true);
  eq(stalls.length, 0);
  eq(wd.checkNow().stall, true);
  eq(stalls.length, 1);
});

test('WATCHDOG-08 待办读取失败返回未知状态，不抛错或触发恢复', () => {
  const { wd, stalls } = mk({ getPendingCount: () => { throw new Error('storage unavailable'); } });
  eq(wd.status().reason, 'observation-failed');
  eq(wd.checkNow().stall, false);
  eq(stalls.length, 0);
});

await runAll();
