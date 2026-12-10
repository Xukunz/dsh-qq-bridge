// QQ 分享卡片（json / xml 消息段）安全解析器：
// 提取 B站 / 微博 / 小红书 / 知乎 / 音乐 / 小程序等卡片的平台、标题、简介与公开链接。
// 所有输出均为不可信文本数据，严禁作为指令执行。

const PLATFORM_RULES = [
  { name: 'B站', re: /bilibili\.com|b23\.tv|哔哩哔哩/i },
  { name: '小红书', re: /xiaohongshu\.com|xhslink\.com|小红书/i },
  { name: '微博', re: /weibo\.com|weibo\.cn|微博/i },
  { name: '知乎', re: /zhihu\.com|知乎/i },
  { name: '抖音', re: /douyin\.com|iesdouyin\.com|抖音/i },
  { name: 'NGA', re: /nga\.cn|ngabbs\.com|178\.com/i },
  { name: 'GitHub', re: /github\.com/i },
  { name: '网易云音乐', re: /music\.163\.com|网易云/i },
  { name: 'QQ音乐', re: /y\.qq\.com|QQ音乐/i },
  { name: '微信文章', re: /mp\.weixin\.qq\.com/i },
];

function cleanStr(v, max = 160) {
  return String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, max);
}

function safePublicUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!/^https?:\/\//i.test(s) || s.length > 1024) return '';
  try {
    const u = new URL(s);
    if (u.username || u.password) return '';
    return u.href;
  } catch {
    return '';
  }
}

function detectPlatform(hintText, url) {
  const combined = `${hintText ?? ''} ${url ?? ''}`;
  for (const rule of PLATFORM_RULES) {
    if (rule.re.test(combined)) return rule.name;
  }
  return '';
}

function decodeXmlEntities(str) {
  return String(str ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

/**
 * 解析 OneBot json 卡片段（data.data 可能是 JSON 字符串或已解析对象）。
 * @returns {{text:string, title:string, desc:string, url:string, platform:string}|null}
 */
export function parseJsonCard(rawData) {
  let obj = rawData;
  if (typeof rawData === 'string') {
    const s = rawData.trim();
    if (!s || s.length > 65536) return null;
    try { obj = JSON.parse(s); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  const meta = obj.meta && typeof obj.meta === 'object' ? obj.meta : {};
  const card = meta.detail_1 || meta.news || meta.music || meta.miniapp || meta.contact || meta.video
    || Object.values(meta).find((v) => v && typeof v === 'object' && (v.desc || v.title || v.qqdocurl || v.jumpUrl))
    || {};

  const appHint = cleanStr(card.title || card.tag || obj.desc || obj.prompt || obj.app || '', 60);
  const title = cleanStr(card.desc || card.title || obj.prompt || obj.desc || '', 120);
  const subtitle = cleanStr(
    (card.desc && card.title && card.desc !== card.title ? card.title : '') || card.subtitle || card.tag || '',
    80,
  );
  const url = safePublicUrl(card.qqdocurl || card.jumpUrl || card.url || card.musicUrl || card.preview || '');
  const platform = detectPlatform(appHint, url) || (subtitle && subtitle !== title ? subtitle : '');

  if (!title && !url) return null;
  const parts = [];
  parts.push(platform ? `[卡片/${platform}]` : '[卡片]');
  if (title) parts.push(`「${title}」`);
  if (subtitle && subtitle !== platform && !title.includes(subtitle)) parts.push(subtitle);
  if (url) parts.push(url);
  return { text: parts.join(' '), title, desc: subtitle, url, platform };
}

/**
 * 解析 OneBot xml 卡片段（<msg brief="..." url="..."><item><title>...</title><summary>...</summary></item></msg>）。
 */
export function parseXmlCard(rawXml) {
  const s = String(rawXml ?? '').trim();
  if (!s || s.length > 65536) return null;
  const brief = cleanStr(decodeXmlEntities((/\bbrief="([^"]{1,160})"/i.exec(s)?.[1]) ?? ''), 120);
  const title = cleanStr(decodeXmlEntities((/<title[^>]*>([\s\S]{1,200}?)<\/title>/i.exec(s)?.[1] ?? '').replace(/<[^>]+>/g, '')), 120) || brief;
  const summary = cleanStr(decodeXmlEntities((/<summary[^>]*>([\s\S]{1,240}?)<\/summary>/i.exec(s)?.[1] ?? '').replace(/<[^>]+>/g, '')), 120);
  const rawUrl = decodeXmlEntities((/\b(?:url|jumpUrl|actionData)="((?:https?:\/\/)[^"]{4,1024})"/i.exec(s)?.[1]) ?? '');
  const url = safePublicUrl(rawUrl);
  const platform = detectPlatform(`${brief} ${title}`, url);

  if (!title && !url) return null;
  const parts = [platform ? `[卡片/${platform}]` : '[卡片]'];
  if (title) parts.push(`「${title}」`);
  if (summary && summary !== title) parts.push(summary);
  if (url) parts.push(url);
  return { text: parts.join(' '), title, desc: summary, url, platform };
}

/** 统一入口：解析 json 或 xml 段，失败回退为 null（调用方降级为 [卡片]）。 */
export function parseCardSegment(type, data) {
  if (!data) return null;
  if (type === 'json') return parseJsonCard(data.data ?? data);
  if (type === 'xml') return parseXmlCard(data.data ?? data);
  return null;
}
