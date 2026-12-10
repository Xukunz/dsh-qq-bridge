// 置信度打分（api-spec §10.1）：**逐候选、互不依赖**的基础分。
//
// 两步法（v0.2 曾写成"score 里含 margin"导致自指）：
//   第 1 步（本模块）：base = clamp01(Σ w_i · part_i + contextBoost · 域一致)
//   第 2 步（decide.js）：排序 → margin = top1.base - top2.base → score = clamp01(base - penalty·(1-margin))
import { normalize } from './catalog.js';

/**
 * **通用词**（泛词）：单独命中不足以判"字面吻合"（G2 复核 P4-2 实测 `sr面板` 仅凭「面板」
 * 就对任意含"面板"的句子拿到 1.0，进而在跨域比较句里误判 L1）。
 * 判据：这些词出现在命令里、但**不携带命令身份**（几乎每个域都有）。
 */
export const GENERIC_TOKENS = new Set(['面板', '帮助', '数据', '查询', '菜单', 'uid', '我的', '命令', '用法']);

/** 默认权重（api-spec §10.1）。改这里就必须同步文档。 */
export const WEIGHTS = Object.freeze({
  aliasExact: 0.45,
  keywordCoverage: 0.25,
  editSimilarity: 0.15,
  slotCompleteness: 0.10,
  exampleSimilarity: 0.05,
});

export function levenshtein(a, b) {
  const s = String(a);
  const t = String(b);
  if (s === t) return 0;
  if (s.length === 0) return t.length;
  if (t.length === 0) return s.length;
  let prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= t.length; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[t.length];
}

/** 1 - 归一化编辑距离（按较长串长度归一）。 */
export function editSimilarity(a, b) {
  const s = normalize(a);
  const t = normalize(b);
  if (!s || !t) return 0;
  const max = Math.max(s.length, t.length);
  return Math.max(0, 1 - levenshtein(s, t) / max);
}

/** 字符 bigram Dice 系数。 */
export function bigramDice(a, b) {
  const grams = (text) => {
    const s = normalize(text);
    const out = new Set();
    for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
    if (out.size === 0 && s.length === 1) out.add(s);
    return out;
  };
  const A = grams(a);
  const B = grams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let overlap = 0;
  for (const g of A) if (B.has(g)) overlap += 1;
  return (2 * overlap) / (A.size + B.size);
}

/**
 * 命令专有 token：出现在命令或别名里的关键词（域词如「鸣潮」通常不在命令里，会被过滤掉）。
 * 例：`ww今汐面板` 的 keywords=[鸣潮,面板,今汐] → tokens=[面板,今汐]。
 */
export function commandTokens(item) {
  // 参数化占位符（{role}）不是可匹配的字面 token，必须排除。
  const literal = (v) => typeof v === 'string' && v.length > 0 && !v.includes('{');
  if (Array.isArray(item.tokens) && item.tokens.length > 0) {
    return [...new Set(item.tokens.filter(literal).map(normalize))];
  }
  const cmd = normalize(item.command);
  return [...new Set(item.keywords.filter(literal).map(normalize).filter((k) => k.length >= 1 && cmd.includes(k)))];
}

/**
 * 别名命中分：
 *   1.0 —— 完全相等；**或**命令专有 token 全部出现在文本里且必需槽位已填（自然语序也认，
 *          例如「帮我看看今汐的面板」→ 面板+今汐+role=今汐 → 1.0）
 *   0.6 —— 与命令/别名互为子串（≥2 字）
 *   0   —— 无命中
 */
export function aliasExactScore(text, item, ctx = {}) {
  const t = normalize(text);
  if (!t) return 0;
  let best = 0;
  void best;
  for (const alias of [item.command, ...item.aliases]) {
    const a = normalize(alias);
    if (!a) continue;
    if (t === a) return 1;
    if (a.length >= 2 && (t.includes(a) || a.includes(t))) best = Math.max(best, 0.6);
  }
  const tokens = commandTokens(item);
  if (tokens.length > 0) {
    // 多域歧义（G2 复核 P4-2 的正解）：「鸣潮和星铁的面板哪个好」同时点名两个游戏 →
    // 任何单域命令都不能算"确定"，最多给到子串级别的分。
    const domainsMentioned = textDomains(text, ctx.domainAliases ?? {}, ctx.rolesByDomain ?? {});
    if (domainsMentioned.size >= 2 && item.domain !== 'general') return Math.min(best, 0.6);
    const requiredFilled = item.slots.filter((s) => s.required).every((s) => extractSlot(text, s, item, ctx) !== null);
    const hit = tokens.filter((tok) => t.includes(tok)).length;
    const specificTokens = tokens.filter((tok) => !GENERIC_TOKENS.has(tok));
    const specificHit = specificTokens.some((tok) => t.includes(tok));
    // 全部 token 都是通用词（面板/帮助/…）时，token 规则**永不**给满分：泛词不携带命令身份。
    if (hit === tokens.length && requiredFilled && specificTokens.length > 0 && specificHit) return 1;
    // 参数化命令的"确定"条件（三条任一）：
    //   ① 非通用 token 命中（"深塔"/"排行"这类）；
    //   ② **角色名出现在句子里 且 有任一特征词**（"安可的面板" ✓；"香椿炒蛋怎么做" ✗ ——
    //      只有角色名命中不算，"椿" 会落在 "香椿" 里，这正是 G2 复核 P4-1 的伪造命令来源）；
    //   ③ 句子以域前缀开头（"ww今汐" —— 用户就是在敲命令）。
    // 注意：这里必须把 roles 表传进去，否则角色永远抽不到（曾因此把「安可的面板」判成 L3）
    const roleFromText = item.slots.some((s2) => s2.name === 'role'
      && extractSlot(text, s2, item, { roles: ctx.roles, servers: ctx.servers }) !== null);
    const anyTokenHit = tokens.some((tok) => t.includes(tok));
    const domainPrefixed = /^(ww|sr|nte|yh)/.test(t);
    if (requiredFilled && item.command.includes('{') && (specificHit || (roleFromText && anyTokenHit) || domainPrefixed)) return 1;
    // 部分命中（≥2 个 token 且命中过半）也算很强，但不给满分（留给 L2 让模型判断）
    if (tokens.length >= 2 && hit >= 2 && hit / tokens.length >= 0.5 && requiredFilled) return Math.max(best, 0.85);
  }
  return best;
}

/** 关键词覆盖率：命中数 / 词表大小（词表为空记 0）。 */
export function keywordCoverageScore(text, item) {
  const words = item.keywords.filter((k) => !k.includes('{')); // 占位符不计入覆盖率
  if (words.length === 0) return 0;
  const t = normalize(text);
  const hit = words.filter((k) => t.includes(normalize(k))).length;
  return hit / words.length;
}

/** 槽位填充率：必需槽位中能从文本抽到的比例（无必需槽位记 1）。 */
export function slotCompletenessScore(text, item, ctx = {}) {
  const required = item.slots.filter((s) => s.required);
  if (required.length === 0) return 1;
  const filled = required.filter((s) => extractSlot(text, s, item, ctx) !== null).length;
  return filled / required.length;
}

/** 槽位抽取：pattern 优先；否则按槽位名的内建规则（uid/count/period），role 用目录角色表。 */
/**
 * 目录里 `slot.pattern` 是**外部数据**（导出插件/手工编辑），必须当不可信输入。
 *
 * 教训（复核 R-7）：黑名单式"拒绝嵌套量词/长重复"挡不住 `^(a|a?)+$` 这类**选择式**回溯爆炸，
 * 30 字输入就能把单线程桥接跑满 60s+。因此改为**白名单子集**：只接受
 *   `^` + 一个字符类或 `\d`/`\w` + `{m,n}` + `$`   （如 `^\d{6,10}$`、`^[A-Za-z0-9]{1,32}$`）
 * 其余一律**忽略该 pattern**（退回内建槽位抽取规则），不编译、不执行。
 */
const SAFE_PATTERN = /^\^(?:\[[A-Za-z0-9_\\-]{1,32}\]|\\d|\\w)\{\d{1,3}(?:,\d{1,3})?\}\$$/;

export function isSafeSlotPattern(pattern) {
  return SAFE_PATTERN.test(String(pattern ?? ''));
}

export function extractSlot(text, slot, item, ctx = {}) {
  const raw = String(text ?? '').slice(0, 500); // 输入长度上限（ReDoS 的另一个必要条件）
  const allowSubject = ctx.allowSubject === true;
  const t = normalize(raw);
  if (slot.pattern) {
    // 不安全的正则直接忽略；**安全但没命中**时回退到内建规则（终审 F-4：
    // 先前 pattern 没命中就返回 null，导致 `^\d{6,10}$` 之外的 uid 写法抽不到值）
    if (isSafeSlotPattern(slot.pattern)) {
      try {
        const re = new RegExp(slot.pattern, 'i');
        const m = re.exec(raw) ?? re.exec(t);
        if (m) return m[1] ?? m[0];
      } catch {
        /* 回退内建规则 */
      }
    }
  }
  switch (slot.name) {
    case 'uid': {
      const m = /\d{6,10}/.exec(t);
      return m ? m[0] : (allowSubject && (!ctx.lastDomain || ctx.lastDomain === item.domain) ? ctx.subject?.uid ?? null : null);
    }
    case 'count': {
      const m = /\d{1,3}/.exec(t);
      return m ? m[0] : null;
    }
    case 'period': {
      const m = /(本期|这期|上期|第\d+期)/.exec(raw);
      return m ? m[1] : null;
    }
    case 'role': {
      const roles = ctx.rolesByDomain?.[item.domain] ?? ctx.roles ?? [];
      const matches = [...new Set(roles.filter(role => typeof role === 'string' && role && t.includes(normalize(role))))];
      // A longer catalog name containing a shorter one is one match, not two subjects.
      const hits = matches.filter(role => !matches.some(other => other !== role && normalize(other).includes(normalize(role))));
      if (hits.length > 1) return null;
      if (hits.length === 1) return hits[0];
      const fromCtx = ctx.subject?.role;
      return allowSubject && (!ctx.lastDomain || ctx.lastDomain === item.domain) ? fromCtx ?? null : null;
    }
    case 'server': {
      for (const server of ctx.servers ?? []) if (t.includes(normalize(server))) return server;
      return null;
    }
    default:
      return null;
  }
}

/** 文本里出现的域标记（"鸣潮"/"星铁"/"异环"…）。 */
export function textDomains(text, domainAliases = {}, rolesByDomain = {}) {
  const t = normalize(text);
  const hit = new Set();
  for (const [domain, aliases] of Object.entries(domainAliases)) {
    for (const alias of aliases ?? []) {
      if (alias && t.includes(normalize(alias))) hit.add(domain);
    }
  }
  // 角色名也是域证据（"吟霖"/"长离" 只可能在鸣潮里出现）。
  for (const [domain, roles] of Object.entries(rolesByDomain)) {
    for (const role of roles ?? []) {
      if (role && t.includes(normalize(role))) hit.add(domain);
    }
  }
  return hit;
}

/** 主体槽位是否来自上下文（而不是这句话里）——用于 subjectBoost。 */
export function subjectFilledFromContext(item, ctx = {}) {
  const subject = ctx.subject ?? {};
  if (item.domain && ctx.lastDomain && item.domain !== ctx.lastDomain) return false;
  return item.slots.some((s) => s.required && ((s.name === 'role' && subject.role) || (s.name === 'uid' && subject.uid)));
}

/** 与最相似例句的 Dice 系数。 */
export function exampleSimilarityScore(text, item) {
  if (item.examples.length === 0) return 0;
  return item.examples.reduce((best, ex) => Math.max(best, bigramDice(text, ex)), 0);
}

/**
 * 计算一个候选项的基础分。
 * @returns {{base:number, parts:object}}
 */
/**
 * 参数化命令填充：`ww{role}面板` + 抽到的 role → `ww今汐面板`。
 * 没有抽到必需槽位时返回 null（调用方应把它当作"不可执行"）。
 */
export function fillCommand(item, text, ctx = {}) {
  if (!item.command.includes('{')) return item.command;
  let out = item.command;
  for (const slot of item.slots) {
    const value = extractSlot(text, slot, item, { ...ctx, allowSubject: true });
    if (value == null) {
      if (slot.required) return null;
      continue;
    }
    out = out.replaceAll(`{${slot.name}}`, value);
  }
  return out.includes('{') ? null : out;
}

/** 命令是否与文本完全一致（含参数化填充后的形态）。 */
/**
 * 文本里是否出现了**完整的命令字面**（含参数化填充后的形态）。
 * 返回命中的字面（供 decide 判断"这个字面够不够长"——"椿" 这种单字命中不算，见 P4-1）。
 */
export function matchLiteral(text, item, ctx = {}) {
  const t = normalize(text);
  const candidates = [];
  const filledCommand = fillCommand(item, text, ctx);
  if (filledCommand) candidates.push(filledCommand);
  for (const alias of item.aliases) {
    if (!alias.includes('{')) {
      candidates.push(alias);
      continue;
    }
    let filled = alias;
    for (const slot of item.slots) {
      const value = extractSlot(text, slot, item, ctx);
      if (value == null) {
        filled = null;
        break;
      }
      filled = filled.replaceAll(`{${slot.name}}`, value);
    }
    if (filled && !filled.includes('{')) candidates.push(filled);
  }
  let best = null;
  for (const c of candidates) {
    if (!c) continue;
    const n = normalize(c);
    if (!n) continue;
    if (t === n || t.includes(n)) {
      if (best === null || n.length > best.length) best = c;
    }
  }
  return best;
}

/** 兼容旧签名：是否命中完整命令字面。 */
export function exactCommandMatch(text, item, ctx = {}) {
  return matchLiteral(text, item, ctx) !== null;
}

/** token 命中统计（供 decide 判断"证据是否足够自信执行"）。 */
export function tokenHits(text, item) {
  const t = normalize(text);
  const tokens = commandTokens(item);
  return { hits: tokens.filter((tok) => t.includes(tok)).length, total: tokens.length };
}

export function scoreItem(text, item, ctx = {}) {
  const th = tokenHits(text, item);
  const parts = {
    aliasExact: aliasExactScore(text, item, ctx),
    keywordCoverage: keywordCoverageScore(text, item),
    editSimilarity: Math.max(
      editSimilarity(text, item.command),
      ...item.aliases.map((a) => editSimilarity(text, a)),
      0,
    ),
    slotCompleteness: slotCompletenessScore(text, item, ctx),
    exampleSimilarity: exampleSimilarityScore(text, item),
  };
  const domainMatch = ctx.lastDomain && ctx.lastDomain === item.domain ? 1 : 0;
  const contextBoost = ctx.contextBoost ?? 0;
  const followUpBoost = ctx.lastCommand && ctx.lastCommand === item.command ? (ctx.followUpBoost ?? 0.2) : 0;
  // 角色一致/冲突：跟进句（"面板"）只有主体槽位能给线索时，必须按主体选对命令。
  const subjectRole = ctx.subject?.role ? normalize(ctx.subject.role) : null;
  const roleSlotDeclared = item.slots.some((sl) => sl.name === 'role');
  const itemHasSubjectRole = subjectRole
    ? (roleSlotDeclared && item.command.includes('{role}')) // 参数化命令可以渲染任意角色
      || [item.command, ...item.aliases].some((a) => normalize(a).includes(subjectRole))
    : false;
  const requiresRole = item.slots.some((s) => s.required && s.name === 'role');
  const roleMatchBoost = subjectRole && itemHasSubjectRole ? (ctx.roleMatchBoost ?? 0.25) : 0;
  const roleConflictPenalty = subjectRole && requiresRole && !itemHasSubjectRole ? (ctx.roleConflictPenalty ?? 0.15) : 0;
  const subjectBoost = subjectFilledFromContext(item, ctx) ? (ctx.subjectBoost ?? 0.15) : 0;
  const domainsInText = textDomains(text, ctx.domainAliases ?? {}, ctx.rolesByDomain ?? {});
  // 域冲突：句子明确说了另一个游戏（"崩铁帮助" vs ww帮助）时必须压下去，
  // 否则"帮助"这类通用词会把所有游戏的帮助命令都打成高分。
  // 句子提到了**未接入的游戏**（原神/绝区零…）时，绝不能用别的游戏的命令去答。
  const mentionsUnsupported = (ctx.unsupportedGames ?? []).some((g) => g && normalize(text).includes(normalize(g)));
  const conflict = mentionsUnsupported
    || (domainsInText.size > 0 && item.domain !== 'general' && item.domain !== 'unknown' && !domainsInText.has(item.domain));
  let base = parts.aliasExact * WEIGHTS.aliasExact
    + parts.keywordCoverage * WEIGHTS.keywordCoverage
    + parts.editSimilarity * WEIGHTS.editSimilarity
    + parts.slotCompleteness * WEIGHTS.slotCompleteness
    + parts.exampleSimilarity * WEIGHTS.exampleSimilarity
    + contextBoost * domainMatch
    + followUpBoost
    + subjectBoost
    + roleMatchBoost
    - roleConflictPenalty;
  if (conflict) base *= ctx.domainConflictFactor ?? (mentionsUnsupported ? 0.1 : 0.35);
  return {
    base: Math.max(0, Math.min(1, base)),
    parts: {
      ...parts, domainMatch, followUpBoost, subjectBoost, roleMatchBoost, roleConflictPenalty,
      domainConflict: conflict ? 1 : 0, tokenHits: th.hits, tokenTotal: th.total,
      textDomainMatch: domainsInText.has(item.domain) ? 1 : 0,
      exactCommandMatch: exactCommandMatch(text, item, ctx) ? 1 : 0,
      matchedLiteral: matchLiteral(text, item, ctx),
      requiredSlotsFilled: item.slots.some((s) => s.required)
        ? item.slots.filter((s) => s.required).every((s) => extractSlot(text, s, item, ctx) !== null) ? 1 : 0
        : 0,
    },
  };
}

/** 对整份目录打分并按 base 降序（第 1 步结束）。 */
export function rankCandidates(text, catalog, ctx = {}) {
  return catalog.items
    .map((item) => {
      // 顺序很重要：目录派生的字段必须**在 ctx 之后**展开。ctx（会话快照）里带着
      // `roles: []` 之类的空默认值，写反了会把角色表覆盖成空 → 角色永远抽不到。
      const { base, parts } = scoreItem(text, item, {
        ...ctx,
        roles: ctx.roles?.length ? ctx.roles : catalog.roles,
        domainAliases: { ...catalog.domainAliases, ...(ctx.domainAliases ?? {}) },
        rolesByDomain: { ...catalog.rolesByDomain, ...(ctx.rolesByDomain ?? {}) },
        unsupportedGames: [...(catalog.unsupportedGames ?? []), ...(ctx.unsupportedGames ?? [])],
      });
      return { item, base, parts };
    })
    .sort((a, b) => b.base - a.base);
}
