// 水位（api-spec §6.2）：桥接为每个会话维护自增 seq，作为「未读/已读」的唯一口径。
// 不用 OneBot message_id（不保证单调、不保证同会话可比）。
//
// 持久化 `state/watermark.json`（0600，原子替换写）：读坏时**降级为只读**（不覆盖），
// 避免一次截断把历史水位永久抹掉（照搬 qq-bridge 的 sessions.json 降级策略）。
import fs from 'node:fs';
import path from 'node:path';
import {BridgeError} from '../errors.js';
import {assertLocalTarget,commitLocalFile} from './local-commit.js';

export function createWatermark(opts = {}) {
  const filePath = opts.filePath ?? null;
  const log = opts.log;
  /** @type {Map<string, number>} key -> 已分配的最后一个 seq */
  const seqs = new Map();
  let writable = true;
  let loaded = true;

  if (filePath && fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const shape = parsed?.seqs;
      // 形状闸门：`seqs` 必须是「对象且每个值是非负整数」。数组（如 [5,6]）会被
      // Object.entries 当成 "0"/"1" 接受，从而把损坏文件静默改写 —— 必须当成损坏。
      const validShape = shape !== null && typeof shape === 'object' && !Array.isArray(shape)
        && Object.values(shape).every((v) => Number.isInteger(v) && v >= 0);
      if (!validShape) throw new Error('watermark shape invalid: seqs must be an object of non-negative integers');
      for (const [k, v] of Object.entries(shape)) seqs.set(String(k), v);
      enforcePermissions();
    } catch (err) {
      writable = false;
      loaded = false;
      log?.error?.('watermark.load-failed', { filePath, error: err?.message ?? String(err), mode: 'read-only' });
    }
  }

  /** api-spec §6/§4.1：状态文件必须 0600（预置成 0644 的也要纠正）。 */
  function enforcePermissions() {
    if (!filePath) return;
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      /* 文件可能已被删除 */
    }
  }

  function persist({required=false}={}) {
    if(!filePath||!writable){if(required)throw new BridgeError('CONFIG_INVALID','水位不能持久提交');return;}
    const payload = JSON.stringify({ version: 1, savedAt: new Date().toISOString(), seqs: Object.fromEntries(seqs) }, null, 2);
    const tmp = `${filePath}.tmp`;
    try {
      if(required){commitLocalFile(filePath,payload);return;}
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, payload, { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, filePath);
      enforcePermissions();
    } catch (err) {
      writable = false;
      log?.error?.('watermark.persist-failed', { filePath, error: err?.message ?? String(err), mode: 'read-only' });
      if(required)throw new BridgeError('CONFIG_INVALID','水位持久提交失败，结果未确认');
    }
  }

  return {
    /** 分配下一个 seq（入站消息每被准入一次调用一次）。 */
    next(key) {
      const k = String(key);
      const next = (seqs.get(k) ?? 0) + 1;
      seqs.set(k, next);
      persist();
      return next;
    },
    /** 显式标记已读到某 seq（只前进，不回退）。 */
    mark(key, seq,{durable=false}={}) {
      const k = String(key);
      if(durable){if(!loaded||!writable||!filePath)throw new BridgeError('CONFIG_INVALID','水位既有状态无法持久更新');assertLocalTarget(filePath);}
      // 只接受真正的整数（`true`/`'0x10'` 这类强转值不应被当作水位）。
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return false;
      const value = seq;
      if(value<=(seqs.get(k)??0)){if(durable)persist({required:true});return false;}
      const previous=seqs.get(k);seqs.set(k, value);
      try{persist({required:durable});}catch(error){if(previous===undefined)seqs.delete(k);else seqs.set(k,previous);throw error;}
      return true;
    },
    get: (key) => seqs.get(String(key)) ?? 0,
    isWritable: () => writable,
    wasLoaded: () => loaded,
    snapshot: () => Object.fromEntries(seqs),
  };
}
