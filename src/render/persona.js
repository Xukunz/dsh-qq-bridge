// 人设加载（api-spec §11.2）：主本缺失时用 fallback，两者都缺 → **fail-closed**。
//
// 为什么要 fail-closed：人设是"发到群里的话"的语气与边界来源。静默用空人设会导致
// 机器人在群里说出不符合人设、甚至越界的话；宁可启动失败，也不要带着空人设上线。
import fs from 'node:fs';
import path from 'node:path';
import { BridgeError } from '../errors.js';

export const DEFAULT_PERSONA_FALLBACK = '../persona/鲸鱼娘/persona.md';
/** 人设里出现这些词就说明"风格线索"齐了（用于自检，不参与生成）。 */
export const STYLE_CUES = ['语气', '风格', '称呼', '口癖', '不要', '禁止'];

/**
 * @param {{file?:string, fallbackFile?:string, cwd?:string, maxBytes?:number, fsImpl?:object}} opts
 * @returns {{text:string, source:string, bytes:number, cues:object}}
 */
export function loadPersona(opts = {}) {
  const {
    file, fallbackFile = DEFAULT_PERSONA_FALLBACK, cwd = process.cwd(), maxBytes = 256 * 1024, fsImpl = fs,
  } = opts;
  const tried = [];
  for (const [label, candidate] of [['primary', file], ['fallback', fallbackFile]]) {
    if (!candidate) continue;
    const resolved = path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate);
    tried.push(`${label}:${resolved}`);
    let raw;
    try {
      raw = fsImpl.readFileSync(resolved, 'utf8');
    } catch {
      continue;
    }
    if (raw.length > maxBytes) {
      throw new BridgeError('CONFIG_INVALID', `人设文件过大（${raw.length} > ${maxBytes} 字节）：${resolved}`);
    }
    if (raw.trim().length === 0) {
      throw new BridgeError('CONFIG_INVALID', `人设文件为空：${resolved}`);
    }
    return { text: raw, source: resolved, bytes: raw.length, cues: extractCues(raw) };
  }
  throw new BridgeError('PERSONA_MISSING', `人设主本与兜底都读不到（尝试过 ${tried.join(' / ')}）`);
}

/** 从人设正文提取结构化风格线索（给错误话术与自检用）。 */
export function extractCues(text) {
  const cues = { hasStyleSection: false, hasForbiddenSection: false, hasBrevityHint: false, tone: [] };
  const lines = String(text).split('\n');
  for (const line of lines) {
    if (/语气|风格|口癖|说话/.test(line) && line.length > 4) cues.hasStyleSection = true;
    if (/不要|禁止|不能|避免/.test(line)) cues.hasForbiddenSection = true;
    if (/字|简短|别啰嗦|一句/.test(line) && /长度|字以内|简短|一句/.test(line)) cues.hasBrevityHint = true;
  }
  for (const word of ['松弛', '嘴贫', '傲娇', '认真', '简洁', '可爱', '冷静']) {
    if (text.includes(word)) cues.tone.push(word);
  }
  cues.cueCoverage = STYLE_CUES.filter((c) => text.includes(c)).length / STYLE_CUES.length;
  return cues;
}

/** 取人设的前 N 字符做提示词注入（preset 的 persona.prefix 另有一段简短版）。 */
export function personaDigest(text, maxChars = 4000) {
  const head = String(text).slice(0, maxChars);
  return head.length < String(text).length ? `${head}\n…（人设其余部分已在会话预设中）` : head;
}
