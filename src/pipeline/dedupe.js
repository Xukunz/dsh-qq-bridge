// 去重（api-spec §2.4 第 2 步）：同 message_id 在窗口内只投递一次。
//
// 语义优先级：**窗口内的"只投递一次"保证 > 内存上界**。因此：
//   · 每次调用先淘汰**已过窗**的条目（真正的有界来源是「入站速率 × 窗口」）
//   · `maxEntries` 只是软阈值：达到后仍保留窗口内条目，并计数告警（不静默改变语义）
//   · `hardMaxEntries` 是安全阀：真的超过时**显式降级**（丢最旧 + 计数 + 审计），
//     而不是悄悄让重复消息重新投递
export function createDedupe(opts = {}) {
  const windowMs = opts.windowMs ?? 5000;
  const maxEntries = opts.maxEntries ?? 2000;
  const hardMaxEntries = opts.hardMaxEntries ?? 20000;
  const now = opts.now ?? (() => Date.now());
  const log = opts.log;
  const seen = new Map(); // id -> timestamp（Map 保序 = 插入序）
  let softOverflows = 0;
  let hardEvictions = 0;

  function pruneExpired() {
    const cutoff = now() - windowMs;
    for (const [id, ts] of seen) {
      if (ts >= cutoff) break; // 保序：遇到第一个未过窗的就可以停
      seen.delete(id);
    }
  }

  return {
    /** 首次出现返回 true（应投递），窗口内重复返回 false。 */
    firstTime(id) {
      pruneExpired();
      if (id == null || id === '') return true;
      const key = String(id);
      if (seen.has(key)) return false;
      if (seen.size >= hardMaxEntries) {
        // 安全阀：显式降级（审计留痕），此时可能放行一条窗口内的"重复"。
        const oldest = seen.keys().next().value;
        seen.delete(oldest);
        hardEvictions += 1;
        log?.audit?.('dedupe.hard-evict', { size: seen.size, hardMaxEntries });
      } else if (seen.size >= maxEntries) {
        softOverflows += 1;
        if (softOverflows === 1 || softOverflows % 100 === 0) {
          log?.warn?.('dedupe.above-soft-limit', { size: seen.size, maxEntries, note: '仍保留窗口内条目以保证不重复投递' });
        }
      }
      seen.set(key, now());
      return true;
    },
    size: () => seen.size,
    stats: () => ({ size: seen.size, windowMs, maxEntries, hardMaxEntries, softOverflows, hardEvictions }),
    clear: () => seen.clear(),
  };
}
