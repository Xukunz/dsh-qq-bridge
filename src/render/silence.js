// 静默协议解析：人设要求"确定不需要回复时严格输出 <SILENCE>"（见 persona 的「静默协议」）。
//
// 桥接必须把它当成**控制标记**而不是聊天内容：
//   · 只输出标记 → 整条不发；
//   · 标记混在正文里 → 去掉标记后正常发送（避免把尖括号泄漏到群里）；
//   · 兼容大小写、全角括号、代码块包裹（模型偶发会加引号/反引号）。
const MARKER = /<[ \t]*SILENCE[ \t]*>|【[ \t]*SILENCE[ \t]*】|\[[ \t]*SILENCE[ \t]*\]/gi;

/** 是否"整条只有静默标记"（允许空白/引号/反引号/句号包裹）。 */
export function isSilenceOnly(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return false;
  const stripped = raw
    .replace(/^[`'"“”‘’\s]+|[`'"“”‘’\s]+$/g, '')
    .replace(/[。.！!]+$/g, '')
    .trim();
  return MARKER.test(stripped) && stripped.replace(MARKER, '').trim() === '';
}

/**
 * 处理一条准备发出的文本。
 * @returns {{silent:boolean, text:string}} silent=true 表示整条不发送；否则 text 为可发送内容
 */
export function applySilence(text) {
  const raw = String(text ?? '');
  if (raw.trim().length === 0) return { silent: false, text: '' };
  if (isSilenceOnly(raw)) return { silent: true, text: '' };
  const cleaned = raw.replace(MARKER, '').replace(/[ \t]{2,}/g, ' ').trim();
  if (cleaned.length === 0) return { silent: true, text: '' };
  return { silent: false, text: cleaned };
}
