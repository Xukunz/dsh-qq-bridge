// DeepSeek Search / Fetch API（https://api.deepseek.com/v1/tools/{search,fetch}）。
//
// 为什么需要它：本机直接抓搜索引擎网页已不可靠——DuckDuckGo 返回 202 验证页，Bing 对无 Cookie
// 请求返回与查询无关的热门结果（实测「鸣潮 达妮娅」→ 美元汇率），搜狗第二次请求即跳验证码。
// DeepSeek 官方检索 API 一次请求约 0.6s，返回标题/URL/摘要/发布日期，中文新内容覆盖好。
//
// 凭据：复用本机 DSH 实例已保存的 DEEPSEEK_API_KEY（不写进仓库、配置或日志）。查找顺序：
//   1. 环境变量 DEEPSEEK_API_KEY
//   2. 环境变量 QQ_BRIDGE_DEEPSEEK_CREDENTIALS 指向的 DSH 凭据文件
//   3. $DSH_HOME/.credentials.yaml
//   4. 发布目录约定位置 .runtime/dsh-home/.credentials.yaml
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const DEEPSEEK_TOOLS_BASE = 'https://api.deepseek.com/v1/tools';
const KEY_LINE = /^\s*DEEPSEEK_API_KEY:\s*['"]?([A-Za-z0-9_\-]{16,200})['"]?\s*$/m;

export function deepseekKeyCandidates({env = process.env, moduleUrl = import.meta.url} = {}) {
  const here = path.dirname(fileURLToPath(moduleUrl));
  return [
    env.QQ_BRIDGE_DEEPSEEK_CREDENTIALS,
    env.DSH_HOME && path.join(env.DSH_HOME, '.credentials.yaml'),
    // release/src/web → .runtime/<release>/release → .runtime/dsh-home
    path.resolve(here, '../../../../dsh-home/.credentials.yaml'),
  ].filter(Boolean);
}

export function resolveDeepSeekKey({env = process.env, fsImpl = fs, candidates = deepseekKeyCandidates({env})} = {}) {
  const direct = String(env.DEEPSEEK_API_KEY ?? '').trim();
  if (direct) return direct;
  for (const file of candidates) {
    try {
      const match = KEY_LINE.exec(fsImpl.readFileSync(file, 'utf8'));
      if (match) return match[1];
    } catch { /* 下一个候选 */ }
  }
  return '';
}

const clip = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * @param {{apiKey?:()=>string, baseURL?:string, fetchImpl?:Function, searchTimeoutMs?:number, fetchTimeoutMs?:number}} deps
 */
export function createDeepSeekWeb({apiKey, baseURL = DEEPSEEK_TOOLS_BASE, fetchImpl = fetch, searchTimeoutMs = 8000, fetchTimeoutMs = 15000} = {}) {
  let cached = null;
  const key = () => {
    if (apiKey) return String(apiKey() ?? '');
    // 凭据文件可能被 DSH 轮换：缓存 5 分钟后重读。
    if (!cached || Date.now() - cached.at > 300000) cached = {at: Date.now(), value: resolveDeepSeekKey()};
    return cached.value;
  };
  async function post(op, body, {signal, timeoutMs}) {
    const token = key();
    if (!token) throw Object.assign(new Error('未找到 DeepSeek API 凭据'), {code: 'WEB_PROVIDER_CREDENTIAL_MISSING'});
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res;
    try {
      res = await fetchImpl(`${baseURL.replace(/\/+$/, '')}/${op}`, {
        method: 'POST', redirect: 'error', signal: combined,
        headers: {'content-type': 'application/json', authorization: `Bearer ${token}`},
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw Object.assign(new Error(combined.aborted ? '请求超时或已取消' : String(err?.message ?? err).slice(0, 160)), {code: combined.aborted ? 'WEB_ABORTED' : 'WEB_PROVIDER_ERROR'});
    }
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), {code: 'WEB_PROVIDER_ERROR', status: res.status});
    try { return JSON.parse(text); }
    catch { throw Object.assign(new Error('响应不是 JSON'), {code: 'WEB_PROVIDER_ERROR'}); }
  }
  return {
    available: () => Boolean(key()),
    async search({query, count = 6, question, signal} = {}) {
      const q = clip(query, 200);
      if (!q) return [];
      const body = {query: q, count: Math.min(Math.max(Number(count) || 6, 1), 10), need_content: false};
      const ori = clip(question, 128);
      if (ori) body.ori_question = ori;
      const data = await post('search', body, {signal, timeoutMs: searchTimeoutMs});
      if (!Array.isArray(data?.results)) throw Object.assign(new Error('响应缺少 results'), {code: 'WEB_PROVIDER_ERROR'});
      return data.results.map(r => ({
        title: clip(r?.title, 200),
        url: String(r?.url ?? '').trim(),
        snippet: clip(r?.snippet, 400),
        ...(r?.date ? {date: String(r.date).slice(0, 10)} : {}),
      })).filter(r => r.title && /^https?:\/\//i.test(r.url));
    },
    async fetchPage({url, signal, maxChars = 4000} = {}) {
      const data = await post('fetch', {url: String(url)}, {signal, timeoutMs: fetchTimeoutMs});
      const content = typeof data?.content === 'string' ? data.content : '';
      if (!content.trim()) throw Object.assign(new Error('没有可读正文'), {code: 'WEB_PROVIDER_ERROR'});
      const limit = Math.max(200, Math.min(Number(maxChars) || 4000, 8000));
      return {requestedUrl: String(url), url: String(url), title: clip(data?.title, 200), text: content.slice(0, limit),
        status: content.length > limit ? 'partial' : 'readable', source: 'deepseek-fetch', truncated: content.length > limit};
    },
  };
}

// ── 相关性过滤：兜底的网页搜索引擎可能返回与查询无关的热门结果，必须丢弃 ──
function terms(text) {
  const s = String(text ?? '').toLowerCase();
  const out = new Set();
  for (const w of s.match(/[a-z0-9][a-z0-9.+_-]{1,}/g) ?? []) out.add(w);
  for (const seg of s.replace(/[^㐀-鿿]+/g, ' ').split(' ')) {
    if (seg.length === 1) out.add(seg);
    for (let i = 0; i + 1 < seg.length; i += 1) out.add(seg.slice(i, i + 2));
  }
  return out;
}

const STOP = new Set(['什么', '怎么', '是谁', '哪个', '一下', '这个', '那个', '可以', '是不', '不是', '有没', '没有', '吗', '呢', '的', '了', '是', '谁', '吧', '啊']);

export function relevanceScore(query, result) {
  const wanted = [...terms(query)].filter(t => !STOP.has(t));
  if (!wanted.length) return 1;
  const hay = `${result?.title ?? ''} ${result?.snippet ?? ''} ${decodeURIComponentSafe(result?.url ?? '')}`.toLowerCase();
  return wanted.filter(t => hay.includes(t)).length / wanted.length;
}

function decodeURIComponentSafe(value) {
  try { return decodeURIComponent(String(value)); } catch { return String(value); }
}

export function keepRelevant(query, results, min = 0.34) {
  return results.filter(r => relevanceScore(query, r) >= min);
}
