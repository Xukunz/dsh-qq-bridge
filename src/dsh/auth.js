// DSH 鉴权（api-spec §4.1）：默认**离线铸造**浏览器会话 Cookie；回退到 launch token 交换。
//
// 铸造规则（与 DSH 服务端 `@deepseek-ai/dsh-client-connection` 对齐）：
//   authority  = new URL(baseUrl).host
//   cookieName = "dsh-auth-" + base64url(sha256(authority))
//   payload    = base64url(JSON.stringify({version:1, authority, issuedAt, expiresAt}))
//   signature  = base64url(HMAC-SHA256(secret, payload))
//   cookie     = "<name>=v1.<payload>.<signature>"
// 密钥来自 `$DSH_HOME/.credentials.yaml` 的 `client-connection/browser-session`（32 字节）。
//
// 安全约束：launch token 是进程启动凭据，**只允许发给回环地址**；密钥与 Cookie 不落盘、不入日志。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { BridgeError } from '../errors.js';

export const BROWSER_SESSION_KEY = 'client-connection/browser-session';
export const COOKIE_PREFIX = 'dsh-auth-';
export const SECRET_BYTES = 32;
export const DEFAULT_COOKIE_LIFETIME_MS = 60 * 60 * 1000;
export const COOKIE_REFRESH_MARGIN_MS = 5 * 60 * 1000;

export function resolveDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

const B64URL_RE = /^[A-Za-z0-9_-]+$/;

export function base64url(buffer) {
  return Buffer.from(buffer).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function isLoopbackBase(baseUrl) {
  try {
    // Node 的 URL.hostname 对 IPv6 会带方括号（`[::1]`），两种形态都要认。
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '');
    return host === '127.0.0.1' || host === '::1' || host === 'localhost';
  } catch {
    return false;
  }
}

/**
 * 极简 YAML 子集解析（仅用于 DSH 的 .credentials.yaml）。
 * 支持：嵌套 map（缩进）、`key: value` 标量、注释、单双引号。
 * 不支持：列表、多行块、锚点——遇到不认识的形态返回 null，由调用方回退（绝不猜）。
 */
export function parseSimpleYaml(text) {
  const root = {};
  const stack = [{ indent: -1, node: root }];
  for (const rawLine of String(text).split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    const sep = trimmed.indexOf(':');
    if (sep <= 0) return null;
    const key = trimmed.slice(0, sep).trim();
    let value = trimmed.slice(sep + 1).trim();
    if (value === '') {
      while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
      const node = {};
      stack[stack.length - 1].node[key] = node;
      stack.push({ indent, node });
      continue;
    }
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    stack[stack.length - 1].node[key] = value;
  }
  return root;
}

/** 读取持久化的浏览器会话签名密钥；不可用返回 null（调用方回退）。 */
export function readBrowserSessionSecret(dshHome = resolveDshHome()) {
  const file = path.join(dshHome, '.credentials.yaml');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const doc = parseSimpleYaml(text);
  const secret = doc?.records?.[BROWSER_SESSION_KEY]?.payload?.secret;
  if (typeof secret !== 'string' || !B64URL_RE.test(secret)) return null;
  const decoded = Buffer.from(secret.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
  return decoded.byteLength === SECRET_BYTES ? decoded : null;
}

/** 用签名密钥为指定 DSH 地址铸造会话 Cookie。 */
export function mintBrowserSessionCookie(baseUrl, secret, opts = {}) {
  const lifetimeMs = opts.lifetimeMs ?? DEFAULT_COOKIE_LIFETIME_MS;
  const now = opts.now ?? Date.now();
  const authority = new URL(String(baseUrl)).host;
  if (!authority) throw new BridgeError('CONFIG_INVALID', 'DSH baseUrl 没有 authority');
  if (!Buffer.isBuffer(secret) || secret.byteLength !== SECRET_BYTES) {
    throw new BridgeError('CONFIG_INVALID', `DSH 签名密钥长度必须是 ${SECRET_BYTES} 字节`);
  }
  const issuedAt = now;
  const expiresAt = now + lifetimeMs;
  const body = base64url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt, expiresAt }), 'utf8'));
  const signature = base64url(createHmac('sha256', secret).update(body).digest());
  const name = COOKIE_PREFIX + base64url(createHash('sha256').update(authority).digest());
  return { cookie: `${name}=v1.${body}.${signature}`, name, expiresAt, authority };
}

/**
 * 鉴权门面：铸造优先 → 401 时切换 token 交换 → token 401 再切回铸造。
 * @param {{baseUrl:string, authToken?:string, dshHome?:string, log?:object, timeoutMs?:number,
 *          fetchImpl?:Function, now?:()=>number, lifetimeMs?:number}} opts
 */
export function createDshAuth(opts) {
  const {
    baseUrl,
    authToken = '',
    dshHome = resolveDshHome(),
    log,
    timeoutMs = 10000,
    fetchImpl = fetch,
    now = () => Date.now(),
    lifetimeMs = DEFAULT_COOKIE_LIFETIME_MS,
  } = opts;

  let cookie = null;
  let mintedExpiresAt = 0;
  let strategy = 'none'; // 'minted' | 'token'
  let preferToken = Boolean(authToken);
  let epoch = 0;

  const canMint = () => isLoopbackBase(baseUrl) && readBrowserSessionSecret(dshHome) !== null;

  function ensureCookie() {
    if (cookie && strategy === 'token') return cookie;
    if (cookie && strategy === 'minted' && now() < mintedExpiresAt - COOKIE_REFRESH_MARGIN_MS) return cookie;

    const secret = readBrowserSessionSecret(dshHome);
    if (canMint() && !preferToken) {
      const minted = mintBrowserSessionCookie(baseUrl, secret, { lifetimeMs, now: now() });
      cookie = minted.cookie;
      mintedExpiresAt = minted.expiresAt;
      strategy = 'minted';
      return cookie;
    }
    if (!authToken) {
      if (canMint()) {
        const minted = mintBrowserSessionCookie(baseUrl, secret, { lifetimeMs, now: now() });
        cookie = minted.cookie;
        mintedExpiresAt = minted.expiresAt;
        strategy = 'minted';
        return cookie;
      }
      throw new BridgeError('CONFIG_INVALID', 'DSH 鉴权不可用：读不到 .credentials.yaml 的签名密钥，也没有 dsh.authToken', {
        dshHome,
        hint: '确认 DSH_HOME 指向真正的 .dsh 目录，或在 config.json 里显式设置 dsh.authToken',
      });
    }
    return null; // 需要异步 token 交换
  }

  async function exchangeLaunchToken() {
    if (!isLoopbackBase(baseUrl)) {
      throw new BridgeError('CONFIG_INVALID', `拒绝把 DSH launch token 发往非本机地址（${baseUrl}）`, { baseUrl });
    }
    const url = new URL(baseUrl);
    url.pathname = '/';
    url.search = '';
    url.hash = '';
    url.searchParams.set('token', authToken);
    let res;
    try {
      res = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      throw new BridgeError('DSH_UNREACHABLE', `DSH token 交换连接失败：${err?.message ?? err}`, { baseUrl });
    }
    const setCookie = res.headers.get('set-cookie');
    await res.body?.cancel?.();
    if (!setCookie) {
      throw new BridgeError('DSH_PROTOCOL_MISMATCH', `DSH token 交换失败：HTTP ${res.status} 未返回 Set-Cookie`, { status: res.status });
    }
    cookie = setCookie.split(';')[0];
    strategy = 'token';
    mintedExpiresAt = 0;
    return cookie;
  }

  return {
    /** 取当前可用 Cookie（必要时异步交换）。 */
    async authenticate() {
      const sync = ensureCookie();
      if (sync) return sync;
      return exchangeLaunchToken();
    },
    /** 收到 401 时切换策略（api-spec §4.1）。返回新的策略名。 */
    onUnauthorized() {
      epoch += 1;
      cookie = null;
      mintedExpiresAt = 0;
      if (strategy === 'minted' && authToken) {
        preferToken = true;
        strategy = 'none';
        log?.warn?.('dsh.auth.switch', { to: 'token', reason: 'minted-cookie-rejected' });
        return 'token';
      }
      if (strategy === 'token') {
        preferToken = false;
        strategy = 'none';
        log?.warn?.('dsh.auth.switch', { to: 'minted', reason: 'launch-token-rejected' });
        return 'minted';
      }
      strategy = 'none';
      return 'none';
    },
    invalidate() {
      epoch += 1;
      cookie = null;
      mintedExpiresAt = 0;
    },
    get strategy() {
      return strategy;
    },
    get epoch() {
      return epoch;
    },
    canMint,
    cookieName: COOKIE_PREFIX + base64url(createHash('sha256').update(new URL(baseUrl).host).digest()),
  };
}
