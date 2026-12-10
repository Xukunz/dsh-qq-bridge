// P1-BEHAVIOR-01：行为参数持久化——保存后重启必须保留（曾因 updatedAt 未知字段整包回落默认值）。
import fs from 'node:fs';
import { CONSOLE_PAGE } from '../../src/console/server.js';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, includes, notIncludes, rejects, runAll } from '../harness.mjs';
import { createBehaviorState, BEHAVIOR_DEFAULTS } from '../../src/pipeline/behavior.js';

const log = { info() {}, warn() {}, debug() {}, error() {} };
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bh-')), 'behavior.json');

test('BEHAVIOR-01 默认值 + 保存后重建实例仍保留（含 updatedAt 的持久化文件）', () => {
  const file = tmpFile();
  const b1 = createBehaviorState({ file, log });
  eq(b1.get().participation, BEHAVIOR_DEFAULTS.participation);
  b1.update({ participation: 0.8, cooldownSec: 30, maxPerHour: 4, personaExtra: '多接话、少解释' });
  // 模拟重启：新实例读同一个文件（文件里有 updatedAt）
  const b2 = createBehaviorState({ file, log });
  eq(b2.get().participation, 0.8, 'participation 必须保留');
  eq(b2.get().cooldownSec, 30);
  eq(b2.get().maxPerHour, 4);
  eq(b2.get().personaExtra, '多接话、少解释');
});

test('BEHAVIOR-02 文件里有未知字段/多余元数据不影响加载（只取 schema 字段）', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ participation: 0.6, updatedAt: '2026-10-21T00:00:00Z', version: 9, foo: 'bar' }));
  const b = createBehaviorState({ file, log });
  eq(b.get().participation, 0.6);
  eq(b.get().cooldownSec, BEHAVIOR_DEFAULTS.cooldownSec);
});

test('BEHAVIOR-03 文件损坏/非法值 → 回落默认值并告警（不崩）', () => {
  const warnings = [];
  const file = tmpFile();
  fs.writeFileSync(file, '{not json');
  const b = createBehaviorState({ file, log: { ...log, warn: (e) => warnings.push(e) } });
  eq(b.get().participation, BEHAVIOR_DEFAULTS.participation);
  ok(warnings.includes('behavior.load-failed'));
  fs.writeFileSync(file, JSON.stringify({ participation: '很高' }));
  const b2 = createBehaviorState({ file, log });
  eq(b2.get().participation, BEHAVIOR_DEFAULTS.participation);
});

test('BEHAVIOR-04 update 校验：非法 mode/超长 personaExtra 被拒，且不写盘', () => {
  const file = tmpFile();
  const b = createBehaviorState({ file, log });
  let e1 = null;
  try { b.update({ participation: 2 }); } catch (e) { e1 = e; }
  eq(e1?.code, 'BAD_BEHAVIOR');
  let e2 = null;
  try { b.update({ personaExtra: 'x'.repeat(2001) }); } catch (e) { e2 = e; }
  eq(e2?.code, 'BAD_BEHAVIOR');
  ok(!fs.existsSync(file), '非法更新不应写文件');
});

test('BEHAVIOR-05 参与意愿闸门：0 不参与、冷却/小时上限拦截、静默时段不参与', () => {
  const file = tmpFile();
  let ts = 1_700_000_000_000;
  const b = createBehaviorState({ file, log, now: () => ts, random: () => 0 });
  b.update({ participation: 0, cooldownSec: 0, maxPerHour: 10 });
  eq(b.shouldJoinChat('g').ok, false);
  b.update({ participation: 1, cooldownSec: 60, maxPerHour: 2 });
  eq(b.shouldJoinChat('g').ok, true);
  b.markSpoke('g', ts);
  eq(b.shouldJoinChat('g').ok, false, '冷却内不参与');
  ts += 61_000;
  eq(b.shouldJoinChat('g').ok, true);
  b.markSpoke('g', ts);
  ts += 61_000;
  b.markSpoke('g', ts);
  ts += 61_000;
  eq(b.shouldJoinChat('g').ok, false, '每小时上限 2');
  b.update({ quietHours: [{ start: '00:00', end: '23:59' }] });
  eq(b.shouldJoinChat('g').ok, false, '静默时段不参与');
});

test('BEHAVIOR-06 跟进窗口：发言后开启、窗口内可跟话、受最小间隔/最多条数限制、过期失效', () => {
  let ts = 1_700_000_000_000;
  const file = tmpFile();
  const b = createBehaviorState({ file, log, now: () => ts, random: () => 0.99 });
  b.update({ participation: 0, engagementWindowSec: 60, followCooldownSec: 20, maxFollowReplies: 2 });
  // 没说过话 → 无窗口，概率闸门也会因 participation=0 拒
  eq(b.engagementActive('g'), false);
  eq(b.shouldJoinChat('g').ok, false);
  // 打开主动参与后，刚说完的冷却内不跟；之后跟话仍遵守主动开关。
  b.update({ participation: 1, cooldownSec: 0 });
  b.markEngaged('g', ts);
  eq(b.engagementActive('g'), true);
  eq(b.shouldFollowUp('g'), false, '刚说完的冷却内不跟');
  ts += 21_000;
  eq(b.shouldFollowUp('g'), true);
  b.markFollowUp('g', ts);
  eq(b.shouldFollowUp('g'), false, '最小间隔内不跟');
  ts += 21_000;
  eq(b.shouldFollowUp('g'), true);
  b.markFollowUp('g', ts);
  ts += 21_000;
  eq(b.shouldFollowUp('g'), false, '最多跟 2 条');
  // 过期
  b.markEngaged('g', ts);
  ts += 61_000;
  eq(b.engagementActive('g'), false);
  eq(b.engagementOf('g'), null);
});

test('BEHAVIOR-07 跟话共享主动发言冷却：冷却内不跟，冷却过后可跟', () => {
  let ts = 1_700_000_000_000;
  const b = createBehaviorState({ now: () => ts, random: () => 0 });
  b.update({ participation: 1, cooldownSec: 60, maxPerHour: 10, followCooldownSec: 0, engagementWindowSec: 600, maxFollowReplies: 5 });
  b.markSpoke('g', ts);
  b.markEngaged('g', ts);
  ts += 30_000;
  eq(b.shouldFollowUp('g'), false, '跟话免概率不免共享发言冷却');
  ts += 31_000;
  eq(b.shouldFollowUp('g'), true, '冷却过后、窗口内可跟');
  b.markFollowUp('g', ts);
  ts += 1000;
  eq(b.shouldFollowUp('g'), false, '刚发过言又进入共享冷却');
  b.update({ participation: 0 });
  ts += 61_000;
  eq(b.shouldFollowUp('g'), false, '参与意愿为 0 不跟话');
  b.update({ participation: 1, quietHours: [{ start: '00:00', end: '23:59' }] });
  eq(b.shouldFollowUp('g'), false, '静默时段不跟话');
});

test('BEHAVIOR-08 跟话冷却内不能从普通参与分支绕过（join 回退同样受限）', () => {
  let ts = 1_700_000_000_000;
  const b = createBehaviorState({ now: () => ts, random: () => 0 });
  b.update({ participation: 1, cooldownSec: 0, maxPerHour: 10, followCooldownSec: 20, engagementWindowSec: 600, maxFollowReplies: 5 });
  b.markEngaged('g', ts);
  ts += 3_000;
  eq(b.shouldFollowUp('g'), false, '跟话最小间隔内不跟');
  eq(b.shouldJoinChat('g').ok, false, '跟话冷却内不应重新开启话题');
  eq(b.shouldJoinChat('g').reason, 'follow-cooldown');
  ts += 20_000;
  eq(b.shouldJoinChat('g').ok, true, '跟话冷却过期后才可按参与概率开新话题');
});

test('BEHAVIOR-09 控制台话术与实际策略一致（跟话免概率但共享限制、成功发送后记账）', () => {
  const src = CONSOLE_PAGE; // UI is now extracted; keep every original copy/behavior assertion against rendered output.
  includes(src, '跟话免参与概率，仍计入主动发言上限并遵守冷却、静默时段', '控制台应说明跟话共享限制');
  includes(src, '参与意愿为 0 时不跟话', '控制台应说明参与开关约束');
  includes(src, '次数只在成功发送后累计，跟话不重置窗口', '控制台应说明成功发送后才记账');
  notIncludes(src, '不用再掷概率', '旧话术不得继续宣称免概率即可直接接话');
});

test('旧配置默认关闭 Codex 配额回退，开关只接受布尔值并在重启后保留', async () => {
  const file = tmpFile();
  try {
    fs.writeFileSync(file, JSON.stringify({ groupChatEngine: 'codex', imageEngine: 'dsh' }));
    const state = createBehaviorState({ file });
    eq(state.get().codexQuotaFallbackToDsh, false);
    state.update({ codexQuotaFallbackToDsh: true });
    const reloaded = createBehaviorState({ file });
    eq(reloaded.get().codexQuotaFallbackToDsh, true);
    for (const value of ['false', 0, null]) {
      await rejects(() => reloaded.update({ codexQuotaFallbackToDsh: value }), 'BAD_BEHAVIOR');
    }
    eq(reloaded.get().codexQuotaFallbackToDsh, true);
    reloaded.update({ codexQuotaFallbackToDsh: false });
    const disabled = createBehaviorState({ file }).get();
    eq(disabled.codexQuotaFallbackToDsh, false);
    eq([disabled.groupChatEngine, disabled.imageEngine], ['codex', 'dsh']);
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
});

await runAll();
