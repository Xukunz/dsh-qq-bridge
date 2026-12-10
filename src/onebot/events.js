// OneBot v11 事件归一化：把原始事件收敛成桥接内部模型（api-spec §2.3/§2.4）。
//
// 只处理 message / meta_event / notice；`message_sent`（自身消息）一律忽略（防自环）。
// 未知消息段降级为占位文本，绝不抛错（协议端可能有任意段类型）。
//
// R1 事实修正（Main 实测已安装 /app/napcat/napcat.mjs 4.18.37，而非 mock 文档）：
//   · 普通图片转换 = {type:'image', data:{summary, file:e.fileName, sub_type:e.picSubType,
//     url:getImageUrl(e), file_size}}；sub_type 是数字，非 0 可代表动图，不能据此猜商城表情。
//   · marketFaceElement 转换 = {type:'image', data:{summary:faceName, file:filename, url:gif,
//     key, emoji_id, emoji_package_id}}，**没有 sub_type**。
// 因此 mface 只能由显式有界的 emoji_id/emoji_package_id 判定；视觉附件（imageFiles）对
// 商城表情与动图都必须保留（否则丢失截图/梗图识图能力）；url/key 只存在于 transport
// imageFiles，绝不进入 text/mediaMeta。
import {extractForwardParts, forwardCQSegments} from './forward-record.js';
import { parseCardSegment } from './card-parser.js';

const TEXT_PLACEHOLDERS = {
  face: '[表情]',
  record: '[语音]',
  video: '[视频]',
  file: '[文件]',
  json: '[卡片]',
  xml: '[卡片]',
  forward: '[合并转发]',
  mface: '[表情]',
  poke: '[戳一戳]',
};

// 图片引用择优必须与 src/dsh/attachments.js 的 resolveImageBytes 受保护 scheme 契约一致：
// 只有 base64:// / data:image/ / http(s):// / file:// 可解析。本模块不读文件、不联网，
// 只决定把哪个平台字段交给既有解析器，绝不扩大其文件系统/网络权限。
// 纯本地路径（非 file://）不在解析器契约内，因此不当作“可信本地文件引用”优先保留。
const RESOLVER_REF_PATTERNS = [
  /^base64:\/\//,
  /^data:image\//i,
  /^https?:\/\//i,
  /^file:\/\//,
];

function isResolverRef(value) {
  if (typeof value !== 'string') return false;
  const ref = value.trim();
  return ref.length > 0 && RESOLVER_REF_PATTERNS.some((re) => re.test(ref));
}

function isDownloadableUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

/**
 * 图片消息段引用择优（真实 4.18.37：普通图片 file=e.fileName / url=getImageUrl(e)；
 * marketFaceElement file=filename / url=gif 地址；动图同普通图片且 sub_type 非 0）：
 *   1. file 本身是解析器可用的受保护引用（base64:// / data:image / file:// / http(s)）→ 保留 file；
 *   2. file 只是 opaque 文件名或缺失，而 url 是可下载 http(s) → 用 url（否则图片/表情永远解析失败）；
 *   3. 都不满足时保持既有回退（把原字段交给解析器，由它按既有契约报 IMAGE_UNRESOLVED）。
 * @returns {string} 空串表示没有可用引用。
 */
function imageReference(data) {
  const fileRaw = data?.file;
  const urlRaw = data?.url;
  const file = typeof fileRaw === 'string' ? fileRaw.trim() : '';
  const url = typeof urlRaw === 'string' ? urlRaw.trim() : '';
  if (file && isResolverRef(file)) return file;
  if (isDownloadableUrl(url)) return url;
  if (file) return file;
  if (url) return url;
  const legacy = fileRaw ?? urlRaw;
  return legacy == null ? '' : String(legacy).trim();
}

// mface（商城表情）真实契约：marketFaceElement 转 image 段时给出显式 emoji_id /
// emoji_package_id（无 sub_type）；直接 mface 段（CQ 参数）也可能给 id/name/emoji。
// 只读取平台确实给出的有界标识与 summary 外显；不从 sub_type/文件名/url 猜测语义；
// url/key 等原始引用绝不进入提示元数据。summary 只作为平台外显名（name）记录，
// 不被提升为“保证语义”。
const MFACE_NAME_MAX = 32;
const MFACE_ID_MAX = 32;
const MFACE_EMOJI_MAX = 16;
const URL_LIKE = /^(?:https?|file|data|base64):/i;

/** 显示类有界文本：控制字符归一、url 形态拒绝、超长截断。 */
function boundedText(value, max) {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!text || URL_LIKE.test(text)) return '';
  return text.slice(0, max);
}

/**
 * 标识类有界字段（emoji_id / emoji_package_id）：必须是 1..32 字符的字符串或有限数字；
 * 超长/非标量/url 形态一律视为畸形（不截断伪造标识，保持 unknown）。
 */
function boundedId(value) {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value);
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!text || text.length > MFACE_ID_MAX || URL_LIKE.test(text)) return '';
  return text;
}

function hasMarketplaceIds(data) {
  return Boolean(boundedId(data?.emoji_id ?? data?.emojiId) || boundedId(data?.emoji_package_id ?? data?.emojiPackageId));
}

/** face 段的既有安全元数据契约（id/name/emoji，缺失字段不猜测）。 */
function faceMediaMeta(data) {
  return {
    kind: 'face',
    ...(data?.id != null ? { id: String(data.id).slice(0, 32) } : {}),
    ...(data?.name ? { name: String(data.name).slice(0, 32) } : {}),
    ...(data?.emoji ? { emoji: String(data.emoji).slice(0, 16) } : {}),
  };
}

/**
 * 商城表情/直接 mface 的有界安全元数据（kind 必填，其余缺失不猜测）。
 * @param {object} data 平台消息段 data
 * @param {{direct?:boolean}} opts direct=true 时才读取旧 mface 段的 id/name/emoji 兼容字段
 */
function marketplaceMediaMeta(data, { direct = false } = {}) {
  const meta = { kind: 'mface' };
  const id = boundedId(data?.emoji_id ?? data?.emojiId ?? (direct ? data?.id : undefined));
  if (id) meta.id = id;
  const packageId = boundedId(data?.emoji_package_id ?? data?.emojiPackageId);
  if (packageId) meta.packageId = packageId;
  const name = boundedText(data?.summary ?? (direct ? data?.name : undefined), MFACE_NAME_MAX);
  if (name) meta.name = name;
  const emoji = boundedText(direct ? data?.emoji : undefined, MFACE_EMOJI_MAX);
  if (emoji) meta.emoji = emoji;
  return meta;
}

/** 群/私聊会话键。 */
export function conversationKey(type, id) {
  return `${type}:${id}`;
}

export function parseConversationKey(key) {
  const m = /^(group|private):(\d+)$/.exec(String(key ?? ''));
  return m ? { type: m[1], id: m[2] } : null;
}

/**
 * 归一化一个 OneBot 事件。
 * @returns {{kind:'group'|'private'|'meta'|'notice'|'ignore', reason?:string, key?:string, ...}}
 */
export function normalizeEvent(raw, opts = {}) {
  const selfId = String(opts.selfId ?? '');
  if (!raw || typeof raw !== 'object') return { kind: 'ignore', reason: 'malformed' };
  const postType = raw.post_type;

  if (postType === 'message_sent') return { kind: 'ignore', reason: 'self-message' };

  if (postType === 'meta_event') {
    const status = raw.status ?? {};
    return {
      kind: 'meta',
      metaType: raw.meta_event_type ?? 'unknown',
      online: typeof status.online === 'boolean' ? status.online : null,
      good: typeof status.good === 'boolean' ? status.good : null,
      interval: typeof raw.interval === 'number' ? raw.interval : null,
      time: raw.time ?? null,
    };
  }

  if (postType === 'notice') {
    const noticeSelfId = raw.self_id != null ? String(raw.self_id) : '';
    if (selfId && noticeSelfId && noticeSelfId !== selfId) return { kind: 'ignore', reason: 'foreign-self-id' };
    return {
      kind: 'notice',
      noticeType: raw.notice_type ?? 'unknown',
      selfId: raw.self_id != null ? String(raw.self_id) : null,
      subType: raw.sub_type ?? null,
      groupId: raw.group_id != null ? String(raw.group_id) : null,
      userId: raw.user_id != null ? String(raw.user_id) : null,
      operatorId: raw.operator_id != null ? String(raw.operator_id) : null,
      messageId: raw.message_id != null ? String(raw.message_id) : null,
      time: raw.time ?? null,
    };
  }

  if (postType !== 'message') return { kind: 'ignore', reason: `post_type=${postType}` };

  const eventSelfId = raw.self_id != null ? String(raw.self_id) : '';
  if (selfId && eventSelfId && eventSelfId !== selfId) {
    return { kind: 'ignore', reason: 'foreign-self-id' };
  }
  // 防自环：协议端可能把自身消息以普通 message 事件回送（而不只是 message_sent）。
  // 只按平台给出的 user_id 与已知 selfId 精确比较；缺少 selfId 时不做猜测。
  if (selfId && raw.user_id != null && String(raw.user_id) === selfId) {
    return { kind: 'ignore', reason: 'self-message' };
  }

  // 只承认 group / private：discuss/guild/缺失等一律忽略（否则会被当成私聊，
  // 绕过群白名单与 denyGroups，并用错误的会话键发送）。
  const messageType = raw.message_type;
  if (messageType !== 'group' && messageType !== 'private') {
    return { kind: 'ignore', reason: `unsupported-message-type:${messageType ?? 'missing'}` };
  }
  const isGroup = messageType === 'group';
  const peerId = isGroup ? raw.group_id : raw.user_id;
  if (peerId == null) return { kind: 'ignore', reason: 'missing-peer-id' };

  const segments = Array.isArray(raw.message)
    ? raw.message
    : typeof raw.message === 'string' && /\[CQ:(?:reply|at|forward),/u.test(raw.message)
      ? forwardCQSegments(raw.message)
    : typeof raw.raw_message === 'string'
      ? [{ type: 'text', data: { text: raw.raw_message } }]
      : [];

  const forwardParts = isGroup ? extractForwardParts(segments) : null;
  const atList = [];
  const imageFiles = [];
  const mediaMeta = [];
  let text = '';
  let replyTo = null;
  let mentionedSelf = false;
  let mentionedOthers = false;
  for (const seg of segments) {
    const type = seg?.type;
    const data = seg?.data ?? {};
    if (type === 'text') {
      text += String(data.text ?? '');
    } else if (type === 'at') {
      const qq = String(data.qq ?? '');
      atList.push(qq);
      if (selfId && qq === selfId) {
        mentionedSelf = true;
        text += ' ';
      } else {
        mentionedOthers = true;
        text += `@${qq} `;
      }
    } else if (type === 'image') {
      // 先按受保护 scheme 契约保住可下载视觉引用（普通图片、动图、商城表情都可能是图片附件）。
      const ref = imageReference(data);
      if (ref) imageFiles.push(ref);
      // 商城表情只由显式 emoji_id/emoji_package_id 判定（真实 4.18.37 转换无 sub_type）。
      // 数字 sub_type（0=普通、非 0 可能是动图）不构成 mface 语义证据，绝不据此猜测。
      if (hasMarketplaceIds(data)) {
        mediaMeta.push(marketplaceMediaMeta(data));
        text += '[表情]';
      } else if (/^\[(?:动画表情|表情)\]$/u.test(String(data.summary ?? '').trim())) {
        // 收藏的自定义表情：平台在 summary 里显式外显为「[动画表情]」（实测 NapCat：sub_type=1 + summary）。
        // 只认这个平台标注，不从 sub_type/文件名猜。
        mediaMeta.push({ kind: 'sticker', name: '动画表情' });
        text += '[表情]';
      } else {
        text += '[图片]';
      }
    } else if (type === 'reply') {
      // 引用关联使用平台真实回执 ID（含负数/大整数字符串），绝不合成时间戳 ID。
      replyTo = data.id != null ? String(data.id) : null;
    } else if (type === 'json' || type === 'xml') {
      const card = parseCardSegment(type, data);
      text += card ? card.text : (TEXT_PLACEHOLDERS[type] ?? '[卡片]');
    } else {
      // face/mface 统一降级为 [表情]，但保留平台确实给出的安全元数据（id/name/emoji）
      // 供风格上下文使用；平台没给的字段保持缺失，不猜测。
      if (type === 'face') {
        mediaMeta.push(faceMediaMeta(data));
      } else if (type === 'mface') {
        // 直接 mface 段也可能携带可用 url/file：保留视觉附件，别把表情变成纯文本。
        const ref = imageReference(data);
        if (ref) imageFiles.push(ref);
        mediaMeta.push(marketplaceMediaMeta(data, { direct: true }));
      }
      text += TEXT_PLACEHOLDERS[type] ?? `[${type}]`;
    }
  }
  if (!text && typeof raw.raw_message === 'string') text = raw.raw_message;

  const sender = raw.sender ?? {};
  return {
    kind: isGroup ? 'group' : 'private',
    key: conversationKey(isGroup ? 'group' : 'private', String(peerId)),
    selfId: eventSelfId,
    messageId: raw.message_id != null ? String(raw.message_id) : null,
    userId: raw.user_id != null ? String(raw.user_id) : null,
    groupId: isGroup ? String(raw.group_id) : null,
    text: text.trim(),
    rawText: typeof raw.raw_message === 'string' ? raw.raw_message : text,
    atList,
    mentionedSelf,
    mentionedOthers,
    observeOnly: raw.observe_only === true,
    imageFiles,
    ...(forwardParts ? {forwardParts} : {}),
    mediaMeta,
    replyTo,
    nickname: sender.card || sender.nickname || null,
    role: sender.role ?? null,
    time: raw.time ?? null,
  };
}

/** 判断事件是否应投递给 DSH（点名/私聊/白名单群旁观）。 */
export function shouldDeliver(event, allow = {}) {
  if (event.kind === 'private') return true;
  if (event.kind !== 'group') return false;
  if (event.mentionedSelf) return true;
  return Array.isArray(allow.lurkGroups) && allow.lurkGroups.includes(event.groupId);
}
