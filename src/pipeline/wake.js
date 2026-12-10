// 唤醒词/名字前缀识别：群里很多人不 @，而是直接打「大肥鱼查一下…」。
//
// 规则（宁可少剥，不要误伤）：
//   · 只剥**开头**的机器人名字（配置 wake.botNames，如 大肥鱼/大肥/肥鱼），连续剥最多 3 次；
//   · 名字后面必须是这些连接词/动词之一才认定"在叫机器人"：空白、查/看/帮/问/求/来/给/说/在吗/你好……
//     避免把「大肥鱼真好吃」当成命令；
//   · 命中则 addressed=true（等价于被 @），并返回剥掉名字后的文本用于路由/提示词。
import { BridgeError } from '../errors.js';

export const DEFAULT_BOT_NAMES = Object.freeze(['大肥鱼', '大肥', '肥鱼']);
const CONNECTORS = /^[\s,，:：!！?？、~～-]*(在吗|在不在|你好|您好|哈喽|hello|hi|查|查询|看看|看下|看一下|看看|帮|帮忙|问|求|给我|来|说|讲|报|搜|找|聊|陪我|出来)/i;

/**
 * @param {string} text 原始消息文本
 * @param {{botNames?:string[]}} opts
 * @returns {{text:string, addressed:boolean, matched:string|null}}
 */
export function stripWake(text, opts = {}) {
  const names = (opts.botNames ?? DEFAULT_BOT_NAMES).filter((n) => typeof n === 'string' && n.length > 0);
  let rest = String(text ?? '');
  let addressed = false;
  let matched = null;
  for (let round = 0; round < 3; round += 1) {
    const trimmed = rest.replace(/^[\s,，:：!！?？、~～-]+/, '');
    const hit = names.find((name) => trimmed.toLowerCase().startsWith(name.toLowerCase()));
    if (!hit) break;
    const after = trimmed.slice(hit.length);
    // 名字后必须紧跟连接词/命令动词、或另一个名字、或命令前缀（ww/sr/nte/帮助），
    // 或只剩标点空白（"大肥鱼在吗"）；否则视为普通词（「大肥鱼真好吃」不算）
    const tail = after.trimStart();
    const strippedTail = tail.replace(/^[\s,，:：!！?？、~～-]+/, '');
    const nextName = names.some((name) => strippedTail.toLowerCase().startsWith(name.toLowerCase()));
    const commandLike = /^[a-zA-Z0-9]/.test(strippedTail)
      || /^(帮助|面板|查询|评分|排行|uid|我的)/i.test(strippedTail);
    const isWake = tail.length === 0 || CONNECTORS.test(after) || nextName || commandLike;
    if (!isWake) break;
    addressed = true;
    matched = hit;
    rest = after;
  }
  if (!addressed) return { text: String(text ?? ''), addressed: false, matched: null };
  return { text: rest.replace(/^[\s,，:：!！?？、~～-]+/, '').trimStart(), addressed: true, matched };
}

/** 供配置校验复用：名字列表要去重、限长。 */
export function normalizeBotNames(list) {
  if (list === undefined || list === null) return [...DEFAULT_BOT_NAMES];
  if (!Array.isArray(list)) throw new BridgeError('CONFIG_INVALID', 'wake.botNames 必须是字符串数组');
  const names = [...new Set(list.map((v) => String(v).trim()).filter(Boolean))].slice(0, 8);
  if (names.some((n) => n.length > 16)) throw new BridgeError('CONFIG_INVALID', 'wake.botNames 单个名字最长 16 字');
  return names;
}
