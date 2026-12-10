// TASK22 LANGUAGE — 场景化口语风格与多模态/隐私上下文策略（social style）。
//
// 职责：给定当前对话情境，产出**可用的 prompt 上下文 + 可选的每回合发送节奏计划**，
// 同时用有界的“近期表达观察”提示避免固定开头/口头禅/同一句玩笑/同一个追问。
// 关键边界：
//   · 只做**提示**，不做强制改写、不调用模型 RPC、不加人为延迟（build() 同步返回）。
//   · 区分 casual reaction / complaint / serious factual help / complex explanation /
//     uncertain / sensitive；语义不明时保持谨慎（不确定优先），不做“关键词万能判定”。
//   · 允许短碎片/低信息反应；保留有意义的短重复（“好/收到”）与事实确认；
//     反重复只给建议，绝不静默丢弃合法提问（antiRepeat.neverDrop）。
//   · 必要工具结果豁免字数/条数/反重复（toolResult），不受聊天预算影响。
//   · 稳定人设/偏好、允许反对；承认更正与不确定；身份诚实、不虚构线下/共同经历。
//   · 玩笑/反讽随已知关系与语境，被拒或未知时谨慎。
//   · 图片/表情/平台语义一致；敏感/私人照片不得仅因“好笑”变可复用表情素材。
//     收藏资格是显式可调用谓词，默认拒绝 unknown/photo/screenshot/sensitive/protected。
//   · 节奏计划可取消（cancellable），不改变必要工具图文 ACK/顺序/权限。
// 阈值后续调优；此处只用合理有界默认值。不声称语义准确率。
export const SITUATIONS = [
  'casual_reaction', 'complaint', 'serious_factual_help', 'complex_explanation', 'uncertain', 'sensitive',
];

// —— 有限、可解释的提示词（结构信号优先，词面仅作弱线索；不明则回退 uncertain）——
const SENSITIVE_HINTS = ['身份证', '密码', '手机号', '住址', '隐私', '病', '医院', '抑郁', '自杀', '哭', '分手', '借钱', '转账'];
const COMPLAINT_HINTS = ['烦', '累', '服了', '无语', '麻了', '救命', '气死', '崩溃', 'emo', '裂开', '尴尬', '醉了', '吐了', '好累', '心累', '难受', '一上午', '一下午', '一晚上'];
const COMPLEX_HINTS = ['为什么', '原理', '解释', '详细', '步骤', '怎么实现', '怎么做到', '区别', '对比', '机制', '来龙去脉', '前因后果', '一步步', '深入'];
const ASK_HINTS = ['怎么', '如何', '为什么', '什么', '哪个', '多少', '几', '是不是', '能不能', '帮我', '查', '请问', '解释', '方法', '攻略', '推荐', '面板', '数据', '伤害', '加点', '配装', '出装'];
const INTERROGATIVE = /^(什么|怎么|如何|为什么|为何|谁|哪|几|多少|是不是|能不能|可以|请问|帮我|求|有没有)/;
const MEANINGFUL_SHORT = new Set(['好', '好的', '收到', '嗯', '嗯嗯', '可以', '行', '没问题', '对', '是的', 'ok', 'OK', 'Ok', '知道了', '了解', '明白', '来了', '在', '对的', '确实', '是', '好呀', '好啊']);

function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, Number(n) || lo)); }
function out(situation, confidence, signals, toolResult) {
  return { situation, confidence, signals, toolResult: !!toolResult };
}

/** 情境判定（启发式、结构优先、可追溯信号；不追求语义准确率）。 */
export function classifySituation(input = {}) {
  const text = String(input.text ?? '');
  const trimmed = text.trim();
  const len = [...trimmed].length;
  const toolResult = !!input.toolResult;
  // 显式、可信的宿主/上下文标记优先
  if (input.sensitive === true) return out('sensitive', 0.9, ['explicit-sensitive'], toolResult);
  if (input.serious === true) return out('serious_factual_help', 0.8, ['explicit-serious'], toolResult);
  if (input.uncertain === true) return out('uncertain', 0.7, ['explicit-uncertain'], toolResult);

  const explicitQ = input.isQuestion === true;
  const endsQ = /[?？]\s*$/.test(trimmed);
  const questionMarks = (trimmed.match(/[?？]/g) ?? []).length;
  const isQ = explicitQ || endsQ || INTERROGATIVE.test(trimmed);
  const signals = [];

  if (SENSITIVE_HINTS.some((k) => trimmed.includes(k))) { signals.push('sensitive-hint'); return out('sensitive', 0.6, signals, toolResult); }
  const complexHit = COMPLEX_HINTS.some((k) => trimmed.includes(k));
  const complaintHit = COMPLAINT_HINTS.some((k) => trimmed.includes(k));
  const askHit = ASK_HINTS.some((k) => trimmed.includes(k));

  if (isQ && (complexHit || questionMarks >= 2)) { signals.push('complex'); return out('complex_explanation', 0.7, signals, toolResult); }
  if (!isQ && complaintHit) { signals.push('complaint-hint'); return out('complaint', 0.65, signals, toolResult); }
  if (isQ && (askHit || len > 8)) { signals.push('ask'); return out('serious_factual_help', 0.7, signals, toolResult); }
  if (len <= 12 && !isQ) { signals.push('short-reaction'); return out('casual_reaction', 0.7, signals, toolResult); }
  signals.push('low-evidence');
  return out('uncertain', 0.4, signals, toolResult);
}

const AVOID_ALL = ['customerServiceOpener', 'paraphrase', 'autoAffirmation', 'extraAdvice', 'summary', 'forcedQuestion'];
const LENGTHS = {
  casual_reaction: { allowFragment: true, targetChars: 12, minChars: 1, maxChars: 40, tone: 'light, brief, natural' },
  complaint: { allowFragment: true, targetChars: 20, minChars: 1, maxChars: 60, tone: 'sympathetic-lite, no forced fixing' },
  serious_factual_help: { allowFragment: false, targetChars: 80, minChars: 10, maxChars: 400, tone: 'accurate, complete but not padded' },
  complex_explanation: { allowFragment: false, targetChars: 160, minChars: 30, maxChars: 800, tone: 'structured, 1+ meaningful segments' },
  uncertain: { allowFragment: true, targetChars: 20, minChars: 1, maxChars: 60, tone: 'honest about uncertainty, brief' },
  sensitive: { allowFragment: true, targetChars: 24, minChars: 1, maxChars: 80, tone: 'careful, brief, no forced cheer' },
};

/** 风格指导（含反套路 avoid、长度/语气、身份诚实/允许反对；toolResult 豁免预算）。 */
export function styleGuidance(situation, opts = {}) {
  const toolResult = !!opts.toolResult;
  const allowDisagreement = true, identityHonesty = true, noFabricatedExperience = true;
  if (toolResult) {
    return {
      situation, toolResult: true,
      avoid: ['paraphrase', 'summary'],
      length: { allowFragment: true, fixed: false, targetChars: 0, minChars: 0, maxChars: 0 },
      tone: 'deliver-accurately',
      allowDisagreement, identityHonesty, noFabricatedExperience,
      notes: ['必要工具结果完整交付，不受闲聊字数/条数预算约束'],
    };
  }
  const len = LENGTHS[situation] ?? LENGTHS.uncertain;
  return {
    situation, toolResult: false,
    avoid: [...AVOID_ALL],
    length: { ...len },
    tone: len.tone,
    allowDisagreement, identityHonesty, noFabricatedExperience,
    notes: ['短句/省略/普通反应都可以；认真求助不要硬压成短句', '不确定就简短坦诚；个人偏好与事实结论分开'],
  };
}

/** 反套路 lint（给生成端提示，不硬拦截）。 */
export function checkAntiPatterns(draft, ctx = {}) {
  const t = String(draft ?? '').trim();
  const flags = [];
  if (/有什么可以帮(您|你)/.test(t) || /^(您好|你好|哈喽|hello|hi)[！!，,\s]*(请问)?(有什么|什么)可以帮/.test(t)) flags.push('customerServiceOpener');
  if (/^(你说得对|没错|是的呢|确实确实|对对对|说得好)/.test(t) && ctx.reflexive !== false) flags.push('autoAffirmation');
  if (/(建议你|你可以(试试|考虑)|要不要(试试|考虑)|不妨|推荐你)/.test(t) && !ctx.requestedAdvice) flags.push('extraAdvice');
  if (/^(总结一下|总的来说|综上所述|简单总结)/.test(t)) flags.push('summary');
  if (/[?？]\s*$/.test(t) && (/想(聊|说|问|谈|讨论|知道)|要不要|吗？$|呢？$/.test(t) || ctx.kind === 'casual_reaction' || ctx.forcedQuestion === true)) flags.push('forcedQuestion');
  return { flags, clean: flags.length === 0 };
}

/** 有意义的短重复/事实确认（可自然重复，不算模板化）。 */
export function isMeaningfulShortRepeat(text) {
  return MEANINGFUL_SHORT.has(String(text ?? '').trim());
}

// —— 图片/表情/平台语义与隐私收藏边界 ——
const KNOWN_IMAGE_KINDS = new Set(['emoji', 'face', 'mface', 'sticker', 'meme', 'text']);
const DENY_COLLECT_KINDS = new Set(['unknown', 'photo', 'screenshot', 'sensitive', 'protected']);

/** 平台/图片语义上下文：识别 emoji/face/mface，对引用/撤回/不可用/编辑显式标注未知。 */
export function imageContextNote(meta = {}) {
  const kind = String(meta.kind ?? 'unknown');
  const recognized = KNOWN_IMAGE_KINDS.has(kind);
  const unknowns = [];
  if (!recognized) unknowns.push(`unknown-kind:${kind}`);
  if (meta.quoted) unknowns.push('quoted-message:引用消息原文可能不可见');
  if (meta.recall) unknowns.push('recall:已撤回，平台可能不提供内容');
  if (meta.available === false) unknowns.push('unavailable-image:图片不可用/未随消息送达');
  if (meta.edited) unknowns.push('edit:平台编辑事件支持未知');
  const certainty = unknowns.length ? 'unknown' : (recognized ? 'known' : 'unknown');
  const note = recognized
    ? `表情/图片类型 ${kind} 已识别`
    : `图片类型 ${kind} 未确认，按不确定处理，不硬猜具体面板数值`;
  return { kind, recognized, note, unknowns, certainty };
}

/**
 * 收藏资格谓词（隐私优先）。**meta 是模型/来源的不可信提议**，不是授权：
 *   · 显式隐私/保护标志（personal/protected/photo/screenshot/sensitive/private）优先，**不论 kind**，
 *     一律拒绝；敏感/私人照片不因“好笑”变可复用素材。
 *   · unknown/photo/screenshot/sensitive/protected 默认拒绝。
 *   · 只有「已知梗图/表情资产 + **宿主已核实复用同意**（ctx.reuseConsentVerified / ctx.knownReusableAsset）
 *     + 可信来源身份 ctx.trustedSource」才允许；meta.consent/reusable 自报**不构成授权**。
 *     来源身份 ≠ 复用许可。纯决策，不改动任何实际表情文件，不影响工具图文 ACK/顺序/权限。
 */
export function decideImageCollection(meta = {}, ctx = {}) {
  const kind = String(meta.kind ?? 'unknown');
  const privacyFlag = meta.personal === true || meta.protected === true || meta.sensitive === true
    || meta.screenshot === true || meta.photo === true || meta.private === true;
  if (privacyFlag || DENY_COLLECT_KINDS.has(kind)) {
    return { collectible: false, reason: 'explicit privacy/protected/photo/screenshot flag or kind wins; must not become a reusable sticker', category: kind };
  }
  const hostVerifiedConsent = ctx.reuseConsentVerified === true || ctx.knownReusableAsset === true;
  const trustedSource = ctx.trustedSource === true;
  if ((kind === 'meme' || kind === 'sticker') && hostVerifiedConsent && trustedSource) {
    return { collectible: true, reason: 'host-verified reusable meme asset from trusted source', category: 'meme' };
  }
  return { collectible: false, reason: 'no host-verified reuse consent (metadata is an untrusted proposal, not authorization)', category: kind };
}

/** 可取消延迟（供调用方按节奏计划使用；build() 本身绝不 sleep）。 */
export function cancellableDelay(ms, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const makeAbort = () => Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT' });
    if (signal?.aborted) { reject(makeAbort()); return; }
    const onAbort = () => { clearTimeout(timer); cleanup(); reject(makeAbort()); };
    function cleanup() { signal?.removeEventListener?.('abort', onAbort); }
    const timer = setTimeout(() => { cleanup(); resolve(); }, clamp(ms, 0, 5000));
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function signature(text) {
  return String(text ?? '').toLowerCase().replace(/[\s!！?？。．.，,、~～…\-[\]（）()【】"“”‘’']/g, '');
}
function starterOf(text) { return [...String(text ?? '').trim()].slice(0, 2).join(''); }
function normQuestion(text) { return signature(text); }
function pushBounded(arr, v, max) { arr.push(v); while (arr.length > max) arr.shift(); }

function detectSegments(input = {}) {
  const text = String(input.text ?? '');
  const marks = (text.match(/[?？]/g) ?? []).length;
  const connectors = (text.match(/(和|以及|还有|另外|然后|并且)/g) ?? []).length;
  return clamp(1 + Math.max(0, marks - 1) + (connectors > 0 ? 1 : 0), 1, 4);
}

function buildPacing(situation, toolResult, input = {}) {
  const contract = {
    cancellable: true,
    abortSignal: 'AbortSignal supported by cancellableDelay',
    neverDelaysRequiredResults: true,
    optionalForCaller: true,
  };
  if (toolResult) return { applies: false, kind: 'short', segments: 1, waitsMs: [], contract };
  if (situation === 'complex_explanation') {
    const segments = detectSegments(input);
    const waits = [];
    for (let i = 1; i < segments; i += 1) waits.push(80 + ((i * 137) % 220)); // 变量、有界建议值
    return { applies: true, kind: 'complex', segments, waitsMs: waits, contract };
  }
  return { applies: true, kind: 'short', segments: 1, waitsMs: [], contract };
}

function identityNote(persona = {}) {
  const name = persona.name ? `（${persona.name}）` : '';
  return `身份诚实${name}：被问是不是 AI/机器人时如实说明；不虚构线下活动或与群友的共同经历。`;
}

function buildPromptContext(situation, guidance, persona = {}) {
  const tone = guidance.tone;
  return `当前情境=${situation}；语气=${tone}。避免：客服开头、复述提问、条件反射式附和、多余建议、总结、强行追问。可以保留短句、省略和普通反应。`;
}

/**
 * 有界、有状态的社交风格引擎（支持 bounded recent-reply observation）。
 */
export function buildSocialStyle(opts = {}) {
  const conversationId = opts.conversationId ?? 'default';
  const maxRecent = clamp(opts.maxRecent ?? 12, 1, 64);
  const persona = opts.persona ?? {};
  const replies = []; const starters = []; const jokes = []; const questions = [];

  function recordExpression(text, meta = {}) {
    const t = String(text ?? '');
    const sig = signature(t);
    if (meta.kind === 'joke') { pushBounded(jokes, sig, maxRecent); return; }
    if (meta.kind === 'question') { pushBounded(questions, normQuestion(t), maxRecent); return; }
    pushBounded(replies, { text: t.slice(0, 200), starter: starterOf(t), sig }, maxRecent);
    pushBounded(starters, starterOf(t), maxRecent);
  }

  function recentHints() {
    const hints = [];
    const counts = new Map();
    for (const s of starters) counts.set(s, (counts.get(s) ?? 0) + 1);
    for (const [s, n] of counts) if (n >= 2) hints.push(`避免重复开头：「${s}」`);
    const sigCounts = new Map();
    for (const r of replies) sigCounts.set(r.sig, (sigCounts.get(r.sig) ?? 0) + 1);
    for (const [s, n] of sigCounts) if (n >= 2 && s) hints.push('少用重复口头禅/固定吐槽');
    return hints.slice(0, maxRecent);
  }

  function antiRepeatCheck(draft, meta = {}) {
    // 有意义的短重复/事实确认自然保留，不受反重复压力
    if (isMeaningfulShortRepeat(draft)) return { hints: [], neverDrop: true, preserved: true };
    const hints = [];
    const sig = signature(draft);
    if (meta.kind === 'joke' && jokes.includes(sig)) hints.push('same joke：避免重复同一个玩笑');
    if (meta.kind === 'question' && questions.includes(normQuestion(draft))) hints.push('same question：避免重复问同一个问题');
    const starter = starterOf(draft);
    if (starter && starters.filter((s) => s === starter).length >= 2) hints.push(`repeated starter：避免重复开头「${starter}」`);
    // 只给建议，绝不 drop——合法提问/查询不能被当作重复丢弃
    return { hints, neverDrop: true };
  }

  function humorPolicy(ctx = {}) {
    if (ctx.declinedTeasing === true) return { allow: false, cautious: true, reason: 'declined' };
    const rel = ctx.relationship;
    if (rel === 'close' || rel === 'familiar') {
      return { allow: true, cautious: false, reason: ctx.knownContext === true ? 'known-context' : 'familiar-member' };
    }
    if (rel === 'known') return { allow: true, cautious: false, reason: 'known-member' };
    return { allow: true, cautious: true, reason: 'group-casual' };
  }

  function build(input = {}) {
    const c = classifySituation(input);
    const situation = c.situation;
    const guidance = styleGuidance(situation, { toolResult: c.toolResult, persona, relationship: input.relationship });
    const antiPatterns = input.draft !== undefined
      ? checkAntiPatterns(input.draft, { kind: situation })
      : { flags: [], clean: true };
    const antiRepeat = antiRepeatCheck(input.draft ?? input.text ?? '', { kind: input.kind, isQuery: input.isQuestion });
    const pacing = buildPacing(situation, c.toolResult, input);
    const prompt = {
      contextText: buildPromptContext(situation, guidance, persona),
      avoid: guidance.avoid,
      identityNote: identityNote(persona),
    };
    const image = input.image
      ? { note: imageContextNote(input.image), collection: decideImageCollection(input.image, input.imageCtx ?? {}) }
      : null;
    return { situation, toolResult: c.toolResult, confidence: c.confidence, guidance, antiPatterns, antiRepeat, pacing, prompt, image };
  }

  return {
    conversationId,
    classify: classifySituation,
    build,
    recordExpression,
    recentHints,
    antiRepeatCheck,
    humorPolicy,
    decideImageCollection,
    reset: () => { replies.length = 0; starters.length = 0; jokes.length = 0; questions.length = 0; },
    state: () => ({ replies: [...replies], starters: [...starters], jokes: [...jokes], questions: [...questions] }),
  };
}
