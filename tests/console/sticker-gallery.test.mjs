// 控制台个人斗图库：签名直链 / 下载头 / 全局检索筛选分页 / 收藏与最近使用（全部离线，不碰真实表情目录）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, includes, runAll } from '../harness.mjs';
import { createConsoleServer } from '../../src/console/server.js';
import {
  createStickerSigner, safeStickerFileName, contentDisposition, isAnimatedHead, browseStickers,
  normalizeBrowseParams, createStickerPrefs, stickerFileUrls,
} from '../../src/console/sticker-gallery.js';

const TOKEN = 'gallery-token-0123456789';
const log = { info() {}, warn() {}, debug() {}, error() {} };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV3sAAAAASUVORK5CYII=', 'base64');
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
function webpHead(animated) {
  const b = Buffer.alloc(32);
  b.write('RIFF', 0, 'latin1'); b.write('WEBP', 8, 'latin1'); b.write('VP8X', 12, 'latin1');
  b[20] = animated ? 0x02 : 0x00;
  return b;
}

const ITEMS = [
  { id: 'cat-tilt', file: 'cat-tilt.jpeg', tags: ['疑惑', '猫咪', '表情'], desc: '橘猫歪头', usageContexts: ['看不懂时'], bytes: 10, mime: 'image/jpeg' },
  { id: 'dance', file: 'dance.gif', tags: ['开心', '跳舞'], desc: '小人跳舞', usageContexts: [], bytes: 20, mime: 'image/gif' },
  { id: 'wave', file: 'wave.webp', tags: ['再见'], desc: '挥手动图', usageContexts: [], bytes: 30, mime: 'image/webp' },
  { id: 'still', file: 'still.webp', tags: ['开心'], desc: '静止笑脸', usageContexts: ['群友夸人时'], bytes: 40, mime: 'image/webp' },
  { id: 'odd:name', file: 'odd:name?.png', tags: [], desc: '', usageContexts: [], bytes: 50, mime: 'image/png' },
];
const BYTES = { 'cat-tilt': PNG, dance: GIF, wave: webpHead(true), still: webpHead(false), 'odd:name': PNG };
const MIMES = { 'cat-tilt': 'image/jpeg', dance: 'image/gif', wave: 'image/webp', still: 'image/webp', 'odd:name': 'image/png' };

function providers(prefsFile = null) {
  return {
    stickers: {
      prefsFile,
      stats: () => ({ dir: '/tmp/x', count: ITEMS.length, enabled: true }),
      list: () => ITEMS.map((it) => ({ ...it })),
      search: (q) => (q === '挥挥' ? [{ id: 'wave', score: 0.5 }, { id: 'dance', score: 0.05 }] : []),
      raw: (id) => (BYTES[id] ? { buf: BYTES[id], mime: MIMES[id], item: ITEMS.find((it) => it.id === id) } : null),
      setTags: () => null,
      send: async () => ({}),
    },
  };
}

async function start(prefsFile = null) {
  const server = createConsoleServer({ config: { console: { host: '127.0.0.1', port: 0, token: TOKEN } }, log, providers: providers(prefsFile) });
  const addr = await server.listen();
  const call = (p, opts = {}) => fetch(`http://127.0.0.1:${addr.port}${p}`, {
    method: opts.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(opts.token === null ? {} : { 'x-console-token': opts.token ?? TOKEN }) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { server, call };
}

const animOf = (it) => isAnimatedHead(it.mime, BYTES[it.id]);
const emptyPrefs = { favorites: [], recent: [] };
const params = (qs) => normalizeBrowseParams(new URLSearchParams(qs));

test('GAL-01 签名：可验证、篡改/换 id/过期都拒绝、按天取整', () => {
  let now = Date.UTC(2026, 11, 8, 10, 30);
  const signer = createStickerSigner(TOKEN, { now: () => now });
  const { exp, sig } = signer.sign('dance');
  eq(exp % 86400, 0, '有效期按天取整');
  ok(exp * 1000 - now >= 7 * 86400 * 1000, '至少 7 天');
  eq(signer.verify('dance', exp, sig), 'ok');
  eq(signer.verify('wave', exp, sig), 'bad');
  eq(signer.verify('dance', exp + 86400, sig), 'bad');
  eq(signer.verify('dance', exp, sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A')), 'bad');
  eq(createStickerSigner('other-token', { now: () => now }).verify('dance', exp, sig), 'bad', '换令牌即作废');
  now = exp * 1000 + 1000;
  eq(signer.verify('dance', exp, sig), 'expired');
});

test('GAL-02 文件名清理与 Content-Disposition', () => {
  eq(safeStickerFileName('odd:name?.png', 'image/png', 'odd:name'), 'odd_name_.png');
  eq(safeStickerFileName('cat-tilt.jpeg', 'image/jpeg'), 'cat-tilt.jpeg');
  eq(safeStickerFileName('wrong.png', 'image/gif'), 'wrong.gif');
  const cd = contentDisposition('attachment', '开心.gif');
  includes(cd, 'attachment; filename="__.gif"');
  includes(cd, "filename*=UTF-8''%E5%BC%80%E5%BF%83.gif");
  const urls = stickerFileUrls(createStickerSigner(TOKEN), ITEMS[4]);
  includes(urls.url, '/api/stickers/file/odd%3Aname/odd_name_.png?exp=');
  ok(urls.downloadUrl.endsWith('&dl=1'));
});

test('GAL-03 动图识别：GIF 恒为动图，WebP 看 ANIM 标志', () => {
  eq(isAnimatedHead('image/gif', null), true);
  eq(isAnimatedHead('image/webp', webpHead(true)), true);
  eq(isAnimatedHead('image/webp', webpHead(false)), false);
  eq(isAnimatedHead('image/png', PNG), false);
});

test('GAL-04 检索：跨全库子串匹配（标签/描述/场景/文件名）+ 多词 AND + 模糊补充', () => {
  const r1 = browseStickers(ITEMS, params('q=开心'), { prefs: emptyPrefs, isAnim: animOf });
  eq(r1.items.map((it) => it.id), ['dance', 'still']);
  eq(browseStickers(ITEMS, params('q=看不懂'), { prefs: emptyPrefs, isAnim: animOf }).items.map((it) => it.id), ['cat-tilt']);
  eq(browseStickers(ITEMS, params('q=开心 跳舞'), { prefs: emptyPrefs, isAnim: animOf }).items.map((it) => it.id), ['dance']);
  eq(browseStickers(ITEMS, params('q=CAT'), { prefs: emptyPrefs, isAnim: animOf }).items.map((it) => it.id), ['cat-tilt']);
  const fuzzy = browseStickers(ITEMS, params('q=挥挥'), { prefs: emptyPrefs, isAnim: animOf, fuzzy: providers().stickers.search });
  eq(fuzzy.items.map((it) => it.id), ['wave'], '低分模糊命中丢弃');
  eq(fuzzy.fuzzyCount, 1);
});

test('GAL-05 筛选：动/静类型、标签、收藏、最近使用（按最近顺序）+ 分页与计数', () => {
  eq(browseStickers(ITEMS, params('type=anim'), { prefs: emptyPrefs, isAnim: animOf }).items.map((it) => it.id), ['dance', 'wave']);
  eq(browseStickers(ITEMS, params('type=static'), { prefs: emptyPrefs, isAnim: animOf }).items.map((it) => it.id), ['cat-tilt', 'still', 'odd:name']);
  eq(browseStickers(ITEMS, params('tag=开心&type=static'), { prefs: emptyPrefs, isAnim: animOf }).items.map((it) => it.id), ['still']);
  const prefs = { favorites: ['wave', 'still'], recent: [{ id: 'still' }, { id: 'gone' }, { id: 'dance' }] };
  eq(browseStickers(ITEMS, params('fav=1'), { prefs, isAnim: animOf }).items.map((it) => it.id), ['wave', 'still']);
  const recent = browseStickers(ITEMS, params('recent=1'), { prefs, isAnim: animOf });
  eq(recent.items.map((it) => it.id), ['still', 'dance']);
  eq(recent.counts, { all: 5, anim: 2, static: 3, fav: 2, recent: 2 });
  ok(recent.items[0].fav === true && recent.items[1].fav === false);
  ok(!recent.tags.some((t) => t.tag === '表情'), '泛标签不进筛选条');
  const big = Array.from({ length: 130 }, (_, i) => ({ id: 's' + i, file: 's' + i + '.png', tags: [], desc: '', bytes: 1, mime: 'image/png' }));
  const p2 = browseStickers(big, params('page=2&size=60'), { prefs: emptyPrefs, isAnim: () => false });
  eq([p2.total, p2.pages, p2.page, p2.items.length, p2.items[0].id], [130, 3, 2, 10, 's120']);
  eq(browseStickers(big, params('page=99&size=60'), { prefs: emptyPrefs, isAnim: () => false }).page, 2, '越界页回退到末页');
});

test('GAL-06 收藏/最近使用：持久化、去重置顶、上限、未知 id 拒绝', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-prefs-'));
  try {
    const file = path.join(dir, 'nested', 'prefs.json');
    const prefs = createStickerPrefs({ file, maxRecent: 2 });
    const exists = (id) => ['a', 'b', 'c'].includes(id);
    prefs.update({ op: 'fav', id: 'a' }, exists);
    prefs.update({ op: 'fav', id: 'b' }, exists);
    prefs.update({ op: 'fav', id: 'a', on: false }, exists);
    prefs.update({ op: 'use', id: 'a', via: 'copy' }, exists);
    prefs.update({ op: 'use', id: 'b', via: 'drag' }, exists);
    prefs.update({ op: 'use', id: 'a', via: 'download' }, exists);
    prefs.update({ op: 'use', id: 'c', via: 'evil' }, exists);
    const reloaded = createStickerPrefs({ file, maxRecent: 2 }).get();
    eq(reloaded.favorites, ['b']);
    eq(reloaded.recent.map((r) => [r.id, r.via]), [['c', 'copy'], ['a', 'download']]);
    let err = null;
    try { prefs.update({ op: 'fav', id: 'zzz' }, exists); } catch (e) { err = e; }
    eq(err && err.status, 404);
    eq((fs.statSync(file).mode & 0o777), 0o600);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('GAL-07 HTTP：签名直链免令牌只读、下载头、HEAD、403、主令牌仍守其它接口', async () => {
  const { server, call } = await start();
  try {
    const browse = await (await call('/api/stickers/browse?type=anim')).json();
    eq(browse.items.map((it) => it.id), ['dance', 'wave']);
    eq(browse.linkTtlSec, 7 * 86400);
    const gif = browse.items[0];
    eq(gif.name, 'dance.gif');
    notTokenInUrl(gif.url);
    const inline = await call(gif.url, { token: null });
    eq(inline.status, 200);
    eq(inline.headers.get('content-type'), 'image/gif');
    includes(inline.headers.get('content-disposition'), 'inline; filename="dance.gif"');
    eq(inline.headers.get('x-content-type-options'), 'nosniff');
    eq(Buffer.from(await inline.arrayBuffer()).equals(GIF), true, '原图字节不变（动图不转码）');
    const dl = await call(gif.downloadUrl, { token: null });
    includes(dl.headers.get('content-disposition'), 'attachment; filename="dance.gif"');
    const head = await fetch(new URL(gif.url, 'http://127.0.0.1:' + server.server.address().port), { method: 'HEAD' });
    eq(head.status, 200);
    eq(head.headers.get('content-length'), String(GIF.length));
    eq((await call(gif.url.replace('/dance/', '/wave/'), { token: null })).status, 403, '签名绑定 id');
    eq((await call(gif.url.replace(/sig=[^&]+/, 'sig=x'), { token: null })).status, 403);
    eq((await call('/api/stickers/file/dance/dance.gif', { token: null })).status, 403, '无签名无令牌');
    eq((await call('/api/stickers/file/dance/dance.gif')).status, 200, '带令牌头也可读');
    eq((await call('/api/stickers/browse', { token: null })).status, 401, '其它接口仍要令牌');
    eq((await call('/api/stickers/file/%E0%A4%A/x.png', { token: null })).status, 400);
    const odd = (await (await call('/api/stickers/browse?q=odd')).json()).items[0];
    eq((await call(odd.url, { token: null })).status, 200, '含冒号的 id 也能编码往返');
  } finally { await server.close(); }
});

test('GAL-08 HTTP：收藏/最近使用接口 + browse 的 fav/recent 筛选', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-prefs-http-'));
  const { server, call } = await start(path.join(dir, 'prefs.json'));
  try {
    eq((await call('/api/stickers/prefs', { method: 'POST', body: { op: 'fav', id: 'wave', on: true } })).status, 200);
    eq((await call('/api/stickers/prefs', { method: 'POST', body: { op: 'use', id: 'dance', via: 'drag' } })).status, 200);
    eq((await call('/api/stickers/prefs', { method: 'POST', body: { op: 'fav', id: 'nope' } })).status, 404);
    eq((await call('/api/stickers/prefs', { method: 'POST', body: { op: 'boom' } })).status, 400);
    const prefs = await (await call('/api/stickers/prefs')).json();
    eq(prefs.favorites, ['wave']);
    eq(prefs.recent[0].id, 'dance');
    eq((await (await call('/api/stickers/browse?fav=1')).json()).items.map((it) => it.id), ['wave']);
    eq((await (await call('/api/stickers/browse?recent=1')).json()).items.map((it) => it.id), ['dance']);
    // 旧接口保持不变
    eq((await (await call('/api/stickers')).json()).items.length, ITEMS.length);
    eq((await call('/api/stickers/raw?id=dance')).headers.get('content-type'), 'image/gif');
  } finally { await server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

function notTokenInUrl(url) {
  ok(!String(url).includes(TOKEN), '签名直链不得包含主令牌');
  ok(!/[?&]token=/.test(String(url)), '签名直链不得带 token 参数');
}

await runAll();
