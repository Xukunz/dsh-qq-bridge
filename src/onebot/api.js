// OneBot v11 出站动作封装（api-spec §3）。
//
// 规则：所有动作带超时；**发送类动作不重试**（防重复刷屏），读类动作最多重试 1 次；
// 错误映射：401/403 → ONEBOT_AUTH_FAILED，其它非 2xx / retcode≠0 → ONEBOT_ACTION_FAILED，
// 连接失败/超时 → ONEBOT_NOT_CONNECTED。响应必须校验 status/retcode。
import { BridgeError, isRetriableForRead } from '../errors.js';

const READ_ACTIONS = new Set(['get_login_info', 'get_status', 'get_group_msg_history', 'get_group_member_info', 'get_group_list']);

export function createOneBotApi(opts) {
  const { httpUrl, accessToken, timeoutMs = 10000, log, maxConcurrent = 8, wsAction } = opts;
  const base = String(httpUrl).replace(/\/+$/, '');

  // 在途请求上限：对端"收下请求但不回应"时，中止的 socket 在操作系统/undici 侧不是瞬时释放的，
  // 无上限会让并发挂起请求把 fd 堆满（P1 复核 R1）。信号量把峰值钉死在 maxConcurrent。
  let inFlight = 0;
  const waiters = [];
  async function acquire() {
    if (inFlight < maxConcurrent) {
      inFlight += 1;
      return;
    }
    await new Promise((resolve) => waiters.push(resolve));
    inFlight += 1;
  }
  function release() {
    inFlight -= 1;
    const next = waiters.shift();
    if (next) next();
  }

  async function once(action, params) {
    // WS 动作通道（official-bot 插件 / NapCat 反向 WS 的对端）：一条连接上发 `{action,params,echo}`，
    // 对端以 `{status,retcode,data,echo}` 回。省掉 HTTP 端口与鉴权头，也避免"没有 HTTP 入口"的部署形态。
    if (typeof wsAction === 'function') return wsAction(action, params);
    // 超时必须覆盖**整个请求**（含读体）：头部到齐就清计时器会让 `res.json()` 永不 settle
    // （对端 writeHead 后不写 body 即可挂死会话级串行链，并泄漏 socket）。
    const controller = new AbortController();
    let timer = null;
    let acquired = false;
    const arm = () => {
      timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
    };
    arm();
    try {
      await acquire();
      acquired = true;
      const res = await fetch(`${base}/${action}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${accessToken}`,
          // 不复用连接：OneBot 动作是低频控制流，换来"中止即释放"的可预期行为。
          connection: 'close',
        },
        body: JSON.stringify(params ?? {}),
        signal: controller.signal,
      });
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel?.();
        throw new BridgeError('ONEBOT_AUTH_FAILED', `OneBot ${action} 鉴权失败（HTTP ${res.status}）`, { action, status: res.status });
      }
      if (!res.ok) {
        await res.body?.cancel?.();
        const hint = res.status === 426 ? '；HTTP 426 通常表示 httpUrl 指向了 WebSocket 端口' : '';
        throw new BridgeError('ONEBOT_ACTION_FAILED', `OneBot ${action} HTTP ${res.status}${hint}`, { action, status: res.status });
      }
      const text = await res.text(); // 读体仍在超时作用域内
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        throw new BridgeError('ONEBOT_ACTION_FAILED', `OneBot ${action} 返回非 JSON`, { action });
      }
      if (body?.status !== 'ok' || body?.retcode !== 0) {
        throw new BridgeError('ONEBOT_ACTION_FAILED', `OneBot ${action} 失败：retcode=${body?.retcode} ${body?.wording ?? ''}`.trim(), {
          action,
          retcode: body?.retcode,
        });
      }
      return body.data;
    } catch (err) {
      if (err instanceof BridgeError) throw err;
      const aborted = err?.name === 'AbortError' || controller.signal.aborted;
      const detail = aborted ? `timeout after ${timeoutMs}ms` : String(err?.message ?? err);
      throw new BridgeError('ONEBOT_NOT_CONNECTED', `OneBot ${action} 连接失败：${detail}`, { action, timeout: aborted });
    } finally {
      if (timer) clearTimeout(timer);
      if (acquired) release();
    }
  }

  /** 调用一个动作：读类最多重试 1 次，发送类绝不重试。 */
  async function call(action, params) {
    const isRead = READ_ACTIONS.has(action);
    try {
      return await once(action, params);
    } catch (err) {
      // 重试语义由错误码表驱动（api-spec §9 的「是否重试」列）：发送类动作永不重试。
      const retryable = err instanceof BridgeError && isRetriableForRead(err.code);
      if (isRead && retryable) {
        log?.warn?.('onebot.api.retry', { action, code: err.code });
        return once(action, params);
      }
      throw err;
    }
  }

  /** 构造文本/图片/引用/@ 段（api-spec §3）。 */
  const segment = {
    text: (text) => ({ type: 'text', data: { text: String(text) } }),
    image: (file) => ({ type: 'image', data: { file: String(file) } }),
    reply: (id) => ({ type: 'reply', data: { id: String(id) } }),
    at: (qq) => ({ type: 'at', data: { qq: String(qq) } }),
  };

  return {
    call,
    segment,
    /** 在途请求数（健康检查/测试用）。 */
    inFlight: () => inFlight,
    getLoginInfo: () => call('get_login_info', {}),
    getStatus: () => call('get_status', {}),
    getGroupList: () => call('get_group_list', {}),
    getGroupMsgHistory: (groupId, messageSeq, count) => call('get_group_msg_history', {
      group_id: String(groupId),
      ...(messageSeq != null ? { message_seq: String(messageSeq) } : {}),
      ...(count != null ? { count: Number(count) } : {}),
    }),
    getGroupMemberInfo: (groupId, userId) => call('get_group_member_info', { group_id: String(groupId), user_id: String(userId), no_cache: false }),
    sendGroupMsg: (groupId, message) => call('send_group_msg', { group_id: String(groupId), message, auto_escape: false }),
    sendPrivateMsg: (userId, message) => call('send_private_msg', { user_id: String(userId), message, auto_escape: false }),
  };
}

export { READ_ACTIONS };
