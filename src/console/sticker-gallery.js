// 控制台「表情库」的个人斗图能力（只读 Bot 的表情目录与 manifest，绝不改写它们）：
//   · 签名直链：/api/stickers/file/<id>/<文件名>?exp=&sig=，让 <img src>、拖拽 DownloadURL、浏览器下载
//     都能拿到真实原图地址，而不把控制台主令牌放进 URL/DOM；签名只放行这一条只读路径；
//   · 全局检索分页：关键词（id/文件名/标签/描述/使用场景）+ 动静类型 + 标签 + 收藏 + 最近使用，在服务端完成；
//   · 收藏/最近使用：轻量 JSON，写在 stickers/ 目录**之外**（表情库用目录 mtime 作缓存签名，写进去会让索引反复重建）。
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, timingSafeEqual } from 'node:crypto';

export const STICKER_FILE_ROUTE = '/api/stickers/file/';
const DAY_SEC = 86400;
const EXT_BY_MIME = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };
// 太泛的标签不进快捷筛选条（几乎每张都有，筛了等于没筛）
const GENERIC_TAGS = new Set(['表情', '表情包', '自动收集']);

/**
 * 只读签名：密钥由控制台令牌派生（换令牌即全部作废），有效期按天取整以便浏览器缓存同一 URL。
 * @param {string} token
 * @param {{ttlSec?:number, now?:()=>number}} [opts]
 */
export function createStickerSigner(token, { ttlSec = 7 * DAY_SEC, now = Date.now } = {}) {
  const key = createHmac('sha256', String(token)).update('dafeiyu-console/sticker-file/v1').digest();
  const mac = (id, exp) => createHmac('sha256', key).update(`${id}\n${exp}`).digest('base64url');
  const nowSec = () => Math.floor(now() / 1000);
  return {
    ttlSec,
    sign(id) {
      const exp = Math.ceil((nowSec() + ttlSec) / DAY_SEC) * DAY_SEC;
      return { exp, sig: mac(String(id), exp) };
    },
    /** @returns {'ok'|'expired'|'bad'} */
    verify(id, exp, sig) {
      const e = Number(exp);
      if (!Number.isSafeInteger(e) || typeof sig !== 'string' || !sig) return 'bad';
      const want = Buffer.from(mac(String(id), e));
      const got = Buffer.from(sig);
      if (got.length !== want.length || !timingSafeEqual(got, want)) return 'bad';
      if (e < nowSec()) return 'expired';
      if (e > nowSec() + ttlSec + DAY_SEC) return 'bad';
      return 'ok';
    },
  };
}

/** Windows/QQ 友好的文件名：去掉 \ / : * ? " < > | 与控制字符，扩展名与真实 MIME 对齐。 */
export function safeStickerFileName(file, mime, fallbackId = 'sticker') {
  const base = path.basename(String(file || fallbackId));
  const own = path.extname(base).toLowerCase();
  // 原扩展名与 MIME 一致就保留（.jpeg 仍是 .jpeg），否则按 MIME 纠正
  const ext = !EXT_BY_MIME[mime] || own === EXT_BY_MIME[mime] || (own === '.jpeg' && mime === 'image/jpeg') ? own : EXT_BY_MIME[mime];
  let stem = path.basename(base, path.extname(base))
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 80);
  if (!stem) stem = String(fallbackId).replace(/[^\w.-]/g, '_') || 'sticker';
  return stem + ext;
}

/** RFC 6266：ASCII 回退 + filename*（中文文件名在 Chrome/Edge 下也正确）。 */
export function contentDisposition(kind, name) {
  const ascii = String(name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const star = encodeURIComponent(String(name)).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${star}`;
}

/** 相对签名地址（前端再用 location 补成绝对 URL）。 */
export function stickerFileUrls(signer, item) {
  const name = safeStickerFileName(item.file, item.mime, item.id);
  const { exp, sig } = signer.sign(item.id);
  const base = `${STICKER_FILE_ROUTE}${encodeURIComponent(item.id)}/${encodeURIComponent(name)}?exp=${exp}&sig=${encodeURIComponent(sig)}`;
  return { name, exp, url: base, downloadUrl: `${base}&dl=1` };
}

/** GIF 一律算动图；WebP 看 VP8X 头的 ANIM 标志位（只需前 32 字节）。 */
export function isAnimatedHead(mime, head) {
  if (mime === 'image/gif') return true;
  if (mime !== 'image/webp' || !head || head.length < 21) return false;
  const buf = Buffer.from(head);
  return buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP'
    && buf.toString('latin1', 12, 16) === 'VP8X' && (buf[20] & 0x02) !== 0;
}

function lower(value) { return String(value ?? '').toLowerCase(); }

/** 单个检索词对一张表情的命中分（0 = 未命中）。 */
function termScore(item, term) {
  const id = lower(item.id);
  const file = lower(item.file);
  let best = 0;
  if (id === term || file === term) best = 6;
  else if (id.includes(term) || file.includes(term)) best = 3;
  for (const tag of item.tags ?? []) {
    const t = lower(tag);
    if (t === term) best = Math.max(best, 5);
    else if (t.includes(term)) best = Math.max(best, 3);
  }
  if (best < 2 && lower(item.desc).includes(term)) best = 2;
  if (best < 1.5 && (item.usageContexts ?? []).some((c) => lower(c).includes(term))) best = 1.5;
  return best;
}

export function normalizeBrowseParams(searchParams) {
  const get = (k) => String(searchParams.get(k) ?? '');
  const type = ['static', 'anim'].includes(get('type')) ? get('type') : 'all';
  const size = Math.min(Math.max(Number.parseInt(get('size'), 10) || 60, 12), 120);
  const page = Math.max(Number.parseInt(get('page'), 10) || 0, 0);
  return {
    q: get('q').trim().slice(0, 100),
    type,
    tag: get('tag').trim().slice(0, 40),
    fav: get('fav') === '1',
    recent: get('recent') === '1',
    page,
    size,
  };
}

/**
 * 全局检索 + 筛选 + 分页（纯函数，便于单测）。
 * @param {object[]} items         表情列表（providers.stickers.list() 的结果）
 * @param {object}   params        normalizeBrowseParams 的结果
 * @param {{prefs:{favorites:string[],recent:{id:string,at:string}[]}, isAnim:(it:object)=>boolean, fuzzy?:(q:string,limit:number)=>object[]}} deps
 */
export function browseStickers(items, params, { prefs, isAnim, fuzzy }) {
  const favSet = new Set(prefs.favorites);
  const recentRank = new Map(prefs.recent.map((r, i) => [r.id, i]));
  const byId = new Map(items.map((it) => [it.id, it]));
  const passType = (it) => params.type === 'all' || (params.type === 'anim') === isAnim(it);
  const passTag = (it) => !params.tag || (it.tags ?? []).includes(params.tag);
  const passFav = (it) => !params.fav || favSet.has(it.id);
  const passRecent = (it) => !params.recent || recentRank.has(it.id);
  const pass = (it) => passType(it) && passTag(it) && passFav(it) && passRecent(it);

  let rows;
  if (params.recent) rows = prefs.recent.map((r) => byId.get(r.id)).filter(Boolean).filter(pass);
  else rows = items.filter(pass);

  let fuzzyCount = 0;
  if (params.q) {
    const terms = lower(params.q).split(/\s+/).filter(Boolean);
    const scored = [];
    for (const it of rows) {
      let total = 0;
      for (const term of terms) {
        const s = termScore(it, term);
        if (!s) { total = 0; break; }
        total += s;
      }
      if (total > 0) scored.push({ it, total });
    }
    scored.sort((a, b) => b.total - a.total);
    rows = scored.map((s) => s.it);
    // 子串之外再补「模糊」命中（既有 TF-IDF 字符 bigram 检索），排在精确命中之后
    if (typeof fuzzy === 'function') {
      const seen = new Set(rows.map((it) => it.id));
      try {
        for (const hit of fuzzy(params.q, 80) ?? []) {
          const it = byId.get(hit?.id);
          if (!it || seen.has(it.id) || !(Number(hit.score) >= 0.12) || !pass(it)) continue;
          seen.add(it.id);
          rows.push(it);
          fuzzyCount += 1;
        }
      } catch { /* 模糊检索失败不影响子串结果 */ }
    }
  }

  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / params.size));
  const page = Math.min(params.page, pages - 1);
  const slice = rows.slice(page * params.size, (page + 1) * params.size);

  const tagCounts = new Map();
  let anim = 0;
  for (const it of items) {
    if (isAnim(it)) anim += 1;
    for (const tag of it.tags ?? []) {
      if (!GENERIC_TAGS.has(tag)) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }
  const tags = [...tagCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 40)
    .map(([tag, count]) => ({ tag, count }));

  return {
    total, page, pages, size: params.size, fuzzyCount,
    items: slice.map((it) => ({ ...it, anim: isAnim(it), fav: favSet.has(it.id) })),
    tags,
    counts: {
      all: items.length, anim, static: items.length - anim,
      fav: items.filter((it) => favSet.has(it.id)).length,
      recent: prefs.recent.filter((r) => byId.has(r.id)).length,
    },
  };
}

/**
 * 收藏 / 最近使用。file 为空时只存内存（测试 / 未配置状态目录）。
 * @param {{file?:string|null, fsImpl?:object, now?:()=>number, maxRecent?:number, maxFavorites?:number}} opts
 */
export function createStickerPrefs({ file = null, fsImpl = fs, now = Date.now, maxRecent = 100, maxFavorites = 3000 } = {}) {
  let data = null;
  const ID_RE = /^[\w.-]{1,120}$/;
  function load() {
    if (data) return data;
    data = { version: 1, favorites: [], recent: [] };
    if (!file) return data;
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed?.favorites)) data.favorites = parsed.favorites.filter((id) => typeof id === 'string' && ID_RE.test(id)).slice(0, maxFavorites);
      if (Array.isArray(parsed?.recent)) {
        data.recent = parsed.recent.filter((r) => r && typeof r.id === 'string' && ID_RE.test(r.id))
          .map((r) => ({ id: r.id, at: String(r.at ?? ''), via: String(r.via ?? '') })).slice(0, maxRecent);
      }
    } catch { /* 首次 / 损坏：从空开始，下次写入覆盖 */ }
    return data;
  }
  function save() {
    if (!file) return;
    fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fsImpl.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fsImpl.renameSync(tmp, file);
  }
  return {
    get() {
      const d = load();
      return { favorites: [...d.favorites], recent: d.recent.map((r) => ({ ...r })) };
    },
    /**
     * @param {{op:string, id?:string, on?:boolean, via?:string}} body
     * @param {(id:string)=>boolean} exists
     */
    update(body, exists) {
      const d = load();
      const op = String(body?.op ?? '');
      const id = String(body?.id ?? '');
      if (op === 'clear-recent') {
        d.recent = [];
      } else if (op === 'fav' || op === 'use') {
        if (!ID_RE.test(id) || !exists(id)) throw Object.assign(new Error('sticker not found'), { status: 404 });
        if (op === 'fav') {
          d.favorites = d.favorites.filter((x) => x !== id);
          if (body.on !== false) d.favorites.unshift(id);
          d.favorites = d.favorites.slice(0, maxFavorites);
        } else {
          const via = ['copy', 'download', 'drag', 'open'].includes(body.via) ? body.via : 'copy';
          d.recent = [{ id, at: new Date(now()).toISOString(), via }, ...d.recent.filter((r) => r.id !== id)].slice(0, maxRecent);
        }
      } else {
        throw Object.assign(new Error('unknown op'), { status: 400 });
      }
      save();
      return this.get();
    },
  };
}
