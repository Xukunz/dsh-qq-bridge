// 「突然不说话了」自愈看门狗：桥接是"每会话串行"处理，任何一轮若卡死（DSH 流断开/事件丢失/
// 模型调用悬挂），整条会话链会排队 → 群里表现为"活跃一阵后突然沉默"。
//
// 判定：确有待处理任务、最近 inboundWindowMs 内有入站消息、当前没有 inflight 回合、且距上一次完成回合
// 超过 stallMs → 触发 onStall（重订阅会话 + 补投队列 + 留审计），并做冷却避免反复触发。
export function createStallWatchdog(opts = {}) {
  const {
    intervalMs = 60_000,
    inboundWindowMs = 10 * 60_000,
    stallMs = 5 * 60_000,
    getLastInboundAt = () => 0,
    getLastTurnAt = () => 0,
    isInflight = () => false,
    getPendingCount = () => 0,
    onStall = () => {},
    now = () => Date.now(),
    log,
    setIntervalImpl = setInterval,
    clearIntervalImpl = clearInterval,
  } = opts;
  let timer = null;
  let lastStallAt = 0;

  function assess(nowMs, pending) {
    const inbound = Number(getLastInboundAt()) || 0;
    const turn = Number(getLastTurnAt()) || 0;
    if (!pending) return { stall: false, reason: 'no-pending' };
    if (!inbound) return { stall: false, reason: 'no-inbound' };
    if (nowMs - inbound > inboundWindowMs) return { stall: false, reason: 'idle' };
    if (isInflight()) return { stall: false, reason: 'inflight' };
    if (turn && nowMs - turn < stallMs) return { stall: false, reason: 'recent-turn' };
    const since = turn ? nowMs - turn : nowMs - inbound;
    if (since < stallMs) return { stall: false, reason: 'within-window' };
    return { stall: true, sinceMs: since };
  }

  // Snapshot providers can fail (e.g. expired offline work cannot be persisted).
  // Unknown is neither zero pending nor grounds to replay work. Never escape the timer.
  function status(nowMs = now()) {
    try {
      const pending = Number(getPendingCount());
      if (!Number.isFinite(pending) || pending < 0) throw new Error('invalid pending count');
      return { ...assess(nowMs, pending), pending };
    } catch {
      return { stall: false, reason: 'observation-failed', pending: null };
    }
  }

  function check(nowMs = now()) {
    const state = status(nowMs);
    if (!state.stall) {
      if (state.reason === 'observation-failed') log?.warn?.('bridge.stall-observation-failed', { reason: state.reason });
      return state;
    }
    const since = state.sinceMs;
    if (lastStallAt && nowMs - lastStallAt < stallMs) return { stall: false, reason: 'cooldown' };
    lastStallAt = nowMs;
    log?.warn?.('bridge.stall-detected', { sinceTurnMs: since, sinceInboundMs: nowMs - (Number(getLastInboundAt()) || 0) });
    try {
      onStall({ sinceMs: since, now: nowMs, pending: state.pending });
    } catch (err) {
      log?.warn?.('bridge.stall-recovery-failed', { error: String(err?.message ?? err) });
    }
    return { stall: true, sinceMs: since };
  }

  return {
    status,
    checkNow: check,
    start() {
      if (timer) return;
      timer = setIntervalImpl(() => check(), intervalMs);
      timer?.unref?.();
    },
    stop() {
      if (timer) clearIntervalImpl(timer);
      timer = null;
    },
    get lastStallAt() {
      return lastStallAt;
    },
  };
}
