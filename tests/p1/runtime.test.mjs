// P1-RUNTIME-01：运行模式状态——默认值、持久化、白名单校验、只读降级。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, runAll } from '../harness.mjs';
import { createRuntimeState, RUNTIME_MODES } from '../../src/pipeline/runtime.js';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rt-')), 'runtime.json');
const log = { debug() {}, info() {}, warn() {}, error() {} };

test('RUNTIME-01 默认 normal + backendEnabled=false（公开版无后台）；三种模式齐全', () => {
  const rt = createRuntimeState({ file: tmpFile(), log });
  eq(rt.mode(), 'normal');
  eq(rt.backendEnabled(), false);
  eq(RUNTIME_MODES, ['normal', 'queries-only', 'mute']);
});

test('RUNTIME-02 更新可持久化，重建后仍是新值（0600）', () => {
  const file = tmpFile();
  const rt = createRuntimeState({ file, log });
  rt.update({ mode: 'queries-only', backendEnabled: false });
  eq(fs.statSync(file).mode & 0o777, 0o600);
  const rt2 = createRuntimeState({ file, log });
  eq(rt2.mode(), 'queries-only');
  eq(rt2.backendEnabled(), false);
  rt2.update({ mode: 'normal' });
  eq(rt2.mode(), 'normal');
  eq(rt2.backendEnabled(), false, '未提供的字段保持不变');
});

test('RUNTIME-03 非法 mode / 非布尔开关被拒，且不落盘', () => {
  const file = tmpFile();
  const rt = createRuntimeState({ file, log });
  let e1 = null;
  try { rt.update({ mode: 'party' }); } catch (e) { e1 = e; }
  eq(e1?.code, 'BAD_MODE');
  let e2 = null;
  try { rt.update({ backendEnabled: 'yes' }); } catch (e) { e2 = e; }
  eq(e2?.code, 'BAD_TOGGLE');
  eq(rt.mode(), 'normal');
  ok(!fs.existsSync(file), '非法更新不应写文件');
});

test('RUNTIME-04 落盘失败时降级为只读（内存仍生效，不抛崩溃）', () => {
  const warnings = [];
  // 用"父路径是普通文件"制造 ENOTDIR（/proc 之类的伪文件系统在部分内核上 mkdir 会卡住，不适合做用例）
  const parentAsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rt4-')), 'not-a-dir');
  fs.writeFileSync(parentAsFile, 'x');
  const badFile = path.join(parentAsFile, 'runtime.json');
  const rt = createRuntimeState({ file: badFile, log: { ...log, warn: (e) => warnings.push(e) } });
  rt.update({ mode: 'mute' });
  eq(rt.mode(), 'mute');
  eq(rt.isWritable(), false);
  ok(warnings.includes('runtime.persist-failed'));
});

await runAll();
