// 报错话术（api-spec §11.3 / R3 的"后台报错要有合适语气"）：
//   错误码 → 归类 → 从模板里选一句 **符合人设** 的话，附上"下一步能做什么"。
//
// 三条硬规则（写进用例）：
//   ① **不泄漏内部**：路径、令牌、HTTP 状态、堆栈、错误码原文都不出现在群里；
//   ② **不撒谎**：不把失败说成成功，也不编造"正在重试中"（除非确实会重试）；
//   ③ **不摆烂**：任何错误都要给出一个用户可执行的动作（换说法/稍后再试/找管理）。
// 人设只影响"怎么说"，不影响"说什么"——分类与动作来自错误表的确定性映射。
import { BridgeError, ERRORS, isRetriableForRead } from '../errors.js';

/**
 * 分类与"是否可重试"**派生自 errors.js**（§9 唯一真相源），不再各写一套：
 *   retry 'yes' → transient（稍后再试）；'read' → read-only 可重试；'no' → 非 transient。
 * 这样"用户看到的可重试性"与"桥接内部的重试策略"永远一致（G5/P6 复核指出旧实现有 5 处不一致）。
 */
export function categoryOf(code) {
  const entry = ERRORS[code];
  const retry = entry?.retry;
  if (retry === 'yes' || retry === 'read') return 'transient';
  if (/^(BACKEND_|SEND_|ONEBOT_)/.test(code)) return 'upstream';
  if (/^(PERMISSION|COMMAND|SENSITIVE)/.test(code)) return 'policy';
  return 'internal';
}

export function retriableOf(code) {
  const entry = ERRORS[code];
  if (entry) return entry.retry === 'yes' || entry.retry === 'read';
  return false;
}

/** 错误分类：给话术与重试策略用（与 §9 错误表一一对应）。 */
export const ERROR_VOICE = Object.freeze({
  BACKEND_TIMEOUT: { category: 'transient', retriable: true, action: '再问一次', say: ['我刚去后台翻数据，翻到一半卡住了，你再说一遍我立刻重来。', '后台那边有点慢，这条我暂时没捞上来——再来一次试试？'] },
  BACKEND_UNREACHABLE: { category: 'transient', retriable: true, action: '稍后再试', say: ['后台这会儿联系不上，像掉线了……过一会儿再喊我。', '数据那边没接上，我先记着这事，等一下你再问我一次。'] },
  BACKEND_401: { category: 'config', retriable: false, action: '找管理', say: ['我这边钥匙不对，查不了东西了——得让主人看一下后台配置。'] },
  BACKEND_404: { category: 'config', retriable: false, action: '找管理', say: ['后台的查询口子没开，我现在没法替你翻数据，麻烦主人开一下。'] },
  BACKEND_EMPTY: { category: 'upstream', retriable: false, action: '换个说法', say: ['我问了，但那边一句话都没回……你换个说法我再试试？'] },
  BACKEND_IMAGE_UNRESOLVED: { category: 'upstream', retriable: false, action: '换命令', say: ['数据出来了，但图我没能取到，换张图或者换个命令试试。'] },
  COMMAND_NOT_ALLOWED: { category: 'policy', retriable: false, action: '换个问法', say: ['这个命令我这边不让跑，你换个问法——查数据的那种我最熟。'] },
  PERMISSION_DENIED: { category: 'policy', retriable: false, action: '别问了', say: ['这种带账号、登录、绑定的事我不碰的，别为难我啦。'] },
  DSH_UNREACHABLE: { category: 'transient', retriable: true, action: '稍后再试', say: ['我脑子刚才短了一下路……缓一下再跟我说一句。'] },
  DSH_PROTOCOL_MISMATCH: { category: 'internal', retriable: false, action: '找管理', say: ['我这边的接口对不上了，是配置问题，得让主人看一眼。'] },
  DSH_SESSION_LIMIT: { category: 'internal', retriable: false, action: '找管理', say: ['群太多了，我有点转不过来，让主人给我松松绑。'] },
  SEND_FAILED: { category: 'transient', retriable: true, action: '稍后再试', say: ['话到嘴边没发出去，你等一下我再说。'] },
  SENSITIVE_BLOCKED: { category: 'policy', retriable: false, action: '换个说法', say: ['这话我说不出口，换个说法行不行。'] },
  UNKNOWN: { category: 'internal', retriable: false, action: '找管理', say: ['我这边出了点小状况，让主人看一眼日志吧。'] },
});

/** 从任意异常里取错误码：认 §9 表（不只是话术表），不认识才 UNKNOWN（终审 F-3）。 */
export function codeOf(err) {
  if (!err) return 'UNKNOWN';
  const code = err instanceof BridgeError ? err.code : err.code;
  if (typeof code === 'string' && (ERRORS[code] || ERROR_VOICE[code])) return code;
  return 'UNKNOWN';
}

/**
 * 人设语气 → 选词策略（只影响选词，不改变事实）。
 * 注意：人设主本明确要求"查询失败时不要加多余的旁白"（persona.md「别把每句话都做成演出」），
 * 所以默认**不加后缀**；只有闲聊场景才用后缀（由调用方传 `chitchat: true`）。
 */
export function voiceProfile(cues = {}, { chitchat = false } = {}) {
  const tone = new Set(cues.tone ?? []);
  if (chitchat && (tone.has('嘴贫') || tone.has('松弛'))) return { prefix: '', suffix: '（别急，我还在。）', casual: true };
  return { prefix: '', suffix: '', casual: tone.has('嘴贫') || tone.has('松弛') };
}

/**
 * 生成群里要说的话。
 * @param {{err?:any, code?:string, persona?:{cues?:object}, context?:{command?:string, attempt?:number}, pickIndex?:number}} args
 * @returns {{text:string, code:string, category:string, retriable:boolean, action:string}}
 */
export function buildErrorVoice(args = {}) {
  const requested = args.code ?? codeOf(args.err);
  // 没有专用模板的错误码：按 errors.js 的分类给一句通用人话（**不再一律 UNKNOWN**）。
  // 复核 R-4 指出：先前只有测试调用的 voiceFor() 有这个能力，生产路径仍回落 UNKNOWN
  // 并把 RATE_LIMITED/QUEUE_OVERFLOW 这类"可重试"说成不可重试。
  if (requested && requested !== 'UNKNOWN' && !ERROR_VOICE[requested]) {
    return voiceFor(requested);
  }
  const code = ERROR_VOICE[requested] ? requested : 'UNKNOWN';
  const entry = ERROR_VOICE[code];
  const cues = args.persona?.cues ?? {};
  const profile = voiceProfile(cues, { chitchat: args.chitchat === true });
  const variants = entry.say;
  const index = args.pickIndex ?? Math.abs(hash(`${code}:${args.context?.command ?? ''}`)) % variants.length;
  let text = variants[index % variants.length];
  if (profile.suffix && !text.endsWith(profile.suffix)) text = `${text}${profile.suffix}`;
  // 内部信息兜底：即便模板写错也不允许出现这些形态
  text = scrub(text);
  // 分类/可重试以 errors.js 为准（模板里写的只当文案归属，不再当契约）
  const known = Boolean(ERRORS[code]);
  return {
    text,
    code,
    category: known ? categoryOf(code) : entry.category,
    retriable: known ? retriableOf(code) : entry.retriable,
    action: entry.action,
  };
}

const FORBIDDEN = [
  /https?:\/\/\S+/gi,            // URL
  /\/[\w./-]{3,}/g,              // 绝对路径
  /\b(sk|ghp|eyJ)[\w-]{8,}/gi,   // 令牌形态
  /\b(401|403|404|500|502|503)\b/g, // HTTP 状态
  /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|AbortError/g,
  /[A-Z_]{4,}_(?:ERROR|FAILED|TIMEOUT|UNREACHABLE)/g, // 错误码原文
];

/** 清掉内部细节（防御性：模板本身已经不含这些）。 */
export function scrub(text) {
  let out = String(text ?? '');
  for (const re of FORBIDDEN) out = out.replace(re, '');
  return out.replace(/\s{2,}/g, ' ').trim();
}

/** 没有专用模板的错误码 → 按分类给一句通用人话（保证 23 个码都不会说 UNKNOWN）。 */
export const FALLBACK_BY_CATEGORY = Object.freeze({
  transient: '这事儿有点卡住了，你再说一遍我立刻重试。',
  upstream: '后台那边没给我结果，换个说法或者过会儿再问我。',
  policy: '这个我这边不答应做，换个问法吧。',
  internal: '我这边出了点状况，让主人看一眼日志。',
});

/**
 * 任何 §9 里的错误码都能生成一句人话（有专用模板用模板，没有就按分类兜底）。
 * `buildErrorVoice` 对它做了委托，所以**生产路径**也走这里。
 */
export function voiceFor(code) {
  if (ERROR_VOICE[code]) return buildErrorVoice({ code });
  const category = categoryOf(code);
  return {
    text: scrub(FALLBACK_BY_CATEGORY[category] ?? FALLBACK_BY_CATEGORY.internal),
    code,
    category,
    retriable: retriableOf(code),
    action: retriableOf(code) ? '稍后再试' : '换个说法',
  };
}

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h | 0;
}

/** 供 selftest/用例使用：所有模板都必须通过内部信息清洗检查。 */
export function auditTemplates() {
  const problems = [];
  for (const [code, entry] of Object.entries(ERROR_VOICE)) {
    for (const say of entry.say) {
      if (scrub(say) !== say.trim()) problems.push(`${code}: 模板含内部信息形态 →「${say}」`);
      if (say.length > 80) problems.push(`${code}: 模板过长（${say.length} 字）→「${say}」`);
    }
    if (!entry.action) problems.push(`${code}: 缺少用户可执行动作`);
  }
  return problems;
}
