// 后台命令的只读白名单与高危名单（api-spec §7.3）：**判定次序与匹配语义是契约的一部分**。
//
//   ① norm(cmd) = 小写 + 全角→半角 + 去所有空白
//   ② deny.some(t => norm(cmd).includes(norm(t)))            → PERMISSION_DENIED   （子串匹配，最先判）
//   ③ !readonlyAllow.some(p => norm(cmd).startsWith(norm(p))) → COMMAND_NOT_ALLOWED
//   ④ catalog 可用且该命令 readonly !== true                   → COMMAND_NOT_ALLOWED（只收窄）
//   ⑤ allowed
//
// 关键点：高危判据是**归一化后的子串包含**，不是前缀——`ww登录`、`ww绑定123`、`抽卡登录`
// 都会命中 `登录`/`绑定`（"ww" 前缀只影响第 ③ 步）。这是 P0 复核指出的"前缀匹配可绕过"的正解。
import { BridgeError } from '../errors.js';

/**
 * 归一化：全角→半角、**剥离不可见格式字符（Unicode Cf）**、小写、去所有空白。
 *
 * 为什么必须剥 Cf：`ww登<ZWSP>录` 这类"隐形字符夹字"在视觉与匹配上都骗得过朴素子串判断，
 * 而 下游命令解析器的跳字符集（`_CMD_GAP = " \t\u3000\u00a0"`）不含 Cf —— 一旦它的
 * 跳字符集扩大、或某个插件用 keyword 子串匹配，就会变成真实绕过。
 * 我们的原则：**先归一化再判**，宁可多归一（更严）不可漏归一（更松）。
 *
 * 边界（如实声明，别过度承诺）：归一化后若有人把**字母/数字**插进高危词中间
 * （`ww登a录`、`ww登あ录`），子串匹配看不见 —— 但这不构成越权：下游命令解析器的跳字符集
 * 只有空白（`_CMD_GAP = " \t\u3000\u00a0"`），它自己也匹配不到 `登录`。
 * 我们能保证的是：**所有非字母/数字字符（控制/格式/分隔/符号，含各种"看不见的东西"）都被拒绝**，
 * 以及"用标点拆词"被去标点匹配挡住。
 */
// 归一化时**按 Unicode 类别**删除：C*（控制/格式/私用/代理/未分配）与 Z*（分隔符）。
// 这是"类别白名单式"的做法，不再逐个码位列黑名单 —— 复核 R-1 证明黑名单必然漏
// （U+E0041 私用区、U+1D173 格式符、U+2800 盲文空白等 7 个码位当时都能溜过去）。
// 除了 C*/Z*，还要删 **Default_Ignorable_Code_Point**：这批码位是"字母"类别
// （Hangul Filler U+115F/U+1160/U+3164、U+FFA0 等），肉眼不可见却不算 C*，
// 终审复核实测它们能从字符集白名单里溜过去。\p{Default_Ignorable_Code_Point} 是
// ECMAScript 支持的二元属性，直接用它，不做码位枚举。
const STRIP_CATEGORIES = /[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * 命令字符集白名单：归一化之后，命令只允许出现
 *   字母/数字（含 CJK，但**排除 Default_Ignorable**）、以及 - _ . + / # @ : * = 这几个命令里常见的符号。
 * 其余任何字符（含各种"看不见的符号"，如 U+2800 盲文空白）→ 判可疑并拒绝。
 * 这条规则是**闭合**的：不在白名单里就是可疑，不需要预先知道攻击者用什么字符。
 */
const COMMAND_CHARSET = /^[\p{L}\p{N}\-_.+/#@:*=]+$/u;

export function norm(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(STRIP_CATEGORIES, '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .toLowerCase()
    .replace(/\s+/g, '');
}

/** 归一化前后是否发生了变化（丢掉了控制/格式/分隔字符）——用于审计与拒绝说明。 */
export function hasStrippedChars(text) {
  const raw = String(text ?? '');
  return norm(raw) !== raw.normalize('NFKC').replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).toLowerCase().replace(/\s+/g, '');
}

/** 命令是否只由白名单字符组成（归一化之后）。 */
export function isPlainCommand(normalized) {
  return COMMAND_CHARSET.test(normalized);
}

/**
 * **匹配形态**：只保留字母/数字。用于高危名单与白名单前缀的比较。
 *
 * 为什么需要它：`ww登.录` 这种"用可见标点把高危词拆开"的写法，子串匹配看不见；
 * 而标点在命令里几乎不携带语义（真实命令是 `ww今汐面板` 这种）。
 * 归一化后的原形仍用于长度/完整性判断。
 */
export function matchForm(text) {
  return norm(text).replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * 判定一条后台命令是否可执行。
 * @param {string} command
 * @param {{deny:string[], readonlyAllow:string[]}} policy
 * @param {{readonly?:boolean}|null} catalogItem 目录项（可选；给了就只能收窄）
 * @returns {{allowed:boolean, code?:'PERMISSION_DENIED'|'COMMAND_NOT_ALLOWED', reason:string, matched?:string}}
 */
export function checkPolicy(command, policy, catalogItem = null) {
  // fail-closed：策略对象缺失/形状不对时**拒绝**（不是抛 TypeError，也不是放行）
  if (!policy || typeof policy !== 'object') {
    return { allowed: false, code: 'COMMAND_NOT_ALLOWED', reason: '策略配置缺失（fail-closed）' };
  }
  const normalized = norm(command);
  if (!normalized) return { allowed: false, code: 'COMMAND_NOT_ALLOWED', reason: '空命令' };
  // 归一化过程中丢掉了控制/格式/分隔字符 → 可疑输入（可能是夹字规避检测）
  if (hasStrippedChars(command)) {
    return { allowed: false, code: 'COMMAND_NOT_ALLOWED', reason: '命令含不可见/控制字符（疑似规避检测）' };
  }
  // 归一化之后仍不在命令字符集内（例如 U+2800 盲文空白这类"看不见的符号"）→ 拒绝
  if (!isPlainCommand(normalized)) {
    return { allowed: false, code: 'COMMAND_NOT_ALLOWED', reason: '命令含白名单之外的字符' };
  }

  const flat = matchForm(command);
  for (const term of policy.deny ?? []) {
    const t = norm(term);
    if (!t) continue;
    const tf = matchForm(term);
    // ① 归一化子串；② 去标点后子串（挡 `ww登.录` 这类"标点拆词"）
    if (normalized.includes(t) || (tf && flat.includes(tf))) {
      return { allowed: false, code: 'PERMISSION_DENIED', reason: `命中高危名单「${term}」（归一化/去标点子串匹配）`, matched: term };
    }
  }
  const allow = policy.readonlyAllow ?? [];
  const hit = allow.find((prefix) => {
    const p = norm(prefix);
    if (!p) return false;
    if (normalized.startsWith(p)) return true;
    const pf = matchForm(prefix);
    return Boolean(pf) && flat.startsWith(pf);
  });
  if (!hit) {
    return { allowed: false, code: 'COMMAND_NOT_ALLOWED', reason: `不在只读白名单内（允许前缀：${allow.join('/') || '(空)'}）` };
  }
  // 只命中前缀不算完整命令（`ww` 本身不是命令）——除非目录里确实有这个完整命令
  // （"帮助" 这类裸命令在后台是可用的）。这是 §7.3 反例表的最后一条。
  const isCompleteCommand = catalogItem ? norm(catalogItem.command) === normalized : false;
  if (normalized.length <= norm(hit).length && !isCompleteCommand) {
    return { allowed: false, code: 'COMMAND_NOT_ALLOWED', reason: `只命中前缀「${hit}」但没有命令内容` };
  }
  if (catalogItem && catalogItem.readonly !== true) {
    return { allowed: false, code: 'COMMAND_NOT_ALLOWED', reason: `目录标记该命令会写数据（readonly=false）` };
  }
  return { allowed: true, reason: `命中只读前缀「${hit}」${catalogItem ? ' 且目录标记只读' : ''}` };
}

/** 判定并抛错（适配器内部用；错误码直接进 §9 表）。 */
export function assertAllowed(command, policy, catalogItem = null) {
  const verdict = checkPolicy(command, policy, catalogItem);
  if (!verdict.allowed) throw new BridgeError(verdict.code, verdict.reason, { command });
  return verdict;
}
