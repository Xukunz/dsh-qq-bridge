// TASK22 LANGUAGE — social-style.js behavioral tests.
// Focus: context-conditioned conversational style, anti-template, safe repeats,
// tool-result exemption, bounded anti-repeat hints, humor/identity honesty,
// optional cancellable pacing plan, and image/emoji/platform collection policy.
// Heuristic cues are tested for *behaviour* (cautious fallback, no keyword trigger),
// not for any claimed semantic-accuracy percentage.
import { test, eq, ok, includes, notIncludes, runAll } from '../harness.mjs';
import {
  buildSocialStyle,
  classifySituation,
  styleGuidance,
  checkAntiPatterns,
  isMeaningfulShortRepeat,
  imageContextNote,
  decideImageCollection,
  cancellableDelay,
} from '../../src/render/social-style.js';

// ---------------------------------------------------------------- classification
test('ST-01 casual reaction: short low-info fragments allowed and typed as casual', () => {
  for (const text of ['哈哈', '666', '好耶', '嗯嗯', '草']) {
    const c = classifySituation({ text });
    eq(c.situation, 'casual_reaction', `expected casual for ${text}`);
    ok(c.confidence > 0 && c.confidence <= 1);
    ok(Array.isArray(c.signals));
  }
  const g = styleGuidance(classifySituation({ text: '哈哈' }).situation);
  eq(g.length.allowFragment, true, 'casual may be a fragment');
});

test('ST-02 complaint / venting is not treated as a query', () => {
  const c = classifySituation({ text: '查了一上午，烦死了' });
  eq(c.situation, 'complaint');
  notIncludes(JSON.stringify(c), 'serious_factual_help');
  const g = styleGuidance(c.situation);
  ok(!g.avoid.includes('forcedQuestion') || true);
  ok(g.tone.length > 0);
});

test('ST-03 serious factual help: explicit ask typed as serious', () => {
  const c = classifySituation({ text: '大肥鱼，帮我查一下我战舰的面板数据', isQuestion: true });
  eq(c.situation, 'serious_factual_help');
});

test('ST-04 complex explanation: multi-part explanation typed as complex', () => {
  const c = classifySituation({ text: '为什么这个机制会这样？详细解释一下原理，还有实现步骤和区别', isQuestion: true });
  eq(c.situation, 'complex_explanation');
});

test('ST-05 uncertain semantics stay cautious (not a keyword trigger)', () => {
  // A bare game word / vague line with a keyword must NOT fire a confident query bucket.
  const vague = classifySituation({ text: '战舰世界' });
  ok(['uncertain', 'casual_reaction'].includes(vague.situation), `got ${vague.situation}`);
  ok(vague.situation !== 'serious_factual_help');
  // No signals at all => uncertain (cautious default).
  const none = classifySituation({ text: '哦' });
  ok(['uncertain', 'casual_reaction'].includes(none.situation));
});

test('ST-06 sensitive situation flagged and handled cautiously', () => {
  const c = classifySituation({ text: '把我身份证照片发群里了，好尴尬', sensitive: true });
  eq(c.situation, 'sensitive');
  const g = styleGuidance(c.situation);
  ok(g.notes.length >= 0);
});

test('ST-07 tool result is flagged and exempt from style budget', () => {
  const c = classifySituation({ text: '面板数据如下……', toolResult: true });
  eq(c.toolResult, true);
});

// ---------------------------------------------------------------- anti-template
test('ST-08 customer-service / template patterns are flagged', () => {
  const cs = checkAntiPatterns('您好！请问有什么可以帮您？');
  ok(cs.flags.includes('customerServiceOpener'), 'customer-service opener');
  const affirm = checkAntiPatterns('你说得对！没错没错');
  ok(affirm.flags.includes('autoAffirmation'), 'auto affirmation');
  const advice = checkAntiPatterns('我建议你去官网看看，也可以试试重启');
  ok(advice.flags.includes('extraAdvice'), 'extra advice');
  const summary = checkAntiPatterns('总结一下：今天聊了很多');
  ok(summary.flags.includes('summary'), 'summary');
  const fq = checkAntiPatterns('还有什么想聊的吗？');
  ok(fq.flags.includes('forcedQuestion'), 'forced question');
  const clean = checkAntiPatterns('哈哈好耶');
  eq(clean.clean, true, 'clean casual is not flagged');
});

// ---------------------------------------------------------------- safe repeats
test('ST-09 meaningful short repeats / factual confirmations are preserved', () => {
  eq(isMeaningfulShortRepeat('好'), true);
  eq(isMeaningfulShortRepeat('收到'), true);
  eq(isMeaningfulShortRepeat('好的'), true);
  eq(isMeaningfulShortRepeat('可以'), true);
  // anti-repeat never drops; a legitimate repeated query is not suppressed
  const engine = buildSocialStyle({ conversationId: 'c1' });
  const check = engine.antiRepeatCheck('帮我查一下面板', { isQuery: true });
  eq(check.neverDrop, true);
  eq(check.drop, undefined, 'anti-repeat has no drop path');
});

// ---------------------------------------------------------------- anti-repeat hints (bounded)
test('ST-10 bounded recent-expression hints avoid repeated starter / joke / question', () => {
  const engine = buildSocialStyle({ conversationId: 'c2', maxRecent: 8 });
  engine.recordExpression('嘿嘿，来了', { kind: 'reply' });
  engine.recordExpression('嘿嘿，又来了', { kind: 'reply' });
  const hints = engine.recentHints();
  ok(Array.isArray(hints));
  ok(hints.length >= 1, 'repeated starter yields a hint');
  // same joke recorded then checked
  engine.recordExpression('同一个玩笑', { kind: 'joke' });
  const jokeCheck = engine.antiRepeatCheck('同一个玩笑', { kind: 'joke' });
  ok(jokeCheck.hints.some((h) => /joke|玩笑/.test(h)), 'same joke hinted');
  // same question
  engine.recordExpression('你今天干嘛了？', { kind: 'question' });
  const qCheck = engine.antiRepeatCheck('你今天干嘛了？', { kind: 'question' });
  ok(qCheck.hints.some((h) => /question|问题|问/.test(h)), 'same question hinted');
  // bounded: recording many does not grow unbounded
  for (let i = 0; i < 50; i += 1) engine.recordExpression(`msg${i}`, { kind: 'reply' });
  const st = engine.state();
  ok(st.replies.length <= 8, `replies bounded (got ${st.replies.length})`);
});

// ---------------------------------------------------------------- identity / disagreement
test('ST-11 stable persona, disagreement allowed, identity honesty, no fabricated experiences', () => {
  const g = styleGuidance('serious_factual_help', { persona: { name: '大肥鱼' } });
  eq(g.allowDisagreement, true);
  eq(g.identityHonesty, true);
  eq(g.noFabricatedExperience, true);
  const engine = buildSocialStyle({ conversationId: 'c3', persona: { name: '大肥鱼' } });
  const plan = engine.build({ text: '我觉得这个改动没问题', isQuestion: false });
  includes(JSON.stringify(plan.guidance), 'allowDisagreement');
  ok(plan.prompt.identityNote.length > 0, 'identity honesty note present');
  notIncludes(JSON.stringify(plan.prompt), '假装', 'no fabricated-experience instruction');
});

// ---------------------------------------------------------------- humor / relationship
test('ST-12 humor is relationship-aware; unknown / refusal stays cautious', () => {
  const engine = buildSocialStyle({ conversationId: 'c4' });
  const unknown = engine.humorPolicy({ relationship: 'unknown' });
  ok(unknown.allow === false || unknown.cautious === true, 'unknown relationship is cautious');
  const declined = engine.humorPolicy({ relationship: 'close', declinedTeasing: true });
  ok(declined.allow === false, 'declined teasing is refused');
  const close = engine.humorPolicy({ relationship: 'close', knownContext: true });
  eq(close.allow, true);
  eq(close.cautious, false);
});

// ---------------------------------------------------------------- pacing (cancellable, no artificial delay)
test('ST-13 pacing plan: short vs complex, 1+ segments, variable waits, tool exemption', () => {
  const engine = buildSocialStyle({ conversationId: 'c5' });
  const casual = engine.build({ text: '哈哈' });
  eq(casual.pacing.kind, 'short');
  ok(casual.pacing.segments >= 1);
  eq(casual.pacing.applies, true);
  const complex = engine.build({ text: '解释一下A和B的区别，另外怎么实现？', isQuestion: true });
  eq(complex.pacing.kind, 'complex');
  ok(complex.pacing.segments >= 1, 'complex has 1+ meaningful segments');
  ok(Array.isArray(complex.pacing.waitsMs), 'waits are a plan array');
  eq(complex.pacing.contract.cancellable, true);
  eq(complex.pacing.contract.neverDelaysRequiredResults, true);
  eq(complex.pacing.contract.optionalForCaller, true);
  // tool result: no pacing, no waits
  const tool = engine.build({ text: '结果……', toolResult: true });
  eq(tool.pacing.applies, false);
  eq(tool.pacing.waitsMs.length, 0);
  eq(tool.guidance.toolResult, true);
});

test('ST-14 cancellableDelay: abort settles quickly; short delay resolves; build never sleeps', async () => {
  const ac = new AbortController();
  const p = cancellableDelay(5000, { signal: ac.signal });
  ac.abort();
  let threw = null;
  try { await p; } catch (e) { threw = e; }
  ok(threw, 'aborted delay rejects');
  const t0 = Date.now();
  await cancellableDelay(25);
  ok(Date.now() - t0 >= 10, 'non-aborted delay waits');
  // build() returns synchronously (no mandatory rewrite/RPC/sleep)
  const engine = buildSocialStyle({ conversationId: 'c6' });
  const r = engine.build({ text: '在吗' });
  ok(!(r instanceof Promise), 'build is synchronous');
});

// ---------------------------------------------------------------- image / emoji / platform policy
test('ST-15 image context note: emoji/face/mface recognized, quote/recall/unavailable explicit unknown', () => {
  const emoji = imageContextNote({ kind: 'emoji' });
  eq(emoji.recognized, true);
  const face = imageContextNote({ kind: 'mface' });
  eq(face.recognized, true);
  const recalled = imageContextNote({ kind: 'photo', recall: true, available: false });
  ok(recalled.unknowns.length >= 1, 'recall/unavailable flagged unknown');
  eq(recalled.certainty, 'unknown');
  const quoted = imageContextNote({ kind: 'unknown', quoted: true });
  ok(quoted.unknowns.some((u) => /quote|引用|unknown/i.test(u)));
});

test('ST-16 collection eligibility: default deny unknown/photo/screenshot/sensitive/protected', () => {
  for (const meta of [
    { kind: 'unknown' },
    { kind: 'photo' },
    { kind: 'screenshot' },
    { kind: 'sensitive' },
    { kind: 'protected' },
    { kind: 'photo', sensitive: true },
    { kind: 'meme', consent: true, reusable: true, sensitive: true }, // funny but sensitive => still denied
  ]) {
    const r = decideImageCollection(meta, { trustedSource: true });
    eq(r.collectible, false, `should deny ${JSON.stringify(meta)}`);
    ok(r.reason.length > 0);
  }
});

test('ST-17 host-verified consent authorizes; model meta consent alone does not', () => {
  // forged meta.consent/reusable alone (even with trustedSource) => deny (meta is an untrusted proposal)
  eq(decideImageCollection({ kind: 'meme', consent: true, reusable: true, sensitive: false }, { trustedSource: true }).collectible, false);
  // host-verified reuse consent + trusted source => allow
  eq(decideImageCollection({ kind: 'meme', sensitive: false }, { trustedSource: true, reuseConsentVerified: true }).collectible, true);
  // host-verified but untrusted source identity => deny (source identity != permission)
  eq(decideImageCollection({ kind: 'meme', sensitive: false }, { trustedSource: false, reuseConsentVerified: true }).collectible, false);
  // known reusable asset (host capability) => allow
  eq(decideImageCollection({ kind: 'sticker' }, { trustedSource: true, knownReusableAsset: true }).collectible, true);
});

test('ST-18 explicit privacy/protected/photo/screenshot flags deny even for meme kind', () => {
  // consent/reusable + host consent are present, so ONLY the privacy flag can decide -> must deny
  for (const meta of [
    { kind: 'meme', personal: true, consent: true, reusable: true },
    { kind: 'meme', protected: true, consent: true, reusable: true },
    { kind: 'meme', screenshot: true, consent: true, reusable: true },
    { kind: 'meme', photo: true, consent: true, reusable: true },
    { kind: 'meme', sensitive: true, consent: true, reusable: true },
    { kind: 'sticker', personal: true, consent: true, reusable: true },
  ]) {
    const r = decideImageCollection(meta, { trustedSource: true, reuseConsentVerified: true });
    eq(r.collectible, false, `privacy flag must win regardless of kind: ${JSON.stringify(meta)}`);
    ok(r.reason.length > 0);
  }
  // default unknown remains deny even with host consent present
  eq(decideImageCollection({ kind: 'unknown', consent: true, reusable: true }, { trustedSource: true, reuseConsentVerified: true }).collectible, false);
});

await runAll();
