// 运维控制台（本地/局域网）：运行总览、会话与最近对话、接管范围、人格、令牌花费、审计日志。
//
// 设计约束：
//   · 所有接口都要 token（`?token=` / `x-console-token` 头），空 token 拒绝启动；
//   · 写操作（重置会话、改接管范围、保存人格）只接受带 token 的 POST；
//   · 控制台自身**不直接**碰 DSH/QQ：数据都来自 index.js 注入的 providers（便于单测）。
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { CONSOLE_PAGE as PAGE } from './page.js';
import {
  STICKER_FILE_ROUTE, createStickerSigner, createStickerPrefs, stickerFileUrls, safeStickerFileName,
  contentDisposition, isAnimatedHead, normalizeBrowseParams, browseStickers,
} from './sticker-gallery.js';

const MAX_BODY_BYTES = 1024 * 1024;
const KEY_RE = /^(group|private):[A-Za-z0-9_.:-]{1,80}$/;

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function readJson(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('body too large'), { code: 'TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('invalid json'), { code: 'BAD_JSON' }));
      }
    });
    req.on('error', reject);
  });
}


/** 页面 HTML（导出便于回归测试检查内嵌脚本语法）。 */
export const CONSOLE_PAGE = PAGE;

/**
 * @param {{config:object, log:object, providers:object}} deps
 * @returns {{listen:Function, close:Function, url:string, server:object}}
 */
export function createConsoleServer(deps) {
  const { config, log, providers } = deps;
  const ui = config.console ?? {};
  const host = ui.host ?? '127.0.0.1';
  const port = ui.port ?? 3100;
  const token = String(ui.token ?? '');
  if (!token) throw new Error('console.token 不能为空（控制台必须鉴权）');

  const auth = (req, url) => {
    const provided = url.searchParams.get('token') ?? (req.headers['x-console-token'] ?? '');
    return safeEqual(provided, token);
  };
  const sendJson = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  // 表情签名直链（只读、只放行 /api/stickers/file/）与收藏/最近使用
  const stickerSigner = createStickerSigner(token);
  const stickerPrefs = createStickerPrefs({ file: providers.stickers?.prefsFile ?? null });
  const animCache = new Map(); // `${id}:${bytes}` → boolean
  const stickerIsAnim = (it) => {
    if (it.mime === 'image/gif') return true;
    if (it.mime !== 'image/webp') return false;
    const key = `${it.id}:${it.bytes}`;
    if (!animCache.has(key)) {
      let head = null;
      try { head = providers.stickers.head ? providers.stickers.head(it.id, 32) : providers.stickers.raw(it.id)?.buf?.subarray(0, 32); }
      catch { head = null; }
      animCache.set(key, isAnimatedHead(it.mime, head));
    }
    return animCache.get(key);
  };

  function serveStickerFile(req, res, url, authed) {
    let id = '';
    try { id = decodeURIComponent(url.pathname.slice(STICKER_FILE_ROUTE.length).split('/')[0] ?? ''); }
    catch { return sendJson(res, 400, { ok: false, error: 'bad sticker path' }); }
    if (!authed) {
      const verdict = stickerSigner.verify(id, url.searchParams.get('exp'), url.searchParams.get('sig') ?? '');
      // 403（而不是 401）：前端据此只刷新签名，不弹令牌面板
      if (verdict !== 'ok') return sendJson(res, 403, { ok: false, error: verdict === 'expired' ? 'sticker link expired' : 'bad sticker signature', code: verdict === 'expired' ? 'STICKER_LINK_EXPIRED' : 'STICKER_LINK_INVALID' });
    }
    const raw = providers.stickers.file ? providers.stickers.file(id) : providers.stickers.raw(id);
    if (!raw) return sendJson(res, 404, { ok: false, error: 'sticker not found' });
    const name = safeStickerFileName(raw.item?.file || id, raw.mime, id);
    res.writeHead(200, {
      'content-type': raw.mime,
      'content-length': raw.buf.length,
      'content-disposition': contentDisposition(url.searchParams.get('dl') === '1' ? 'attachment' : 'inline', name),
      'cache-control': 'private, max-age=86400',
      'x-content-type-options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : raw.buf);
    return undefined;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname.startsWith(STICKER_FILE_ROUTE) && providers.stickers) {
      try { return serveStickerFile(req, res, url, auth(req, url)); }
      catch (err) {
        log?.warn?.('console.sticker-file-failed', { code: err?.code ?? 'INTERNAL', message: String(err?.message ?? err) });
        return sendJson(res, 500, { ok: false, error: 'sticker file failed' });
      }
    }
    if (!auth(req, url)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      // 页面不缓存：前端 JS 修了 bug 后刷新必须立即拿到新脚本（避免老缓存导致"按钮没反应"）
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(PAGE);
      return;
    }
    try {
      if(url.pathname==='/api/companion'&&(req.method==='GET'||req.method==='POST')){
        if(!providers.companion?.get||!providers.companion?.update)return sendJson(res,400,{ok:false,error:'当前宿主未提供陪伴配置'});
        if(req.method==='GET')return sendJson(res,200,{ok:true,...await providers.companion.get()});
        return sendJson(res,200,{ok:true,...await providers.companion.update(await readJson(req,8192))});
      }
      // 群聊说话习惯：查看 / 立即重学 / 手动修改 / 清空（学到的内容只作语气参考，人格卡优先）
      if(url.pathname.startsWith('/api/style')&&providers.style){
        if(req.method==='GET'&&url.pathname==='/api/style')return sendJson(res,200,{ok:true,...providers.style.view()});
        if(req.method==='POST'&&url.pathname==='/api/style/relearn'){const body=await readJson(req,2048);return sendJson(res,200,{ok:true,results:await providers.style.relearn(body.key?String(body.key):null)});}
        if(req.method==='POST'&&url.pathname==='/api/style/update'){const body=await readJson(req,16384);return sendJson(res,200,{ok:true,entry:providers.style.update(String(body.key??''),body)});}
        if(req.method==='POST'&&url.pathname==='/api/style/clear'){const body=await readJson(req,2048);return sendJson(res,200,{ok:true,cleared:providers.style.clear(String(body.key??''))});}
      }
      if(req.method==='GET'&&url.pathname==='/api/autonomy'){
        return sendJson(res,200,{ok:true,...await providers.autonomy?.get()});
      }
      if(req.method==='POST'&&url.pathname==='/api/autonomy'){
        const body=await readJson(req,8192);
        if(!providers.autonomy?.update)return sendJson(res,400,{ok:false,error:'当前接入不支持自主账号行为'});
        return sendJson(res,200,{ok:true,...await providers.autonomy.update(body)});
      }
      if (req.method === 'GET' && url.pathname === '/api/context') {
        // CONSOLE32：只读上下文额度。严格 query：key/kind 各恰好一次（token 是既有全局鉴权参数，
        // 不引入新字段）；会话 ID 只由 providers.context 从 server-owned 会话映射选取。未知会话 404，
        // 其余合法会话一律 200（not-created/pending/unknown/unavailable 也是正常数据状态）。
        const details = [];
        const keys = url.searchParams.getAll('key');
        const kinds = url.searchParams.getAll('kind');
        if (keys.length === 0) details.push('key_missing');
        else if (keys.length > 1) details.push('key_duplicate');
        if (kinds.length === 0) details.push('kind_missing');
        else if (kinds.length > 1) details.push('kind_duplicate');
        const key = keys.length === 1 ? keys[0] : '';
        const kind = kinds.length === 1 ? kinds[0] : '';
        if (keys.length === 1 && !KEY_RE.test(key)) details.push('key_invalid');
        if (kinds.length === 1 && !['chat', 'intent', 'social'].includes(kind)) details.push('kind_invalid');
        for (const name of url.searchParams.keys()) {
          if (name !== 'key' && name !== 'kind' && name !== 'token') { details.push('unknown_parameter'); break; }
        }
        if (details.length > 0) {
          return sendJson(res, 400, { ok: false, error: 'context query invalid', code: 'CONTEXT_QUERY_INVALID', details });
        }
        try {
          const body = await providers.context.get(key, kind);
          if (!body) return sendJson(res, 404, { ok: false, error: 'context conversation not found', code: 'CONTEXT_KEY_UNKNOWN' });
          return sendJson(res, 200, body);
        } catch (err) {
          log?.warn?.('console.context-failed', { code: err?.code ?? 'INTERNAL' });
          return sendJson(res, 500, { ok: false, error: 'context query failed', code: 'CONTEXT_INTERNAL' });
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/overview') {
        return sendJson(res, 200, await providers.overview());
      }
      if (req.method === 'GET' && url.pathname === '/api/sessions') {
        return sendJson(res, 200, { ok: true, sessions: await providers.sessions.list() });
      }
      if (req.method === 'POST' && url.pathname === '/api/sessions/reset') {
        const body = await readJson(req);
        const key = String(body.key ?? '');
        if (!KEY_RE.test(key)) return sendJson(res, 400, { ok: false, error: 'key 形态非法' });
        return sendJson(res, 200, { ok: true, retired: await providers.sessions.reset(key) });
      }
      if (req.method === 'GET' && url.pathname === '/api/allow') {
        return sendJson(res, 200, { ok: true, allow: providers.allow.get() });
      }
      if (req.method === 'POST' && url.pathname === '/api/allow') {
        const body = await readJson(req);
        return sendJson(res, 200, { ok: true, allow: await providers.allow.update(body) });
      }
      if (req.method === 'GET' && url.pathname === '/api/persona') {
        return sendJson(res, 200, { ok: true, ...providers.persona.get() });
      }
      if (req.method === 'POST' && url.pathname === '/api/persona') {
        const body = await readJson(req);
        return sendJson(res, 200, { ok: true, ...(await providers.persona.save(String(body.text ?? ''))) });
      }
      if (req.method === 'GET' && url.pathname === '/api/usage') {
        return sendJson(res, 200, await providers.usage());
      }
      // Claude API 密钥：只写不读。响应只含脱敏状态（是否已配置、来源、首尾几位）。
      if (req.method === 'POST' && url.pathname === '/api/claude/credentials') {
        if (!providers.claude?.saveKey) return sendJson(res, 400, { ok: false, error: '当前宿主未提供 Claude 凭据设置' });
        const body = await readJson(req, 4096);
        return sendJson(res, 200, { ok: true, claude: await providers.claude.saveKey(typeof body.apiKey === 'string' ? body.apiKey : '') });
      }
      // Gemini API 密钥：只写不读。响应只含脱敏状态（是否已配置、来源、首尾几位）。
      if (req.method === 'POST' && url.pathname === '/api/gemini/credentials') {
        if (!providers.gemini?.saveKey) return sendJson(res, 400, { ok: false, error: '当前宿主未提供 Gemini 凭据设置' });
        const body = await readJson(req, 4096);
        return sendJson(res, 200, { ok: true, gemini: await providers.gemini.saveKey(typeof body.apiKey === 'string' ? body.apiKey : '') });
      }
      if (req.method === 'POST' && url.pathname === '/api/gemini/quota') {
        if (!providers.gemini?.refreshQuota) return sendJson(res, 400, { ok: false, error: '当前宿主未提供 Gemini 额度查询' });
        return sendJson(res, 200, { ok: true, gemini: await providers.gemini.refreshQuota() });
      }
      if (req.method === 'POST' && url.pathname === '/api/gemini/usage/reset') {
        if (!providers.gemini?.resetUsage) return sendJson(res, 400, { ok: false, error: '当前宿主未提供 Gemini API 用量重置' });
        return sendJson(res, 200, { ok: true, gemini: await providers.gemini.resetUsage() });
      }
      if (req.method === 'GET' && url.pathname === '/api/behavior') {
        return sendJson(res, 200, { ok: true, ...providers.behavior.get() });
      }
      if (req.method === 'POST' && url.pathname === '/api/behavior') {
        const body = await readJson(req);
        return sendJson(res, 200, { ok: true, ...(await providers.behavior.update(body)) });
      }
      if (req.method === 'GET' && url.pathname === '/api/stickers') {
        return sendJson(res, 200, { ok: true, stats: providers.stickers.stats(), items: providers.stickers.list() });
      }
      if (req.method === 'GET' && url.pathname === '/api/stickers/search') {
        const q = String(url.searchParams.get('q') ?? '').slice(0, 200);
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 5, 1), 10);
        return sendJson(res, 200, { ok: true, results: providers.stickers.search(q, limit) });
      }
      if (req.method === 'GET' && url.pathname === '/api/stickers/raw') {
        const id = String(url.searchParams.get('id') ?? '');
        const raw = providers.stickers.raw(id);
        if (!raw) return sendJson(res, 404, { ok: false, error: 'sticker not found' });
        res.writeHead(200, { 'content-type': raw.mime, 'cache-control': 'private, max-age=60', 'content-length': raw.buf.length });
        res.end(raw.buf);
        return undefined;
      }
      if (req.method === 'GET' && url.pathname === '/api/stickers/browse') {
        const params = normalizeBrowseParams(url.searchParams);
        const result = browseStickers(providers.stickers.list(), params, {
          prefs: stickerPrefs.get(),
          isAnim: stickerIsAnim,
          fuzzy: providers.stickers.search ? (q, limit) => providers.stickers.search(q, limit) : null,
        });
        result.items = result.items.map((it) => ({ ...it, ...stickerFileUrls(stickerSigner, it) }));
        return sendJson(res, 200, { ok: true, stats: providers.stickers.stats(), linkTtlSec: stickerSigner.ttlSec, ...result });
      }
      if (url.pathname === '/api/stickers/prefs' && (req.method === 'GET' || req.method === 'POST')) {
        if (req.method === 'GET') return sendJson(res, 200, { ok: true, ...stickerPrefs.get() });
        const body = await readJson(req, 4096);
        const ids = new Set(providers.stickers.list().map((it) => it.id));
        try {
          return sendJson(res, 200, { ok: true, ...stickerPrefs.update(body, (id) => ids.has(id)) });
        } catch (err) {
          if (err?.status) return sendJson(res, err.status, { ok: false, error: err.message });
          throw err;
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/stickers/tags') {
        const body = await readJson(req);
        const updated = providers.stickers.setTags(String(body.id ?? ''), {
          tags: Array.isArray(body.tags) ? body.tags : String(body.tags ?? '').split(/[,\s，、]+/).filter(Boolean),
          ...(body.desc !== undefined ? { desc: String(body.desc) } : {}),
        });
        if (!updated) return sendJson(res, 404, { ok: false, error: 'sticker not found' });
        return sendJson(res, 200, { ok: true, sticker: updated });
      }
      if (req.method === 'POST' && url.pathname === '/api/stickers/send') {
        const body = await readJson(req);
        return sendJson(res, 200, { ok: true, ...(await providers.stickers.send(String(body.key ?? ''), String(body.id ?? ''))) });
      }
      if (req.method === 'GET' && url.pathname === '/api/chat') {
        const key = String(url.searchParams.get('key') ?? '');
        if (!KEY_RE.test(key)) return sendJson(res, 400, { ok: false, error: 'key 形态非法' });
        const limit = Number(url.searchParams.get('limit')) || 50;
        return sendJson(res, 200, { ok: true, ...(await providers.chat(key, limit)) });
      }
      if (req.method === 'GET' && url.pathname === '/api/system') {
        return sendJson(res, 200, await providers.system());
      }
      if (req.method === 'GET' && url.pathname === '/api/runtime') {
        return sendJson(res, 200, { ok: true, ...providers.runtime.get() });
      }
      if (req.method === 'POST' && url.pathname === '/api/runtime') {
        const body = await readJson(req);
        return sendJson(res, 200, { ok: true, ...providers.runtime.update(body) });
      }
      if (req.method === 'GET' && url.pathname === '/api/social/status') {
        return sendJson(res, 200, { ok: true, ...providers.social.status() });
      }
      if (req.method === 'GET' && url.pathname === '/api/social/memory') {
        const key = String(url.searchParams.get('key') ?? '');
        const userId = String(url.searchParams.get('userId') ?? '');
        if (!KEY_RE.test(key) || !/^[A-Za-z0-9_.:-]{1,64}$/.test(userId)) {
          return sendJson(res, 400, { ok: false, error: '缺少/非法范围参数（key+userId 必填，fail-closed）' });
        }
        return sendJson(res, 200, { ok: true, ...providers.social.memory({ key, userId }) });
      }
      if (req.method === 'GET' && url.pathname === '/api/social/relationship') {
        const key = String(url.searchParams.get('key') ?? '');
        const userId = String(url.searchParams.get('userId') ?? '');
        if (!KEY_RE.test(key) || !/^[A-Za-z0-9_.:-]{1,64}$/.test(userId)) {
          return sendJson(res, 400, { ok: false, error: '缺少/非法范围参数（key+userId 必填，fail-closed）' });
        }
        return sendJson(res, 200, { ok: true, ...providers.social.relationship({ key, userId }) });
      }
      if (req.method === 'GET' && url.pathname === '/api/social/affect') {
        const key = String(url.searchParams.get('key') ?? '') || undefined;
        return sendJson(res, 200, { ok: true, ...providers.social.affect({ key }) });
      }
      if (req.method === 'GET' && url.pathname === '/api/social/initiative') {
        return sendJson(res, 200, { ok: true, ...providers.social.initiative() });
      }
      if (req.method === 'POST' && url.pathname === '/api/social/correct') {
        const body = await readJson(req);
        if (!KEY_RE.test(String(body.key ?? '')) || !/^[A-Za-z0-9_.:-]{1,64}$/.test(String(body.userId ?? '')) || !String(body.text ?? '').trim()) {
          return sendJson(res, 400, { ok: false, error: '更正需要合法 key/userId/text（来源与范围必填）' });
        }
        return sendJson(res, 200, { ok: true, ...(await providers.social.correct({ ...body, source: body.source ?? 'operator-console', scope: body.scope ?? 'member' })) });
      }
      if (req.method === 'POST' && url.pathname === '/api/social/forget') {
        const body = await readJson(req);
        if (!KEY_RE.test(String(body.key ?? '')) || !/^[A-Za-z0-9_.:-]{1,64}$/.test(String(body.userId ?? ''))) {
          return sendJson(res, 400, { ok: false, error: '遗忘需要合法 key/userId（来源与范围必填）' });
        }
        return sendJson(res, 200, { ok: true, ...(await providers.social.forget({ ...body, source: body.source ?? 'operator-console', scope: body.scope ?? 'member' })) });
      }
      if (req.method === 'POST' && url.pathname === '/api/social/feedback') {
        const body = await readJson(req);
        if (!KEY_RE.test(String(body.key ?? '')) || !/^[A-Za-z0-9_.:-]{1,64}$/.test(String(body.userId ?? '')) || !String(body.hint ?? '').trim()) {
          return sendJson(res, 400, { ok: false, error: '反馈需要合法 key/userId/hint（来源与范围必填）' });
        }
        return sendJson(res, 200, { ok: true, ...(await providers.social.feedback(body)) });
      }
      if (req.method === 'GET' && url.pathname === '/api/approvals') {
        return sendJson(res, 200, { ok: true, ...(await providers.approvals()) });
      }
      if (req.method === 'GET' && url.pathname === '/api/turns') {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 200);
        return sendJson(res, 200, { ok: true, turns: providers.turns.list(limit), stats: providers.turns.stats() });
      }
      if (req.method === 'GET' && url.pathname === '/api/kb') {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 500);
        const q = String(url.searchParams.get('q') ?? '');
        return sendJson(res, 200, { ok: true, stats: providers.knowledge.stats(), items: providers.knowledge.list({ limit, query: q }) });
      }
      if (req.method === 'GET' && url.pathname === '/api/kb/search') {
        const q = String(url.searchParams.get('q') ?? '').slice(0, 200);
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 5, 1), 20);
        return sendJson(res, 200, { ok: true, results: providers.knowledge.search(q, limit) });
      }
      if (req.method === 'POST' && url.pathname === '/api/kb/add') {
        const body = await readJson(req);
        const r = providers.knowledge.add(body);
        return sendJson(res, 200, { ok: true, added: r.added, entry: r.entry });
      }
      if (req.method === 'POST' && url.pathname === '/api/kb/delete') {
        const body = await readJson(req);
        return sendJson(res, 200, { ok: true, removed: providers.knowledge.remove(String(body.id ?? '')) });
      }
      if (req.method === 'GET' && url.pathname === '/api/audit') {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 500);
        return sendJson(res, 200, { ok: true, events: await providers.audit(limit) });
      }
      return sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (err) {
      const code = err?.code === 'TOO_LARGE' ? 413 : ['BAD_JSON', 'CONFIG_INVALID', 'AUTONOMY_POLICY_INVALID', 'BAD_BEHAVIOR'].includes(err?.code) ? 400 : 500;
      log?.warn?.('console.api-failed', { path: url.pathname, code: err?.code ?? 'INTERNAL', message: String(err?.message ?? err) });
      return sendJson(res, code, { ok: false, error: String(err?.message ?? err) });
    }
  });

  return {
    url: `http://${host}:${port}/`,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve({ host, port: server.address().port }));
    }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
    server,
  };
}
