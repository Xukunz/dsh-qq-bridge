// 长期记忆 / 关系存储（social memory store）—— S2 功能模块（私有，待整合验收）。
// Revision 02: fixes for Main formal review R1 findings 1-6 (scope/owner mutation,
// untrusted-proposal boundary, derived validity, attributable event/interaction
// evidence, bounds without forget loss, strict load + persistence honesty).
//
// 职责（docs/真人感优化方案-2026-10-21.md §3.3、S2-1..S2-4）：
//   · 以「精确会话 key + 成员 ID」为唯一作用域（昵称/最新发言人永远不是身份）；
//   · 每条可用记忆带来源 ID、观测/确认时间、类别、真实性类别、有效性/冲突/版本；
//   · 可纠正、可遗忘（tombstone + 时间水印防重放）、可派生（derived），纠正/遗忘/冲突/
//     过期/驱逐都会失效派生摘要，检索时再次校验父事实；
//   · 关系差别来自可归属的共同经历与显式边界，绝不来自消息数量；
//   · 单次冲突降温并随时间恢复，不永久惩罚、不改变任何权限（权限仍归整合层）。
//
// 诚实边界：
//   · `extract` 是**有限的确定性正则识别**（显式记住/更正/遗忘/边界等表达），不是通用自然语言理解；
//     语义抽取请走 ingestProposals 结构化提案通道（提案一律视为不可信主张，不能创建 confirmed
//     事实、不能替他人作自我报告、不能触发 forget/correction/boundary 操作）；
//   · 遗忘只作用于本存储；**不删除**远端 DSH 会话/历史内容，返回的是必须执行的会话退休信号；
//     逻辑抑制（superseded/forgotten/invalid-derived）保留审计记录，不等于物理删除；
//   · 关系数值不向群友展示、不构成权限；互动限制仍归整合层；
//   · 敏感字段（密码/口令/令牌/验证码等）永不落盘；不存聊天原文，只存来源标识与主张文本。
//
// 持久化：有界本地 JSON，原子写 + fsync（复用 pipeline/local-commit.js 的既有提交模式）；
// 文件损坏/结构非法时**不覆盖**损坏文件，进入诚实降级并在所有变更上如实返回 persisted。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { commitLocalFile } from '../pipeline/local-commit.js';
import { aliasAffinity, directPersonalSource, groundedPersonalClaim } from './companion-recall.js';
import { preferenceMode, preferencesConflict, reconcilePreferences } from './preference-policy.js';
import { lowValueFact, lowValueRuleClaim } from './memory-quality.js';

const MAX_TEXT = 400;
const MAX_VALUE = 120;
const MAX_TITLE = 120;
const MAX_NICKNAME = 40;
const MAX_ALIAS = 8;
const MAX_PARTICIPANTS = 50;
const MAX_PROVENANCE_STORED = 3;
const MAX_PROVENANCE_VIEW = 3;
const MAX_ACTIVE_DAYS = 120;
const MAX_LEDGER = 64;
const MAX_SIGNAL_IDS = 32;

export const FACT_CATEGORIES = Object.freeze(['preference', 'boundary', 'event', 'pending']);
export const TRUTH_KINDS = Object.freeze(['self-report', 'confirmed', 'joke', 'inference', 'fiction', 'unknown']);
const FACTUAL_KINDS = new Set(['self-report', 'confirmed']);
const THIRD_PARTY_KINDS = new Set(['inference', 'unknown', 'joke', 'fiction']);
const VALIDITIES = new Set(['active', 'conflicted', 'superseded', 'expired', 'forgotten']);
export const INTERACTION_KINDS = Object.freeze(['exchange', 'praise', 'humor', 'conflict', 'serious', 'boundary']);
const PROPOSAL_FIELDS = new Set(['text', 'category', 'truthKind', 'aboutUserId', 'aspect', 'value', 'restated', 'expiresAt', 'sourceMessageId', 'thirdParty', 'op']);
const PARTICIPANT_ID_RE = /^[A-Za-z0-9_.:@-]{1,64}$/; // verified platform member IDs, never nicknames

const DEFAULT_LIMITS = Object.freeze({
  maxFacts: 1000, maxSources: 800, maxEvents: 200, maxRelationships: 400,
  maxTombstones: 400, maxInvalidations: 200, maxDerived: 200, maxWatermarks: 400,
});

export const BOUNDARY_KINDS = Object.freeze(['no-proactive-reply', 'topic-silence', 'no-reply-needed', 'no-joke', 'no-mention', 'allow-proactive']);
const REFUSAL_KINDS = new Set(['no-proactive-reply', 'topic-silence', 'no-reply-needed', 'no-joke', 'no-mention']);

// ---------------------------------------------------------------------------
// 标识符严格校验：不做有损截断、不做空白归一（避免不同 ID 被折叠成同一 ID）。
// ---------------------------------------------------------------------------
function ident(value, field, max) {
  const s = String(value ?? '');
  if (!s || s.length > max || /\s/.test(s) || /[\u0000-\u001f\u007f]/.test(s)) {
    throw Object.assign(new Error(`social memory: invalid identifier ${field}`), { code: 'MEMORY_INPUT_INVALID' });
  }
  return s;
}

function cleanStr(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function toMs(value, field) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw Object.assign(new Error(`social memory: invalid source.${field}`), { code: 'MEMORY_INPUT_INVALID' });
}

function normalizeValue(raw) {
  let s = cleanStr(raw, MAX_VALUE).replace(/[。！？!?…，,、；;：:\s]+$/, '');
  s = s.replace(/^[的了为就是嘛啊呀\s]+/, '');
  if (s.includes('是')) {
    const tail = s.split('是').pop();
    if (tail && tail.length > 0 && tail.length <= 20 && tail.length < s.length) s = tail;
  }
  return s.slice(0, MAX_VALUE);
}

function normalizeClaimText(text) {
  return cleanStr(text, MAX_TEXT).toLowerCase().replace(/[\s。！？!?…，,、；;：:（）()【】\[\]"'`~]/g, '');
}

function claimHashOf(key, memberId, category, valueNorm) {
  return createHash('sha256').update(`${key}|${memberId}|${category}|${valueNorm}`).digest('hex');
}

function valueFromText(text, aspect) {
  for (const p of PREF_PATTERNS) {
    const m = p.re.exec(text);
    if (m && (!aspect || aspect === 'general' || p.aspect === aspect)) {
      return { aspect: p.aspect, value: normalizeValue(m[1]) };
    }
  }
  return { aspect: aspect && aspect !== 'general' ? aspect : 'general', value: normalizeValue(text) };
}

function privateOwnerOf(key) {
  return key.startsWith('private:') ? key.slice('private:'.length) : null;
}

function scopeDenial(key, userId) {
  const owner = privateOwnerOf(key);
  return owner && owner !== userId ? 'SCOPE_OWNER_MISMATCH' : null;
}

// ---------------------------------------------------------------------------
// 有限确定性识别（不是通用 NLU；见 API-02.md「Finite recognition」一节）
// ---------------------------------------------------------------------------
const SENSITIVE_RE = /(password|passwd|pwd|token|secret|api[_-]?key|authorization|bearer|cookie|session[_-]?id|密码|口令|令牌|验证码|私钥|银行卡|卡号|身份证)/i;
const FORGET_RE = /(?:请)?(?:忘了吧|忘掉|忘了|别记了|别再提(?:了|起)?|不要记(?:住|下)?|把这些?忘(?:掉|了)|forget(?:\s+(?:it|all|this|that|everything))?|don'?t\s+remember)/i;
const FORGET_ALL_RE = /(?:全部|所有|都)/;
const CORRECT_RE = /(?:更正|纠正|改正|我说错了|我(?:刚才|刚刚)?说错了|应该是|其实是|不对\s*[，,]?\s*(?:是|应该)|我说的是|correction\s*[:：]?|I\s+meant|actually\s*[,:]?)/i;
const CHANGE_RE = /(?:现在|現在|从(?:现在|從現)起|改了|改成|换成|换了|不再|from\s+now\s+on)/i;
const REMEMBER_RE = /(?:记住|記住|remember(?:\s+that)?|请(?:你)?记(?:住|下)|记一下)[，,：:\s]*(.+)/i;
const JOKE_RE = /(?:开(?:个)?玩笑|说笑(?:的|而已)?|逗你(?:玩|的)?|纯属娱乐|just\s+kidding|kidding|joking|\(joke\)|（玩笑）)/i;
const FICTION_RE = /(?:小说里|故事里|剧情需要|角色扮演|如果我是|假如我是|in\s+(?:my\s+)?(?:story|fiction)|roleplay|fanfic)/i;
const PENDING_RE = /(?:待办|提醒我|记得提醒|回头|稍后|过会儿?|等会儿?|一会儿?|下次|改天|周末|下周|明天|后天|到时候|计划|打算(?!了(?:[（）()。！？!?…，,、；;：:\s]|$))|约了|约好|TODO|remind\s+me|next\s+(?:week|time))/i;
const BOUNDARY_PATTERNS = [
  { kind: 'no-proactive-reply', re: /(?:以后)?别主动回我|不要主动回我|别再主动找我|don'?t\s+(?:proactively\s+)?(?:reply|message)\s+me/i },
  { kind: 'topic-silence', re: /(?:这|该|這)?话题你别插嘴|别插嘴|这话题别(?:参与|接话)|don'?t\s+(?:join|interrupt)\s+(?:this\s+)?topic/i },
  { kind: 'no-reply-needed', re: /(?:这条|这个)(?:消息)?不用回|不用回(?:我)?|no\s+(?:need\s+to\s+)?repl(?:y|ies)/i },
  { kind: 'no-joke', re: /(?:别|不要)(?:拿我|对我)?开(?:我的|我)?(?:玩)?笑|别再(?:拿我)?开(?:我的|我)?(?:玩)?笑|don'?t\s+joke\s+(?:about|with)\s+me/i },
  { kind: 'no-mention', re: /(?:别|不要)@我|don'?t\s+mention\s+me/i },
  // 必须是在对机器人说「可以回我/找我/主动…」：「可以找个地方」「可以提前倒一点余额」不是边界。
  { kind: 'allow-proactive', re: /(?:可以|可以了|没事了|好了)[，,\s]*(?:你)?(?:主动(?:回|找|说|提|@)|回我|回复我|找我|跟我说|提醒我|@我)/i },
];
const PREF_PATTERNS = [
  { aspect: 'likes', re: /我(?:的)?(?:爱好|愛好|兴趣)(?:是|有|就是)?[：:，,\s]*([^。！？!?…\n]{1,60})/ },
  { aspect: 'likes', re: /我(?:最|只|仅|唯独|比较|还挺|挺|超|可|其实|原来|真的)?(?:喜欢|喜歡|爱(?!好)|愛(?!好))([^。！？!?…\n]{1,60})/ },
  { aspect: 'dislikes', re: /我(?:最|比较|还挺|挺|超|可|其实|原来|真的)?(?:讨厌|討厭|不喜欢|討厭|烦死|烦|反感)([^。！？!?…\n]{1,60})/ },
  { aspect: 'wants', re: /我(?:最|比较|还挺|挺|超|可|其实|原来|真的)?(?:想要|需要|想买|想吃)([^。！？!?…\n]{1,60})/ },
  { aspect: 'plays', re: /我(?:在|常|经常|总|总是|平时)?(?:玩|用|开|打)(?:的?是)?([^。！？!?…\n]{1,60})/ },
  { aspect: 'named', re: /我(?:叫|名字是|昵称是)([^。！？!?…\n]{1,20})/ },
  { aspect: 'likes', re: /\bI\s+(?:really\s+|totally\s+|just\s+)?(?:like|love|enjoy|prefer)\s+([^.!?\n]{1,60})/i },
  { aspect: 'dislikes', re: /\bI\s+(?:really\s+|totally\s+)?(?:hate|dislike|can'?t\s+stand)\s+([^.!?\n]{1,60})/i },
  { aspect: 'wants', re: /\bI\s+(?:want|need)\s+([^.!?\n]{1,60})/i },
  { aspect: 'named', re: /\bmy\s+name\s+is\s+([^\s.!?\n]{1,20})/i },
];

/**
 * 有限确定性抽取：只识别显式表达（记住/更正/遗忘/边界/玩笑/计划等）。
 * 这不是通用自然语言理解；模型级语义抽取请使用 ingestProposals。
 * @returns {Array<object>} 提案列表（op: reject|forget|correction|remember|boundary）
 */
export function extractSocialClaims(text) {
  const t = cleanStr(text, MAX_TEXT);
  if (!t) return [];
  if (SENSITIVE_RE.test(t)) return [{ op: 'reject', code: 'SENSITIVE_CONTENT' }];

  const joke = JOKE_RE.test(t);
  const fiction = FICTION_RE.test(t);
  const truthKind = joke ? 'joke' : fiction ? 'fiction' : 'self-report';

  const forget = FORGET_RE.exec(t);
  if (forget) {
    const rest = t.slice(forget.index + forget[0].length).replace(/^[吧了的\s，,：:]+/, '');
    return [{ op: 'forget', target: cleanStr(rest, MAX_VALUE), all: FORGET_ALL_RE.test(t), truthKind }];
  }

  // Boundaries outrank generic change/correction phrasing ("现在可以主动回我了"
  // must release a refusal, not become a preference correction).
  const out = [];
  for (const b of BOUNDARY_PATTERNS) {
    if (b.re.test(t)) {
      out.push({ op: 'boundary', category: 'boundary', aspect: b.kind, value: normalizeValue(b.kind), text: t, truthKind });
    }
  }
  if (out.length > 0) return out;

  // Reported/conditional first-person phrases belong to their original speaker,
  // not automatically to the sender. Keep explicit joke/fiction classifications.
  if (truthKind === 'self-report' && !directPersonalSource(t)) return [];

  // 「现在/应该是/换成」只有后面真的是一项偏好（我现在喜欢X、改玩X）才算更正；
  // 「驴现在在岛直播间」「现在可以烧角色了」不是关于说话人的长期信息，继续走后面的规则。
  const corr = CORRECT_RE.exec(t) ?? CHANGE_RE.exec(t);
  if (corr) {
    const rest = t.slice(corr.index + corr[0].length).replace(/^[吧了的\s，,：:]+/, '');
    const subject = /^我/.test(rest) || !/我\s*$/.test(t.slice(0, corr.index)) ? '' : '我';
    const parsed = valueFromText(subject + rest, null);
    // 「我不再喜欢X」是撤回喜欢，不是喜欢。
    const aspect = /不再/.test(corr[0]) && parsed.aspect === 'likes' ? 'dislikes' : parsed.aspect;
    const value = parsed.value.replace(/了$/u, '') || parsed.value;
    const claim = { op: 'correction', category: 'preference', aspect, value, text: cleanStr(rest, MAX_TEXT) || t, truthKind };
    if (!lowValueRuleClaim(claim)) return [claim];
  }

  const remembered = REMEMBER_RE.exec(t);
  if (remembered) {
    const clause = cleanStr(remembered[1], MAX_TEXT);
    const sub = PREF_PATTERNS.map((p) => ({ p, m: p.re.exec(clause) })).find((x) => x.m);
    if (sub) {
      return [{ op: 'remember', category: 'preference', aspect: sub.p.aspect, value: normalizeValue(sub.m[1]), text: clause, truthKind, restated: true }];
    }
    return [{ op: 'remember', category: 'preference', aspect: 'general', value: normalizeValue(clause), text: clause, truthKind, restated: true }];
  }

  // 隐式抽取（没说「记住」）同样要过长期记忆质量闸门：「我开力竭了」「到时候看了」不是长期信息。
  for (const p of PREF_PATTERNS) {
    const m = p.re.exec(t);
    if (m) {
      const claim = { op: 'remember', category: 'preference', aspect: p.aspect, value: normalizeValue(m[1]), text: cleanStr(m[0], MAX_TEXT), truthKind, restated: false };
      return lowValueRuleClaim(claim) ? [] : [claim];
    }
  }

  if (PENDING_RE.test(t)) {
    const claim = { op: 'remember', category: 'pending', aspect: 'plan', value: normalizeValue(t), text: t, truthKind, restated: false };
    return lowValueRuleClaim(claim) ? [] : [claim];
  }
  return [];
}

// ---------------------------------------------------------------------------
// createSocialMemory
// ---------------------------------------------------------------------------
/**
 * @param {{file:string, now?:Function, log?:object, fsImpl?:object, limits?:object, uuid?:Function}} opts
 */
export function createSocialMemory(opts) {
  const {
    file, now = () => Date.now(), log, fsImpl = fs,
    limits: limitsIn = {}, uuid = randomUUID,
  } = opts;
  if (typeof file !== 'string' || !path.isAbsolute(file)) {
    throw Object.assign(new Error('social memory: file must be an absolute path'), { code: 'MEMORY_INPUT_INVALID' });
  }
  const limits = { ...DEFAULT_LIMITS, ...limitsIn };
  for (const [k, v] of Object.entries(limits)) {
    if (!Number.isInteger(v) || v < 1 || v > 100000) {
      throw Object.assign(new Error(`social memory: invalid limit ${k}`), { code: 'MEMORY_INPUT_INVALID' });
    }
  }

  const state = {
    facts: [], derived: [], sources: [], events: [],
    relationships: [], tombstones: [], invalidations: [], watermarks: [],
  };
  const status = {
    file, loaded: false, corrupt: false, writable: true,
    lastError: null, savedAt: null, persistedWrites: 0,
  };
  const preferenceRepair = { changed: 0, pending: 0 };
  let loadedText = null;

  function reconcilePreferenceState() {
    const repaired = reconcilePreferences(state.facts,now());
    state.facts = repaired.facts;
    const conflicted = repaired.changedIds.filter(id => state.facts.find(f => f.id === id)?.validity === 'conflicted');
    invalidateDerived(conflicted);
    return repaired.changedIds.length;
  }

  // ---------------- persistence ----------------
  function payload() {
    return {
      version: 1,
      savedAt: new Date(now()).toISOString(),
      facts: state.facts, derived: state.derived, sources: state.sources,
      events: state.events, relationships: state.relationships,
      tombstones: state.tombstones, invalidations: state.invalidations,
      watermarks: state.watermarks,
    };
  }

  function persist(serialized = JSON.stringify(payload())) {
    if (!status.writable) return false;
    try {
      commitLocalFile(file, serialized, { fsImpl });
      status.lastError = null;
      status.savedAt = new Date(now()).toISOString();
      status.persistedWrites += 1;
      return true;
    } catch (err) {
      status.writable = false;
      status.lastError = String(err?.message ?? err);
      log?.warn?.('social-memory.persist-failed', { file, error: status.lastError });
      return false;
    }
  }

  // ---------------- strict persisted-schema validation ----------------
  function isStr(v, max = 200) { return typeof v === 'string' && v.length > 0 && v.length <= max; }
  function isNum(v) { return typeof v === 'number' && Number.isFinite(v); }
  function isStrArr(v, max = 64) { return Array.isArray(v) && v.length <= max && v.every((x) => typeof x === 'string'); }
  function isNumArr(v, max = 256) { return Array.isArray(v) && v.length <= max && v.every((x) => Number.isFinite(x)); }
  function isProvenance(v) {
    return Array.isArray(v) && v.length <= MAX_PROVENANCE_STORED && v.every((p) => Boolean(p) && typeof p === 'object'
      && isStr(p.sourceId) && isStr(p.messageId) && isStr(p.userId) && isNum(p.time));
  }

  function validFact(f) {
    return Boolean(f) && typeof f === 'object'
      && isStr(f.id) && isStr(f.key) && isStr(f.memberId)
      && FACT_CATEGORIES.includes(f.category) && typeof f.aspect === 'string' && typeof f.value === 'string'
      && typeof f.text === 'string' && TRUTH_KINDS.includes(f.truthKind) && VALIDITIES.has(f.validity)
      && Number.isInteger(f.version) && f.version >= 1
      && isStrArr(f.sourceIds, MAX_PROVENANCE_STORED) && isStrArr(f.conflictIds) && isNum(f.observedAt)
      && (f.provenance === undefined || isProvenance(f.provenance));
  }
  function validDerived(d) {
    return Boolean(d) && typeof d === 'object'
      && isStr(d.id) && isStr(d.key) && isStr(d.memberId) && typeof d.text === 'string'
      && isStrArr(d.derivedFrom) && (d.validity === 'active' || d.validity === 'invalid-derived') && isNum(d.observedAt);
  }
  function validSource(s) {
    return Boolean(s) && typeof s === 'object'
      && isStr(s.id) && isStr(s.messageId) && isStr(s.key) && isStr(s.userId) && isNum(s.time) && isNum(s.observedAt);
  }
  function validEvent(e) {
    return Boolean(e) && typeof e === 'object'
      && isStr(e.id) && isStr(e.key) && isStr(e.title) && isNum(e.time) && isStr(e.messageId, 96)
      && isStrArr(e.attestedParticipants, MAX_PARTICIPANTS + 16)
      && Array.isArray(e.participants) && e.participants.length > 0 && e.participants.length <= MAX_PARTICIPANTS + 16
      && e.participants.every((p) => typeof p === 'string' && p.length > 0);
  }
  function validRelationship(r) {
    return Boolean(r) && typeof r === 'object'
      && isStr(r.key) && isStr(r.memberId) && isNum(r.knownSince) && isNum(r.lastInteractionAt)
      && Array.isArray(r.aliases) && r.aliases.length <= MAX_ALIAS && r.aliases.every((a) => typeof a === 'string')
      && isNum(r.warmthBase) && isNum(r.penalty) && isNum(r.penaltyAt)
      && (r.evidenceLedger === undefined || isStrArr(r.evidenceLedger, MAX_LEDGER))
      && Boolean(r.evidence) && typeof r.evidence === 'object'
      && isNum(r.evidence.sharedEvents) && isNum(r.evidence.exchanges)
      && isNumArr(r.evidence.activeDays, MAX_ACTIVE_DAYS) && isNum(r.evidence.boundaryAgreements) && isNum(r.evidence.confirmations);
  }
  function validTombstone(t) {
    return Boolean(t) && typeof t === 'object'
      && isStr(t.id) && isStr(t.key) && isStr(t.memberId) && isStr(t.claimHash, 128) && isNum(t.at)
      && isStrArr(t.messageIds, 8) && isStrArr(t.sourceIds, 8) && isStrArr(t.factIds, 8);
  }
  function validInvalidation(s) {
    return Boolean(s) && typeof s === 'object'
      && isStr(s.id) && isStr(s.kind) && typeof s.required === 'boolean' && isNum(s.at) && isStr(s.scopeKey)
      && isStrArr(s.memberIds, 64) && isStrArr(s.factIds, MAX_SIGNAL_IDS) && isStrArr(s.claimHashes, MAX_SIGNAL_IDS)
      && typeof s.remoteHistoryDeleted === 'boolean' && typeof s.consumed === 'boolean';
  }
  function validWatermark(w) {
    return Boolean(w) && typeof w === 'object'
      && isStr(w.key) && isStr(w.memberId)
      && isNum(w.forgottenThrough) && w.forgottenThrough >= 0
      && Number.isInteger(w.droppedTombstones) && w.droppedTombstones >= 0;
  }

  function load() {
    let raw;
    try {
      raw = fsImpl.readFileSync(file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        status.loaded = true; // fresh store
        return;
      }
      status.loaded = false;
      status.corrupt = true;
      status.writable = false;
      status.lastError = `load failed (${String(err?.code ?? err?.message ?? err)}); file preserved, not overwritten`;
      log?.warn?.('social-memory.load-failed', { file, error: status.lastError });
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      const arrays = {
        facts: [validFact, 'maxFacts'], derived: [validDerived, 'maxDerived'], sources: [validSource, 'maxSources'],
        events: [validEvent, 'maxEvents'], relationships: [validRelationship, 'maxRelationships'],
        tombstones: [validTombstone, 'maxTombstones'], invalidations: [validInvalidation, 'maxInvalidations'],
        watermarks: [validWatermark, 'maxWatermarks'],
      };
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) throw new Error('unexpected version');
      const loaded = {};
      for (const [key, [check, limitKey]] of Object.entries(arrays)) {
        const list = parsed[key];
        if (!Array.isArray(list)) throw new Error(`missing/malformed list: ${key}`);
        if (list.length > limits[limitKey]) throw new Error(`over-cap list: ${key} (${list.length} > ${limits[limitKey]})`);
        if (!list.every(check)) throw new Error(`malformed entries: ${key}`);
        loaded[key] = list;
      }
      // Cross-reference safety: an ACTIVE summary must resolve to real same-scope
      // factual parents; dangling refs on suppressed audit records are tolerated.
      const byId = new Map(loaded.facts.map((f) => [f.id, f]));
      for (const d of loaded.derived) {
        if (d.validity !== 'active') continue;
        const okParents = (d.derivedFrom ?? []).length > 0 && (d.derivedFrom ?? []).every((id) => {
          const f = byId.get(id);
          return f && f.key === d.key && f.memberId === d.memberId && FACTUAL_KINDS.has(f.truthKind) && f.validity === 'active';
        });
        if (!okParents) throw new Error(`derived cross-reference violation: ${d.id}`);
      }
      for (const [key, list] of Object.entries(loaded)) state[key] = list;
      status.loaded = true;
      loadedText = raw;
      log?.info?.('social-memory.loaded', {
        file, facts: state.facts.length, events: state.events.length, tombstones: state.tombstones.length,
      });
    } catch (err) {
      // 任何结构非法都视为不可信安全状态：保留文件、绝不覆盖，进入诚实降级。
      state.facts = []; state.derived = []; state.sources = []; state.events = [];
      state.relationships = []; state.tombstones = []; state.invalidations = []; state.watermarks = [];
      status.loaded = false;
      status.corrupt = true;
      status.writable = false;
      status.lastError = `corrupt/invalid schema preserved (${String(err?.message ?? err)}); refusing destructive overwrite`;
      log?.warn?.('social-memory.corrupt', { file, error: status.lastError });
    }
  }

  // ---------------- bounds (explicit capacity, never silent obligation loss) ----------------
  function factPriority(f) {
    switch (f.validity) {
      case 'forgotten': return 0;
      case 'superseded': return 1;
      case 'expired': return 2;
      case 'conflicted': return 3;
      default: break;
    }
    if (f.truthKind === 'joke' || f.truthKind === 'fiction') return 4;
    if (!FACTUAL_KINDS.has(f.truthKind)) return 5;
    return f.category === 'boundary' ? 7 : 6;
  }

  function trimFacts() {
    while (state.facts.length > limits.maxFacts) {
      let worst = 0;
      for (let i = 1; i < state.facts.length; i += 1) {
        const a = state.facts[i]; const b = state.facts[worst];
        if (factPriority(a) < factPriority(b)
          || (factPriority(a) === factPriority(b) && (a.observedAt ?? 0) < (b.observedAt ?? 0))) worst = i;
      }
      const [evicted] = state.facts.splice(worst, 1);
      if (evicted) invalidateDerived([evicted.id]); // eviction propagates invalidity
    }
  }

  function trimOldest(list, max) {
    while (list.length > max) list.shift();
  }

  // Tombstones are strictly bounded; compaction loses nothing because every forget
  // also advances the per-member suppression watermark (see upsertWatermark).
  function trimTombstones() {
    while (state.tombstones.length > limits.maxTombstones) {
      const oldest = state.tombstones.shift();
      if (oldest) {
        const w = state.watermarks.find((x) => x.key === oldest.key && x.memberId === oldest.memberId);
        if (w) w.droppedTombstones = (w.droppedTombstones ?? 0) + 1;
      }
    }
  }

  function upsertWatermark(key, memberId, at) {
    let w = state.watermarks.find((x) => x.key === key && x.memberId === memberId);
    if (!w) {
      if (state.watermarks.length >= limits.maxWatermarks) return null; // preflighted; never silently dropped
      w = { key, memberId, forgottenThrough: 0, droppedTombstones: 0 };
      state.watermarks.push(w);
    }
    w.forgottenThrough = Math.max(w.forgottenThrough ?? 0, at ?? 0);
    return w;
  }

  function mergeSignals(a, b) {
    b.at = Math.max(b.at ?? 0, a.at ?? 0);
    b.memberIds = [...new Set([...(b.memberIds ?? []), ...(a.memberIds ?? [])])].slice(0, 64);
    b.factIds = [...new Set([...(b.factIds ?? []), ...(a.factIds ?? [])])].slice(0, MAX_SIGNAL_IDS);
    b.claimHashes = [...new Set([...(b.claimHashes ?? []), ...(a.claimHashes ?? [])])].slice(0, MAX_SIGNAL_IDS);
    b.mergedSignals = (b.mergedSignals ?? 1) + (a.mergedSignals ?? 1);
    b.required = Boolean(b.required && a.required);
    return b;
  }

  // Retirement obligations are NEVER merged across different keys and NEVER dropped
  // unconsumed. Compaction happens only within one exact scope key; at true capacity
  // the calling mutation is refused/rolled back (planInvalidation === 'refuse').
  function planInvalidation(signal) {
    const memberKey = (signal.memberIds ?? []).join(',');
    if (state.invalidations.some((s) => !s.consumed && s.kind === signal.kind
      && s.scopeKey === signal.scopeKey && (s.memberIds ?? []).join(',') === memberKey)) return 'merge';
    if (state.invalidations.length < limits.maxInvalidations) return 'push';
    if (state.invalidations.some((s) => s.consumed)) return 'evict-consumed';
    if (state.invalidations.some((s) => !s.consumed && s.scopeKey === signal.scopeKey)) return 'merge-same-key';
    return 'refuse';
  }

  function pushInvalidation(signal, plan) {
    if (plan === 'merge') {
      const target = state.invalidations.find((s) => !s.consumed && s.kind === signal.kind
        && s.scopeKey === signal.scopeKey && (s.memberIds ?? []).join(',') === (signal.memberIds ?? []).join(','));
      return mergeSignals(signal, target);
    }
    if (plan === 'evict-consumed') {
      const ci = state.invalidations.findIndex((s) => s.consumed);
      if (ci >= 0) state.invalidations.splice(ci, 1);
    }
    if (plan === 'merge-same-key') {
      const target = state.invalidations.find((s) => !s.consumed && s.scopeKey === signal.scopeKey && s.kind === signal.kind)
        ?? state.invalidations.find((s) => !s.consumed && s.scopeKey === signal.scopeKey);
      if (target) return mergeSignals(signal, target);
    }
    const stored = { ...signal, consumed: false, mergedSignals: 1 };
    state.invalidations.push(stored);
    return stored;
  }

  function trimAll() {
    trimFacts();
    trimOldest(state.sources, limits.maxSources);
    trimOldest(state.events, limits.maxEvents);
    trimOldest(state.relationships, limits.maxRelationships);
    trimTombstones();
    // invalidations: the count invariant is maintained by planInvalidation/pushInvalidation
    // (capacity preflight); unconsumed obligations are never trimmed away here.
    trimOldest(state.derived, limits.maxDerived);
  }

  // ---------------- sources & relationships ----------------
  function normalizeSource(source) {
    if (!source || typeof source !== 'object') {
      throw Object.assign(new Error('social memory: source required'), { code: 'MEMORY_INPUT_INVALID' });
    }
    return {
      key: ident(source.key, 'key', 120),
      userId: ident(source.userId, 'userId', 64),
      messageId: ident(source.messageId, 'messageId', 96),
      text: String(source.text ?? '').slice(0, MAX_TEXT),
      time: toMs(source.time, 'time'),
      // Optional display metadata with sensitive content is dropped, never persisted.
      nickname: source.nickname && !SENSITIVE_RE.test(String(source.nickname)) ? cleanStr(source.nickname, MAX_NICKNAME) : null,
    };
  }

  function recordSource(src) {
    const rec = {
      id: `src-${uuid()}`, messageId: src.messageId, key: src.key, userId: src.userId,
      time: src.time, observedAt: now(), nickname: src.nickname, claimHashes: [],
    };
    state.sources.push(rec);
    trimOldest(state.sources, limits.maxSources);
    upsertRelationship(src.key, src.userId, { nickname: src.nickname, at: rec.observedAt });
    return rec;
  }

  function upsertRelationship(key, memberId, { nickname = null, at = now() } = {}) {
    let rel = state.relationships.find((r) => r.key === key && r.memberId === memberId);
    if (!rel) {
      rel = {
        key, memberId, knownSince: at, lastInteractionAt: at,
        aliases: [], warmthBase: 50, penalty: 0, penaltyAt: at,
        evidence: { sharedEvents: 0, exchanges: 0, activeDays: [], boundaryAgreements: 0, confirmations: 0 },
        evidenceLedger: [],
      };
      state.relationships.push(rel);
      trimOldest(state.relationships, limits.maxRelationships);
    }
    if (nickname && !rel.aliases.includes(nickname)) {
      rel.aliases.push(nickname);
      if (rel.aliases.length > MAX_ALIAS) rel.aliases.shift();
    }
    rel.lastInteractionAt = Math.max(rel.lastInteractionAt ?? 0, at);
    return rel;
  }

  function dayOf(t) {
    return Math.floor(t / 86400000);
  }

  function addActiveDay(rel, t) {
    const day = dayOf(t);
    const days = rel.evidence.activeDays;
    if (!days.includes(day)) {
      days.push(day);
      days.sort((a, b) => a - b);
      while (days.length > MAX_ACTIVE_DAYS) days.shift();
    }
  }

  function bandOf(evidence) {
    const days = evidence.activeDays;
    if (evidence.sharedEvents >= 2 && days >= 3) return 'familiar';
    if (evidence.sharedEvents >= 1 || days >= 1 || evidence.exchanges >= 1
      || evidence.boundaryAgreements >= 1 || evidence.confirmations >= 1) return 'known';
    return 'stranger';
  }

  function relationshipView(key, memberId) {
    const rel = state.relationships.find((r) => r.key === key && r.memberId === memberId);
    const boundaryFacts = state.facts.filter((f) => f.key === key && f.memberId === memberId
      && f.category === 'boundary' && (f.validity === 'active' || f.validity === 'conflicted')
      && FACTUAL_KINDS.has(f.truthKind));
    const refuse = [...new Set(boundaryFacts.map((f) => f.aspect).filter((a) => REFUSAL_KINDS.has(a)))];
    const allow = [...new Set(boundaryFacts.map((f) => f.aspect).filter((a) => !REFUSAL_KINDS.has(a)))];
    const evidence = rel
      ? {
        sharedEvents: rel.evidence.sharedEvents, exchanges: rel.evidence.exchanges,
        activeDays: rel.evidence.activeDays.length,
        boundaryAgreements: boundaryFacts.length, confirmations: rel.evidence.confirmations,
      }
      : { sharedEvents: 0, exchanges: 0, activeDays: 0, boundaryAgreements: 0, confirmations: 0 };
    const penalty = rel ? rel.penalty * Math.pow(0.5, Math.max(0, now() - (rel.penaltyAt ?? now())) / (3 * 86400000)) : 0;
    const base = rel ? rel.warmthBase : 50;
    return {
      key, memberId,
      known: Boolean(rel),
      knownSince: rel ? rel.knownSince : null,
      lastInteractionAt: rel ? rel.lastInteractionAt : null,
      aliases: rel ? [...rel.aliases] : [],
      familiarity: {
        band: bandOf(evidence),
        evidence,
        basis: 'attributable shared events and distinct active days; message count alone is never affinity',
      },
      warmth: {
        baseline: 50, value: Math.round(base * 100) / 100,
        penalty: Math.round(penalty * 100) / 100,
        effective: Math.round(Math.max(0, Math.min(100, base - penalty)) * 100) / 100,
      },
      boundaries: {
        refuse, allow,
        sourceFactIds: boundaryFacts.map((f) => f.id),
        persisted: 'independently of warmth; never a permission source',
      },
      permissionImpact: 'none',
    };
  }

  // ---------------- fact views & derived validity ----------------
  function provenanceOf(fact) {
    if (Array.isArray(fact.provenance)) return fact.provenance.slice(0, MAX_PROVENANCE_VIEW);
    const out = [];
    for (const sid of fact.sourceIds ?? []) {
      const s = state.sources.find((x) => x.id === sid);
      if (s) out.push({ sourceId: s.id, messageId: s.messageId, userId: s.userId, time: s.time });
      if (out.length >= MAX_PROVENANCE_VIEW) break;
    }
    return out;
  }

  function factView(fact, extra = {}) {
    return {
      id: fact.id, memberId: fact.memberId, key: fact.key,
      text: fact.text, category: fact.category, aspect: fact.aspect, value: fact.value,
      truthKind: fact.truthKind, validity: fact.validity, version: fact.version,
      conflictIds: [...(fact.conflictIds ?? [])],
      observedAt: fact.observedAt, confirmedAt: fact.confirmedAt ?? null,
      expiresAt: fact.expiresAt ?? null, seenCount: fact.seenCount ?? 1,
      provenance: provenanceOf(fact), ...extra,
    };
  }

  function findFact(id) {
    return state.facts.find((f) => f.id === id);
  }

  function invalidateDerived(factIds) {
    const invalidated = [];
    for (const d of state.derived) {
      if (d.validity === 'active' && (d.derivedFrom ?? []).some((id) => factIds.includes(id))) {
        d.validity = 'invalid-derived';
        d.invalidatedAt = now();
        invalidated.push(d.id);
      }
    }
    return invalidated;
  }

  // Retrieval-time revalidation: a summary is only definite while ALL parents are
  // active factual claims; otherwise it is logically suppressed (audit record kept).
  function derivedStillValid(d) {
    const parents = (d.derivedFrom ?? []).map(findFact);
    return parents.length > 0 && parents.every((f) => f && f.validity === 'active' && FACTUAL_KINDS.has(f.truthKind));
  }

  // ---------------- tombstones / replay ----------------
  function tombstoneHit(src, claimHash) {
    const byMessage = state.tombstones.find((t) => t.key === src.key && t.memberId === src.userId
      && (t.messageIds ?? []).includes(src.messageId));
    if (byMessage) return { tombstone: byMessage, kind: 'message' };
    const byClaim = state.tombstones.find((t) => t.key === src.key && t.memberId === src.userId
      && t.claimHash === claimHash);
    if (byClaim) return { tombstone: byClaim, kind: 'claim' };
    return null;
  }

  function suppressionWatermark(key, memberId) {
    const w = state.watermarks.find((x) => x.key === key && x.memberId === memberId);
    return w?.forgottenThrough ?? 0;
  }

  // Explicit fresh self-restatement evidence must come from the ACTUAL host source
  // text (a model-supplied boolean is never evidence).
  function hostRestatedEvidence(hostText, valueNorm, truthKind) {
    const text = String(hostText ?? '');
    return truthKind === 'self-report' && REMEMBER_RE.test(text)
      && valueNorm.length > 0 && normalizeClaimText(text).includes(valueNorm);
  }

  // ---------------- ingest one claim ----------------
  function ingestClaim(srcRec, prop, hostText) {
    const src = { key: srcRec.key, userId: srcRec.userId, messageId: srcRec.messageId, time: srcRec.time };
    const text = cleanStr(prop.text, MAX_TEXT);
    if (!text) return { rejected: { code: 'PROPOSAL_SCHEMA', reason: 'empty text' } };
    if (SENSITIVE_RE.test(text)) return { rejected: { code: 'SENSITIVE_CONTENT', reason: 'sensitive fields are never retained' } };

    const category = FACT_CATEGORIES.includes(prop.category) ? prop.category : null;
    if (prop.category !== undefined && category === null) {
      return { rejected: { code: 'PROPOSAL_SCHEMA', reason: 'unknown category' } };
    }
    const finalCategory = category ?? 'preference';
    const truthKind = TRUTH_KINDS.includes(prop.truthKind) ? prop.truthKind : 'self-report';
    const about = cleanStr(prop.aboutUserId, 64) || src.userId;
    if (about !== src.userId && truthKind === 'self-report') {
      return { rejected: { code: 'PROPOSAL_IDENTITY_MISMATCH', reason: 'a self-report cannot assert another person identity' } };
    }
    const derived = valueFromText(text, prop.aspect ? cleanStr(prop.aspect, 40) : null);
    const aspect = cleanStr(prop.aspect, 40) || derived.aspect;
    const value = prop.value !== undefined ? normalizeValue(prop.value) : derived.value;
    const valueNorm = normalizeClaimText(value);
    const claimHash = claimHashOf(src.key, about, finalCategory, valueNorm);

    // Replay protection: tombstones + per-member suppression watermark.
    // Proposal booleans are NOT restatement evidence; only the host source text is.
    const restated = hostRestatedEvidence(hostText, valueNorm, truthKind);
    const hit = tombstoneHit(src, claimHash);
    if (hit) {
      if (hit.kind === 'message') return { rejected: { code: 'TOMBSTONED', reason: 'source was tombstoned by forget; replay is not relearned' } };
      if (!restated) return { rejected: { code: 'REPLAY_SUPPRESSED', reason: 'claim was forgotten; only an explicit fresh self-restatement in the source may relearn' } };
      if (src.time <= (hit.tombstone.at ?? 0)) return { rejected: { code: 'TOMBSTONED', reason: 'late replay of pre-forget content' } };
    } else {
      const through = suppressionWatermark(src.key, about);
      if (through && src.time <= through) {
        return { rejected: { code: 'REPLAY_SUPPRESSED', reason: 'source predates the forget watermark; pre-forget content cannot introduce claims' } };
      }
    }

    const observedAt = now();
    const factual = FACTUAL_KINDS.has(truthKind);
    const sameScope = state.facts.filter((f) => f.key === src.key && f.memberId === about
      && f.category === finalCategory && (f.validity === 'active' || f.validity === 'conflicted'));

    // Boundary release is an operation with an explicit basis: only factual claims apply it.
    if (finalCategory === 'boundary' && aspect === 'allow-proactive' && factual) {
      for (const f of sameScope) {
        if (f.aspect === 'no-proactive-reply' && f.validity === 'active') {
          f.validity = 'superseded'; f.supersededBy = null; f.supersededAt = observedAt;
          invalidateDerived([f.id]);
        }
      }
    }

    const candidate = { key: src.key, memberId: about, category: finalCategory, aspect, value, text };
    const mergeKey = (f) => (finalCategory === 'boundary' ? f.aspect === aspect : f.aspect === aspect && normalizeClaimText(f.value) === valueNorm && preferenceMode(f) === preferenceMode(candidate));
    // Factual and non-factual claims never merge: a joke-framed line must not
    // absorb (or mask) a later real self-report of the same shape.
    const twin = sameScope.find((f) => mergeKey(f) && FACTUAL_KINDS.has(f.truthKind) === factual);
    const provEntry = { sourceId: srcRec.id, messageId: src.messageId, userId: src.userId, time: src.time };
    if (twin) {
      twin.seenCount = (twin.seenCount ?? 1) + 1;
      const prov = Array.isArray(twin.provenance) ? twin.provenance : (twin.provenance = []);
      if (prov.length < MAX_PROVENANCE_STORED && !prov.some((p) => p.messageId === src.messageId)) {
        prov.push(provEntry);
        if (!twin.sourceIds.includes(srcRec.id) && twin.sourceIds.length < MAX_PROVENANCE_STORED) twin.sourceIds.push(srcRec.id);
      }
      srcRec.claimHashes.push(claimHash);
      return { accepted: { factId: twin.id, memberId: about, category: finalCategory, truthKind: twin.truthKind, aspect, value, claimHash, text: twin.text }, merged: true };
    }

    // Conflict retention: preference assertions with the same aspect but different value
    // keep uncertainty instead of silently overwriting (only factual claims conflict).
    const conflictGroup = finalCategory === 'preference' && factual
      ? sameScope.filter((f) => FACTUAL_KINDS.has(f.truthKind) && preferencesConflict(f,candidate))
      : [];

    const fact = {
      id: `fact-${uuid()}`, kind: 'fact', key: src.key, memberId: about,
      category: finalCategory, aspect, value, text,
      truthKind, validity: conflictGroup.length > 0 ? 'conflicted' : 'active',
      version: 1, conflictIds: conflictGroup.map((f) => f.id).slice(0,64),
      sourceIds: [srcRec.id], provenance: [provEntry], observedAt,
      confirmedAt: null, expiresAt: typeof prop.expiresAt === 'number' ? prop.expiresAt : null,
      seenCount: 1, claimHash,
    };
    for (const f of conflictGroup) {
      f.validity = 'conflicted';
      f.conflictIds = [...new Set([...(f.conflictIds ?? []), fact.id])].slice(0,64);
    }
    fact.conflictIds = [...new Set([...fact.conflictIds, ...conflictGroup.map((f) => f.id)])].slice(0,64);
    if (conflictGroup.length > 0) invalidateDerived(conflictGroup.map((f) => f.id)); // conflict propagates
    state.facts.push(fact);
    trimAll();
    srcRec.claimHashes.push(claimHash);
    return { accepted: { factId: fact.id, memberId: about, category: finalCategory, truthKind, aspect, value, claimHash, text }, merged: false };
  }

  // ---------------- correction core ----------------
  function revisionSignal({ key, userId, at, supersededIds, correctedIds }) {
    return {
      id: `inv-${uuid()}`,
      kind: 'content-revision',
      required: true,
      at,
      scopeKey: key,
      memberIds: [userId],
      factIds: [...supersededIds, ...correctedIds].slice(0, MAX_SIGNAL_IDS),
      claimHashes: [],
      supersededFactIds: supersededIds.slice(0, MAX_SIGNAL_IDS),
      correctedFactIds: correctedIds.slice(0, MAX_SIGNAL_IDS),
      remoteHistoryDeleted: false,
      action: 'Retire or refresh cached prompts/summaries that still present superseded content; '
        + 'Remote DSH history is NOT deleted by this store.',
    };
  }

  function correctionCore({ key, userId, category, aspect, value, text, truthKind = 'self-report', sourceRec = null, factId = null }) {
    const valueNorm = normalizeClaimText(value);
    let targets;
    if (factId) {
      const f = findFact(factId);
      if (!f) return { status: 'not-found', corrected: 0 };
      if (f.key !== key) return { status: 'denied', code: 'SCOPE_MISMATCH', corrected: 0 };
      if (f.memberId !== userId) return { status: 'denied', code: 'OWNER_ONLY', corrected: 0 };
      if (f.validity === 'forgotten') return { status: 'denied', code: 'TOMBSTONED', corrected: 0 };
      targets = preferenceMode(f) !== 'single' ? [f] : [f].concat(state.facts.filter((g) => g.id !== f.id && g.key === key && g.memberId === userId
        && g.category === (category ?? f.category) && g.aspect === (aspect ?? f.aspect)
        && (g.validity === 'active' || g.validity === 'conflicted')));
    } else {
      targets = state.facts.filter((g) => g.key === key && g.memberId === userId
        && g.category === category && g.aspect === aspect
        && (g.validity === 'active' || g.validity === 'conflicted'));
      if (targets.length > 1 && targets.every(f => preferenceMode(f) !== 'single')) {
        const matching = targets.filter(f => normalizeClaimText(f.value) === valueNorm);
        if (!matching.length) return {status:'ambiguous',code:'CORRECTION_TARGET_REQUIRED',corrected:0,mutated:false};
        targets = targets.filter(f => matching.includes(f) || matching.some(g => preferencesConflict(f,g)));
      }
    }
    const at = now();
    // Transaction preflight: every real correction emits a required content-revision
    // obligation; if that obligation cannot be retained, the mutation is refused
    // and rolled back instead of losing it.
    const plan = planInvalidation({ kind: 'content-revision', scopeKey: key, memberIds: [userId] });
    if (plan === 'refuse') {
      return {
        status: 'capacity-exceeded', code: 'INVALIDATION_CAPACITY', corrected: 0, mutated: false,
        capacity: { list: 'invalidations', limit: limits.maxInvalidations, used: state.invalidations.length },
      };
    }
    const supersededIds = [];
    let promoted = null;
    for (const g of targets) {
      if (normalizeClaimText(g.value) === valueNorm) {
        g.validity = 'active';
        g.conflictIds = [];
        g.version += 1;
        g.confirmedAt = at;
        g.text = text || g.text;
        if (aspect) g.aspect = aspect;
        if (sourceRec && !g.sourceIds.includes(srcRecId(sourceRec)) && g.sourceIds.length < MAX_PROVENANCE_STORED) {
          g.sourceIds.push(sourceRec.id);
          const prov = Array.isArray(g.provenance) ? g.provenance : (g.provenance = []);
          if (prov.length < MAX_PROVENANCE_STORED) {
            prov.push({ sourceId: sourceRec.id, messageId: sourceRec.messageId, userId: sourceRec.userId, time: sourceRec.time });
          }
        }
        promoted = g;
      } else {
        g.validity = 'superseded';
        g.supersededAt = at;
        supersededIds.push(g.id);
      }
    }
    let fact = promoted;
    if (!fact) {
      const base = targets[0];
      fact = {
        id: `fact-${uuid()}`, kind: 'fact', key, memberId: userId,
        category: category ?? base?.category ?? 'preference',
        aspect: aspect ?? base?.aspect ?? 'general',
        value, text, truthKind, validity: 'active',
        version: (base?.version ?? 0) + 1, conflictIds: [],
        sourceIds: sourceRec ? [sourceRec.id] : [...(base?.sourceIds ?? [])].slice(0, MAX_PROVENANCE_STORED),
        provenance: sourceRec
          ? [{ sourceId: sourceRec.id, messageId: sourceRec.messageId, userId: sourceRec.userId, time: sourceRec.time }]
          : [...(base?.provenance ?? [])].slice(0, MAX_PROVENANCE_STORED),
        observedAt: at, confirmedAt: at, expiresAt: null, seenCount: 1,
        claimHash: claimHashOf(key, userId, category ?? 'preference', valueNorm),
      };
      for (const id of supersededIds) {
        const g = findFact(id);
        if (g) g.supersededBy = fact.id;
      }
      state.facts.push(fact);
      trimAll();
    }
    reconcilePreferenceState();
    fact = findFact(fact.id);
    const invalidatedDerived = invalidateDerived([...supersededIds, fact.id]);
    const result = {
      status: 'corrected', corrected: 1, mutated: true, fact,
      superseded: supersededIds, invalidatedDerived,
    };
    // Corrections carry a content-revision retirement signal so integrations can
    // stop old sessions/cached prompts from continuing obsolete information.
    result.sessionInvalidation = pushInvalidation(revisionSignal({
      key, userId, at, supersededIds, correctedIds: [fact.id],
    }), plan);
    return result;
  }

  function srcRecId(sourceRec) { return sourceRec.id; }

  // ---------------- forget core ----------------
  function forgetCore({ key, userId, factIds = null, claimHashes = null, all = false, reason = null, hasDependentContent = false }) {
    const denied = [];
    const forgotten = [];
    const targets = [];
    if (all) {
      for (const f of state.facts) {
        if (f.key === key && f.memberId === userId && f.validity !== 'forgotten') targets.push(f);
      }
    } else {
      for (const id of factIds ?? []) {
        const f = findFact(id);
        if (!f) { denied.push({ factId: id, code: 'NOT_FOUND' }); continue; }
        if (f.key !== key) { denied.push({ factId: id, code: 'SCOPE_MISMATCH' }); continue; }
        if (f.memberId !== userId) { denied.push({ factId: id, code: 'OWNER_ONLY' }); continue; }
        targets.push(f);
      }
      for (const h of claimHashes ?? []) {
        for (const f of state.facts) {
          if (f.key === key && f.memberId === userId && f.claimHash === h && f.validity !== 'forgotten') targets.push(f);
        }
      }
    }
    const scopeNote = 'Scope of this delete is the LOCAL social-memory store only. '
      + 'Remote DSH session history/summaries are NOT deleted by this operation; '
      + 'the session-retirement signal above is what integration must apply.';
    const unique = [...new Set(targets)];
    if (unique.length === 0 && !hasDependentContent) {
      // Pending invalidation only on real change.
      return {
        status: 'nothing-to-forget', forgotten, denied, tombstones: [], invalidatedDerived: [],
        sessionInvalidation: null, scopeNote,
      };
    }
    // Transaction preflight: a forget requires (a) a durable suppression watermark
    // and (b) a retained session-retirement obligation. If either cannot be kept,
    // the mutation is refused/rolled back — obligations are never silently lost.
    const wmExists = state.watermarks.some((x) => x.key === key && x.memberId === userId);
    if (!wmExists && state.watermarks.length >= limits.maxWatermarks) {
      return {
        status: 'capacity-exceeded', code: 'WATERMARK_CAPACITY', mutated: false,
        capacity: { list: 'watermarks', limit: limits.maxWatermarks, used: state.watermarks.length },
        forgotten: [], denied, tombstones: [], invalidatedDerived: [],
        sessionInvalidation: null, scopeNote,
      };
    }
    const plan = planInvalidation({ kind: 'session-retirement', scopeKey: key, memberIds: [userId] });
    if (plan === 'refuse') {
      return {
        status: 'capacity-exceeded', code: 'INVALIDATION_CAPACITY', mutated: false,
        capacity: { list: 'invalidations', limit: limits.maxInvalidations, used: state.invalidations.length },
        forgotten: [], denied, tombstones: [], invalidatedDerived: [],
        sessionInvalidation: null, scopeNote,
      };
    }

    const at = now();
    const tombstones = [];
    const factIdList = [];
    const claimHashList = [];
    upsertWatermark(key, userId, at); // capacity preflighted above
    const safeReason = reason && SENSITIVE_RE.test(String(reason)) ? null : (cleanStr(reason, 120) || null);
    for (const f of unique) {
      f.validity = 'forgotten';
      f.forgottenAt = at;
      factIdList.push(f.id);
      claimHashList.push(f.claimHash);
      const messageIds = [];
      const sourceIds = [...(f.sourceIds ?? [])].slice(0, 8);
      for (const sid of sourceIds) {
        const s = state.sources.find((x) => x.id === sid);
        if (s) messageIds.push(s.messageId);
      }
      for (const p of f.provenance ?? []) {
        if (p.messageId && !messageIds.includes(p.messageId)) messageIds.push(p.messageId);
      }
      const tomb = {
        id: `tomb-${uuid()}`, key: f.key, memberId: f.memberId,
        claimHash: f.claimHash, factIds: [f.id], sourceIds,
        messageIds: messageIds.slice(0, 8),
        at, byUserId: userId, reason: safeReason,
      };
      state.tombstones.push(tomb);
      tombstones.push(tomb);
      forgotten.push(f.id);
    }
    trimTombstones();
    const invalidatedDerived = invalidateDerived(factIdList);
    reconcilePreferenceState();

    const signal = pushInvalidation({
      id: `inv-${uuid()}`,
      kind: 'session-retirement',
      required: true,
      at,
      scopeKey: key,
      memberIds: [userId],
      factIds: factIdList.slice(0, MAX_SIGNAL_IDS),
      claimHashes: claimHashList.slice(0, MAX_SIGNAL_IDS),
      remoteHistoryDeleted: false,
      action: 'Retire or filter any open/old session that may re-surface these claims; '
        + 'tombstoned content must be treated as forgotten, not relearned. '
        + 'Remote DSH history is NOT deleted by this store.',
    }, plan);
    return {
      status: 'forgotten', forgotten, denied, tombstones, invalidatedDerived,
      sessionInvalidation: signal, scopeNote, mutated: true,
    };
  }

  // ---------------- strict untrusted-proposal validation ----------------
  function validateProposal(prop, src) {
    // Operation block first: untrusted proposals can never trigger operations,
    // regardless of any other fields they carry.
    if ((prop.op !== undefined && prop.op !== 'remember') || prop.category === 'boundary') {
      return { code: 'PROPOSAL_OP_NOT_ALLOWED', reason: 'untrusted proposals cannot trigger forget/correction/boundary operations' };
    }
    for (const field of Object.keys(prop)) {
      if (!PROPOSAL_FIELDS.has(field)) return { code: 'PROPOSAL_SCHEMA', reason: `unknown field: ${field}` };
    }
    if (prop.truthKind !== undefined && prop.truthKind === 'confirmed') {
      return { code: 'PROPOSAL_TRUTH_NOT_ALLOWED', reason: 'untrusted proposals cannot assert confirmed truth' };
    }
    if (prop.truthKind !== undefined && !TRUTH_KINDS.includes(prop.truthKind)) {
      return { code: 'PROPOSAL_SCHEMA', reason: 'unknown truthKind' };
    }
    if (prop.category !== undefined && !FACT_CATEGORIES.includes(prop.category)) {
      return { code: 'PROPOSAL_SCHEMA', reason: 'unknown category' };
    }
    if (prop.value !== undefined && (typeof prop.value !== 'string' || !prop.value.trim() || prop.value.length > 200 || SENSITIVE_RE.test(prop.value))) {
      return { code: 'PROPOSAL_SCHEMA', reason: 'invalid value' };
    }
    if (prop.expiresAt !== undefined && !Number.isFinite(prop.expiresAt)) {
      return { code: 'PROPOSAL_SCHEMA', reason: 'expiresAt must be a finite number' };
    }
    if (prop.sourceMessageId !== undefined && cleanStr(prop.sourceMessageId, 96) !== src.messageId) {
      return { code: 'SOURCE_MISMATCH', reason: 'proposal invents a different source message' };
    }
    // 模型提议的「事实」常是对单条消息的语义分析（语气/指代/某人说了某句话），不是长期信息。
    if ((prop.op === undefined || prop.op === 'remember') && typeof prop.text === 'string'
      && !['joke', 'fiction'].includes(prop.truthKind) && !SENSITIVE_RE.test(`${prop.text} ${prop.value ?? ''}`)) {
      const low = lowValueFact(prop);
      if (low) return { code: 'PROPOSAL_LOW_VALUE', reason: low };
    }
    const about = cleanStr(prop.aboutUserId, 64) || src.userId;
    if (about !== src.userId && (prop.truthKind === undefined || prop.truthKind === 'self-report')) {
      return { code: 'PROPOSAL_IDENTITY_MISMATCH', reason: 'text/model claims cannot assume another person identity' };
    }
    if (about !== src.userId && !THIRD_PARTY_KINDS.has(prop.truthKind)) {
      return { code: 'PROPOSAL_IDENTITY_MISMATCH', reason: 'third-party claims require inference/unknown/joke/fiction truth kind' };
    }
    return null;
  }

  // ---------------- strict structured proposals (untrusted) ----------------
  function ingestProposals({ source, proposals, requireEvidence = false }) {
    const src = normalizeSource(source);
    const denial = scopeDenial(src.key, src.userId);
    if (denial) return { sourceId: null, accepted: [], rejected: [{ code: denial, reason: 'private scope owner mismatch' }], persisted: false };
    const srcRec = recordSource(src);
    const accepted = [];
    const rejected = [];
    const list = Array.isArray(proposals) ? proposals : [];
    list.forEach((raw, index) => {
      const prop = raw && typeof raw === 'object' ? raw : {};
      const invalid = validateProposal(prop, src);
      if (invalid) { rejected.push({ index, ...invalid }); return; }
      if (requireEvidence && (prop.truthKind === undefined || prop.truthKind === 'self-report') && !groundedPersonalClaim(src, prop)) {
        rejected.push({ index, code: 'PROPOSAL_UNGROUNDED', reason: 'original source does not establish this personal assertion' }); return;
      }
      const about = cleanStr(prop.aboutUserId, 64) || src.userId;
      const result = ingestClaim(srcRec, { ...prop, aboutUserId: about }, src.text);
      if (result.rejected) rejected.push({ index, ...result.rejected });
      else accepted.push(result.accepted);
    });
    const persisted = persist();
    return { sourceId: srcRec.id, accepted, rejected, persisted };
  }

  // ---------------- capture (host-trusted source) ----------------
  function capture({ source, proposals }) {
    const src = normalizeSource(source);
    const denial = scopeDenial(src.key, src.userId);
    if (denial) {
      return { sourceId: null, accepted: [], rejected: [{ code: denial, reason: 'private scope owner mismatch' }], corrected: 0, persisted: false };
    }
    const srcRec = recordSource(src);
    const accepted = [];
    const rejected = [];
    let corrected = 0;
    let sessionInvalidation = null;
    let extra = {};

    if (Array.isArray(proposals)) {
      // UNTRUSTED structured claims: same strict rules as ingestProposals; they can
      // never create confirmed/other-owner facts and never trigger operations.
      proposals.forEach((raw, index) => {
        const prop = raw && typeof raw === 'object' ? raw : {};
        const invalid = validateProposal(prop, src);
        if (invalid) { rejected.push({ index, ...invalid }); return; }
        const about = cleanStr(prop.aboutUserId, 64) || src.userId;
        const result = ingestClaim(srcRec, { ...prop, aboutUserId: about }, src.text);
        if (result.rejected) rejected.push({ index, ...result.rejected });
        else accepted.push(result.accepted);
      });
      const persisted = persist();
      return { sourceId: srcRec.id, accepted, rejected, corrected: 0, persisted, ...extra };
    }

    // Host-trusted deterministic extraction from the actual source text.
    for (const prop of extractSocialClaims(src.text)) {
      if (prop.op === 'reject') {
        rejected.push({ code: prop.code, reason: 'sensitive content is never retained' });
        continue;
      }
      if (prop.op === 'forget') {
        if (prop.all) {
          const r = forgetCore({ key: src.key, userId: src.userId, all: true, reason: 'user requested forget-all' });
          extra = { ...extra, forgotten: r.forgotten, denied: r.denied, tombstones: r.tombstones, scopeNote: r.scopeNote };
          if (r.sessionInvalidation) sessionInvalidation = r.sessionInvalidation;
          if (r.forgotten.length === 0) rejected.push({ code: 'FORGET_NO_TARGET', reason: 'no own facts matched the forget request' });
          continue;
        }
        const target = cleanStr(prop.target, MAX_VALUE);
        const targetNorm = normalizeClaimText(target);
        const candidates = state.facts.filter((f) => f.key === src.key && f.memberId === src.userId
          && (f.validity === 'active' || f.validity === 'conflicted')
          && target
          && (normalizeClaimText(f.value).includes(targetNorm) || normalizeClaimText(f.text).includes(targetNorm)));
        if (candidates.length === 0) {
          rejected.push(target
            ? { code: 'FORGET_NO_TARGET', reason: 'no own fact matched; other members facts can never be targeted' }
            : { code: 'FORGET_TARGET_REQUIRED', reason: 'finite recognition cannot resolve the referent; ask integration for explicit target' });
          continue;
        }
        const r = forgetCore({ key: src.key, userId: src.userId, factIds: candidates.map((f) => f.id), reason: 'user requested forget' });
        extra = { ...extra, forgotten: r.forgotten, denied: r.denied, tombstones: r.tombstones, scopeNote: r.scopeNote };
        if (r.sessionInvalidation) sessionInvalidation = r.sessionInvalidation;
        continue;
      }
      if (prop.op === 'correction') {
        // Joke/framed corrections must not perform the correction operation.
        if (prop.truthKind !== 'self-report') {
          const result = ingestClaim(srcRec, { ...prop, category: 'preference', aboutUserId: src.userId }, src.text);
          if (result.rejected) rejected.push(result.rejected);
          else accepted.push(result.accepted);
          continue;
        }
        const r = correctionCore({
          key: src.key, userId: src.userId,
          category: prop.category ?? 'preference', aspect: prop.aspect ?? null,
          value: prop.value ?? normalizeValue(prop.text), text: prop.text,
          truthKind: prop.truthKind ?? 'self-report', sourceRec: srcRec,
        });
        if (r.status === 'corrected') {
          corrected += 1;
          if (r.sessionInvalidation) sessionInvalidation = r.sessionInvalidation;
        } else {
          rejected.push({ code: r.code ?? 'CORRECTION_FAILED', reason: r.status });
        }
        continue;
      }
      if (prop.op === 'boundary' || prop.op === 'remember') {
        // Non-factual frames (joke/fiction) are stored as non-factual claims only:
        // they never set/ revoke boundaries and never become factual (guards in ingestClaim).
        const result = ingestClaim(srcRec, prop, src.text);
        if (result.rejected) rejected.push(result.rejected);
        else accepted.push(result.accepted);
      }
    }
    const persisted = persist();
    return {
      sourceId: srcRec.id, accepted, rejected, corrected, persisted,
      ...(sessionInvalidation ? { sessionInvalidation } : {}), ...extra,
    };
  }

  // ---------------- recall ----------------
  function tokenize(s) {
    const text = String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
    const counts = new Map();
    const bump = (t) => counts.set(t, (counts.get(t) ?? 0) + 1);
    for (const word of text.match(/[a-z0-9_]{2,}/g) ?? []) bump(`w:${word}`);
    const cjk = text.replace(/[^\u3400-\u9fff]/g, ' ');
    for (const seg of cjk.split(/\s+/)) {
      if (!seg) continue;
      if (seg.length === 1) bump(`c:${seg}`);
      for (let i = 0; i + 1 < seg.length; i += 1) bump(`c:${seg.slice(i, i + 2)}`);
    }
    return counts;
  }

  function cosine(a, b) {
    let dot = 0; let na = 0; let nb = 0;
    for (const v of a.values()) na += v * v;
    for (const [k, v] of b) {
      nb += v * v;
      const av = a.get(k);
      if (av) dot += av * v;
    }
    if (na === 0 || nb === 0) return 0;
    return dot / Math.sqrt(na * nb);
  }

  function relevance(fact, qTokens) {
    if (!qTokens || qTokens.size === 0) return 0;
    return cosine(tokenize([fact.text, fact.value, fact.aspect, fact.category].join(' ')), qTokens);
  }

  function recall({ key, userId, query = '', limit = 8, includeEvents = false, includeUncertain = false }) {
    const denial = scopeDenial(key, userId);
    if (denial) throw Object.assign(new Error(`social memory: ${denial}`), { code: denial });
    const qTokens = query ? tokenize(query) : null;
    const suppressed = {
      superseded: 0, forgotten: 0, expired: 0, joke: 0, fiction: 0,
      conflicting: 0, nonFactual: 0, derivedInvalid: 0,
    };
    const facts = [];
    const uncertain = [];
    const at = now();
    for (const f of state.facts) {
      if (f.key !== key || f.memberId !== userId) continue;
      if (['active','conflicted'].includes(f.validity) && f.expiresAt && f.expiresAt < at) {
        f.validity = 'expired';
        invalidateDerived([f.id]); // lazy expiry propagates to summaries
      }
      if (f.validity === 'superseded') { suppressed.superseded += 1; continue; }
      if (f.validity === 'forgotten') { suppressed.forgotten += 1; continue; }
      if (f.validity === 'expired') { suppressed.expired += 1; continue; }
      if (f.truthKind === 'joke') { suppressed.joke += 1; continue; }
      if (f.truthKind === 'fiction') { suppressed.fiction += 1; continue; }
      if (f.validity === 'conflicted') {
        suppressed.conflicting += 1;
        if (includeUncertain) uncertain.push(factView(f, { uncertain: true }));
        continue;
      }
      if (!FACTUAL_KINDS.has(f.truthKind)) {
        suppressed.nonFactual += 1;
        if (includeUncertain) uncertain.push(factView(f, { uncertain: true, hearsay: true }));
        continue;
      }
      facts.push(f);
    }

    const rank = (f) => (qTokens
      ? (aliasAffinity(query, `${f.text} ${f.value}`) * 200) + (relevance(f, qTokens) * 100) + Math.max(0, 1 - (at - (f.observedAt ?? 0)) / (180 * 86400000))
      : (f.observedAt ?? 0));
    facts.sort((a, b) => rank(b) - rank(a) || String(a.id).localeCompare(String(b.id)));
    uncertain.sort((a, b) => (b.observedAt ?? 0) - (a.observedAt ?? 0));

    const summaries = [];
    for (const d of state.derived) {
      if (d.key !== key || d.memberId !== userId) continue;
      if (d.validity === 'active' && !derivedStillValid(d)) {
        d.validity = 'invalid-derived';
        d.invalidatedAt = at;
      }
      if (d.validity === 'invalid-derived') { suppressed.derivedInvalid += 1; continue; }
      if (d.validity !== 'active') continue;
      const provenance = [];
      for (const fid of d.derivedFrom ?? []) {
        const f = findFact(fid);
        if (f) provenance.push(...provenanceOf(f));
        if (provenance.length >= MAX_PROVENANCE_VIEW) break;
      }
      summaries.push({
        id: d.id, text: d.text, derivedFrom: [...(d.derivedFrom ?? [])],
        observedAt: d.observedAt, provenance: provenance.slice(0, MAX_PROVENANCE_VIEW),
      });
    }

    const out = {
      key, memberId: userId,
      facts: facts.slice(0, limit).map((f) => factView(f)),
      uncertain: includeUncertain ? uncertain.slice(0, limit) : [],
      summaries: summaries.slice(0, limit),
      suppressed,
      ranking: qTokens ? 'bounded aliases + deterministic token relevance + recency' : 'recency',
      provenanceBound: MAX_PROVENANCE_VIEW,
    };
    if (includeEvents) out.events = events({ key, userId });
    return out;
  }

  // ---------------- correct / confirm / forget (public) ----------------
  function correct({ key, userId, factId, text, aspect, truthKind = 'self-report', category }) {
    const denial = scopeDenial(key, userId);
    if (denial) return { status: 'denied', code: denial, corrected: 0, persisted: false };
    const clean = cleanStr(text, MAX_TEXT);
    if (!clean) return { status: 'denied', code: 'CORRECTION_TEXT_REQUIRED', corrected: 0, persisted: false };
    if (SENSITIVE_RE.test(clean)) return { status: 'denied', code: 'SENSITIVE_CONTENT', corrected: 0, persisted: false };
    const original = factId ? findFact(factId) : null;
    const inferred = valueFromText(clean, aspect ?? null);
    const correctedAspect = aspect ?? (original && preferenceMode(original) !== 'single' && ['likes','dislikes','plays','wants'].includes(inferred.aspect) ? inferred.aspect : null);
    const r = correctionCore({
      key, userId, factId,
      category: category ?? null, aspect: correctedAspect,
      value: inferred.value,
      text: clean, truthKind,
    });
    const persisted = r.status === 'corrected' ? persist() : false;
    return { ...r, persisted, durable: persisted };
  }

  function applyCorrection({ key, userId, category = 'preference', aspect, text, truthKind = 'self-report' }) {
    const denial = scopeDenial(key, userId);
    if (denial) return { status: 'denied', code: denial, corrected: 0, persisted: false };
    const clean = cleanStr(text, MAX_TEXT);
    if (!clean) return { status: 'denied', code: 'CORRECTION_TEXT_REQUIRED', corrected: 0, persisted: false };
    if (SENSITIVE_RE.test(clean)) return { status: 'denied', code: 'SENSITIVE_CONTENT', corrected: 0, persisted: false };
    const { aspect: a, value } = valueFromText(clean, aspect ?? null);
    const r = correctionCore({ key, userId, category, aspect: aspect ?? a, value, text: clean, truthKind });
    const persisted = r.status === 'corrected' ? persist() : false;
    return { ...r, persisted, durable: persisted };
  }

  function confirm({ key, userId, factId }) {
    const denial = scopeDenial(key, userId);
    if (denial) return { status: 'denied', code: denial, persisted: false };
    const f = findFact(factId);
    if (!f) return { status: 'not-found', code: 'NOT_FOUND', persisted: false };
    if (f.key !== key) return { status: 'denied', code: 'SCOPE_MISMATCH', persisted: false };
    if (f.memberId !== userId) return { status: 'denied', code: 'OWNER_ONLY', persisted: false };
    if (f.validity === 'forgotten') return { status: 'denied', code: 'TOMBSTONED', persisted: false };
    if (!FACTUAL_KINDS.has(f.truthKind)) return { status: 'denied', code: 'NOT_CONFIRMABLE', persisted: false };
    if (f.validity === 'conflicted') return { status: 'denied', code: 'NOT_CONFIRMABLE', persisted: false };
    if (!(f.truthKind === 'confirmed' && f.validity === 'active')) {
      f.truthKind = 'confirmed';
      f.confirmedAt = now();
      f.version += 1;
      const rel = upsertRelationship(key, userId, { at: now() });
      rel.evidence.confirmations += 1;
    }
    // Persistence is reported honestly even on the idempotent path.
    const persisted = persist();
    return { status: 'confirmed', fact: factView(f), persisted, durable: persisted };
  }

  function forget({ key, userId, factIds, claimHashes, all = false, reason, hasDependentContent = false }) {
    const denial = scopeDenial(key, userId);
    if (denial) {
      return {
        status: 'denied', code: denial, forgotten: [], denied: [], tombstones: [],
        invalidatedDerived: [], sessionInvalidation: null, persisted: false,
        scopeNote: 'Scope denial: no mutation performed.',
      };
    }
    const r = forgetCore({ key, userId, factIds, claimHashes, all, reason, hasDependentContent });
    const persisted = persist();
    return { ...r, persisted, durable: persisted };
  }

  // ---------------- shared events (attributable, attested evidence) ----------------
  function recordEvent({ key, source, event } = {}) {
    if (!source || typeof source !== 'object') return { status: 'rejected', code: 'SOURCE_REQUIRED', persisted: false };
    let src;
    try { src = normalizeSource(source); } catch { return { status: 'rejected', code: 'SOURCE_INVALID', persisted: false }; }
    if (src.key !== key) return { status: 'rejected', code: 'SOURCE_SCOPE_MISMATCH', persisted: false };
    const denial = scopeDenial(key, src.userId);
    if (denial) return { status: 'rejected', code: denial, persisted: false };
    const e = event ?? {};
    const title = cleanStr(e.title, MAX_TITLE);
    const summary = cleanStr(e.summary, MAX_TEXT) || null;
    // Sensitive human text is rejected consistently with capture/derive/correct.
    if ((title && SENSITIVE_RE.test(title)) || (summary && SENSITIVE_RE.test(summary))) {
      return { status: 'rejected', code: 'SENSITIVE_CONTENT', persisted: false };
    }
    const raw = Array.isArray(e.participants) ? e.participants : [];
    if (raw.length === 0) return { status: 'rejected', code: 'EVENT_PARTICIPANTS_REQUIRED', persisted: false };
    const participants = [];
    for (const p of raw) {
      if (typeof p !== 'string' || !PARTICIPANT_ID_RE.test(p)) {
        return { status: 'rejected', code: 'EVENT_PARTICIPANTS_INVALID', persisted: false };
      }
      participants.push(p);
    }
    const uniq = [...new Set(participants)].slice(0, MAX_PARTICIPANTS);
    // Binding: the attesting host source author must be among the claimed participants.
    if (!uniq.includes(src.userId)) return { status: 'rejected', code: 'EVENT_PARTICIPANTS_MISMATCH', persisted: false };
    for (const p of uniq) {
      if (scopeDenial(key, p)) return { status: 'rejected', code: 'SCOPE_OWNER_MISMATCH', persisted: false };
    }
    if (!title) return { status: 'rejected', code: 'EVENT_TITLE_REQUIRED', persisted: false };

    // Attestations: a named participant only becomes participation EVIDENCE through
    // their own real, host-normalized message in the same key (never by being named).
    const attested = new Set([src.userId]);
    const attRecords = [{ userId: src.userId, messageId: src.messageId }];
    const seenMessages = new Set([src.messageId]);
    for (const a of Array.isArray(e.attestations) ? e.attestations : []) {
      if (!a || typeof a !== 'object') return { status: 'rejected', code: 'ATTESTATION_INVALID', persisted: false };
      if (typeof a.key !== 'string' || a.key !== key) return { status: 'rejected', code: 'ATTESTATION_SCOPE_MISMATCH', persisted: false };
      const aUser = typeof a.userId === 'string' ? a.userId : '';
      const aMsg = typeof a.messageId === 'string' ? a.messageId : '';
      if (!uniq.includes(aUser)) return { status: 'rejected', code: 'ATTESTATION_PARTICIPANT_MISMATCH', persisted: false };
      if (!aMsg || aMsg.length > 96 || /\s/.test(aMsg)) return { status: 'rejected', code: 'ATTESTATION_INVALID', persisted: false };
      if (seenMessages.has(aMsg)) return { status: 'rejected', code: 'ATTESTATION_MESSAGE_REUSED', persisted: false };
      if (scopeDenial(key, aUser)) return { status: 'rejected', code: 'SCOPE_OWNER_MISMATCH', persisted: false };
      seenMessages.add(aMsg);
      attested.add(aUser);
      attRecords.push({ userId: aUser, messageId: aMsg });
    }
    const attestedParticipants = uniq.filter((p) => attested.has(p));
    // Truth is honest: a joint event is confirmed only when every named participant
    // is attested; otherwise the record stays the attester's own self-report.
    const truthKind = attestedParticipants.length === uniq.length ? 'confirmed' : 'self-report';

    // Logical dedup across reopen: one real source message = one event = one evidence unit.
    const existing = state.events.find((x) => x.key === key && x.messageId === src.messageId);
    if (existing) return { status: 'recorded', event: { ...existing, participants: [...existing.participants] }, duplicate: true, persisted: false };

    const at = now();
    const srcRec = recordSource(src);
    const rec = {
      id: `evt-${uuid()}`, key, messageId: src.messageId, title,
      time: typeof e.time === 'number' ? e.time : src.time,
      participants: uniq,
      attestedParticipants,
      attestations: attRecords,
      summary,
      truthKind,
      sourceIds: [srcRec.id],
      provenance: [{ sourceId: srcRec.id, messageId: src.messageId, userId: src.userId, time: src.time }],
      observedAt: at,
    };
    state.events.push(rec);
    trimOldest(state.events, limits.maxEvents);
    // Evidence accrues only to ATTESTED participants (format alone never self-certifies).
    for (const memberId of attestedParticipants) {
      const rel = upsertRelationship(key, memberId, { at });
      rel.evidence.sharedEvents += 1;
    }
    const persisted = persist();
    return { status: 'recorded', event: { ...rec, participants: [...uniq] }, duplicate: false, persisted };
  }

  function events({ key, userId } = {}) {
    if (typeof key !== 'string' || !key) {
      throw Object.assign(new Error('social memory: events requires an explicit scope key'), { code: 'MEMORY_INPUT_INVALID' });
    }
    const owner = privateOwnerOf(key);
    if (owner && (!userId || userId !== owner)) {
      throw Object.assign(new Error('social memory: SCOPE_OWNER_MISMATCH'), { code: 'SCOPE_OWNER_MISMATCH' });
    }
    return state.events
      .filter((e) => e.key === key && (!userId || (e.participants ?? []).includes(userId)))
      .sort((a, b) => (b.time ?? 0) - (a.time ?? 0))
      .map((e) => ({ ...e, participants: [...e.participants] }));
  }

  // Administrative all-scope inspection: explicitly separate from normal reads.
  function adminEvents({ admin } = {}) {
    if (admin !== true) {
      throw Object.assign(new Error('social memory: adminEvents requires explicit admin:true'), { code: 'MEMORY_INPUT_INVALID' });
    }
    return state.events
      .slice()
      .sort((a, b) => (b.time ?? 0) - (a.time ?? 0))
      .map((e) => ({ ...e, participants: [...e.participants] }));
  }

  // ---------------- interactions (attributable evidence) ----------------
  function recordInteraction({ key, userId, kind, source } = {}) {
    if (!INTERACTION_KINDS.includes(kind)) {
      throw Object.assign(new Error(`social memory: unknown interaction kind ${kind}`), { code: 'MEMORY_INPUT_INVALID' });
    }
    if (!source || typeof source !== 'object') return { status: 'rejected', code: 'SOURCE_REQUIRED', persisted: false };
    let src;
    try { src = normalizeSource(source); } catch { return { status: 'rejected', code: 'SOURCE_INVALID', persisted: false }; }
    if (src.key !== key || src.userId !== userId) return { status: 'rejected', code: 'SOURCE_SCOPE_MISMATCH', persisted: false };
    const denial = scopeDenial(key, userId);
    if (denial) return { status: 'rejected', code: denial, persisted: false };

    const at = src.time;
    const rel = upsertRelationship(key, userId, { at });
    const ledger = rel.evidenceLedger ?? (rel.evidenceLedger = []);
    const ledgerKey = `${src.messageId}|${kind}`;
    if (ledger.includes(ledgerKey)) {
      return { status: 'recorded', duplicate: true, relationship: relationshipView(key, userId), persisted: false };
    }
    ledger.push(ledgerKey);
    while (ledger.length > MAX_LEDGER) ledger.shift();

    if (kind === 'exchange') {
      rel.evidence.exchanges += 1;
      addActiveDay(rel, at);
    } else if (kind === 'praise') {
      rel.warmthBase = Math.min(100, rel.warmthBase + 2);
    } else if (kind === 'humor') {
      rel.warmthBase = Math.min(100, rel.warmthBase + 1);
    } else if (kind === 'conflict') {
      rel.penalty = Math.min(30, rel.penalty + 15);
      rel.penaltyAt = at;
    }
    const persisted = persist();
    return { status: 'recorded', duplicate: false, relationship: relationshipView(key, userId), persisted };
  }

  // ---------------- derived summaries ----------------
  function derive({ key, userId, text, fromFactIds }) {
    const denial = scopeDenial(key, userId);
    if (denial) return { status: 'rejected', code: denial };
    const clean = cleanStr(text, MAX_TEXT);
    if (!clean || SENSITIVE_RE.test(clean)) return { status: 'rejected', code: 'SENSITIVE_CONTENT' };
    const ids = Array.isArray(fromFactIds) ? fromFactIds.filter((x) => typeof x === 'string') : [];
    if (ids.length === 0) return { status: 'rejected', code: 'DERIVE_SOURCE_MISMATCH' };
    for (const id of ids) {
      const f = findFact(id);
      if (!f || f.key !== key || f.memberId !== userId) return { status: 'rejected', code: 'DERIVE_SOURCE_MISMATCH' };
      if (!FACTUAL_KINDS.has(f.truthKind)) return { status: 'rejected', code: 'DERIVE_SOURCE_NOT_FACTUAL' };
      if (f.validity !== 'active') return { status: 'rejected', code: 'DERIVE_SOURCE_INACTIVE' };
    }
    const rec = {
      id: `der-${uuid()}`, kind: 'derived', key, memberId: userId,
      text: clean, derivedFrom: ids, validity: 'active',
      observedAt: now(), invalidatedAt: null,
    };
    state.derived.push(rec);
    trimOldest(state.derived, limits.maxDerived);
    const persisted = persist();
    return { status: 'derived', derived: rec, persisted };
  }

  // ---------------- relationship ----------------
  function relationship({ key, userId }) {
    const denial = scopeDenial(key, userId);
    if (denial) throw Object.assign(new Error(`social memory: ${denial}`), { code: denial });
    return relationshipView(key, userId);
  }

  // ---------------- session retirement / tombstone queries ----------------
  function sessionInvalidations({ since = 0 } = {}) {
    return state.invalidations
      .filter((s) => (s.at ?? 0) >= since)
      .map((s) => ({
        ...s,
        factIds: [...(s.factIds ?? [])],
        claimHashes: [...(s.claimHashes ?? [])],
        memberIds: [...(s.memberIds ?? [])],
      }));
  }

  function acknowledgeSessionInvalidation({ id, by } = {}) {
    const s = state.invalidations.find((x) => x.id === id);
    if (!s) return { status: 'not-found', persisted: false };
    s.consumed = true;
    s.consumedAt = now();
    const safeBy = by && SENSITIVE_RE.test(String(by)) ? null : (cleanStr(by, 40) || null);
    s.consumedBy = safeBy;
    const persisted = persist();
    return { status: 'acknowledged', persisted };
  }

  function isTombstoned({ key, userId, text, messageId }) {
    if (messageId && state.tombstones.some((t) => t.key === key && t.memberId === userId
      && (t.messageIds ?? []).includes(messageId))) return true;
    if (text) {
      const src = { key, userId, messageId: messageId ?? '' };
      const { value } = valueFromText(String(text), null);
      const hash = claimHashOf(key, userId, 'preference', normalizeClaimText(value));
      if (tombstoneHit(src, hash)) return true;
      const hashAny = FACT_CATEGORIES.map((c) => claimHashOf(key, userId, c, normalizeClaimText(value)));
      if (state.tombstones.some((t) => t.key === key && t.memberId === userId && hashAny.includes(t.claimHash))) return true;
    }
    const through = suppressionWatermark(key, userId);
    if (through && messageId) {
      const s = state.sources.find((x) => x.key === key && x.userId === userId && x.messageId === messageId);
      if (s && s.time <= through) return true;
    }
    return false;
  }

  // ---------------- stats ----------------
  function stats() {
    const byValidity = {}; const byCategory = {}; const byTruthKind = {};
    for (const f of state.facts) {
      byValidity[f.validity] = (byValidity[f.validity] ?? 0) + 1;
      byCategory[f.category] = (byCategory[f.category] ?? 0) + 1;
      byTruthKind[f.truthKind] = (byTruthKind[f.truthKind] ?? 0) + 1;
    }
    return {
      facts: {
        total: state.facts.length,
        byValidity, byCategory, byTruthKind,
        active: byValidity.active ?? 0,
        conflicted: byValidity.conflicted ?? 0,
        superseded: byValidity.superseded ?? 0,
        forgotten: byValidity.forgotten ?? 0,
        expired: byValidity.expired ?? 0,
      },
      derived: {
        total: state.derived.length,
        active: state.derived.filter((d) => d.validity === 'active').length,
        invalid: state.derived.filter((d) => d.validity === 'invalid-derived').length,
      },
      sources: state.sources.length,
      events: state.events.length,
      relationships: state.relationships.length,
      tombstones: state.tombstones.length,
      watermarks: state.watermarks.length,
      sessionInvalidations: state.invalidations.length,
      pendingSessionInvalidations: state.invalidations.filter((s) => !s.consumed).length,
      limits: { ...limits },
      persistence: {
        file, loaded: status.loaded, corrupt: status.corrupt, writable: status.writable,
        persistedWrites: status.persistedWrites, savedAt: status.savedAt, lastError: status.lastError,
      },
      preferencePolicy: {knownMultiAspects:['likes','dislikes','plays','wants'],repairChanged:preferenceRepair.changed,repairPending:preferenceRepair.pending},
    };
  }

  load();
  if (status.loaded && !status.corrupt) {
    const beforeFacts = state.facts, beforeDerived = state.derived;
    state.derived = state.derived.map(d => ({...d}));
    const count = reconcilePreferenceState();
    if (count) {
      const candidate = JSON.stringify(payload());
      if (!persist(candidate)) {
        state.facts = beforeFacts; state.derived = beforeDerived; preferenceRepair.pending = count;
        // rename may have succeeded before directory fsync failed. Restore only
        // our exact candidate, never an intervening operator write. Remain read-
        // only/degraded even when restoration itself reaches rename successfully.
        try { if (loadedText !== null && fsImpl.readFileSync(file,'utf8') === candidate) commitLocalFile(file,loadedText,{fsImpl}); }
        catch { /* status already reports an unconfirmed failed repair */ }
      } else preferenceRepair.changed = count;
    }
  }

  return {
    capture,
    extract: extractSocialClaims,
    ingestProposals,
    recall,
    correct,
    applyCorrection,
    confirm,
    forget,
    relationship,
    recordInteraction,
    recordEvent,
    events,
    adminEvents,
    derive,
    sessionInvalidations,
    acknowledgeSessionInvalidation,
    isTombstoned,
    stats,
  };
}
