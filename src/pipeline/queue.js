// 内存队列 + 每会话串行执行（api-spec §5/F6）。
//
// · 每会话上界 `perKeyMax`、全局上界 `totalMax`；溢出**丢真正的全局最旧项**
//   （每个入队项带全局单调序号，而不是"Map 插入序里第一个非空队列的队首"）。
// · 溢出必记 `QUEUE_OVERFLOW` 审计，并把被丢项返回给调用方（不静默）。
// · `shift` 后删除空队列键，避免键集合随会话数无界增长。
export function createQueue(opts = {}) {
  const perKeyMax = opts.perKeyMax ?? 50;
  const totalMax = opts.totalMax ?? 500;
  const log = opts.log;
  const queues = new Map(); // key -> item[]（item = {seq, value}）
  let total = 0;
  let dropped = 0;
  let seqCounter = 0;

  function dropOldestGlobal() {
    let victimKey = null;
    let victimSeq = Infinity;
    for (const [key, list] of queues) {
      if (list.length > 0 && list[0].seq < victimSeq) {
        victimSeq = list[0].seq;
        victimKey = key;
      }
    }
    if (victimKey === null) return null;
    const list = queues.get(victimKey);
    const lost = list.shift();
    total -= 1;
    dropped += 1;
    if (list.length === 0) queues.delete(victimKey);
    log?.audit?.('queue.overflow', { key: victimKey, scope: 'global', limit: totalMax, dropped: 1 });
    return { key: victimKey, value: lost.value };
  }

  function push(key, value) {
    const k = String(key);
    let list = queues.get(k);
    if (!list) {
      list = [];
      queues.set(k, list);
    }
    seqCounter += 1;
    list.push({ seq: seqCounter, value });
    total += 1;
    const result = { accepted: true, dropped: [] };
    while (list.length > perKeyMax) {
      const lost = list.shift();
      total -= 1;
      dropped += 1;
      result.dropped.push({ key: k, value: lost.value });
      log?.audit?.('queue.overflow', { key: k, scope: 'per-conversation', limit: perKeyMax, dropped: 1 });
    }
    while (total > totalMax) {
      const lost = dropOldestGlobal();
      if (!lost) break;
      result.dropped.push(lost);
    }
    if (queues.get(k)?.length === 0) queues.delete(k);
    return result;
  }

  function shift(key) {
    const k = String(key);
    const list = queues.get(k);
    if (!list || list.length === 0) {
      queues.delete(k);
      return undefined;
    }
    const item = list.shift();
    total -= 1;
    if (list.length === 0) queues.delete(k);
    return item.value;
  }

  const chains = new Map();
  /** 同 key 串行执行；不同 key 并行。前一个失败不阻塞后续。 */
  function runSerial(key, fn) {
    const k = String(key);
    const prev = chains.get(k) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(() => undefined, () => undefined);
    chains.set(k, tail);
    // 链结束且无人排队时清理，避免键集合无界增长。
    tail.then(() => {
      if (chains.get(k) === tail) chains.delete(k);
    });
    return next;
  }

  return {
    push,
    shift,
    runSerial,
    size: (key) => (key == null ? total : (queues.get(String(key))?.length ?? 0)),
    stats: () => ({ total, dropped, conversations: queues.size, pendingChains: chains.size }),
    clear: () => {
      queues.clear();
      total = 0;
    },
  };
}
