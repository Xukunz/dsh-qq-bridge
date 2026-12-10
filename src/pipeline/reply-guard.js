// 外部引擎回复的兜底检查。
// 线上 2026-11-25：群里在聊咖啡，Claude 路径凭空发出一句「Opus 5.5」（原始输出没留存，复现 6 次均正常）。
// 整条回复只是一个模型/型号名，且群友并没在聊模型时，这不是群聊内容，按静默处理。
const ENGINE_NAME = /^(?:claude[\s-]*)?(?:opus|sonnet|haiku|fable|mythos)(?:[\s-]*\d+(?:[.-]\d+)?)?$|^(?:gpt|codex|deepseek)[\s-]*[\w.]*(?:\s+(?:sol|astra|flash|pro))?$|^(?:gemini[\s-]*(?:\d+(?:[.-]\d+)?)?[\s-]*(?:neon|carbon|argon|hydrogen|pro|flash)?(?:[\s-]*(?:low|medium|high|xhigh))?|antigravity)$/iu;
const ABOUT_MODELS = /模型|\bai\b|claude|opus|sonnet|haiku|gpt|codex|deepseek|gemini|antigravity|neon|carbon|argon|hydrogen|哪个|什么|谁/iu;

export function looksLikeEngineArtifact(reply, question = '') {
  const t = String(reply ?? '').trim();
  return t.length > 0 && t.length <= 40 && ENGINE_NAME.test(t) && !ABOUT_MODELS.test(String(question ?? ''));
}

// 模型把推理过程当正文输出（线上 2026-11-25 多次，Claude CLI 的 result）：
//   「ⓘ5🐔 said "wc" after I said ... Could reply or silence. ... I'll go with a short line.」（整段都是推理）
//   「ʼ�37 for 麻辣烫 counted as hot pot base. Reply short.\n\n37？锅底是金子做的吧\n你夹了多少肉」（推理段 + 空行 + 真回复）
//   「州 You are the group chat persona. Reply to "10.5暴击19爆伤" — an ...」
// 共同特征：开头一个杂字符或乱码，接一段英文自言自语，用空行和真正的回复隔开。
const META_WORDS = /\b(?:reply|replies|respond|silence|sticker|candidate|emoji|persona|maybe|could|should|i'?ll|i will|let me|go with|avoid|said|short line|the user|context|tone|forced|keep it)\b/giu;
const STRONG_META = /\b(?:reply|respond|silence|sticker|persona|the user|i'?ll|let me|go with|keep it short)\b/iu;
const count = (t, re) => (String(t).match(re) ?? []).length;
const latinOf = (t) => count(t, /[A-Za-z]/g);
const cjkOf = (t) => count(t, /[㐀-鿿]/gu);

/** 一段文字是不是「英文为主的自言自语」。 */
function reasoningParagraph(p) {
  const t = String(p ?? '').trim();
  if (!t) return false;
  const latin = latinOf(t), cjk = cjkOf(t);
  const oddStart = /^[^\p{Script=Han}\p{Letter}\p{Number}\s"'“「（(<]/u.test(t) || /^[ʰ-˿①-⓿�]/u.test(t) || t.includes('�');
  if (latin < 12 || latin < cjk * 2) return false;
  const hits = new Set((t.match(META_WORDS) ?? []).map((w) => w.toLowerCase()));
  return oddStart || STRONG_META.test(t) || hits.size >= 2;
}

export function looksLikeReasoningLeak(reply) {
  const t = String(reply ?? '');
  const latin = latinOf(t), cjk = cjkOf(t);
  if (latin < 20 || latin < cjk * 2) return false;
  const hits = new Set((t.match(META_WORDS) ?? []).map((w) => w.toLowerCase()));
  return STRONG_META.test(t) || hits.size >= 2;
}

/**
 * 去掉开头的推理段落（以空行分隔）和乱码字符；返回 {text, stripped}。
 * 全部是推理时 text 为空，由调用方重新生成或保持沉默。
 */
export function stripReasoningPreamble(reply) {
  const raw = String(reply ?? '');
  const paragraphs = raw.split(/\n\s*\n/u);
  let drop = 0;
  if (paragraphs.length > 1) while (drop < paragraphs.length && reasoningParagraph(paragraphs[drop])) drop += 1;
  let text = paragraphs.slice(drop).join('\n\n').replace(/�/gu, '').trim();
  if (drop === 0 && looksLikeReasoningLeak(text)) text = '';
  return {text, stripped: drop > 0 || text !== raw.trim()};
}
