// Trusted host-side request ownership. Tokens never persist; retired requests cannot authorize actions.
import { randomBytes, randomUUID } from 'node:crypto';
import { requestStopped } from './request-controls.js';
import { BridgeError } from '../errors.js';

const KEY = /^(group|private):(?:\d{5,12}|[0-9a-fA-F]{16,64})$/;
const fail = () => { throw new BridgeError('AGENT_TOKEN_INVALID', '请求上下文无效或已结束'); };

export function createRequestRegistry({ uuid = randomUUID, tokenFactory = () => randomBytes(32).toString('base64url') } = {}) {
  const active = new Map();
  const state = new WeakMap();
  let closed = false;
  let sequence = 0n;

  function begin({ key, message, signal, actionId } = {}) {
    if (signal?.aborted) throw requestStopped(signal.reason?.reason);
    if (closed || typeof key !== 'string' || !KEY.test(key) || active.has(key) ||
        !message || typeof message.userId !== 'string' || !message.userId.trim() || message.userId !== message.userId.trim()) fail();
    const peer = key.slice(key.indexOf(':') + 1);
    if ((key.startsWith('group:') && message.groupId !== peer) ||
        (key.startsWith('private:') && message.userId !== peer)) fail();
    const snapshot = { userId: message.userId };
    for (const field of ['text', 'messageId', 'groupId', 'nickname', 'mentioned', 'mentionedOthers', 'replyTo', 'stickerOnly']) {
      const value = message[field];
      if (value !== undefined && value !== null && !['string', 'boolean'].includes(typeof value)) fail();
      if (value !== undefined) snapshot[field] = value;
    }
    for (const field of ['images', 'atList']) {
      const values = message[field] ?? [];
      if (!Array.isArray(values) || values.some(value => typeof value !== 'string')) fail();
      snapshot[field] = Object.freeze([...values]);
    }
    // 平台取回的被引用消息摘要（只读数据，固定结构）。
    const q = message.quoted;
    if (q !== undefined && q !== null) {
      if (typeof q !== 'object' || Array.isArray(q)) fail();
      snapshot.quoted = Object.freeze({
        messageId: String(q.messageId ?? '').slice(0, 64),
        userId: typeof q.userId === 'string' && q.userId ? q.userId.slice(0, 64) : null,
        isBot: q.isBot === true,
        nickname: typeof q.nickname === 'string' ? q.nickname.slice(0, 64) : null,
        text: String(q.text ?? '').slice(0, 500),
        images: Number.isSafeInteger(q.images) && q.images > 0 ? Math.min(q.images, 4) : 0,
        forward: q.forward === true,
      });
    }
    const secret = tokenFactory();
    const id = uuid();
    if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{8,}$/.test(secret) || typeof id !== 'string' || !id) fail();
    // The monotonic prefix avoids reviving an old token even with deterministic injected factories.
    sequence += 1n;
    const request = Object.freeze({ id: `${id}:${sequence}`, key, token: `${sequence}.${secret}`, message: Object.freeze(snapshot) });
    const controller = new AbortController();
    const onAbort = () => cancel(request, signal.reason?.reason ?? 'cancelled');
    state.set(request, { active: true, delivered: 0, controller, signal, onAbort, reason:null, actionId:actionId ?? randomUUID() });
    active.set(key, request);
    signal?.addEventListener('abort', onAbort, {once:true});
    if (signal?.aborted) onAbort();
    return request;
  }
  function isActive(request) {
    return Boolean(!closed && request && state.get(request)?.active && active.get(request.key) === request);
  }
  function assertActive(request) { if (!isActive(request)) { const reason=state.get(request)?.reason;if(reason)throw requestStopped(reason);fail(); } }
  function end(request) {
    const record = request && state.get(request);
    if (!record?.active) return false;
    record.active = false;
    record.signal?.removeEventListener('abort', record.onAbort);
    record.controller.abort({reason:record.reason ?? 'finished'});
    if (active.get(request.key) === request) active.delete(request.key);
    return true;
  }
  function cancel(request, reason='cancelled') {
    const record=request&&state.get(request);if(!record?.active)return false;
    record.reason=reason;return end(request);
  }
  function markDelivered(request, count = 1) {
    const record = request && state.get(request);
    if (!record || !Number.isSafeInteger(count) || count <= 0 || !Number.isSafeInteger(record.delivered + count)) fail();
    // A real late acknowledgement is still attributed to the original request, never the current one.
    record.delivered += count;
  }
  function delivered(request) {
    const record = request && state.get(request);
    if (!record) fail();
    return record.delivered;
  }
  return {
    begin, assertActive, end, cancel, markDelivered, delivered,
    signal: request => state.get(request)?.controller.signal,
    actionId: request => state.get(request)?.actionId,
    cancelReason: request => state.get(request)?.reason,
    current: key => closed ? null : (active.get(key) ?? null),
    resolve(key, token) {
      const request = active.get(key);
      return typeof token === 'string' && isActive(request) && request.token === token ? request : null;
    },
    close() {
      for (const request of active.values()) end(request);
      closed = true;
    },
  };
}
