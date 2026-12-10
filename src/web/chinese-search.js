// 中文优先联网查梗引擎与收紧门控的查词改写器：
// 主备顺序：
//   1. 博查 AI Search API（BOCHA_API_KEY 热插拔槽位，填 Key 即自动升为主引擎）；
//   2. 本地 Docker SearXNG（默认 http://127.0.0.1:8888，仅启用 bing zh-CN / bilibili / moegirl）；
//   3. 已有 DeepSeek Search API（零配置稳定兜底）。
// 所有结果统一经过内容农场黑名单过滤、中文社区权重加权与相关性校验。
import { resolveEnvKey, callDeepSeekFast } from '../llm/deepseek-fast.js';
import { keepRelevant } from './deepseek-tools.js';
import { extractFirstJsonObject } from '../pipeline/structured-reply.js';

/** 低质内容农场/SEO 搬运站域名黑名单。 */
const CONTENT_FARM_HOST_RE = /(?:^|\.)(?:zhidao\.baidu\.com|jingyan\.baidu\.com|baijiahao\.baidu\.com|blog\.csdn\.net|jb51\.net|360doc\.com|docin\.com|doc88\.com|wenku\.baidu\.com|mbalib\.com)$/i;
const CONTENT_FARM_PATH_RE = /(?:163\.com\/dy\/|sohu\.com\/a\/)/i;

/** 高信噪比中文互联网社区域名加权表。 */
const COMMUNITY_BOOST = [
  { re: /(?:^|\.)moegirl\.org\.cn$/i, weight: 0.35, domain: 'game' },
  { re: /(?:^|\.)(?:wiki\.biligame\.com|bbs\.nga\.cn|ngabbs\.com)$/i, weight: 0.32, domain: 'game' },
  { re: /(?:^|\.)bilibili\.com$/i, weight: 0.25, domain: 'all' },
  { re: /(?:^|\.)zhihu\.com$/i, weight: 0.28, domain: 'meme' },
  { re: /(?:^|\.)tieba\.baidu\.com$/i, weight: 0.26, domain: 'meme' },
  { re: /(?:^|\.)(?:weibo\.com|weibo\.cn)$/i, weight: 0.24, domain: 'gossip' },
];

function hostnameOf(rawUrl) {
  try { return new URL(String(rawUrl)).hostname.toLowerCase(); } catch { return ''; }
}

export function filterAndRankChineseResults(query, results, { domain = 'general', limit = 6, applyRelevance = true } = {}) {
  const raw = Array.isArray(results) ? results : [];
  const clean = raw.filter((r) => {
    const url = String(r?.url ?? '');
    if (!url || !r?.title) return false;
    const host = hostnameOf(url);
    if (!host || CONTENT_FARM_HOST_RE.test(host) || CONTENT_FARM_PATH_RE.test(url)) return false;
    return true;
  });
  const relevant = applyRelevance ? keepRelevant(query, clean, 0.28) : clean;
  const pool = relevant.length ? relevant : clean.slice(0, 3);
  const scored = pool.map((r, idx) => {
    let score = 1 / (idx + 1);
    const host = hostnameOf(r.url);
    for (const rule of COMMUNITY_BOOST) {
      if (rule.re.test(host)) {
        score += (rule.domain === 'all' || rule.domain === domain) ? rule.weight : rule.weight * 0.5;
      }
    }
    return { ...r, _rank: score };
  });
  scored.sort((a, b) => b._rank - a._rank);
  return scored.slice(0, limit).map(({ _rank, ...rest }) => rest);
}

/** 社区路由修饰：按领域为短词补充轻量中文语境词（不滥用 site: 避免误杀）。 */
export function routeChineseQuery(query, domain = 'general', now = new Date()) {
  const q = String(query ?? '').trim();
  if (!q) return '';
  if (domain === 'meme' && !/什么梗|梗|啥意思|出处/.test(q)) return `${q} 是什么梗`;
  if (domain === 'gossip' && !/202\d/.test(q)) return `${q} ${now.getFullYear()}`;
  return q;
}

/**
 * 博查 AI Search API（热插拔主引擎，配置 BOCHA_API_KEY 后自动启用）。
 */
export async function searchBocha(query, {
  count = 6,
  freshness = 'oneYear',
  apiKey = null,
  endpoint = process.env.BOCHA_API_URL || 'https://api.bochaai.com/v1/web-search',
  signal = null,
  timeoutMs = 5500,
  fetchImpl = globalThis.fetch,
} = {}) {
  const key = apiKey || resolveEnvKey(['BOCHA_API_KEY']);
  if (!key) return null;
  const timer = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timer]) : timer;
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ query, count, summary: true, freshness }),
    signal: combined,
  });
  if (!res.ok) throw Object.assign(new Error(`Bocha HTTP ${res.status}`), { code: 'BOCHA_HTTP_ERROR' });
  const data = await res.json();
  const rows = data?.data?.webPages?.value ?? data?.webPages?.value ?? [];
  return rows.map((r) => ({
    title: String(r?.name ?? r?.title ?? '').slice(0, 200),
    url: String(r?.url ?? ''),
    snippet: String(r?.summary || r?.snippet || '').slice(0, 400),
    ...(r?.datePublished ? { date: String(r.datePublished).slice(0, 10) } : {}),
  })).filter((r) => r.title && r.url);
}

/**
 * 本地 Docker SearXNG JSON API（仅启用 bing zh-CN / bilibili / moegirl）。
 */
export async function searchSearXNG(query, {
  count = 6,
  baseUrl = process.env.SEARXNG_URL || 'http://127.0.0.1:8888',
  engines = 'bing,bilibili,moegirl',
  signal = null,
  timeoutMs = 5000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}/search?q=${encodeURIComponent(query)}&format=json&language=zh-CN&engines=${encodeURIComponent(engines)}`;
  const timer = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timer]) : timer;
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal: combined,
  });
  if (!res.ok) throw Object.assign(new Error(`SearXNG HTTP ${res.status}`), { code: 'SEARXNG_HTTP_ERROR' });
  const data = await res.json();
  const rows = Array.isArray(data?.results) ? data.results : [];
  return rows.slice(0, Math.max(count * 2, 10)).map((r) => ({
    title: String(r?.title ?? '').slice(0, 200),
    url: String(r?.url ?? ''),
    snippet: String(r?.content ?? r?.snippet ?? '').slice(0, 350),
    ...(r?.publishedDate ? { date: String(r.publishedDate).slice(0, 10) } : {}),
  })).filter((r) => r.title && r.url);
}

/**
 * 收紧后的查词改写门控（严格防止普通寒暄乱调改写器和乱搜）：
 * 仅在以下任一信号出现时才放行 DeepSeek 4.1 Flash 查词改写：
 *   ① 显式追问梗/人物/出处（什么梗/啥意思/谁啊/什么来头/怎么回事/什么情况）；
 *   ② 出现陌生中英混拼或 2~8 位非常用字母缩写；
 *   ③ 带引号/书名号的新专名，或提到新版本/联动/爆料/热搜/塌房/节奏/新角色。
 */
const EXPLICIT_MEME_ASK_RE = /(?:什么梗|啥梗|啥意思|什么意思|什么来头|是谁|谁啊|出处|怎么回事|咋回事|什么瓜|吃瓜|新梗|科普下|搜一下|查一下)/u;
const COMMON_LATIN_STOP = new Set(['ok', 'gg', 'xd', 'qaq', 'orz', 'lol', 'wtf', 'omg', 'nb', 'sb', 'wc', 'tql', 'yyds', 'emo', 'buff', 'debuff', 'dps', 'hp', 'mp', 'ai', 'qq', 'pc', 'ios', 'app', 'pdf', 'png', 'jpg', 'gif', 'url', 'http', 'https', 'api', 'cpu', 'gpu', 'ram', 'ssd', 'bug', 'fps', 'ping', 'vip', 'pvp', 'pve', 'bgm', 'cos', 'up', 'op', 'ed']);
const QUOTED_OR_HOT_RE = /(?:「[^」]{2,20}」|『[^』]{2,20}』|“[^”]{2,20}”|新版本|新角色|联动|热搜|塌房|节奏|大瓜|前瞻|卡池|官宣|发售|公测|停服|重制版)/u;

export function shouldTriggerSlangRewrite(text) {
  const s = String(text ?? '').trim();
  if (s.length < 3 || s.length > 260) return false;
  if (EXPLICIT_MEME_ASK_RE.test(s)) return true;
  if (QUOTED_OR_HOT_RE.test(s)) return true;
  const asciiTokens = s.match(/\b[a-zA-Z][a-zA-Z0-9_-]{1,10}\b/g) ?? [];
  if (asciiTokens.some((tok) => !COMMON_LATIN_STOP.has(tok.toLowerCase()))) return true;
  return false;
}

/**
 * 上下文查词与查梗改写（调用 DeepSeek 4.1 Flash，显式输出 needs_web_search）。
 */
export async function rewriteSlangQuery({ text, recentTurns = [], callLlm = callDeepSeekFast, signal = null, timeoutMs = 1500 } = {}) {
  if (!shouldTriggerSlangRewrite(text)) {
    return { triggered: false, needsWebSearch: false, domain: 'general', query: '', terms: [] };
  }
  const ctx = (Array.isArray(recentTurns) ? recentTurns : [])
    .slice(-4)
    .map((t) => `${t.isBot ? '我' : (t.nickname || '群友')}：${String(t.text ?? '').slice(0, 80)}`)
    .join('\n');
  const system = [
    '你是QQ群黑话与新梗查词改写器。结合近几条群聊，判断当前消息是否包含需要查术语库或联网查证的陌生新梗/新角色/热点事件/缩写暗梗。',
    '普通日常寒暄、情绪吐槽、私人生活聊天一律设 needs_web_search=false！',
    '严格输出 JSON：{"needs_web_search":true|false,"domain":"meme|game|gossip|general","query":"精简中文检索词(<=28字)","terms":["核心黑话或专名"]}',
  ].join('\n');
  const prompt = `【近几条群聊】\n${ctx || '（无）'}\n【当前消息】\n${String(text).slice(0, 240)}`;
  try {
    const raw = await callLlm({ system, prompt, jsonMode: true, temperature: 0.1, maxTokens: 160, timeoutMs, signal });
    const jsonStr = extractFirstJsonObject(raw) || raw;
    const obj = JSON.parse(jsonStr);
    const domain = ['meme', 'game', 'gossip', 'general'].includes(obj?.domain) ? obj.domain : 'general';
    const query = String(obj?.query ?? '').trim().slice(0, 48);
    const terms = Array.isArray(obj?.terms) ? obj.terms.map((x) => String(x ?? '').trim()).filter((x) => x.length >= 2 && x.length <= 24).slice(0, 3) : [];
    return {
      triggered: true,
      needsWebSearch: obj?.needs_web_search === true && Boolean(query),
      domain,
      query,
      terms,
    };
  } catch {
    return { triggered: true, needsWebSearch: false, domain: 'general', query: '', terms: [] };
  }
}

/**
 * 统一中文优先搜索入口：Bocha(主,热插拔) → SearXNG(备) → DeepSeek Search(兜底)。
 */
export async function searchChineseWeb({
  query,
  count = 6,
  domain = 'general',
  question = '',
  deepseek = null,
  signal = null,
  fetchImpl = globalThis.fetch,
  log = () => {},
} = {}) {
  const routedQuery = routeChineseQuery(query, domain);
  if (!routedQuery) return { provider: null, results: [] };

  // 1. 博查 AI Search（配了 BOCHA_API_KEY 自动升为主引擎）
  try {
    const bochaHits = await searchBocha(routedQuery, { count, signal, fetchImpl });
    if (Array.isArray(bochaHits) && bochaHits.length > 0) {
      const ranked = filterAndRankChineseResults(query, bochaHits, { domain, limit: count });
      if (ranked.length > 0) {
        log('web_search', { provider: 'bocha', q: routedQuery, hits: ranked.length });
        return { provider: 'bocha', results: ranked };
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    log('web_search_failed', { provider: 'bocha', code: err?.code ?? '', message: String(err?.message ?? err).slice(0, 140) });
  }

  // 2. 本地 Docker SearXNG（bing zh-CN / bilibili / moegirl）
  try {
    const sxHits = await searchSearXNG(routedQuery, { count, signal, fetchImpl });
    if (Array.isArray(sxHits) && sxHits.length > 0) {
      const ranked = filterAndRankChineseResults(query, sxHits, { domain, limit: count });
      if (ranked.length > 0) {
        log('web_search', { provider: 'searxng', q: routedQuery, hits: ranked.length });
        return { provider: 'searxng', results: ranked };
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    log('web_search_failed', { provider: 'searxng', code: err?.code ?? '', message: String(err?.message ?? err).slice(0, 140) });
  }

  // 3. 已有 DeepSeek Search API（零配置兜底）
  if (deepseek?.available?.()) {
    try {
      const dsHits = await deepseek.search({ query: routedQuery, count, question, signal });
      if (Array.isArray(dsHits) && dsHits.length > 0) {
        const ranked = filterAndRankChineseResults(query, dsHits, { domain, limit: count });
        if (ranked.length > 0) {
          log('web_search', { provider: 'deepseek', q: routedQuery, hits: ranked.length });
          return { provider: 'deepseek', results: ranked };
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      log('web_search_failed', { provider: 'deepseek', code: err?.code ?? '', message: String(err?.message ?? err).slice(0, 140) });
    }
  }

  return { provider: null, results: [] };
}
