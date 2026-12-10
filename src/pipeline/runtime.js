// 运行模式与运行时开关（控制台「运行模式」页用；落盘 state/runtime.json，重启保持）。
//
// 三种模式：
//   · normal        正常：按路由结果回复（默认）
//   · queries-only  只回命令：L1/L2（查询/澄清）正常处理，L3 闲聊静默
//   · mute          静默：所有消息都不回复（仍会记录最近消息与审计，便于控制台观察）
// 另有 backendEnabled：关掉后查询工具直接返回 BACKEND_DISABLED（模型会告诉用户"查询暂不可用"）。
import fs from 'node:fs';
import path from 'node:path';

export const RUNTIME_MODES = Object.freeze(['normal', 'queries-only', 'mute']);
const DEFAULTS = Object.freeze({ mode: 'normal', backendEnabled: false });

/**
 * @param {{file?:string, log?:object, fsImpl?:object, now?:Function}} opts
 */
export function createRuntimeState(opts = {}) {
  const { file, log, fsImpl = fs, now = () => Date.now() } = opts;
  let state = { ...DEFAULTS };
  let writable = true;

  if (file) {
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      if (RUNTIME_MODES.includes(parsed.mode)) state.mode = parsed.mode;
      if (typeof parsed.backendEnabled === 'boolean') state.backendEnabled = parsed.backendEnabled;
    } catch {
      /* 首次启动没有文件 → 用默认值 */
    }
  }

  function persist() {
    if (!file || !writable) return;
    try {
      fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      fsImpl.writeFileSync(tmp, JSON.stringify({ ...state, updatedAt: new Date(now()).toISOString() }, null, 2), { mode: 0o600 });
      fsImpl.renameSync(tmp, file);
      try {
        fsImpl.chmodSync(file, 0o600);
      } catch {
        /* ignore */
      }
    } catch (err) {
      writable = false; // 只读降级：内存里仍然生效
      log?.warn?.('runtime.persist-failed', { file, error: String(err?.message ?? err) });
    }
  }

  return {
    get: () => ({ ...state }),
    mode: () => state.mode,
    backendEnabled: () => state.backendEnabled,
    /** 只接受白名单字段；非法值抛错（控制台把它变成 400）。 */
    update(patch = {}) {
      if (patch.mode !== undefined) {
        if (!RUNTIME_MODES.includes(patch.mode)) throw Object.assign(new Error(`mode 只能是 ${RUNTIME_MODES.join('/')}`), { code: 'BAD_MODE' });
        state = { ...state, mode: patch.mode };
      }
      if (patch.backendEnabled !== undefined) {
        if (typeof patch.backendEnabled !== 'boolean') throw Object.assign(new Error('backendEnabled 必须是布尔'), { code: 'BAD_TOGGLE' });
        state = { ...state, backendEnabled: patch.backendEnabled };
      }
      persist();
      return { ...state };
    },
    isWritable: () => writable,
  };
}
