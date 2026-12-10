// src/onebot/capabilities.js — explicit, fail-closed platform capability resolver.
//
// ONE authority: `onebot.platform` enum + (for the ordinary account) a numeric selfId configured
// locally. Capabilities are derived here only; caller/宿主 booleans (e.g. a host that passes
// `platformSupportsProactive: true`) can NEVER grant platform privileges — that is the whole point
// of this resolver. `qq-official` is the default and keeps the historical capability strings
// byte-for-byte; `qq-account` is opt-in and requires an explicit numeric QQ selfId.
//
// The ordinary-account capability DOES NOT grant arbitrary cold push: only sourced, stored due
// followups can leave through the bounded dispatcher (real source + reservation/ACK lifecycle).
import { BridgeError } from '../errors.js';

export const ONEBOT_PLATFORMS = Object.freeze(['qq-official', 'qq-account']);
export const DEFAULT_ONEBOT_PLATFORM = 'qq-official';
/** Numeric QQ uin range used by the bridge (same bound as the existing selfId check). */
export const NUMERIC_SELF_ID_RE = /^\d{5,12}$/;

export function isNumericSelfId(selfId) {
  return NUMERIC_SELF_ID_RE.test(String(selfId ?? '').trim());
}

/**
 * Pure capability resolution. Throws CONFIG_INVALID on unknown platform / missing ordinary
 * selfId (fail closed, never silently fall back to a weaker or stronger mode).
 *
 * @param {{config?: object}} opts
 * @returns {Readonly<object>}
 */
export function resolvePlatformCapabilities({ config = {} } = {}) {
  const onebot = config?.onebot ?? {};
  const declared = onebot.platform === undefined ? DEFAULT_ONEBOT_PLATFORM : onebot.platform;
  const platform = typeof declared === 'string' ? declared.trim() : declared;
  if (!ONEBOT_PLATFORMS.includes(platform)) {
    throw new BridgeError('CONFIG_INVALID', `onebot.platform 只能是 qq-official 或 qq-account（实际 ${JSON.stringify(declared)}）`, { key: 'onebot.platform' });
  }
  const selfId = String(onebot.selfId ?? '').trim();
  const numericSelfId = NUMERIC_SELF_ID_RE.test(selfId);
  if (platform === 'qq-account' && !numericSelfId) {
    throw new BridgeError('CONFIG_INVALID', 'onebot.platform=qq-account 时必须显式配置数字 QQ 号 selfId（5-12 位数字，不从调用方推断）', { key: 'onebot.selfId' });
  }
  const official = platform === 'qq-official';
  return Object.freeze({
    platform,
    selfId: selfId.length > 0 ? selfId : null,
    numericSelfId,
    // Historical official strings are contract (existing tests/console); ordinary account declares
    // its own truthful values, never the official ones.
    proactivePush: official ? 'unsupported-qq-official' : 'supported-qq-account',
    arbitraryColdPush: false, // no source-arbitrary cold push on either platform
    passiveWindowFollowup: official ? 'supported-inside-eligible-new-message' : 'supported-sourced-due-followup',
    // Ordinary account only: an explicit bounded dispatcher path for genuine stored sources.
    sourcedProactive: !official,
    requiresInboundWindow: official,
    outboundOutsideInboundWindow: !official,
    dispatcher: !official,
    maxDuePerTick: official ? 0 : 1,
    sendContentMode: official ? 'none' : 'text-only-stored-proposal-content',
    sourcePolicy: 'real-source-only',
    note: official
      ? '官方通道仅在真实入站窗口内做来源回访；不做窗口外主动发送'
      : '普通账号仅在启动的有界调度器内发送真实来源的到期回访；无来源冷启动仍不支持',
  });
}

export default resolvePlatformCapabilities;
