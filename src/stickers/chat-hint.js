// 元数据仅作可选候选，不触发发送或概率抽取。
const GENERIC = new Set(['表情','表情包','自动收集','群友表情','贴纸','meme','sticker']);
// Only administrator-installed pack metadata establishes the character, never a collected tag/nickname.
export const DAFEIYU_PACK = 'dafeiyu-diwer';
export const AIGENGTU_PACK = 'dafeiyu-aigengtu';
export const isSelfSticker = item => [DAFEIYU_PACK, AIGENGTU_PACK].includes(item?.pack);
export const selfStickerPriority = item => item?.pack === DAFEIYU_PACK ? 2 : item?.pack === AIGENGTU_PACK ? 1 : 0;
export function stickerDescription(item) {
  const kind = ['漫画', '立绘', '设定图', '插画', '其他'].includes(item?.type) ? `【${item.type}】` : '';
  return kind + String(item?.desc ?? '') + (isSelfSticker(item) ? '（大肥鱼本人形象）' : '');
}
export function buildSelfStickerImageHint(stickers, images = []) {
  if (!stickers?.identify) return '';
  const matches = images.slice(0, 8).flatMap((image, index) => {
    const item = stickers.identify(image.data);
    return item ? [{image: index + 1, id: item.id, meaning: item.desc}] : [];
  });
  return matches.length ? '【本鱼图片核对】以下本轮附图与已安装的本人表情字节一致，图中的大肥鱼本人形象是自己，其他角色不是自己；配字/动作不是现实经历，也不证明这轮图片由自己发送：' + JSON.stringify(matches) : '';
}
export function stickerMeaning(item) {
  const tags = (Array.isArray(item?.tags) ? item.tags : []).map(String).filter(t => !GENERIC.has(t.trim().toLowerCase())).slice(0, 4).map(t => t.slice(0, 20));
  const desc = /可在控制台|manifest\.json|标签越准|群聊自动收集/.test(String(item?.desc ?? '')) ? '' : String(item?.desc ?? '').slice(0, 100);
  return {tags, desc};
}
export function buildStickerHint(stickers, query) {
  if (!stickers?.list) return '';
  try {
    const ordered = typeof stickers.search === 'function'
      ? stickers.search(String(query ?? ''), {limit: 8})
      : stickers.list().filter(it => stickerMeaning(it).tags.some(t => String(query ?? '').includes(t)));
    const seen = new Set();
    const meaningful = ordered.filter(it => !seen.has(it.id) && seen.add(it.id)).map(it => ({id: String(it.id ?? '').slice(0,100), ...stickerMeaning(it), ...(isSelfSticker(it) ? {character: '大肥鱼本人形象'} : {})})).filter(it => it.id && (it.tags.length || it.desc));
    const picked=[];
    for (const it of meaningful) { if (picked.length >= 8 || JSON.stringify([...picked,it]).length > 1200) break; picked.push(it); }
    return picked.length ? '【可选表情数据】' + JSON.stringify(picked) : '';
  } catch { return ''; }
}

// Explicit requests in this turn only. Quoted chat, negations and generic discussion
// do not grant permission to send an unsolicited image.
export function isStickerRequest(key, message) {
  if (!key.startsWith('private:') && message.mentioned !== true) return false;
  const text = String(message.text ?? '').trim();
  return /^(?:(?:请|麻烦|给我|帮我|可以|能不能|能|会不会|会|来|发|丢|整|一个|一张|一枚|个|张)\s*)+(?:表情包|表情|梗图)(?:(?:给我|看看|试试|可以|行)?(?:吗|么|吧|呗|呀|嘛|不)?)?[\s!?！？。~～]*$/i.test(text);
}

export function pickStickerDemo(stickers, query) {
  const matched = stickers?.search?.(String(query ?? ''), {limit:8}) ?? [];
  const ownMatch = matched.find(item => item.pack === DAFEIYU_PACK);
  return ownMatch?.id || stickers?.list?.().find(item => item.pack === DAFEIYU_PACK)?.id
    || matched[0]?.id || stickers?.list?.()[0]?.id || null;
}

export function codexStickerChoices(stickers, query) {
  const rows = stickers?.search?.(String(query ?? ''), {limit:6}) ?? [];
  return rows.map(item=>({id:item.id,...stickerMeaning(item)})).filter(item=>item.id && (item.tags.length || item.desc));
}

export function parseStickerReply(reply, choices) {
  const lines = String(reply).trim().split(/\r?\n/);
  const match = /^<STICKER:([1-6])>$/.exec(lines[0]?.trim());
  if (match) lines.shift();
  return {
    text:lines.filter(line=>!/<\/?STICKER\b/i.test(line)).join('\n').trim(),
    stickerId:match ? choices[Number(match[1])-1]?.id : undefined,
  };
}

/**
 * 整条消息只有平台标注的表情（收藏的「动画表情」或商城表情），没有文字：这是在用表情表达情绪/接话，
 * 不是发一张图让人点评。普通图片、截图、照片不算。
 */
export function isStickerOnlyMessage(message) {
  if (typeof message?.stickerOnly === 'boolean') return message.stickerOnly;
  const images = Array.isArray(message?.images) ? message.images.length : 0;
  if (!images) return false;
  const stickers = (Array.isArray(message?.mediaMeta) ? message.mediaMeta : []).filter(m => m?.kind === 'sticker' || m?.kind === 'mface').length;
  if (stickers < images) return false;
  const words = String(message?.text ?? '').replace(/\[(?:表情|图片)\]/gu, '').replace(/@\S+/gu, '').trim();
  return words.length === 0;
}

/** 对表情包的回应方式：像群友一样接情绪，而不是描述画面。 */
export const STICKER_REACTION_HINT = '【表情包】对方刚对你发了一张表情包（平台标注），是在用表情回应你刚才那句。像群友那样反应：回一张贴切的表情、顺着刚才的话题接半句，或者干脆不回（<SILENCE>）；不要提这张表情本身长什么样，备选文字也一样。';
