// P6-WEBTOOLS-01：web-safe MCP——SSRF 防护、搜索解析、抓页纯文本、失败降级。
import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import { createWebTools, assertSafeUrl, isPrivateIp, parseDuckDuckGo, parseBing } from '../../src/mcp/tools-web.js';

const log = () => {};
const lookupPublic = async () => [{ address: '93.184.216.34', family: 4 }];

test('WEB-01 SSRF：内网/本机/非 http(s) 一律拒绝', async () => {
  for (const url of ['http://localhost:8080/x', 'http://127.0.0.1/', 'http://192.168.1.2/', 'file:///etc/passwd', 'ftp://x/y']) {
    let err = null;
    try { await assertSafeUrl(url, { lookup: lookupPublic }); } catch (e) { err = e; }
    ok(err && /WEB_SSRF_BLOCKED|WEB_BAD_URL/.test(err.code), url);
  }
  // 域名解析到内网 IP 也要拒
  let err = null;
  try { await assertSafeUrl('https://evil.example/', { lookup: async () => [{ address: '10.0.0.5', family: 4 }] }); } catch (e) { err = e; }
  eq(err?.code, 'WEB_SSRF_BLOCKED');
  eq(isPrivateIp('169.254.1.1'), true);
  eq(isPrivateIp('93.184.216.34'), false);
});

test('WEB-02 搜索结果解析：DuckDuckGo / Bing 都能提取 title/url/snippet', () => {
  const ddg = `<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fwws">窝窝屎是什么</a><a class="result__snippet">战舰世界玩家俗称</a>`;
  const r1 = parseDuckDuckGo(ddg);
  eq(r1.length, 1);
  eq(r1[0].title, '窝窝屎是什么');
  eq(r1[0].url, 'https://example.com/wws');
  ok(r1[0].snippet.includes('战舰世界'));
  const bing = `<li class="b_algo"><h2><a href="https://example.org/a">爱弥斯</a></h2><p>鸣潮角色，热熔主C</p></li>`;
  const r2 = parseBing(bing);
  eq(r2[0].title, '爱弥斯');
  eq(r2[0].snippet, '鸣潮角色，热熔主C');
});

test('WEB-03 web_search：DDG 可用时返回结果；DDG 失败时降级 Bing', async () => {
  const tools = createWebTools({
    lookup: lookupPublic,
    fetchImpl: async (url) => {
      if (String(url).includes('duckduckgo')) throw new Error('ddg down');
      return {
        ok: true, status: 200, url: String(url),
        headers: { get: () => 'text/html; charset=utf-8' },
        arrayBuffer: async () => Buffer.from('<li class="b_algo"><h2><a href="https://example.org/a">窝窝屎</a></h2><p>战舰世界俗称</p></li>'),
      };
    },
    log,
  });
  const search = tools.find((t) => t.name === 'web_search');
  const out = JSON.parse((await search.handler({ query: '窝窝屎' })).text);
  eq(out.provider, 'bing');
  eq(out.results[0].title, '窝窝屎');
});

test('WEB-04 web_fetch：只回纯文本（去脚本/标签），并拒绝内网 URL', async () => {
  const tools = createWebTools({
    lookup: lookupPublic,
    fetchImpl: async () => ({
      ok: true, status: 200, url: 'https://example.com/a',
      headers: { get: () => 'text/html' },
      arrayBuffer: async () => Buffer.from('<html><head><title>测试页</title></head><body><script>alert(1)</script><h1>标题</h1><p>正文内容</p></body></html>'),
    }),
    log,
  });
  const fetchTool = tools.find((t) => t.name === 'web_fetch');
  const out = JSON.parse((await fetchTool.handler({ url: 'https://example.com/a' })).text);
  eq(out.title, '测试页');
  ok(out.text.includes('标题') && out.text.includes('正文内容'));
  ok(!out.text.includes('alert'), '脚本内容应被剥离');
  const blocked = await fetchTool.handler({ url: 'http://127.0.0.1/admin' });
  ok(String(blocked.text).includes('WEB_SSRF_BLOCKED'), blocked.text);
});

await runAll();
