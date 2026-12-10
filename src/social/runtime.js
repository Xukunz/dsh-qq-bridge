// FUNCTIONAL-RUNTIME-23 revision02 — social runtime facade (repairs A/B/C/E; D consent authority).
//
// 相对 Phase A 的修复（Main review01）：
//  A. 每个精确来源只合成**一个**经校验的事件决策（有界 magnitude/confidence/uncertainty，模型不是权威）；
//     真实驱动动态情绪/兴趣/共同经历/风格提示；机器人沉默也持久因果状态；分析按 key 严格串行有界。
//  B. 来源回访走真实预留→生成携带→发送前后用**当前**状态重查→送达 ACK 一次/未知挂起/重启不重发；
//     窗口能力来自真实入站来源登记，不信任调用方开关；必要工具结果永不被闸门。
//  C. 更正/遗忘对完整提示（历史/查询引用/离线背景）做来源感知屏蔽；退役走串行安全点，
//     no-session 视为已清，ACK 以持久结果为准；失败/容量如实暴露；不取消他人有效查询。
//  D. 收藏资格从真实宿主证据推导（来源语义/显式宿主复核/已知可复用资产）；模型 meta 只能收窄；
//     同意=本人肯定表达，负向/引用/撤回不算；同意记录不存原始人话/凭据。
//  E. 规范宿主身份 fail-closed；损坏状态逐字节保留并降级；来源登记有界与持久环一致；
//     动态提示全部序列化为数据；不声称无限保留。
import fs from 'node:fs';
import path from 'node:path';
import { createSocialMemory, extractSocialClaims } from './memory.js';
import { createAffectState } from './affect.js';
import { createInitiativeState } from './initiative.js';
import { buildSocialStyle, decideImageCollection, imageContextNote } from '../render/social-style.js';
import { buildCultureContext } from '../knowledge/context.js';
import { relevantHits } from '../knowledge/store.js';
import { resolvePlatformCapabilities } from '../onebot/capabilities.js';
import { createCompanionSettings } from './companion-settings.js';
import { companionSupportCatalog } from './companion-catalog.js';
import { createCompanionContinuity } from './companion-continuity.js';
import { affirmativeCompletion, topicAffinity, completedTopic } from './companion-recall.js';

const KEY_RE = /^(?:group|private):(?:\d{5,12}|[a-fA-F0-9]{16,64})$/;
const USER_RE = /^[A-Za-z0-9_.:@-]{1,64}$/;
const MAX_RECENT_SOURCES = 256;
const MAX_MASKS = 200;
const MAX_FEEDBACK = 200;
const MAX_QUEUE_PER_KEY = 2;
const MAX_TOTAL_ANALYSIS = 12;
const WINDOW_TTL_MS = 300000;

// 同意语义：逐分句判定，必须是本人肯定表达；否定/引用转述/收回都不构成同意。
const CONSENT_POSITIVE = /(?:这张|这些|这张图|我的?图|我的?梗图|我的?表情包|梗图|表情包|图|表情)?[^。！？!?]{0,12}(?:可以|随便|尽管)(?:收藏|存(?:下来)?|拿去用|使用)/;
const CONSENT_WITHDRAW = /(?:别|不要|不可以|不能|禁止|不准|收回|撤销|取消)(?:再)?[^。！？!?]{0,8}(?:收藏|存|用|授权)|收回授权|撤销授权|取消授权/;
const ATTRIBUTION = /(?:他|她|它|他们|她们|群里|有人说|据说|听说|转发|quote|转述)/;
// 引号/举例/假设语境：不是本人肯定授权（也不是撤回）
const QUOTED_EXAMPLE = /[“”"「」『』‘’]|举例|例子|比如|例如|假如|如果|假设|打个比方|这句话|引号/;
const NEGATION = /(?:不|别|没|莫|禁止|不准|拒绝)/;
const SENSITIVE = /password|passwd|pwd|token|secret|api[_-]?key|authorization|bearer|cookie|session[_-]?id|密码|口令|令牌|验证码|私钥|银行卡|卡号|身份证/i;

// 宿主侧图片语义（只来自真实来源文本/元数据；模型 meta 不在此列）
const HOST_KIND_RULES = [
  { kind: 'sensitive', re: /私密|隐私|敏感|身份证|病历/ },
  { kind: 'private', re: /私人|自拍|私照/ },
  { kind: 'screenshot', re: /截图|截屏/ },
  { kind: 'photo', re: /照片|实拍|拍照/ },
  { kind: 'meme', re: /梗图|表情包|meme|沙雕图|斗图/ },
  { kind: 'sticker', re: /贴纸|sticker/ },
];
const DENY_KINDS = new Set(['sensitive', 'private', 'screenshot', 'photo']);

// 无分析器时的确定性宿主启发（有界、可解释、低置信；不是通用语义理解）
const HOST_AFFECT = [
  { kind: 'praise', re: /(夸|太强了|好厉害|真棒|yyds|喜欢你|爱了|感谢)/ },
  { kind: 'teasing', re: /(笑死|草|hhh|绷不住|乐了|好活)/ },
  { kind: 'conflict', re: /(气死|烦死|无语|讨厌|有病|吵|崩溃)/ },
  { kind: 'attack', re: /(滚|垃圾|废物|恶心|傻)/ },
  { kind: 'correction', re: /(说错了|更正|纠正|其实是)/ },
  { kind: 'repetition', re: /(又来了|还是这|怎么又|老是)/ },
];

function safeId(v, re, max = 128) {
  const s = String(v ?? '');
  return s.length > 0 && s.length <= max && re.test(s) ? s : null;
}
function scopeOf(key) {
  const k = String(key ?? '');
  if (k.startsWith('group:')) return { type: 'group', id: k.slice(6) };
  if (k.startsWith('private:')) return { type: 'private', id: k.slice(8) };
  return null;
}
function toMs(raw, at) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    if (raw > 1e12) return { time: raw, timeSource: 'event-ms' };
    if (raw > 1e9) return { time: Math.round(raw * 1000), timeSource: 'event-seconds' };
  }
  return { time: at, timeSource: 'observed-time' };
}
function normalizeClaim(s) {
  return String(s ?? '').toLowerCase().replace(/[\s。！？!?…，,、；;：:（）()【】\[\]"'`~]/g, '');
}

// A future-tense word is memory evidence, never consent to be chased later.
// Automatic progress checks require an affirmative request to ask the speaker.
function requestedProgressCheck(text) {
  const t = String(text ?? '');
  if (t.length > 400) return false; // The persisted source bound must preserve the entire request.
  if (/(?:不是|并非|从来没|从未|不曾|没(?:有)?(?:让|叫|要求|请)|未(?:曾)?(?:让|叫|要求)|[？?]|算了|什么意思|什么含义|怎么理解|怎么解释|别|不要|不用|不必|不准|禁止|取消|撤销|无需|不需要|他说|她说|有人说|如果|假如|举例|比如|[“”"「」『』])/.test(t)) return false;
  return /(?:^|[，,。！!：:\s])(?:回头|稍后|过会儿?|等会儿?|一会儿?|到时候|下次)(?:你)?(?:记得|再|来|帮我|请|麻烦你|顺便|一下|\s){0,4}(?:问问我|问我|找我确认)/.test(t);
}
function implicitAutoFollowup(proposal) {
  return proposal?.reason === 'source-backed-unfinished-discussion'
    && !requestedProgressCheck(proposal.source?.text);
}

// Conservative real-source assertion: a candidate title must occur in an affirmative own event claim.
// Uncertain, quoted, negated or unrelated messages cannot grant participation evidence.
function hostEventAssertion(text, title) {
  const t = String(text ?? '');
  if (SENSITIVE.test(t) || ATTRIBUTION.test(t) || QUOTED_EXAMPLE.test(t)
      || /(?:不(?:是|曾|想|会|能|算|要)|没(?:有|去|打|参)|未(?:曾|参)|否认|玩笑|假设|如果|据说|听说|虚构)/.test(t)) return false;
  if (!/(?:我们|我和|一起|共同|参加|参与)/.test(t)) return false;
  const canonical = (value) => normalizeClaim(value).replace(/[了过]/g, '');
  const claim = canonical(title);
  return claim.length >= 2 && canonical(t).includes(claim);
}

export function createSocialRuntime({
  config = {}, log = null, botUserId = '', now = () => Date.now(),
  knowledge = null, analyzer = null, fsImpl = fs, onAffect = null, onInvalidate = null, selfContext = null,
} = {}) {
  const social = config?.social ?? {};
  const enabled = social.enabled === true;
  const sessionCwd = config?.dsh?.sessionCwd || 'state/agents';
  const stateDir = path.resolve(social.stateDir || path.join(sessionCwd, 'social'));
  const denyUsers = new Set((config?.allow?.denyUsers ?? []).map(String));
  const importedDelay=Math.max(5,Math.min(120,Math.round((social.initiative?.followupDelayMs??900000)/60000)));
  const importedTtl=Math.max(importedDelay+1,Math.min(1440,Math.max(15,Math.ceil((social.initiative?.followupTtlMs??3600000)/60000))));
  const companionSettings = createCompanionSettings({file:path.join(stateDir,'companion-settings.json'),fsImpl,
    defaults:{styleFeedback:social.styleFeedback?.enabled!==false,followupEnabled:social.initiative?.enabled===true,
      followupDelayMinutes:importedDelay,followupTtlMinutes:importedTtl}});
  const requestFollowups=new WeakMap();
  const settings = () => companionSettings.get();
  const feedbackEnabled = () => settings().styleFeedback;
  const stickerConsentEnabled = social.stickerConsent?.enabled !== false;
  const initiativeEnabled = () => social.initiative?.enabled === true && settings().followupEnabled;
  const analysisEnabled = social.analysis?.enabled === true && Boolean(analyzer);
  // 平台能力唯一来源：显式 onebot.platform enum（+普通账号数字 selfId）。配置在 loadConfig 已校验，
  // 这里再按 fail-closed 解析一次：伪造配置对象同样不能被当作授权。调用方/宿主布尔不参与授权。
  const capability = resolvePlatformCapabilities({ config });
  const platform = Object.freeze({
    platform: capability.platform,
    proactivePush: capability.proactivePush,
    arbitraryColdPush: capability.arbitraryColdPush,
    passiveWindowFollowup: capability.passiveWindowFollowup,
    sourcedProactive: capability.sourcedProactive,
    requiresInboundWindow: capability.requiresInboundWindow,
    dispatcher: capability.dispatcher,
    maxDuePerTick: capability.maxDuePerTick,
  });

  const memory = createSocialMemory({ file: path.join(stateDir, 'memory.json'), now, log, fsImpl });
  const continuity = createCompanionContinuity({
    file: path.join(stateDir, 'companion-continuity.json'), now, fsImpl, getSettings:settings,
    invalid: turn => isMaskedTurn(turn.key, { messageId: turn.messageId, text: [turn.text ?? turn.userText, turn.selfText].filter(Boolean).join(' ') })
      || memory.isTombstoned({ key: turn.key, userId: turn.userId, messageId: turn.messageId, text: turn.text ?? turn.userText ?? '' }),
  });
  const affect = createAffectState({
    file: path.join(stateDir, 'affect.json'), now, log, fsImpl,
    identity: { persona: 'qq-bridge', values: ['honesty', 'privacy', 'boundaries'], permissions: { proactive: false } },
    config: { interests: Array.isArray(social.personaInterests) ? social.personaInterests : [], minInterestRepeats: 3 },
  });
  const initiative = createInitiativeState({
    file: path.join(stateDir, 'initiative.json'), now, log, fsImpl,
    // 官方通道必须保持既有被动窗口行为；只有解析器确认的普通账号能力才把 sourced 提交通道打开。
    config: { maxQueue: social.initiative?.maxPending ?? 8, platformSupportsProactive: capability.sourcedProactive },
  });

  // Retire only unsent legacy heuristic tasks; preserve delivered/unknown ACK history.
  for (const proposal of initiative.list()) {
    if (proposal.status === 'pending' && implicitAutoFollowup(proposal)) {
      initiative.cancel(proposal.id, 'implicit-followup-retired');
    }
  }

  const styles = new Map();
  const styleCues = new Map(); // key -> 有界风格提示（来自分析产物，序列化为数据）
  function styleFor(key) {
    let s = styles.get(key);
    if (!s) { s = buildSocialStyle({ conversationId: key, maxRecent: 12 }); styles.set(key, s); }
    return s;
  }

  // ── 有界持久运行时状态（来源登记环 + 同意 + 反馈 + 回访 ACK）──
  const runtimeStateFile = path.join(stateDir, 'social-runtime.json');
  // masks：隐私义务（messageId/claimHash/范围），跨重启持久；不存被遗忘的原始文本值。
  const runtimeState = { sources: [], consent: [], feedback: [], acked: [], masks: [] };
  let stateWritable = true;
  let stateCorrupt = false;
  function loadRuntimeState() {
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(runtimeStateFile, 'utf8'));
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.sources) || !Array.isArray(parsed.consent) || !Array.isArray(parsed.feedback) || !Array.isArray(parsed.acked)) {
        throw new Error('bad-shape');
      }
      runtimeState.sources = parsed.sources.slice(-MAX_RECENT_SOURCES);
      runtimeState.masks = Array.isArray(parsed.masks) ? parsed.masks.slice(-MAX_MASKS) : [];
      runtimeState.consent = parsed.consent.slice(-200);
      runtimeState.feedback = parsed.feedback.slice(-MAX_FEEDBACK);
      runtimeState.acked = parsed.acked.slice(-200);
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        // 严格诚实：损坏/不支持版本的文件逐字节保留，进入只读降级，绝不再覆盖写。
        stateCorrupt = true;
        stateWritable = false;
        log?.warn?.('social-runtime.state-corrupt', { file: runtimeStateFile, error: String(err?.message ?? err), degraded: true });
      }
    }
  }
  function persistRuntimeState() {
    if (!enabled || !stateWritable || stateCorrupt) return false;
    pruneMasks();
    try {
      fsImpl.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const tmp = `${runtimeStateFile}.tmp`;
      fsImpl.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: new Date(now()).toISOString(), ...runtimeState }, null, 1), { mode: 0o600 });
      fsImpl.renameSync(tmp, runtimeStateFile);
      try { fsImpl.chmodSync(runtimeStateFile, 0o600); } catch { /* ignore */ }
      return true;
    } catch (err) {
      stateWritable = false;
      log?.warn?.('social-runtime.state-persist-failed', { error: String(err?.message ?? err) });
      return false;
    }
  }
  loadRuntimeState();
  const sourceIndex = new Map();
  // Event attestations retain bounded real host excerpts in memory only; metadata IDs alone are not evidence.
  const sourceEvidence = new Map();
  function reindex() {
    sourceIndex.clear();
    for (const rec of runtimeState.sources) if (rec && typeof rec.k === 'string' && !sourceIndex.has(rec.k)) sourceIndex.set(rec.k, rec);
  }
  reindex();
  function pushSource(rec) {
    runtimeState.sources.push(rec);
    while (runtimeState.sources.length > MAX_RECENT_SOURCES) {
      const evicted = runtimeState.sources.shift();
      if (evicted?.k && sourceIndex.get(evicted.k) === evicted) sourceIndex.delete(evicted.k);
      if (evicted?.k) sourceEvidence.delete(evicted.k);
    }
    sourceIndex.set(rec.k, rec);
    persistRuntimeState();
  }

  // ── 不可变归一化 HOST 来源（规范身份 fail-closed；重放不重定时；作者冲突不处理）──
  function normalizeSource(event = {}) {
    const key = safeId(event.key, KEY_RE, 120);
    const userId = safeId(event.userId, USER_RE, 64);
    if (!key || !userId) {
      throw Object.assign(new Error('social runtime: invalid host identity'), { code: 'MEMORY_INPUT_INVALID' });
    }
    const text = String(event.text ?? '').slice(0, 2000);
    const at = now();
    const rawMessageId = safeId(event.messageId, /^[A-Za-z0-9_.:@-]{1,96}$/, 96);
    const messageId = rawMessageId || `synthetic-${hashOf([key, userId, String(event.time ?? ''), text].join('|'))}`;
    const memoKey = `${key}|${messageId}`;
    const prior = sourceIndex.get(memoKey);
    const derived = toMs(event.time, at);
    const identityConflict = Boolean(prior && prior.userId !== userId);
    return Object.freeze({
      key, userId: prior ? prior.userId : userId, messageId, syntheticMessageId: !rawMessageId,
      text,
      time: prior ? prior.time : derived.time,
      timeSource: prior ? prior.timeSource : derived.timeSource,
      observedAt: prior ? prior.observedAt : at,
      nickname: event.nickname ? String(event.nickname).slice(0, 40) : null,
      scope: scopeOf(key),
      mediaMeta: Object.freeze([...(Array.isArray(event.mediaMeta) ? event.mediaMeta : [])]),
      identityConflict,
      prior: prior ?? null,
    });
  }
  function hashOf(s) {
    let h = 0;
    for (let i = 0; i < s.length; i += 1) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
    return `${Math.abs(h).toString(36)}${s.length.toString(36)}`;
  }
  function registerSource(src) {
    if (src.prior) return;
    pushSource({ k: `${src.key}|${src.messageId}`, userId: src.userId, time: src.time, timeSource: src.timeSource, observedAt: src.observedAt, nickname: src.nickname });
    if (!SENSITIVE.test(src.text)) sourceEvidence.set(`${src.key}|${src.messageId}`, { userId: src.userId, text: src.text });
  }
  function memorySource(src) {
    return { key: src.key, userId: src.userId, messageId: src.messageId, text: src.text, time: src.time, nickname: src.nickname };
  }

  // ── 真实入站窗口登记（被动窗口能力来自实际来源，不信任调用方开关）──
  const windows = new Map();
  function registerWindow(src) {
    windows.set(src.key, { userId: src.userId, messageId: src.messageId, at: now(), recalled: false });
  }
  function windowAttestation(key) {
    const w = windows.get(key);
    if (!w || w.recalled) return { passiveWindow: false, reason: w?.recalled ? 'source-recalled' : 'no-current-source' };
    const age = now() - w.at;
    if (age > WINDOW_TTL_MS) return { passiveWindow: false, reason: 'stale-window', sourceAgeMs: age };
    return { passiveWindow: true, sourceAgeMs: age, messageId: w.messageId, userId: w.userId };
  }

  // ── 同意（本人肯定表达；不存原始人话/凭据；撤回/撤回消息真正撤销）──
  function consentFor(key, userId) {
    return runtimeState.consent.find((c) => c.key === key && c.userId === userId) ?? null;
  }
  function consentState(key, userId) {
    const c = consentFor(key, userId);
    return c ? c.state : 'none';
  }
  function grantReuseConsent({ key, userId, by = 'member', source = null, kinds = ['meme', 'sticker'] } = {}) {
    if (!stickerConsentEnabled) return { ok: false, reason: 'disabled' };
    if (!safeId(key, KEY_RE, 120) || !safeId(userId, USER_RE, 64)) return { ok: false, reason: 'invalid' };
    const existing = consentFor(key, userId);
    const record = {
      key, userId, by: String(by).slice(0, 20), kinds: [...kinds], state: 'granted',
      sourceMessageId: source?.messageId ?? null, sourceTime: Number.isFinite(source?.time) ? source.time : null,
      at: now(), evidence: 'own-source-affirmative',
    };
    if (existing) Object.assign(existing, record);
    else runtimeState.consent.push(record);
    while (runtimeState.consent.length > 200) runtimeState.consent.shift();
    persistRuntimeState();
    return { ok: true, record: { ...record } };
  }
  function revokeReuseConsent({ key, userId, reason = 'withdrawn', sourceMessageId = null }) {
    const existing = consentFor(key, userId);
    if (!existing || existing.state === 'revoked') return { ok: false, reason: 'no-consent' };
    existing.state = 'revoked';
    existing.revokedAt = now();
    existing.revokeReason = String(reason).slice(0, 40);
    if (sourceMessageId) existing.revokedByMessageId = String(sourceMessageId).slice(0, 96);
    persistRuntimeState();
    return { ok: true, reason };
  }
  /** 逐分句判定本人肯定同意/撤回；否定、引用转述一律不是授权。 */
  function detectConsent(text) {
    const clauses = String(text ?? '').split(/[。！？!?\n；;]/).map((c) => c.trim()).filter(Boolean);
    let verdict = null;
    for (const clause of clauses) {
      if (ATTRIBUTION.test(clause)) continue; // 引用/转述他人不是本人授权（原始文本永不落盘）
      if (QUOTED_EXAMPLE.test(clause)) continue; // 引号/举例/假设语境不是本人肯定授权
      const withdraw = CONSENT_WITHDRAW.test(clause) && !CONSENT_POSITIVE.test(clause.replace(CONSENT_WITHDRAW, ''));
      if (withdraw) { verdict = 'revoked'; continue; }
      if (CONSENT_POSITIVE.test(clause) && !NEGATION.test(clause.replace(CONSENT_POSITIVE, ''))) verdict = verdict ?? 'granted';
    }
    return verdict;
  }

  // ── 收藏资格（D：宿主证据是权威；模型 meta 只能收窄）──
  function hostImageMeta({ text = '', mediaMeta = [] } = {}) {
    const t = String(text ?? '');
    for (const rule of HOST_KIND_RULES) if (rule.re.test(t)) return { kind: rule.kind, origin: 'host-text' };
    for (const m of mediaMeta ?? []) {
      const k = String(m?.kind ?? '');
      if (k === 'mface' || k === 'face') return { kind: 'sticker', origin: 'host-media' };
    }
    return { kind: 'unknown', origin: 'host-none' };
  }
  function mergeMeta(hostMeta = {}, modelMeta = {}) {
    const hostKind = String(hostMeta?.kind ?? 'unknown');
    const modelKind = String(modelMeta?.kind ?? 'unknown');
    // 宿主未知就保持未知；模型只能收窄成拒绝类别（sensitive/private/screenshot/photo），
    // 永远不能把未知/可收藏资产升格或替换。
    const kind = hostKind !== 'unknown' ? hostKind : (DENY_KINDS.has(modelKind) ? modelKind : 'unknown');
    return {
      kind,
      personal: modelMeta.personal === true || hostMeta.personal === true,
      protected: modelMeta.protected === true || hostMeta.protected === true,
      sensitive: modelMeta.sensitive === true || hostMeta.sensitive === true,
      screenshot: modelMeta.screenshot === true || hostMeta.screenshot === true,
      photo: modelMeta.photo === true || hostMeta.photo === true,
      private: modelMeta.private === true || hostMeta.private === true,
    };
  }
  function stickerEligibility({ source = null, meta = {}, modelMeta = null } = {}) {
    const key = source?.key ?? null;
    const userId = source?.userId ?? null;
    const consent = key && userId ? consentFor(key, userId) : null;
    const consented = Boolean(consent && consent.state === 'granted');
    const restricted = key && userId ? affect.context(key, { userId }).boundary?.active === true : false;
    const trustedSource = Boolean(source && source.messageId && !denyUsers.has(String(userId)) && !restricted);
    const merged = mergeMeta(meta ?? {}, modelMeta ?? {});
    const hostKindKnown = merged.kind === 'meme' || merged.kind === 'sticker';
    const ctx = {
      trustedSource,
      reuseConsentVerified: consented && hostKindKnown,
      knownReusableAsset: consented && hostKindKnown && Array.isArray(consent?.kinds) && consent.kinds.includes(merged.kind),
    };
    const verdict = decideImageCollection(merged, ctx);
    const hostDenied = DENY_KINDS.has(String(meta?.kind ?? 'unknown'));
    const reasonCode = verdict.collectible
      ? 'host-verified-reuse'
      : (hostDenied || String(verdict.reason ?? '').startsWith('explicit privacy') ? 'explicit-privacy' : 'no-host-consent');
    return {
      ...verdict,
      collectible: verdict.collectible && !hostDenied,
      reasonCode, consented, trustedSource,
      consentState: key && userId ? consentState(key, userId) : 'none',
    };
  }

  // ── 观察（可信准入后）：登记来源/窗口/同意/确定性 capture + 有界串行分析 ──
  function observe(event, ctx = {}) {
    let source;
    try { source = normalizeSource(event); } catch (err) { return { skipped: 'invalid-identity', error: err?.code ?? 'MEMORY_INPUT_INVALID' }; }
    if (denyUsers.has(String(source.userId))) return { source, skipped: 'denied-user' };
    if (source.identityConflict) return { source, skipped: 'identity-conflict' };
    registerSource(source);
    if (stickerConsentEnabled) {
      const verdict = detectConsent(source.text);
      if (verdict === 'revoked') revokeReuseConsent({ key: source.key, userId: source.userId, reason: 'own-source-withdrawal', sourceMessageId: source.messageId });
      else if (verdict === 'granted') grantReuseConsent({ key: source.key, userId: source.userId, by: 'member', source });
    }
    if (!enabled) return { source, disabled: true };
    registerWindow(source);
    let capture = null;
    if (ctx.capture !== false) capture = captureWithMasking(source);
    let proposal = null;
    if (initiativeEnabled() && capture && ctx.eligible !== false) {
      const pending = requestedProgressCheck(source.text)
        && (capture.accepted ?? []).find((a) => a.category === 'pending' && a.truthKind === 'self-report');
      if (pending) {
        proposal = proposeFollowup({
          source,
          content: '你之前让我回头问的那件事，后来怎么样了？',
          kind: 'followup',
          dueAt: now() + (settings().followupDelayMinutes * 60000),
          expiresAt: now() + (settings().followupTtlMinutes * 60000),
          reason: 'source-backed-unfinished-discussion',
        });
      }
    }
    closeCompletedFollowups(source);
    const decision = enqueueDecision(source, capture);
    return { source, capture, proposal, decision };
  }

  // ── A：每来源一次、有界串行的事件决策（分析只是不可信输入）──
  const queues = new Map();
  const stats = { decisions: 0, analysisAttempted: 0, analysisCompleted: 0, analysisFailed: 0, analysisDropped: 0, inflight: 0, admitted: 0 };
  const pendingJobs = new Set();
  function enqueueDecision(source, capture) {
    const run = (withAnalysis = true) => runDecision(source, capture, withAnalysis);
    if (!analysisEnabled) return Promise.resolve(run());
    let q = queues.get(source.key);
    if (!q) { q = { tail: Promise.resolve(), depth: 0 }; queues.set(source.key, q); }
    // 原子准入：已排期（含尚未启动）的全局任务数必须计入上限，避免同步突发绕过。
    if (q.depth >= MAX_QUEUE_PER_KEY || pendingJobs.size >= MAX_TOTAL_ANALYSIS) {
      stats.analysisDropped += 1;
      return Promise.resolve({ degraded: true, code: 'ANALYSIS_QUEUE_FULL', dropped: true });
    }
    q.depth += 1;
    stats.admitted += 1;
    const task = q.tail.then(async () => {
      stats.inflight += 1;
      try {
        return await run(true);
      } finally {
        stats.inflight = Math.max(0, stats.inflight - 1);
        q.depth = Math.max(0, q.depth - 1);
        pendingJobs.delete(task);
      }
    });
    pendingJobs.add(task);
    q.tail = task.catch(() => {});
    return task;
  }
  /** S3（review02）：给可选分析的严格有界宿主上下文（精确范围；屏蔽失效来源；只读数据）。 */
  function analysisHostContext(source) {
    const recent = [];
    for (const rec of runtimeState.sources.slice(-6).reverse()) {
      if (recent.length >= 4) break;
      const [k, messageId] = String(rec.k ?? '').split('|');
      if (k !== source.key) continue;
      if (isMaskedMessage(k, messageId)) continue;
      const evidence = sourceEvidence.get(rec.k);
      if (!evidence) continue;
      recent.push({ userId: rec.userId, messageId, text: evidence.text.slice(0, 120) });
    }
    return { conversation: source.key, senderUserId: source.userId, sourceMessageId: source.messageId, recentSources: recent };
  }
  async function runDecision(source, capture, withAnalysis = true) {
    let analysis = null;
    let analysisCode = null;
    if (withAnalysis && analysisEnabled) {
      stats.analysisAttempted += 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), social.analysis?.timeoutMs ?? 15000);
      timer.unref?.();
      try {
        const result = await analyzer.analyze({
          key: source.key, userId: source.userId, text: source.text, signal: controller.signal,
          context: analysisHostContext(source),
        });
        if (result?.ok && result.analysis) { analysis = result.analysis; stats.analysisCompleted += 1; }
        else { stats.analysisFailed += 1; analysisCode = result?.code ?? 'ANALYSIS_INVALID'; }
      } catch (err) {
        stats.analysisFailed += 1;
        analysisCode = err?.code ?? 'ANALYSIS_UNAVAILABLE';
      } finally { clearTimeout(timer); }
    }
    const decision = composeDecision(source, analysis, analysisCode);
    applyDecision(source, decision, capture);
    return decision;
  }
  function composeDecision(source, analysis, analysisCode) {
    const decision = {
      source: { key: source.key, userId: source.userId, messageId: source.messageId },
      emotion: null, interest: null, styleHints: [], topic: null, event: null,
      analysisCode: analysisCode ?? (analysis ? null : 'ANALYSIS_DISABLED'),
    };
    if (analysis?.emotion?.event) {
      const dims = analysis.emotion.dims ?? {};
      let movement = 0;
      for (const v of Object.values(dims)) movement += Math.abs(Number(v) || 0);
      const magnitude = Math.max(0.1, Math.min(0.8, Number(movement.toFixed(2)) || 0.3));
      const uncertain = analysis.emotion.certainty !== 'certain';
      decision.emotion = {
        kind: { praised: 'praise', teased: 'teasing', conflict: 'conflict', attack: 'attack', corrected: 'correction', repetition: 'repetition' }[analysis.emotion.event] ?? null,
        magnitude, confidence: uncertain ? 0.45 : 0.8, ambiguous: uncertain,
        dims,
      };
      if (!decision.emotion.kind) decision.emotion = null;
    } else if (!analysis) {
      const text = String(source.text ?? '');
      for (const rule of HOST_AFFECT) {
        if (rule.re.test(text)) {
          decision.emotion = { kind: rule.kind, magnitude: 0.35, confidence: 0.5, ambiguous: true, dims: {}, heuristic: true };
          break;
        }
      }
    }
    if (analysis?.topic?.label) {
      decision.topic = { label: String(analysis.topic.label).slice(0, 120), status: analysis.topic.status ?? 'ongoing' };
      decision.interest = { topic: decision.topic.label, magnitude: analysis.topic.status === 'resolved' ? -0.5 : 0.5 };
    }
    decision.styleHints = (analysis?.styleHints ?? []).slice(0, 4).map((h) => String(h).slice(0, 200));
    decision.facts = (analysis?.facts ?? []).slice(0, 8).map((f) => ({
      text: String(f.text ?? '').slice(0, 400), category: f.category, aspect: f.aspect, value: f.value, truthKind: f.truthKind,
    }));
    if (analysis?.event) decision.event = analysis.event;
    return decision;
  }
  function applyDecision(source, decision, capture) {
    stats.decisions += 1;
    // S1（review02）：迟到的可选分析不得重新引入已遗忘/更正/屏蔽来源的事实或提示。
    let invalidatedNow = false;
    try {
      invalidatedNow = isMaskedMessage(source.key, source.messageId)
        || memory.isTombstoned({ key: source.key, userId: source.userId, text: source.text, messageId: source.messageId });
    } catch { invalidatedNow = false; }
    if (invalidatedNow) {
      decision.dropped = 'invalidated-source';
      decision.applied = false;
      decision.changed = false;
      decision.ingest = { accepted: 0, rejected: 0, boundaryDropped: 0 };
      decision.styleHints = [];
      decision.event = null;
      decision.facts = [];
      return decision;
    }
    if (decision.topic?.status === 'resolved') decision.closedFollowups = closeCompletedFollowups(source, decision.topic.label);
    try {
      // 每个精确来源只应用一次 affect 决策（优先情绪；情绪过弱则记兴趣证据）
      const event = { key: source.key, userId: source.userId, messageId: source.messageId, text: source.text, time: source.time };
      if (decision.emotion && decision.emotion.kind) {
        const result = affect.applyEvent(event, {
          kind: decision.emotion.kind, magnitude: decision.emotion.magnitude,
          confidence: decision.emotion.confidence, ambiguous: decision.emotion.ambiguous === true,
          reason: `decision:${decision.analysisCode ?? 'analysis'}`, source: { key: source.key, userId: source.userId, messageId: source.messageId, time: source.time },
        });
        decision.applied = result?.applied === true;
        decision.changed = result?.changed === true;
      } else if (decision.interest) {
        const result = affect.applyEvent(event, {
          kind: 'interest', topic: decision.interest.topic, magnitude: decision.interest.magnitude,
          reason: 'topic-evidence', source: { key: source.key, userId: source.userId, messageId: source.messageId, time: source.time },
        });
        decision.applied = result?.applied === true;
        decision.changed = result?.changed === true;
      } else {
        decision.applied = false;
      }
    } catch (err) {
      decision.applied = false;
      decision.error = String(err?.message ?? err).slice(0, 80);
    }
    // 风格提示进入会话级反重复观察（真实影响后续表达），并作为有界会话提示留存
    const style = styleFor(source.key);
    for (const hint of decision.styleHints.slice(0, 2)) {
      style.recordExpression(hint, { kind: 'question' });
      const cues = styleCues.get(source.key) ?? [];
      cues.push(hint);
      while (cues.length > 3) cues.shift();
      styleCues.set(source.key, cues);
    }
    style.recordExpression(source.text);
    // Model event references are candidates; each attesting member must actually assert this event.
    if (decision.event && typeof decision.event.title === 'string') {
      const title = decision.event.title;
      if (!hostEventAssertion(source.text, title)) {
        decision.eventResult = { status: 'rejected', code: 'HOST_EVENT_ASSERTION_REQUIRED' };
      } else {
        try {
          const participants = Array.isArray(decision.event.participants) ? decision.event.participants.filter((p) => USER_RE.test(String(p))).slice(0, 8) : [];
          const wanted = Array.isArray(decision.event.attestationMessageIds) ? decision.event.attestationMessageIds.slice(0, 8) : [];
          const attestations = [];
          for (const messageId of wanted) {
            if (String(messageId) === source.messageId || isMaskedMessage(source.key, messageId)) continue;
            const rec = sourceIndex.get(`${source.key}|${String(messageId)}`);
            const evidence = sourceEvidence.get(`${source.key}|${String(messageId)}`);
            if (rec && evidence && evidence.userId === rec.userId && participants.includes(rec.userId)
                && hostEventAssertion(evidence.text, title)) {
              attestations.push({ key: source.key, userId: rec.userId, messageId: String(messageId), time: rec.time });
            }
          }
          const result = memory.recordEvent({
            key: source.key, source: memorySource(source),
            event: { title, time: source.time, participants, summary: source.text.slice(0, 400), attestations },
          });
          decision.eventResult = { status: result.status, code: result.code ?? null, truthKind: result.event?.truthKind ?? null, attested: result.event?.attestedParticipants ?? [] };
        } catch (err) {
          decision.eventResult = { status: 'rejected', code: err?.code ?? 'EVENT_INVALID' };
        }
      }
    }
    // 不可信产物只走严格提案：boundary 类一律拒绝——运行时不制造边界权威（边界只能来自真实来源的确定性 capture）
    const boundaryDropped = (decision.facts ?? []).filter((f) => f.category === 'boundary').length;
    const proposals = (decision.facts ?? []).filter((f) => f.category !== 'boundary' && f.text).map((f) => ({
      text: f.text, category: f.category, aspect: f.aspect, value: f.value, truthKind: f.truthKind,
    }));
    let ingest = { accepted: [], rejected: [] };
    if (proposals.length > 0) {
      try { ingest = ingestGroundedProposals(source, proposals); }
      catch (err) { ingest = { accepted: [], rejected: [{ code: err?.code ?? 'PROPOSAL_SCHEMA' }] }; }
    }
    decision.ingest = { accepted: ingest.accepted.length, rejected: ingest.rejected.length + boundaryDropped, boundaryDropped };
    if (capture?.accepted?.length || capture?.rejected?.length) decision.captureSummary = { accepted: capture.accepted.length, rejected: capture.rejected.length };
    const persisted=affect.flush();
    if(persisted&&decision.applied&&decision.emotion?.kind){
      try{onAffect?.({id:`${source.key}|${source.userId}|${source.messageId}`,time:source.time,kind:decision.emotion.kind,magnitude:decision.emotion.magnitude,confidence:decision.emotion.confidence});}catch{/* optional autonomy never blocks group learning */}
    }
  }
  /** 可选学习：等待本来源的决策完成（分析失败只降级学习）。 */
  async function learn(source, opts = {}) {
    if (!enabled) return { degraded: true, applied: 0, code: 'DISABLED' };
    if (source.identityConflict) return { degraded: true, applied: 0, code: 'IDENTITY_CONFLICT' };
    const decision = await runDecision(source, null, analysisEnabled && opts.analysis !== false);
    return {
      degraded: Boolean(decision.analysisCode && decision.analysisCode !== 'ANALYSIS_DISABLED'),
      applied: (decision.applied ? 1 : 0) + (decision.ingest?.accepted ?? 0),
      rejected: decision.ingest?.rejected ?? 0,
      code: decision.analysisCode ?? null,
      decision,
    };
  }
  function drain() {
    return Promise.allSettled([...pendingJobs]).then(() => undefined);
  }

  function ingestGroundedProposals(source, proposals) {
    return memory.ingestProposals({ source: memorySource(source), proposals, requireEvidence: true });
  }

  // Reuse existing bounded proposal ownership and send-time reservation checks.
  // A model label only narrows matching; it never supplies completion evidence.
  function closeCompletedFollowups(source, label = null) {
    if (!enabled || !affirmativeCompletion(source.text)
      || isMaskedTurn(source.key, source)) return 0;
    let closed = 0;
    for (const p of initiative.list()) {
      if (p.kind !== 'followup' || !['pending', 'reserved'].includes(p.status)
        || p.key !== source.key || p.target !== source.userId || p.source.userId !== source.userId
        || p.source.messageId === source.messageId || source.time < p.source.time
        || !completedTopic(source.text, p.source.text) || (label && !topicAffinity(p.source.text, label))) continue;
      const result = initiative.resolve(p.id);
      if (result?.persisted) closed++;
    }
    return closed;
  }

  // ── B：来源回访真实生命周期（预留→携带→重查→ACK）──
  const activeFollowups = new Map(); // key -> { id, handle, reservedAt, source }
  function hostViewFor(key, userId, extra = {}) {
    const win = windowAttestation(key);
    return {
      platformSupportsProactive: win.passiveWindow === true,
      mode: extra.mode,
      memberRestricted: extra.memberRestricted === true,
      topicClosed: extra.topicClosed === true,
      quiet: extra.quiet === true,
      budgetRemaining: extra.budgetRemaining,
      cooldownUntil: extra.cooldownUntil,
      semanticWillingness: extra.semanticWillingness,
    };
  }
  function reserveFollowup({ key, userId, mode = 'normal', memberRestricted = null } = {}) {
    if (!enabled || !initiativeEnabled()) return { reserved: false, reason: 'disabled' };
    const existing = activeFollowups.get(key);
    if (existing) return { reserved: true, id: existing.id, handle: existing.handle, reused: true, hint: existing.hint };
    // 只在本 key/本 owner 的到期提议里选择（全局 nextDue 的跨群最早项不得饿死本地合格回访）
    const at = now();
    const due = initiative.list()
      .filter((p) => p.status === 'pending' && p.key === key && p.target === userId && !implicitAutoFollowup(p))
      .filter((p) => Number.isFinite(p.dueAt) && p.dueAt <= at && Number.isFinite(p.expiresAt) && at <= p.expiresAt)
      .sort((a, b) => a.dueAt - b.dueAt)[0] ?? null;
    if (!due) return { reserved: false, reason: 'no-due-followup' };
    // 同一条来源消息不能自己"回访"自己：等下一个真实入站窗口再回访
    const win = windowAttestation(key);
    if (win.passiveWindow && win.messageId === due.source.messageId) return { reserved: false, reason: 'same-source' };
    if (memberRestricted === true) return { reserved: false, reason: 'member-restricted' };
    const host = hostViewFor(key, userId, { mode, memberRestricted });
    const gate = initiative.reserve(due.id, host);
    if (!gate.ok) return { reserved: false, reason: gate.reason ?? 'not-reservable' };
    const hint = `【回访】有真实来源的未结讨论可以顺带问一句（来源消息 ${due.source.messageId}）：${String(due.content).slice(0, 160)}；对方已结束/不愿谈就不要再提。`;
    const record = { id: due.id, handle: gate.handle, reservedAt: now(), source: due.source, hint };
    activeFollowups.set(key, record);
    return { reserved: true, id: due.id, handle: gate.handle, hint, source: due.source };
  }
  function settleFollowup({ key, outcome = 'failed' } = {}) {
    const record = activeFollowups.get(key);
    if (!record) return { ok: false, reason: 'no-active-followup' };
    const status = outcome === 'delivered' ? 'delivered' : outcome === 'unknown' ? 'unknown' : 'failed';
    const result = initiative.ack(record.handle, { status });
    activeFollowups.delete(key);
    return { ok: result?.ok === true, status, persisted: result?.persisted === true };
  }
  function followupState(key) {
    const record = activeFollowups.get(key);
    if (!record) {
      const due = initiative.list().find((p) => p.key === key);
      return { active: false, status: due?.status ?? 'none', id: due?.id ?? null };
    }
    return { active: true, status: 'reserved', id: record.id, source: record.source };
  }

  function recheckBeforeSend({ id = null, key = null, userId = null, host = {}, handle = null } = {}) {
    if (!enabled || !initiativeEnabled()) return { allow: false, reason: 'disabled' };
    // 未知宿主状态一律保持不发（不默认为允许）
    if (host?.mode === undefined && host?.passiveWindow === undefined && host?.platformSupportsProactive === undefined) {
      return { allow: false, hold: true, reason: 'unknown-host-state' };
    }
    const record = key ? activeFollowups.get(key) : null;
    const targetHandle = handle ?? record?.handle ?? null;
    if (implicitAutoFollowup(initiative.get(id ?? record?.id ?? ''))) return { allow: false, reason: 'no-followup-request' };
    const source = record?.source ?? initiative.get(id ?? record?.id ?? '')?.source ?? null;
    if (source?.recalled === true) return { allow: false, reason: 'source-recalled' };
    const win = windowAttestation(key ?? source?.key ?? '');
    if (!win.passiveWindow) return { allow: false, reason: win.reason ?? 'platform-unavailable' };
    const mergedHost = hostViewFor(key ?? '', userId ?? '', host);
    if (mergedHost.mode === 'mute' || mergedHost.mode === 'queries-only') return { allow: false, reason: `mode-${mergedHost.mode}` };
    if (targetHandle) {
      const check = initiative.recheckSend(targetHandle, mergedHost);
      return check.ok ? { allow: true } : { allow: false, reason: check.reason ?? 'not-ready', ...(check.reason === 'held' ? { hold: true } : {}) };
    }
    const readiness = initiative.readiness(id ?? record?.id ?? '', mergedHost);
    return readiness.ready ? { allow: true } : { allow: false, reason: readiness.reason ?? 'not-ready' };
  }
  /** 生成后/每片发送前的**当前**状态重查（查询/澄清/必要工具结果永不经过此闸门）。 */
  /** S2（review02）：可裁量闲聊的 accepted affect.evaluateParticipation + humorPolicy 建议。 */
  function evaluateParticipation({ kind = 'chat', key = '', userId = '' } = {}) {
    try {
      const verdict = affect.evaluateParticipation({ kind, key, userId });
      const humor = styleFor(key).humorPolicy({
        relationship: (() => { try { return memory.relationship({ key, userId }).familiarity.band; } catch { return 'stranger'; } })(),
        declinedTeasing: affect.context(key, { userId }).boundary?.active === true,
      });
      return { ...verdict, humor };
    } catch {
      return { allowed: true, always: false, reason: 'unavailable', humor: { allow: false, cautious: true } };
    }
  }

  function recheckProactiveSend({ key = null, userId = null, getHost = null, host = null, followupId = null } = {}) {
    const checked = ['mode', 'member', 'topic', 'source', 'recalled', 'time', 'budget', 'capability'];
    if (!enabled) return { allow: true, reason: 'social-disabled', checked };
    if((followupId||activeFollowups.has(key))&&!initiativeEnabled())return {allow:false,reason:'followup-disabled',checked};
    const current = typeof getHost === 'function' ? (getHost() ?? {}) : (host ?? {});
    if (current.mode === 'mute') return { allow: false, reason: 'mode-mute', checked };
    if (current.mode === 'queries-only') return { allow: false, reason: 'mode-queries-only', checked };
    if (current.memberRestricted === true) return { allow: false, reason: 'member-restricted', checked };
    if (current.topicClosed === true) return { allow: false, reason: 'topic-closed', checked };
    if (Number.isFinite(current.budgetRemaining) && current.budgetRemaining <= 0) return { allow: false, reason: 'budget', checked };
    if (Number.isFinite(current.cooldownUntil) && current.cooldownUntil > now()) return { allow: false, reason: 'cooldown', checked };
    const win = windowAttestation(key ?? '');
    if (!win.passiveWindow) return { allow: false, reason: win.reason ?? 'platform-unavailable', checked };
    const record = key ? activeFollowups.get(key) : null;
    if (record && (followupId === null || followupId === record.id)) {
      const source = record.source;
      if (source?.recalled === true) return { allow: false, reason: 'source-recalled', checked };
      const check = initiative.recheckSend(record.handle, hostViewFor(key, userId ?? '', current));
      if (!check.ok) return { allow: false, reason: check.reason ?? 'not-ready', checked };
    }
    void userId;
    return { allow: true, checked };
  }
  function initiativeGate(args) { return recheckProactiveSend(args); }
  function initiativeAck({ id, status = 'delivered' } = {}) {
    if (!enabled || social.initiative?.enabled!==true) return { ok: false, reason: 'disabled' };
    const record = [...activeFollowups.values()].find((r) => r.id === id);
    if (record) return settleFollowup({ key: [...activeFollowups.entries()].find(([, r]) => r.id === id)?.[0], outcome: status === 'delivered' ? 'delivered' : status === 'unknown' ? 'unknown' : 'failed' });
    if (runtimeState.acked.includes(id)) return { ok: false, reason: 'already-acked' };
    const fn = status === 'delivered' ? initiative.markDelivered : status === 'resolved' ? initiative.resolve : initiative.cancel;
    const result = fn(id);
    if (result?.ok) { runtimeState.acked.push(id); while (runtimeState.acked.length > 200) runtimeState.acked.shift(); persistRuntimeState(); }
    return result ?? { ok: false, reason: 'unknown-proposal' };
  }
  function followupHint({ key, userId, host = {} }) {
    const reservation = reserveFollowup({ key, userId, mode: host.mode, memberRestricted: host.memberRestricted });
    return reservation.reserved ? reservation.hint : null;
  }
  function proposeFollowup(candidate = {}) {
    if (!enabled || !initiativeEnabled()) return { accepted: false, reason: 'disabled' };
    if (implicitAutoFollowup(candidate)) return { accepted: false, reason: 'no-followup-request' };
    if (candidate.reason === 'source-backed-unfinished-discussion') {
      const existing = initiative.list().find((p) => p.reason === candidate.reason
        && p.key === candidate.source?.key && p.target === candidate.source?.userId
        && p.expiresAt >= now() && normalizeClaim(p.source.text) === normalizeClaim(candidate.source?.text));
      if (existing) return { accepted: false, reason: 'duplicate-topic', existingId: existing.id };
    }
    return initiative.propose({ ...candidate, key: candidate.source?.key, target: candidate.source?.userId });
  }

  // ── B2：普通账号的真实来源回访（只有显式 qq-account + 数字 selfId 才可用）──
  // 该路径不信任调用方/宿主布尔；需要：真实持久来源 + 当前宿主闸门 + 既有预留/ACK 生命周期。
  // 发送前必须重查；max 1 条/调度 tick 由调度器保证；这里只暴露 reserve/recheck/settle 原语。
  const SOURCED_CONTENT_MAX = 400;
  const MAX_PROACTIVE_CANDIDATES = 32;
  function proposalSourceSendability(proposal) {
    if (implicitAutoFollowup(proposal)) return { ok: false, reason: 'no-followup-request' };
    const source = proposal?.source ?? null;
    if (!source || typeof source.messageId !== 'string' || source.messageId.length === 0) return { ok: false, reason: 'source-missing' };
    if (source.recalled === true) return { ok: false, reason: 'source-recalled' };
    // 持久来源登记必须真实命中；登记记录里的作者是权威，提议不能伪造作者复用同一 messageId。
    const memoKey = `${proposal.key}|${source.messageId}`;
    const registered = sourceIndex.get(memoKey) ?? null;
    const evidenced = sourceEvidence.get(memoKey) ?? null;
    if (!registered && !evidenced) return { ok: false, reason: 'source-unknown' };
    const authorityOwner = registered?.userId ?? evidenced?.userId ?? null;
    if (authorityOwner === null || authorityOwner === undefined) return { ok: false, reason: 'source-author-missing' };
    if (String(authorityOwner) !== String(source.userId) || String(source.userId) !== String(proposal.target)) {
      return { ok: false, reason: 'source-author-mismatch' };
    }
    // 遗忘/更正后的持久屏蔽义务：messageId 与（内存中的）被移除值都禁止再被回访。
    if (isMaskedMessage(proposal.key, source.messageId)) return { ok: false, reason: 'source-masked' };
    const masked = masks.get(proposal.key);
    const text = String(source.text ?? '');
    if (masked && text) {
      for (const value of masked.values) if (value && text.includes(String(value))) return { ok: false, reason: 'source-masked' };
    }
    return { ok: true, reason: 'genuine-source', owner: String(authorityOwner) };
  }
  const HOST_MODES = new Set(['normal', 'queries-only', 'mute']);
  function sourcedHostBlocked(proposal, host = {}) {
    // 能力权威在 capability，不在宿主布尔；未知/缺失宿主事实一律不发（不从 undefined 默认放行）。
    if (!capability.sourcedProactive) return 'platform-unavailable';
    if (!host || typeof host !== 'object') return 'host-unavailable';
    if (!/^(?:group|private):(?:\d{5,12}|[a-fA-F0-9]{16,64})$/.test(String(proposal?.key ?? ''))) return 'invalid-scope';
    if (!HOST_MODES.has(host.mode)) return 'unknown-host-state';
    if (host.mode === 'mute') return 'mode-mute';
    if (host.mode === 'queries-only') return 'mode-queries-only';
    // 显式授权：allow/keyAllowed 必须为 true，denied 必须显式为 false；缺字段不得授权。
    if (host.allow !== true || host.keyAllowed !== true || host.denied !== false) return 'scope-denied';
    if (host.memberRestricted === true) return 'member-restricted';
    if (host.memberRestricted !== false) return 'unknown-host-state';
    if (host.topicClosed === true) return 'topic-closed';
    if (host.topicClosed !== false) return 'unknown-host-state';
    if (host.quiet === true) return 'quiet-hours';
    if (host.quiet !== false) return 'unknown-host-state';
    if (host.activeDiscussion === true) return 'active-discussion';
    if (host.activeDiscussion !== false) return 'unknown-host-state';
    if (host.semanticWillingness === false) return 'unwilling';
    if (host.semanticWillingness !== true) return 'unknown-host-state';
    // 行为边界：参与率/静默/小时上限/共享冷却（含已发送闲聊计数）由当前 behavior 状态提供。
    if (host.behaviorAllowed !== true) return host.behaviorAllowed === false ? (host.behaviorReason ?? 'behavior-limit') : 'unknown-host-state';
    if (!Number.isFinite(host.budgetRemaining)) return 'unknown-host-state';
    if (host.budgetRemaining <= 0) return 'budget';
    if (!Number.isFinite(host.cooldownUntil)) return 'unknown-host-state';
    if (host.cooldownUntil > now()) return 'cooldown';
    if (!Number.isFinite(proposal?.expiresAt) || now() > proposal.expiresAt) return 'expired';
    const source = proposalSourceSendability(proposal);
    if (!source.ok) return source.reason;
    return null;
  }
  function sourcedHostView(proposal, host = {}) {
    return {
      // 只由解析器决定：调用方/宿主传什么布尔都改不了平台能力。
      platformSupportsProactive: capability.sourcedProactive && capability.requiresInboundWindow === false,
      mode: host.mode,
      memberRestricted: host.memberRestricted === true,
      topicClosed: host.topicClosed === true,
      quiet: host.quiet === true,
      activeWindow: host.activeDiscussion === true,
      budgetRemaining: host.budgetRemaining,
      cooldownUntil: host.cooldownUntil,
      semanticWillingness: host.semanticWillingness,
      allow: host.allow,
    };
  }
  /**
   * 调度器每次 tick 最多预留一个真实到期提议；不可用宿主绝不预留。
   * 候选按 dueAt 升序有界遍历：全局最早但不可用（被拒/关闭/静默/预算）的来源不会饿死后续合法来源。
   */
  async function reserveSourcedDue({ getHost = null, host = null } = {}) {
    if (!enabled || !initiativeEnabled()) return { reserved: false, reason: 'disabled' };
    if (!capability.sourcedProactive || capability.requiresInboundWindow) return { reserved: false, reason: 'platform-unavailable', platform: capability.platform };
    const at = now();
    const candidates = initiative.list()
      .filter((p) => p.status === 'pending' && Number.isFinite(p.dueAt) && p.dueAt <= at && Number.isFinite(p.expiresAt) && at <= p.expiresAt)
      .sort((a, b) => (a.dueAt - b.dueAt) || String(a.id).localeCompare(String(b.id)))
      .slice(0, MAX_PROACTIVE_CANDIDATES);
    if (candidates.length === 0) return { reserved: false, reason: 'no-due-followup' };
    let lastReason = 'no-due-followup';
    for (const due of candidates) {
      const source = proposalSourceSendability(due);
      if (!source.ok) { lastReason = source.reason; continue; }
      let current;
      try {
        current = typeof getHost === 'function'
          ? (await getHost({ key: due.key, userId: due.target, source: { messageId: due.source.messageId }, proposalId: due.id }))
          : host;
      } catch (err) {
        lastReason = 'host-unavailable';
        continue;
      }
      if (!current || typeof current !== 'object') { lastReason = 'host-unavailable'; continue; }
      if(!initiativeEnabled())return {reserved:false,reason:'disabled'};
      const blocked = sourcedHostBlocked(due, current);
      if (blocked) { lastReason = blocked; continue; }
      const gate = initiative.reserve(due.id, sourcedHostView(due, current));
      if (!gate.ok) { lastReason = gate.reason ?? 'not-reservable'; continue; }
      return {
        reserved: true, id: due.id, handle: gate.handle, key: due.key, target: due.target,
        content: String(due.content ?? '').slice(0, SOURCED_CONTENT_MAX),
        // 仅用于发送前宿主重查（话题闭合等）；不是发送内容，调度器不会把它写进消息。
        sourceMessageId: due.source.messageId,
        dueAt: due.dueAt, expiresAt: due.expiresAt, candidates: candidates.length,
      };
    }
    return { reserved: false, reason: lastReason, candidates: candidates.length };
  }
  /** 发送前按**当前**状态重查（模式/成员/话题/来源/预算/冷却/意愿…）；不通过则必须保留/释放。 */
  async function recheckSourcedDue({ id = null, handle = null, key = null, userId = null, getHost = null, host = null } = {}) {
    const checked = ['platform', 'scope', 'authorization', 'host-facts', 'allow', 'key', 'member', 'topic', 'mode', 'quiet', 'active-discussion', 'willingness', 'behavior', 'budget', 'cooldown', 'source', 'author', 'recalled', 'masked', 'expiry', 'reservation'];
    if (!enabled || !initiativeEnabled()) return { allow: false, reason: 'disabled', checked };
    if (!capability.sourcedProactive) return { allow: false, reason: 'platform-unavailable', checked };
    const proposal = id ? initiative.get(id) : null;
    if (!proposal) return { allow: false, reason: 'unknown-proposal', checked };
    if (key !== null && proposal.key !== key) return { allow: false, reason: 'scope-mismatch', checked };
    if (userId !== null && userId !== undefined && String(proposal.target) !== String(userId)) return { allow: false, reason: 'target-mismatch', checked };
    if (!handle) return { allow: false, reason: 'no-reservation', checked };
    const source = proposalSourceSendability(proposal);
    if (!source.ok) return { allow: false, reason: source.reason, checked };
    let current;
    try { current = typeof getHost === 'function' ? (await getHost({ key: proposal.key, userId: proposal.target, source: { messageId: proposal.source?.messageId } })) : host; } catch (err) { return { allow: false, reason: 'host-unavailable', checked }; }
    if (!current || typeof current !== 'object') return { allow: false, reason: 'host-unavailable', checked };
    if(!initiativeEnabled())return {allow:false,reason:'disabled',checked};
    const blocked = sourcedHostBlocked(proposal, current);
    if (blocked) return { allow: false, reason: blocked, checked };
    if (proposal.status !== 'reserved') return { allow: false, reason: proposal.status === 'held' ? 'held' : 'not-reserved', hold: proposal.status === 'held', checked };
    const gate = initiative.recheckSend(handle, sourcedHostView(proposal, current));
    if (!gate.ok) return { allow: false, reason: gate.reason ?? 'not-ready', ...(gate.reason === 'held' ? { hold: true } : {}), checked };
    return { allow: true, reason: 'ready', checked, id: proposal.id, key: proposal.key, target: proposal.target };
  }
  /** 结算：delivered 只在真实 ACK 后调用；unknown=held；failed 回到 pending；绝不虚报送达。 */
  function settleSourcedFollowup({ id = null, handle = null, outcome = 'failed', reason = 'outbound-policy' } = {}) {
    if (!enabled || social.initiative?.enabled!==true) return { ok: false, reason: 'disabled', persisted: false };
    if (!capability.sourcedProactive) return { ok: false, reason: 'platform-unavailable', persisted: false };
    // 出站策略明确拒绝是终态：transport 未被调用，来源提议不得再被重试。
    if (outcome === 'rejected') {
      if (!id) return { ok: false, reason: 'missing-proposal-id', persisted: false };
      const rejected = initiative.reject(id, String(reason ?? 'outbound-policy').slice(0, 120));
      return { ...rejected, status: rejected?.ok ? 'rejected' : null, persisted: rejected?.persisted === true, id };
    }
    if (!handle) return { ok: false, reason: 'no-reservation', persisted: false };
    const status = outcome === 'delivered' ? 'delivered' : outcome === 'unknown' ? 'unknown' : 'failed';
    const result = initiative.ack(handle, { status });
    return { ...result, status: result?.ok ? status : null, persisted: result?.persisted === true, id: id ?? null };
  }
  function recallProposalSources({ key = null, messageIds = [] } = {}) {
    if (!key) return 0;
    const ids = new Set((messageIds ?? []).map((m) => String(m ?? '')).filter(Boolean));
    if (ids.size === 0) return 0;
    let count = 0;
    for (const p of initiative.list()) {
      if (p.key !== key || !ids.has(String(p.source?.messageId ?? ''))) continue;
      const result = initiative.recall(p.id);
      if (result?.ok) count += 1;
    }
    return count;
  }
  function sourcedProactiveStatus() {
    if (!capability.sourcedProactive) return { enabled: false, platform: capability.platform, due: 0, reserved: 0, held: 0 };
    const at = now();
    const list = initiative.list();
    return {
      enabled: enabled && initiativeEnabled(),
      platform: capability.platform,
      due: list.filter((p) => p.status === 'pending' && Number.isFinite(p.dueAt) && p.dueAt <= at && Number.isFinite(p.expiresAt) && at <= p.expiresAt).length,
      reserved: list.filter((p) => p.status === 'reserved').length,
      held: list.filter((p) => p.status === 'held').length,
    };
  }

  // ── C：来源感知屏蔽（完整提示/历史/查询引用/离线背景）──
  const masks = new Map(); // key -> { messageIds:Set, values:Set(仅内存), claimHashes:Set }
  function maskFor(key) {
    let m = masks.get(key);
    if (!m) { m = { messageIds: new Set(), values: new Set(), claimHashes: new Set() }; masks.set(key, m); }
    return m;
  }
  // 持久义务只保存 messageId/claimHash/范围（不存原始人话/被遗忘值）；值的子串屏蔽仅在本进程内使用。
  function maskRecord(key) {
    return runtimeState.masks.find((r) => r && r.key === key) ?? null;
  }
  function pruneMasks() {
    while (runtimeState.masks.length > MAX_MASKS) runtimeState.masks.shift();
  }
  function rehydrateMasks() {
    for (const rec of runtimeState.masks) {
      if (!rec || typeof rec.key !== 'string' || !Array.isArray(rec.messageIds)) continue;
      const m = maskFor(rec.key);
      for (const id of rec.messageIds.slice(0, 64)) m.messageIds.add(String(id));
      for (const h of (rec.claimHashes ?? []).slice(0, 64)) m.claimHashes.add(String(h));
    }
  }
  function registerInvalidationMask(key, { messageIds = [], values = [], claimHashes = [] } = {}) {
    const m = maskFor(key);
    for (const id of messageIds.slice(0, 64)) m.messageIds.add(String(id));
    for (const v of values.slice(0, 32)) {
      const nv = normalizeClaim(v);
      if (nv && nv.length >= 1 && nv.length <= 80) m.values.add(nv);
    }
    for (const h of claimHashes.slice(0, 64)) m.claimHashes.add(String(h));
    let rec = maskRecord(key);
    if (!rec) { rec = { key, memberIds: [], messageIds: [], claimHashes: [], at: now() }; runtimeState.masks.push(rec); }
    for (const id of messageIds.slice(0, 64)) if (!rec.messageIds.includes(String(id))) rec.messageIds.push(String(id));
    for (const h of claimHashes.slice(0, 64)) if (!rec.claimHashes.includes(String(h))) rec.claimHashes.push(String(h));
    rec.messageIds = rec.messageIds.slice(-64);
    rec.claimHashes = rec.claimHashes.slice(-64);
    rec.at = now();
    persistRuntimeState();
    continuity.invalidate({ key, messageIds: messageIds.map(String), values });
  }
  rehydrateMasks();
  function isMaskedMessage(key, messageId) {
    if (!messageId) return false;
    const m = masks.get(key);
    return Boolean(m && m.messageIds.has(String(messageId)));
  }
  function isMaskedTurn(key, turn = {}) {
    const m = masks.get(key);
    if (!m || (m.messageIds.size === 0 && m.values.size === 0 && m.claimHashes.size === 0)) return false;
    if (turn.messageId && m.messageIds.has(String(turn.messageId))) return true;
    const norm = normalizeClaim(turn.text);
    if (norm) for (const v of m.values) if (norm.includes(v)) return true;
    return false;
  }
  const MASK_NOTE = '[该来源已按成员要求更正/遗忘，内容不再展示]';
  function maskTurns(key, turns = []) {
    return turns.map((t) => (isMaskedTurn(key, t) ? { ...t, text: MASK_NOTE } : t));
  }
  function maskText(key, text) {
    return isMaskedTurn(key, { text }) ? MASK_NOTE : text;
  }
  function maskLines(key, lines = []) {
    return lines.map((line) => maskText(key, line));
  }

  // ── C：串行退役安全点（no-session=已清；ACK 以持久结果为准；失败/容量如实）──
  const retirement = { failures: [], lastError: null, chain: Promise.resolve(), inProgress: false, capacity: null };
  function retirementSafePoint({ key = null, hasActiveRequest = () => false, retire } = {}) {
    const run = async () => {
      if (!enabled) return { attempted: false, acked: false, reason: 'disabled' };
      const pending = memory.sessionInvalidations({}).filter((s) => !s.consumed && (!key || s.scopeKey === key));
      if (pending.length === 0) return { attempted: false, acked: false, reason: 'nothing-pending' };
      const signal = pending[0];
      if (hasActiveRequest(signal.scopeKey)) return { deferred: true, id: signal.id };
      retirement.inProgress = true;
      try {
        const report = await retire(signal.scopeKey, {
          reason: `social-memory-${signal.kind}`,
          requireRemoteCleanup: true,
          preservePending: true,
        });
        // no-session：没有旧会话可残留失效内容 → 义务可清；其余必须真实清理确认
        // （retired=true 但 cleanupPending/tolerations 非空仍视为未确认）
        const cleaned = report?.reason === 'no-session'
          || (report?.retired === true && report?.cleanupPending !== true && !(report.tolerations?.length));
        if (!cleaned) {
          const error = report?.reason ?? 'cleanup-unconfirmed';
          retirement.lastError = String(error).slice(0, 160);
          retirement.failures.push({ id: signal.id, key: signal.scopeKey, error: retirement.lastError, at: now() });
          while (retirement.failures.length > 20) retirement.failures.shift();
          return { attempted: true, acked: false, id: signal.id, error };
        }
        // 只有屏蔽/退役真实落地且 ACK 持久化成功才确认义务完成
        applySignalMasks(signal);
        const ack = memory.acknowledgeSessionInvalidation({ id: signal.id, by: 'integration-safe-point' });
        const acked = ack?.status === 'acknowledged' && ack?.persisted === true;
        if (!acked) {
          retirement.lastError = 'ack-not-durable';
          retirement.failures.push({ id: signal.id, key: signal.scopeKey, error: 'ack-not-durable', at: now() });
          return { attempted: true, acked: false, id: signal.id, error: 'ack-not-durable' };
        }
        retirement.lastError = null;
        return { attempted: true, acked: true, id: signal.id };
      } catch (err) {
        const error = String(err?.message ?? err).slice(0, 160);
        retirement.lastError = error;
        retirement.failures.push({ id: signal.id, key: signal.scopeKey, error, at: now() });
        return { attempted: true, acked: false, id: signal.id, error };
      } finally { retirement.inProgress = false; }
    };
    const task = retirement.chain.then(run, run);
    retirement.chain = task.then(() => {}, () => {});
    return task;
  }
  function applySignalMasks(signal) {
    const key = signal.scopeKey;
    const m = maskFor(key);
    for (const h of signal.claimHashes ?? []) m.claimHashes.add(String(h));
    for (const fid of [...(signal.factIds ?? []), ...(signal.supersededFactIds ?? [])]) {
      // 通过 recall/事件簿无法反查旧 provenance 时，至少按 messageId/文本登记（capture 的 tombstone 另有 messageId）
      void fid;
    }
    for (const t of signal.tombstones ?? []) {
      for (const id of t.messageIds ?? []) m.messageIds.add(String(id));
      if (t.claimHash) m.claimHashes.add(String(t.claimHash));
    }
  }
  function recallSnapshot(key, userId) {
    try {
      const view = memory.recall({ key, userId, query: '', limit: 400, includeUncertain: true });
      return [...(view.facts ?? []),...(view.uncertain ?? [])];
    } catch { return []; }
  }
  function captureWithMasking(source, opts = {}) {
    const before = recallSnapshot(source.key, source.userId);
    try {
      const result = memory.capture({ source: memorySource(source), ...(opts ?? {}) });
      // Dialogue-only content has no fact tombstone, but still requires source
      // masking AND a persisted history-retirement obligation on explicit forget.
      if (!Array.isArray(opts.proposals)) {
        const control = extractSocialClaims(source.text).find(p => p.op === 'forget');
        if (control) {
          const refs = continuity.sourceIds({ key: source.key, userId: source.userId, all: control.all, target: control.target });
          if (refs.length) {
            const extra = forget({ key: source.key, userId: source.userId, all: control.all, dialogueTarget: control.target });
            if (extra.sessionInvalidation) result.sessionInvalidation = extra.sessionInvalidation;
          }
        }
      }
      if (result?.corrected > 0) registerCorrectionResult(source.key,result,before);
      else {
        if (result?.sessionInvalidation) registerForgetResult(source.key, result);
        if (result?.sessionInvalidation || (result?.forgotten ?? []).length > 0) diffAndMask(source.key, source.userId, before);
      }
      return result;
    } catch (err) {
      return { rejected: [{ code: err?.code ?? 'MEMORY_INPUT_INVALID', reason: String(err?.message ?? err).slice(0, 120) }], accepted: [], persisted: false };
    }
  }
  /** 变更前后对照：消失/被更正的事实 → 立即登记屏蔽（值 + 来源 messageId）。 */
  function diffAndMask(key, userId, before) {
    const after = recallSnapshot(key, userId);
    const afterIds = new Set(after.map((f) => f.id));
    const gone = before.filter((f) => !afterIds.has(f.id));
    if (gone.length === 0) return;
    registerInvalidationMask(key, {
      values: gone.flatMap((f) => [f.value, f.text]).filter(Boolean),
      messageIds: gone.flatMap((f) => (f.provenance ?? []).map((p) => p.messageId)).filter(Boolean),
      claimHashes: gone.map((f) => f.claimHash).filter(Boolean),
    });
  }
  function registerForgetResult(key, result) {
    try{onInvalidate?.();}catch{/* optional autonomy fails closed itself */}
    for (const t of result?.tombstones ?? []) {
      registerInvalidationMask(key, { messageIds: t.messageIds ?? [], claimHashes: t.claimHash ? [t.claimHash] : [] });
    }
  }
  function registerCorrectionResult(key, result, before = []) {
    try{onInvalidate?.();}catch{/* optional autonomy fails closed itself */}
    const changed = new Set([...(result?.sessionInvalidation?.factIds ?? []),...(result?.superseded ?? []).map(f=>typeof f==='string'?f:f.id),...(result?.fact?[result.fact.id]:[])]);
    const messageIds = before.filter(f=>changed.has(f.id)).flatMap(f=>(f.provenance??[]).map(p=>p.messageId)).filter(Boolean);
    // Corrections invalidate OLD sources, not the corrected value everywhere.
    // The existing retirement obligation clears remote history; source IDs clear
    // local dependent excerpts, while new/unrelated facts remain consumable.
    if (messageIds.length) { registerInvalidationMask(key, { messageIds }); recallProposalSources({key,messageIds}); }
  }
  async function processRetirements({ key = null, hasActiveRequest = () => false, retire } = {}) {
    let last = { attempted: false, acked: false, reason: 'nothing-pending' };
    for (let round = 0; round < 8; round += 1) {
      const result = await retirementSafePoint({ key, hasActiveRequest, retire });
      if (result.deferred) return result;
      if (!result.attempted) return last.attempted ? last : result;
      last = result;
      if (!result.acked) return result;
    }
    return last;
  }

  // ── 撤回/失效（B/D/C 共用）──
  function recall({ key, userId, messageId, isBot = false } = {}) {
    if (!enabled) return { recalled: 0 };
    try{onInvalidate?.();}catch{/* optional autonomy */}
    let recalled = 0;
    for (const p of initiative.list()) {
      if (p.key === key && p.source?.messageId === String(messageId) && p.source?.userId === String(userId)) {
        initiative.recall(p.id);
        recalled += 1;
      }
    }
    const w = windows.get(key);
    if (w && w.messageId === String(messageId)) w.recalled = true;
    const consent = consentFor(key, String(userId));
    if (consent && consent.state === 'granted' && consent.sourceMessageId === String(messageId)) {
      revokeReuseConsent({ key, userId: String(userId), reason: 'source-recalled', sourceMessageId: String(messageId) });
    }
    // Both sides of a dialogue excerpt depend on the original inbound source.
    // Persist this veto before dropping the derived record, including on failure.
    if (!isBot) registerInvalidationMask(key, { messageIds: [String(messageId)] });
    void isBot;
    return { recalled };
  }
  function forget(params) {
    const before = recallSnapshot(params?.key, params?.userId);
    const refs = continuity.sourceIds({ key: params?.key, userId: params?.userId, all: params?.all, target: params?.dialogueTarget });
    const result = memory.forget({ ...params, hasDependentContent: refs.length > 0 });
    if (refs.length && result.sessionInvalidation) registerInvalidationMask(params.key, { messageIds: refs });
    if (result?.tombstones?.length || result?.sessionInvalidation) registerForgetResult(params?.key, result);
    if (result?.mutated || result?.forgotten?.length) diffAndMask(params?.key, params?.userId, before);
    // 来源失效必须同步到待回访提议：遗忘的 messageId 不能再被“记得”并发送。
    const tombstoned = (result?.tombstones ?? []).flatMap((t) => t?.messageIds ?? []);
    if (tombstoned.length > 0) recallProposalSources({ key: params?.key, messageIds: tombstoned });
    return result;
  }
  function correct(params) {
    const before = recallSnapshot(params?.key, params?.userId);
    const result = params?.factId ? memory.correct(params) : memory.applyCorrection(params);
    if (result?.mutated) registerCorrectionResult(params?.key, result, before);
    // 更正涉及的原事实来源同样不能继续回访。
    const correctedMessageIds = [];
    for (const fact of [...(result?.superseded ?? []), ...(result?.fact ? [result.fact] : [])]) {
      for (const provenance of fact?.provenance ?? []) if (provenance?.messageId) correctedMessageIds.push(provenance.messageId);
    }
    if (correctedMessageIds.length > 0) recallProposalSources({ key: params?.key, messageIds: correctedMessageIds });
    return result;
  }
  function confirm(params) { return memory.confirm(params); }

  // Filter provenance before serializing derived query data. Retained raw turns are filtered separately.
  function maskSnapshot(key, snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return snapshot;
    const seen = new WeakSet();
    let budget = 10000;
    function referencesMasked(value) {
      if (!value || typeof value !== 'object' || seen.has(value)) return false;
      if (--budget < 0) return true;
      seen.add(value);
      if (typeof value.key === 'string' && value.key !== key) return false;
      if (isMaskedMessage(key, value.messageId) || isMaskedMessage(key, value.sourceMessageId)) return true;
      return Object.values(value).some(referencesMasked);
    }
    const { recentTurns, ...derived } = snapshot;
    if (!referencesMasked(derived)) return { ...snapshot, recentTurns: maskTurns(key, recentTurns ?? []) };
    return {
      ...snapshot, recentTurns: maskTurns(key, recentTurns ?? []),
      lastDomain: null, lastCommand: null, subject: {}, roles: [], servers: [],
      pendingClarify: null, pendingQuestions: [],
      queryTopic: { status: 'source-withdrawn', needsClarification: true },
    };
  }

  // ── prompt 前（动态内容全部序列化为数据）──
  function beforePrompt({ key, source = null, message = null, intent = null, kind = null, host = {}, request = null } = {}) {
    const lines = [];
    const warnings = [];
    if (!enabled) return { lines, warnings };
    let src = source;
    if (!src && message) {
      try { src = normalizeSource({ key, ...message }); } catch { return { lines, warnings }; }
    }
    if (!src) return { lines, warnings };
    const userId = src.userId;
    const discretionary = !kind && !intent ? true : ['chat', 'proactive'].includes(kind ?? intent?.kind);
    try {
      const opts=settings();
      if(opts.memoryEnabled){
        const recallResult = memory.recall({key,userId,query:String(src.text??'').slice(0,200),limit:Math.max(opts.memoryTopK,opts.uncertainTopK),includeUncertain:opts.uncertainTopK>0});
        const facts=[],uncertain=[];
        for(const f of (recallResult.facts??[]).slice(0,opts.memoryTopK)){
          const item={category:f.category,aspect:f.aspect??'general',text:String(f.text??f.value??'').slice(0,160),certainty:'factual'};
          if(JSON.stringify({facts:[...facts,item],uncertain}).length+4<=opts.memoryMaxChars)facts.push(item);
        }
        for(const f of (recallResult.uncertain??[]).slice(0,opts.uncertainTopK)){
          const item={category:f.category,aspect:f.aspect??'general',text:String(f.text??f.value??'').slice(0,120),certainty:'uncertain'};
          if(JSON.stringify({facts,uncertain:[...uncertain,item]}).length+4<=opts.memoryMaxChars)uncertain.push(item);
        }
        if(facts.length||uncertain.length)lines.push('【记忆】'+JSON.stringify({facts,uncertain}));
      }
      if(opts.dialogueRecall)lines.push(...continuity.context({key,userId,query:String(src.text??'').slice(0,200)}));
    } catch (err) { warnings.push(`memory-recall-failed:${err?.code ?? 'INTERNAL'}`); }
    try {
      const rel = memory.relationship({ key, userId });
      const band = rel?.familiarity?.band ?? 'stranger';
      const bandLabel = { stranger: '初识', known: '认识', familiar: '熟悉' }[band] ?? band;
      lines.push(`【关系】${JSON.stringify({ band: bandLabel, aliases: (rel?.aliases ?? []).slice(-2).map((a) => String(a).slice(0, 24)) })}（称呼/尺度参考；不虚构共同经历，不因熟悉度越权）`);
    } catch { /* optional */ }
    if (knowledge && typeof knowledge.search === 'function') {
      try {
        const hits = relevantHits(knowledge.search(String(src.text ?? '').slice(0, 200), { limit: 5, ...(src.scope ? { scope: src.scope } : {}) }));
        if (hits.length > 0) {
          const culture = buildCultureContext({ hits, host: { scope: src.scope, member: { id: userId, nick: src.nickname } }, options: { maxSenses: 3 } });
          if (culture.text) lines.push(culture.text);
          knowledge.touch?.(hits.map((h) => h.id));
        }
      } catch (err) { warnings.push(`culture-context-failed:${err?.code ?? 'INTERNAL'}`); }
    }
    // Only confirmed own actions are factual memory; global mood never gates a query.
    try{
      const own=selfContext?.();
      if(discretionary&&settings().moodHints&&own)lines.push(`【持续心情】${JSON.stringify({label:own.label,mood:own.mood,energy:own.energy})}（影响语气，不改变人格和工具权限，不必提及数值）`);
      if(discretionary&&settings().busyHints&&(host.quiet===true||(Number.isFinite(own?.energy)&&own.energy<.3)))
        lines.push('【当前状态】'+JSON.stringify({lowEnergy:Number.isFinite(own?.energy)&&own.energy<.3,hostQuiet:host.quiet===true,advisoryOnly:true})+'（只调整语气与可裁量闲聊节奏；明确呼叫、认真求助与工具结果照常处理。不能据此声称在睡觉、忙工作或参加线下活动。）');
    }catch{/* advisory only */}
    if (!discretionary) return { lines, warnings };
    try {
      const ctx = affect.context(key, { userId });
      if (ctx.hints?.length) lines.push(`【情绪建议】${JSON.stringify({ hints: ctx.hints.slice(0, 4), advisoryOnly: true })}（只影响表达，不构成拒绝服务的理由）`);
    } catch { /* advisory */ }
    const style = styleFor(key);
    const hints = [...(styleCues.get(key) ?? []), ...(style.recentHints() ?? []), ...feedbackFor(key, userId)].slice(0, 6);
    if (hints.length > 0) lines.push(`【风格建议】${JSON.stringify({ hints })}`);
    // S2（review02）：真实调用 accepted style.build/classify/humorPolicy（只作用于可裁量闲聊）
    try {
      const relationship = (() => { try { return memory.relationship({ key, userId }).familiarity.band; } catch { return 'stranger'; } })();
      const declinedTeasing = (() => { try { return affect.context(key, { userId }).boundary?.active === true; } catch { return false; } })();
      const built = style.build({ text: String(src.text ?? ''), kind: 'chat', relationship });
      const humor = style.humorPolicy({ relationship, declinedTeasing });
      lines.push(`【情境】${JSON.stringify({
        situation: built.situation, confidence: built.confidence, toolResult: built.toolResult,
        tone: built.guidance?.tone ?? null, avoid: built.guidance?.avoid ?? [],
        length: built.guidance?.length ?? null, humor: { allow: humor.allow, cautious: humor.cautious },
        identityNote: built.prompt?.identityNote ?? null, contextText: built.prompt?.contextText ?? null,
      })}`);
    } catch { /* advisory only */ }
    const interests = affect.interests().slice(0, 3).map((i) => ({ topic: i.topic, weight: Number(i.weight.toFixed(2)) }));
    if (interests.length > 0) lines.push(`【兴趣】${JSON.stringify({ interests, note: '稳定兴趣参考，不改变权限与查询处理' })}`);
    // Opportunistic followups belong only to host-approved discretionary joins.
    // Direct requests/tools stay free of an unrelated followup's cancellation.
    const followup = host.allowFollowup===true ? followupHint({key,userId,host}) : null;
    if(followup){
      lines.push(followup);
      if(request&&typeof request==='object')requestFollowups.set(request,activeFollowups.get(key)?.id);
    }
    lines.push('【表达】普通闲聊短句/省略都可以；认真求助与必要工具结果要完整，不受 60 字约束；不确定就简短坦诚。');
    lines.push('【边界】被问身份要如实说明是 AI；不虚构线下生活/共同经历，不主动调用与话题无关的工具，不做周期性打招呼。');
    return { lines, warnings };
  }

  // ── 确认送达后（风格观察/关系证据/回访 ACK；工具结果豁免）──
  function afterDelivery({ source = null, key = null, text = '', toolResult = false, followup = null } = {}) {
    if (!enabled) return { recorded: false };
    const src = source ?? null;
    try {
      if (text && !toolResult) styleFor(src?.key ?? key).recordExpression(String(text).slice(0, 400));
    } catch { /* observe only */ }
    try {
      if (src && !toolResult) memory.recordInteraction({ key: src.key, userId: src.userId, kind: 'exchange', source: memorySource(src) });
    } catch { /* observe only */ }
    let episodeRecorded = false;
    try { if (src && !toolResult && settings().dialogueCapture) episodeRecorded = continuity.record({ source: src, text }); } catch { /* derived recap cannot block delivery */ }
    let settled = null;
    if (!toolResult && followup !== 'none') settled = settleFollowup({ key: src?.key ?? key, outcome: 'delivered' });
    affect.flush();
    return { recorded: true, settled, episodeRecorded };
  }

  // ── 范围化反馈（成员/会话范围；不授予群级控制）──
  function recordFeedback({ key, userId, scope = 'member', hint = '', by = 'operator', source = 'console' } = {}) {
    if (!enabled || !feedbackEnabled()) return { ok: false, reason: 'disabled' };
    const cleanHint = String(hint ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!cleanHint || SENSITIVE.test(cleanHint)) return { ok: false, reason: 'invalid-or-sensitive' };
    if (!safeId(key, KEY_RE, 120) || !safeId(userId, USER_RE, 64)) return { ok: false, reason: 'invalid' };
    if (!['member', 'conversation'].includes(scope)) return { ok: false, reason: 'scope-not-allowed' };
    if (scope !== 'member' && by !== 'operator') return { ok: false, reason: 'conversation-scope-requires-operator' };
    const record = { key, userId, scope, hint: cleanHint, by: String(by).slice(0, 20), source: String(source).slice(0, 40), at: now() };
    runtimeState.feedback.push(record);
    while (runtimeState.feedback.length > MAX_FEEDBACK) runtimeState.feedback.shift();
    persistRuntimeState();
    return { ok: true, record };
  }
  function feedbackFor(key, userId) {
    if(!feedbackEnabled())return [];
    return runtimeState.feedback
      .filter((f) => f.key === key && (f.scope === 'conversation' || f.userId === userId))
      .slice(-3).map((f) => f.hint);
  }

  // ── 生命周期定时器 ──
  let timer = null;
  let timerTicks = 0;
  function startLifecycleTimer({ intervalMs = 60000, onTick = null } = {}) {
    if (!enabled || timer) return { started: false };
    timer = setInterval(() => {
      timerTicks += 1;
      try { onTick?.({ due: initiative.nextDue(now()), pendingInvalidations: memory.sessionInvalidations({}).filter((s) => !s.consumed).length }); } catch { /* observation only */ }
    }, Math.max(1000, Number(intervalMs) || 60000));
    timer.unref?.();
    return { started: true };
  }
  function stopLifecycleTimer() { if (timer) clearInterval(timer); timer = null; return { stopped: true }; }
  const timerActive = () => timer !== null;
  const timerCount = () => (timer ? 1 : 0);

  // ── 诊断（如实：失败/容量/保留上限/降级）──
  function diagnostics() {
    const mem = memory.stats();
    return {
      enabled,
      platform,
      memory: mem,
      continuity: continuity.stats(),
      companionSettings:{revision:companionSettings.snapshot().revision,writable:companionSettings.snapshot().writable,error:companionSettings.snapshot().error},
      affect: {
        interests: affect.interests(),
        decisions: stats.decisions,
        degraded: affect.degraded,
        writable: affect.writable,
        advisoryOnly: true,
      },
      initiative: {
        writable: initiative.writable,
        degraded: initiative.degraded,
        pending: initiative.list().filter((p) => p.status === 'pending').length,
        proposals: initiative.list().slice(-10),
        followups: [...activeFollowups.entries()].map(([k, v]) => ({ key: k, id: v.id, source: v.source.messageId })),
        acked: runtimeState.acked.length,
        sourced: sourcedProactiveStatus(),
      },
      analysis: {
        enabled: analysisEnabled,
        preset: social.analysis?.preset ?? 'qq-social',
        inflight: stats.inflight,
        dropped: stats.analysisDropped,
        attempted: stats.analysisAttempted,
        completed: stats.analysisCompleted,
        failed: stats.analysisFailed,
        queueBound: MAX_QUEUE_PER_KEY,
        stats: analyzer?.stats?.() ?? null,
      },
      // 按时间升序展示最近 10 条（adminEvents 本身为降序，这里统一为观察顺序）
      events: (() => { try { return memory.adminEvents({ admin: true }).sort((a, b) => (a.time ?? 0) - (b.time ?? 0)).slice(-10).map((e) => ({ id: e.id, title: e.title, truthKind: e.truthKind, attestedParticipants: e.attestedParticipants })); } catch { return []; } })(),
      feedback: { enabled: feedbackEnabled(), count: runtimeState.feedback.length, scoped: runtimeState.feedback.slice(-10) },
      stickerConsent: {
        enabled: stickerConsentEnabled,
        granted: runtimeState.consent.filter((c) => c.state === 'granted').length,
        revoked: runtimeState.consent.filter((c) => c.state === 'revoked').length,
        state: runtimeState.consent.at(-1)?.state ?? 'none',
        records: runtimeState.consent.slice(-5).map((c) => ({ key: c.key, userId: c.userId, state: c.state, sourceMessageId: c.sourceMessageId, evidence: c.evidence })),
      },
      persistence: {
        stateFile: runtimeStateFile,
        stateWritable: stateWritable,
        stateCorrupt,
        memoryFile: path.join(stateDir, 'memory.json'),
        affectFile: path.join(stateDir, 'affect.json'),
        initiativeFile: path.join(stateDir, 'initiative.json'),
      },
      retention: { limit: MAX_RECENT_SOURCES, note: '来源登记有界；超过上限的旧来源不再保留，不声称无限保留' },
      recentSources: runtimeState.sources.slice(-20).map((s) => ({ key: s.k.split('|')[0], messageId: s.k.split('|')[1], userId: s.userId, time: s.time, timeSource: s.timeSource, observedAt: s.observedAt })),
      sessionInvalidations: { pending: memory.sessionInvalidations({}).filter((s) => !s.consumed).length },
      retirement: {
        pending: memory.sessionInvalidations({}).filter((s) => !s.consumed).length,
        inProgress: retirement.inProgress,
        failures: retirement.failures.slice(-5),
        lastError: retirement.lastError,
        capacity: retirement.capacity,
        memoryPersistence: mem.persistence,
      },
    };
  }

  function styleState(key) { return styleFor(key).state(); }
  function affectContext(key, userId) { return affect.context(key, userId ? { userId } : {}); }
  function applyAffectEvent(evt = {}) {
    return affect.applyEvent(
      { key: evt.key, userId: evt.userId, messageId: evt.messageId, text: evt.text, time: evt.time },
      evt.event ? { kind: evt.event, reason: evt.reason ?? 'host-event', magnitude: evt.magnitude, confidence: evt.confidence, ambiguous: evt.ambiguous } : null,
    );
  }
  function relationshipView(key, userId) { return memory.relationship({ key, userId }); }
  function memoryFor(params) { return memory.recall(params); }
  /** S4（review02）：把平台实际给出的 mediaMeta 以 JSON 数据写入提示；缺失字段不猜测。 */
  function mediaNote(message = {}) {
    const list = Array.isArray(message.mediaMeta) ? message.mediaMeta.slice(0, 4) : [];
    if (list.length === 0) return null;
    const items = list.map((m) => {
      const known = Boolean(m?.id || m?.name || m?.emoji);
      return {
        kind: String(m?.kind ?? 'unknown').slice(0, 16),
        ...(m?.id ? { id: String(m.id).slice(0, 32) } : {}),
        ...(m?.name ? { name: String(m.name).slice(0, 32) } : {}),
        ...(m?.emoji ? { emoji: String(m.emoji).slice(0, 16) } : {}),
        certainty: known ? 'known-platform-metadata' : 'unknown-fields-absent',
      };
    });
    return `【媒体元数据】${JSON.stringify({ items, note: '仅为平台实际提供的表情/媒体字段；未提供的字段不猜测，不虚构平台语义' })}`;
  }
  function imageNote(meta, ctx) {
    return { note: imageContextNote(meta ?? {}), collection: stickerEligibility({ source: ctx?.source ?? null, meta: meta ?? {} }) };
  }
  function flush() { affect.flush(); return persistRuntimeState(); }

  return {
    enabled,
    platform,
    normalizeSource,
    observe,
    learn,
    drain,
    runDecision,
    companionSettings: () => ({...companionSettings.snapshot(),socialEnabled:enabled,followupAvailable:social.initiative?.enabled===true,catalog:companionSupportCatalog()}),
    updateCompanionSettings: body => {
      if(body?.settings?.followupEnabled===true&&social.initiative?.enabled!==true)throw Object.assign(new Error('宿主来源回访尚未启用，不能仅靠陪伴配置开放'),{code:'CONFIG_INVALID'});
      companionSettings.update(body);return {...companionSettings.snapshot(),socialEnabled:enabled,followupAvailable:social.initiative?.enabled===true};
    },
    capture: (source, opts) => captureWithMasking(source, opts),
    ingestProposals: (source, proposals) => ingestGroundedProposals(source, (proposals ?? []).filter((p) => p.category !== 'boundary')),
    beforePrompt,
    afterDelivery,
    recordFeedback,
    feedbackFor,
    recall,
    forget,
    correct,
    confirm,
    memoryFor,
    relationshipView,
    sessionInvalidations: (opts) => memory.sessionInvalidations(opts ?? {}),
    acknowledgeSessionInvalidation: (opts) => memory.acknowledgeSessionInvalidation(opts),
    retirementSafePoint,
    processRetirements,
    registerInvalidationMask,
    maskTurns,
    maskSnapshot,
    maskText,
    maskLines,
    isMaskedTurn,
    stickerEligibility,
    hostImageMeta,
    mergeMeta,
    grantReuseConsent,
    revokeReuseConsent,
    detectConsent,
    imageNote,
    proposeFollowup,
    reserveFollowup,
    settleFollowup,
    followupState,
    followupHint,
    evaluateParticipation,
    mediaNote,
    initiativeGate,
    recheckProactiveSend,
    recheckRequestFollowup: request => {
      const followupId=request&&typeof request==='object'?requestFollowups.get(request):null;
      return {allow:!followupId||initiativeEnabled(),followupId,reason:'followup-disabled'};
    },
    recheckBeforeSend,
    initiativeAck,
    // B2：普通账号真实来源回访的预留/重查/结算原语（官方通道下一律 platform-unavailable）
    reserveSourcedDue,
    recheckSourcedDue,
    settleSourcedFollowup,
    sourcedProactiveStatus,
    windowAttestation,
    startLifecycleTimer,
    stopLifecycleTimer,
    timerActive,
    timerCount,
    diagnostics,
    styleState,
    affectContext,
    applyAffectEvent,
    flush,
    memory, affect, initiative,
  };
}

export default createSocialRuntime;
