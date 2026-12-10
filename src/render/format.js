// QQ 出站文本格式化（api-spec §11.1）：
//   · 去掉会破坏 QQ 渲染或泄漏内部信息的形态（CQ 码、Markdown 表格/标题、代码块围栏、控制字符）
//   · 超长按句子边界切成多条（默认 ≤450 字），条数有上限，截断处给省略号
//   · **不改变事实内容**：只做格式清洗，不改写、不删句子（除非超长截断）
export const DEFAULT_FORMAT = Object.freeze({
  maxLength: 450,
  maxMessages: 4,
  ellipsis: '…',
});

/** 去掉 CQ 码与控制字符（CQ 码是 OneBot 的注入面，模型不该能构造它）。 */
export function stripCqCodes(text) {
  return String(text ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/\[CQ:[^\]]*\]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

/** Markdown → 纯文本（QQ 不渲染 Markdown，留着只会让群里出现一堆符号）。 */
export function markdownToPlain(text) {
  return String(text ?? '')
    .replace(/```[a-zA-Z0-9_-]*\n?/g, '')       // 代码块围栏（去掉后由 normalizeWhitespace 收掉空行）
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')          // 标题
    .replace(/^\s{0,3}>\s?/gm, '')               // 引用
    .replace(/\*\*([^*]+)\*\*/g, '$1')           // 粗体
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2')   // 斜体
    .replace(/`([^`]+)`/g, '$1')                 // 行内代码
    .replace(/^\s*\|.*\|\s*$/gm, (row) => row.replace(/\|/g, ' ').trim()) // 表格行
    .replace(/^\s*[-:| ]{3,}\s*$/gm, '')         // 表格分隔行
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1（$2）'); // 链接
}

/** 归一化空白：去掉行尾空格，压缩连续空行（最多保留 1 个空行）。 */
export function normalizeWhitespace(text) {
  return String(text ?? '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 一步到位的内容清洗。 */
export function sanitize(text) {
  return normalizeWhitespace(markdownToPlain(stripCqCodes(text)));
}

/**
 * 按句子边界切分，保证每条 ≤ maxLength。
 * @returns {string[]}
 */
export function splitForQQ(text, opts = {}) {
  const { maxLength, ellipsis } = { ...DEFAULT_FORMAT, ...opts };
  const clean = sanitize(text);
  if (!clean) return [];
  if (clean.length <= maxLength) return [clean];
  const chunks = [];
  let rest = clean;
  while (rest.length > maxLength) {
    // 优先在句末标点处断（中英文都认），其次在空格，最后硬断。
    const window = rest.slice(0, maxLength);
    let cut = -1;
    for (const re of [/[。！？!?；;]\s*/g, /\n+/g, /[，,、]\s*/g, /\s+/g]) {
      const matches = [...window.matchAll(re)];
      if (matches.length > 0) {
        cut = matches[matches.length - 1].index + matches[matches.length - 1][0].length;
        break;
      }
    }
    if (cut <= 0) cut = maxLength;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/**
 * 渲染一次回复：清洗 → 切分 → 截断到条数上限。
 * @returns {{messages:string[], truncated:boolean, droppedChars:number}}
 */
export function renderReply(text, opts = {}) {
  const cfg = { ...DEFAULT_FORMAT, ...opts };
  const chunks = splitForQQ(text, cfg);
  if (chunks.length <= cfg.maxMessages) return { messages: chunks, truncated: false, droppedChars: 0 };
  const kept = chunks.slice(0, cfg.maxMessages);
  const droppedChars = chunks.slice(cfg.maxMessages).join('').length;
  kept[kept.length - 1] = `${kept[kept.length - 1]}${cfg.ellipsis}`;
  return { messages: kept, truncated: true, droppedChars };
}
