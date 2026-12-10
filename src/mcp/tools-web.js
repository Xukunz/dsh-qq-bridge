// web-safe MCP 工具集：只读联网搜索/抓页（给模型"遇到不懂的词自己查"用）。
//
// 安全边界（与 qq-safe 同级）：
//   · 只允许 http/https；拒绝 localhost/内网/链路本地地址（SSRF）——DNS 解析后再校验 IP；
//   · 抓页有大小/超时/内容类型限制；只回纯文本摘要，不回二进制；
//   · 不带任何本站凭据，绝不访问桥接/DSH 本地面。
import dns from 'node:dns/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import {createPublicReader} from '../web/public-reader.js';
import {createPublicTransport} from '../web/transport.js';
import {decodeEntities,stripTags} from '../web/extract.js';
import {createDeepSeekWeb,keepRelevant} from '../web/deepseek-tools.js';
import {searchChineseWeb} from '../web/chinese-search.js';
export {assertSafeUrl,isPrivateIp} from '../web/transport.js';

/** 从 DuckDuckGo HTML 结果页解析 [{title,url,snippet}]。 */
export function parseDuckDuckGo(html) {
  const out = [];
  const re = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snips = [...String(html).matchAll(/<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)].map((m) => stripTags(m[1]));
  let m;
  let i = 0;
  while ((m = re.exec(String(html))) !== null) {
    let url = decodeEntities(m[1]);
    const ddg = /uddg=([^&]+)/.exec(url);
    if (ddg) {
      try { url = decodeURIComponent(ddg[1]); } catch { /* 保留原样 */ }
    }
    out.push({ title: stripTags(m[2]).slice(0, 200), url, snippet: (snips[i] ?? '').slice(0, 300) });
    i += 1;
  }
  return out;
}

/** 从 Bing 结果页解析 [{title,url,snippet}]（DDG 不可用时的兜底）。 */
export function parseBing(html) {
  const out = [];
  for (const chunk of String(html).split(/<li class="b_algo"/i).slice(1)) {
    const link = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(chunk);
    if (!link) continue;
    const p = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(chunk);
    out.push({
      title: stripTags(link[2]).slice(0, 200),
      url: decodeEntities(link[1]),
      snippet: stripTags(p?.[1] ?? '').slice(0, 300),
    });
  }
  return out;
}

/**
 * @param {{fetchImpl?:Function, lookup?:Function, log?:Function}} deps
 */
export function createWebTools({ fetchImpl, lookup = dns.lookup, readPage, log = () => {}, deepseek = fetchImpl ? null : createDeepSeekWeb() } = {}) {
  const transport=createPublicTransport({fetchImpl,lookup});
  const read=readPage??createPublicReader({fetchImpl,lookup});
  async function fetchPage(url,parentSignal){
    const timeout=AbortSignal.timeout(10000);
    const signal=parentSignal ? AbortSignal.any([parentSignal,timeout]) : timeout;
    const seen=new Set();
    for(let hop=0;hop<=3;hop++){
      if(seen.has(url))throw Object.assign(new Error('搜索页重定向循环'),{code:'WEB_REDIRECT_LIMIT'});seen.add(url);
      const page=await transport(url,{signal});
      if([301,302,303,307,308].includes(page.status)){const target=page.headers.get('location');if(!target)throw new Error('重定向没有目标');url=new URL(target,url).href;continue;}
      if(page.status<200||page.status>=300)throw Object.assign(new Error(`HTTP ${page.status}`),{code:'WEB_HTTP_ERROR'});
      return page;
    }
    throw Object.assign(new Error('搜索页跳转次数过多'),{code:'WEB_REDIRECT_LIMIT'});
  }

  return [
    {
      name: 'web_search',
      description: '联网搜索（只读，结果带发布日期）。你的训练资料截止较早：遇到不认识的人名/角色/游戏版本/新闻/新产品，或问题涉及近一两年的新东西，先搜再答，不要直接说不认识或猜对方打错字。群黑话先 kb_search。query 用简短关键词（如「鸣潮 达妮娅」），别频繁查同一件事。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 200 },
          count: { type: 'number', minimum: 1, maximum: 8 },
        },
        required: ['query'],
        additionalProperties: false,
      },
      handler: async ({ query, count = 5, signal, question, domain = 'general' }) => {
        const q = String(query ?? '').trim();
        if (!q) return { text: '空查询。' };
        const limit = Math.min(Math.max(Number(count) || 5, 1), 8);
        // 中文优先搜索主备链（Bocha 热插拔主引擎 → 本地 Docker SearXNG → DeepSeek Search 兜底；离线单测传 fetchImpl 时跳过外网链）
        if (!fetchImpl) {
          try {
            const cn = await searchChineseWeb({ query: q, count: limit, domain, question, deepseek, signal, log });
            if (cn.results.length > 0) {
              return { text: JSON.stringify({ provider: cn.provider, results: cn.results }) };
            }
          } catch (err) {
            if (signal?.aborted) throw err;
            log('web_search_failed', { provider: 'chinese-chain', code: err?.code ?? '', message: String(err?.message ?? err).slice(0, 160) });
          }
        } else if (deepseek?.available?.()) {
          try {
            const results = (await deepseek.search({ query: q, count: limit, question, signal })).slice(0, limit);
            if (results.length > 0) {
              log('web_search', { provider: 'deepseek', q, hits: results.length });
              return { text: JSON.stringify({ provider: 'deepseek', results }) };
            }
          } catch (err) {
            if (signal?.aborted) throw err;
            log('web_search_failed', { provider: 'deepseek', code: err?.code ?? '', message: String(err?.message ?? err).slice(0, 160) });
          }
        }
        // 兜底：直接抓搜索页。无 Cookie 请求常拿到与查询无关的热门结果，必须做相关性过滤。
        const attempts = [
          { name: 'duckduckgo', url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, parse: parseDuckDuckGo },
          { name: 'bing', url: `https://www.bing.com/search?q=${encodeURIComponent(q)}`, parse: parseBing },
        ];
        for (const attempt of attempts) {
          try {
            signal?.throwIfAborted();
            const { html } = await fetchPage(attempt.url,signal);
            const parsed = attempt.parse(html).filter((r) => r.title && r.url);
            const results = keepRelevant(q, parsed).slice(0, limit);
            if (results.length > 0) {
              log('web_search', { provider: attempt.name, q, hits: results.length, dropped: parsed.length - results.length });
              return { text: JSON.stringify({ provider: attempt.name, results }) };
            }
            if (parsed.length) log('web_search_irrelevant', { provider: attempt.name, q, dropped: parsed.length });
          } catch (err) {
            log('web_search_failed', { provider: attempt.name, code: err?.code ?? '', message: String(err?.message ?? err).slice(0, 160) });
          }
        }
        return { text: '这次没搜到相关结果（搜索服务可能暂时不可用）。不要据此断言对方说的东西不存在或打错了，可以换个关键词再搜一次，或如实说没查到。' };
      },
    },
    {
      name: 'web_fetch',
      description: '抓取一个公开网页并返回纯文本（只读、单响应 1MB、总 12 秒；拒绝内网地址；动态页面可能仅有摘要或无法读取）。用来核对搜索摘要里的细节。',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', minLength: 8, maxLength: 500 },
          maxChars: { type: 'number', minimum: 200, maximum: 8000 },
        },
        required: ['url'],
        additionalProperties: false,
      },
      handler: async ({ url, maxChars = 4000, signal }) => {
        const limit=Math.min(Math.max(Number(maxChars)||4000,200),8000);
        let result=null;
        try {
          result=await read(String(url),{maxChars:limit,signal});
        } catch (err) {
          result={status:'unavailable',reason:`${err?.code ?? 'WEB_ERROR'} ${String(err?.message ?? err).slice(0, 160)}`};
        }
        // 本地读取被反爬/动态页面挡住时，用 DeepSeek Fetch 再读一次（不经本机网络栈，内网地址此前已被拒绝）。
        const blockedLocally=/WEB_SSRF_BLOCKED|WEB_BAD_URL|WEB_UNSAFE_TRANSPORT|WEB_DNS_FAILED|WEB_BAD_METHOD/.test(String(result?.reason ?? '')) || !/^https?:\/\/[^/]+\.[^/]+/i.test(String(url));
        if(!['readable','partial'].includes(result?.status) && !blockedLocally && deepseek?.available?.()) {
          try {
            const remote=await deepseek.fetchPage({url:String(url),maxChars:limit,signal});
            log('web_fetch',{status:remote.status,chars:remote.text.length,provider:'deepseek'});
            return {text:JSON.stringify(remote)};
          } catch (err) {
            log('web_fetch_failed',{provider:'deepseek',code:err?.code??'',message:String(err?.message??err).slice(0,160)});
          }
        }
        if(result?.text!==undefined)log('web_fetch',{status:result.status,chars:result.text.length});
        return result?.text!==undefined ? {text:JSON.stringify(result)} : { text: `抓取失败：${result?.reason ?? 'WEB_ERROR'}` };
      },
    },
  ];
}

// ── 作为可执行 MCP server 运行 ─────────────────────────────────────────────
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { createMcpServer } = await import('./server.js');
  const server = createMcpServer({
    name: 'web-safe',
    version: '0.1.0',
    tools: createWebTools({ log: (evt, fields) => process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), evt, ...fields })}\n`) }),
    log: (level, msg, fields) => process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level, msg, ...(fields ?? {}) })}\n`),
  });
  server.serve();
}
