// 反向 WS 的**动作通道**（OneBot v11 标准语义）：桥接在收到事件的同一条 WS 连接上
// 下发 `{action, params, echo}`，对端以 `{status, retcode, data, echo}` 回执。
//
// 用途：官方 bot（AstrBot 传输插件）不需要 NapCat/HTTP 动作端口，一条连接双向即可。
// 语义要点：
//   · 动作**不重试**（发送类重复会刷屏）；只在连接级失败时整体拒绝在途请求；
//   · 超时按 `actionTimeoutMs` 兜底；
//   · pid 无关：连接对象由调用方通过 `setConn` 维护（重连后替换）。
import { randomUUID } from 'node:crypto';
import { BridgeError } from '../errors.js';

/**
 * @param {{timeoutMs?:number, log?:object, uuid?:Function}} opts
 * @returns {{sendAction:Function, setConn:Function, failAll:Function, consumeResponse:Function, pendingCount:Function}}
 */
export function createWsActionChannel(opts = {}) {
  const { timeoutMs = 10000, log, uuid = randomUUID } = opts;
  /** @type {Map<string, {action:string,resolve:Function,reject:Function,timer:any}>} */
  const pending = new Map();
  /** 当前存活的反向 WS 连接（可能有多条：插件 + 探针/其它网关）。 */
  const conns = [];

  /** 登记一条连接（同名/同对象重复登记会去重）。 */
  function addConn(next) {
    if (next && !conns.includes(next)) conns.push(next);
  }

  /** 注销一条连接；动作通道自动回退到其它仍存活的连接。 */
  function removeConn(prev) {
    const idx = conns.indexOf(prev);
    if (idx >= 0) conns.splice(idx, 1);
  }

  /** 取最近一条仍可用的连接。 */
  function currentConn() {
    for (let i = conns.length - 1; i >= 0; i -= 1) {
      const c = conns[i];
      if (c && !c.closed) return c;
    }
    return null;
  }

  // 兼容旧接口：setConn 等价于"登记这条连接"
  function setConn(next) {
    if (next) addConn(next);
  }

  function failAll(code = 'ONEBOT_NOT_CONNECTED', message = '反向 WS 连接已断开，动作未完成') {
    for (const [echo, entry] of pending) {
      pending.delete(echo);
      clearTimeout(entry.timer);
      entry.reject(new BridgeError(code, message, { action: entry.action }));
    }
  }

  function sendAction(action, params) {
    const c = currentConn();
    if (!c || c.closed) {
      return Promise.reject(new BridgeError('ONEBOT_NOT_CONNECTED', `OneBot ${action} 无法下发：反向 WS 未连接`, { action }));
    }
    const echo = `echo-${uuid()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(echo);
        reject(new BridgeError('ONEBOT_NOT_CONNECTED', `OneBot ${action} 等待回执超时（${timeoutMs}ms）`, { action, timeout: true }));
      }, timeoutMs);
      timer.unref?.();
      pending.set(echo, { action, resolve, reject, timer });
      if (!c.send(JSON.stringify({ action, params: params ?? {}, echo }))) {
        pending.delete(echo);
        clearTimeout(timer);
        reject(new BridgeError('ONEBOT_NOT_CONNECTED', `OneBot ${action} 发送失败：连接不可写`, { action }));
      }
    });
  }

  /** 处理一帧；若是动作回执则消费并返回 true。 */
  function consumeResponse(frame) {
    if (!frame || typeof frame !== 'object' || !frame.echo) return false;
    const echo = String(frame.echo);
    const entry = pending.get(echo);
    if (!entry) return false;
    pending.delete(echo);
    clearTimeout(entry.timer);
    const { action } = entry;
    if (frame.status === 'ok' && (frame.retcode === 0 || frame.retcode == null)) {
      entry.resolve(frame.data ?? {});
    } else {
      entry.reject(new BridgeError('ONEBOT_ACTION_FAILED',
        `OneBot ${action} 失败：retcode=${frame.retcode} ${frame.wording ?? frame.message ?? ''}`.trim(),
        { action, retcode: frame.retcode }));
    }
    return true;
  }

  return { sendAction, addConn, removeConn, setConn, failAll, consumeResponse, pendingCount: () => pending.size, connCount: () => conns.length };
}
