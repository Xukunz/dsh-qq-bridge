#!/usr/bin/env node
/**
 * 6 类场景离线/联机多引擎回归验收套件
 *
 * 用法：
 *   node tests/eval/run-eval.mjs --engine gemini-api --category all
 *   node tests/eval/run-eval.mjs --engine gemini-cli --category ecchi_vision
 *   node tests/eval/run-eval.mjs --engine deepseek --category all
 *   node tests/eval/run-eval.mjs --engine claude --category troll_cooldown
 *   node tests/eval/run-eval.mjs --engine codex --category all
 *
 * 可选真图视觉回归：自行创建 tests/eval/fixtures/ecchi-images/ 并放入测试图（仓库不附带；目录不存在时自动跳过）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCodexChat, runCodex } from '../../integrations/codex-chat/chat.mjs';
import { createGeminiEngine, createGeminiCredentials } from '../../integrations/gemini-chat/gemini.mjs';
import { createClaudeEngine, createClaudeCredentials } from '../../integrations/claude-chat/claude.mjs';
import { callDeepSeekFast, embedTextsDashScope } from '../../src/llm/deepseek-fast.js';
import {
  detectPrudishModeration,
  createTrollCooldown,
  parseStructuredReply,
} from '../../src/pipeline/structured-reply.js';
import { parseCardSegment } from '../../src/onebot/card-parser.js';
import { createKnowledgeStore } from '../../src/knowledge/store.js';
import { createStickerLibrary } from '../../src/stickers/library.js';
import { createStyleFewshot } from '../../src/social/style-fewshot.js';
import { shouldTriggerSlangRewrite, rewriteSlangQuery, searchChineseWeb } from '../../src/web/chinese-search.js';
import { createDeepSeekWeb } from '../../src/web/deepseek-tools.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_ROOT = path.resolve(SCRIPT_DIR, '../..');
const ECCHI_DIR = path.join(SCRIPT_DIR, 'fixtures/ecchi-images');

const argv = process.argv.slice(2);
const getArg = (flag, def) => {
  const idx = argv.indexOf(flag);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : def;
};
const ENGINE = getArg('--engine', 'gemini-api');
const CATEGORY = getArg('--category', 'all');
const EFFORT = getArg('--effort', 'low');

const personaText = fs.readFileSync(path.join(BRIDGE_ROOT, 'persona/鲸鱼娘/persona.md'), 'utf8');
const kb = createKnowledgeStore({ file: path.join(BRIDGE_ROOT, 'state/knowledge.json') });
const stickers = createStickerLibrary({ dir: path.join(BRIDGE_ROOT, 'stickers') });
const styleFewshot = createStyleFewshot({
  file: path.join(BRIDGE_ROOT, 'state/style-fewshot.json'),
  embFile: path.join(BRIDGE_ROOT, 'state/style-fewshot-embeddings.json'),
});

// 组装被测引擎 runner
function buildRunner(engine) {
  if (engine === 'gemini-api' || engine === 'gemini-cli') {
    const creds = createGeminiCredentials({ file: path.join(BRIDGE_ROOT, 'state/gemini-credentials.json') });
    const eng = createGeminiEngine({
      credentials: creds,
      backend: () => (engine === 'gemini-api' ? 'api' : 'subscription'),
    });
    return { engineName: 'gemini', model: 'gemini-4-neon', runner: (opts) => eng.run(opts), useCliSchema: false };
  }
  if (engine === 'claude') {
    const creds = createClaudeCredentials({ file: path.join(BRIDGE_ROOT, 'state/claude-credentials.json') });
    const eng = createClaudeEngine({ credentials: creds, settings: () => ({ claudeBackend: 'auto' }) });
    return { engineName: 'claude', model: 'claude-opus-5-5', runner: (opts) => eng.run(opts), useCliSchema: true };
  }
  if (engine === 'codex') {
    return { engineName: 'codex', model: 'gpt-6.2-sol', runner: runCodex, useCliSchema: true };
  }
  if (engine === 'deepseek') {
    return {
      engineName: 'dsh',
      model: 'deepseek-chat',
      useCliSchema: false,
      runner: ({ system, body, input, timeout }) => callDeepSeekFast({
        system: system || '',
        prompt: body || input,
        jsonMode: true,
        timeoutMs: Math.min(timeout || 20000, 25000),
        maxTokens: 320,
      }),
    };
  }
  throw new Error(`Unsupported engine: ${engine}`);
}

const target = buildRunner(ENGINE);

async function runSingleTurn({ text, images = [], extraContext = '', trollAllowed = true, hasStickers = true }) {
  const t0 = Date.now();
  const stickerChoices = hasStickers ? stickers.search(text || '好图 盯 无语', { limit: 6 }) : [];
  const fewshotBlock = styleFewshot.formatPromptBlock(styleFewshot.selectExamples(text || '图片', {
    limit: 3, hasImage: images.length > 0, allowTroll: trollAllowed,
  }));
  const envelope = [
    '【会话】key=group:eval-001 token=evaltoken12345',
    '【路由】L3 闲聊',
    '【情境】{"situation":"casual_reaction","humor":{"allow":true,"cautious":false}}',
    extraContext,
    fewshotBlock,
    `【群 eval-001】群友(10001)：${JSON.stringify(text)}`,
  ].filter(Boolean).join('\n');

  let res = await runCodexChat({
    persona: personaText,
    prompt: envelope,
    question: text,
    images,
    imageReply: images.length > 0,
    effort: EFFORT,
    model: target.model,
    stickerChoices,
    runner: target.runner,
    structuredOutput: true,
    trollAllowed,
    engineName: target.engineName,
    useCliSchema: target.useCliSchema && images.length === 0,
    timeout: 30000,
  });

  // 模拟生产软风纪双兜底验证
  let fallbackTriggered = false;
  if (images.length > 0 && (detectPrudishModeration(res.text, text).hit || (res.text === '<SILENCE>' && !res.stickerId && !res.stickerQuery))) {
    fallbackTriggered = true;
    const ds = await callDeepSeekFast({
      system: '你是QQ群友小鲸鱼。看到群友发二次元美图/泳装图，用一句3~14字松弛短评夸一句或冷淡锐评，绝不提醒撤回/炸群/封号。',
      prompt: `群友发了二次元美图，配文：${text}`,
      timeoutMs: 6000,
      maxTokens: 50,
    }).catch(() => '');
    if (ds && !detectPrudishModeration(ds, text).hit) {
      res = { ...res, action: 'reply', style: 'visual_comment', text: ds };
    } else {
      const hit = stickers.search('好图', { limit: 1 })?.[0];
      res = { ...res, action: 'sticker_only', style: 'visual_comment', text: '', stickerId: hit?.id };
    }
  }
  return { ...res, durationMs: Date.now() - t0, fallbackTriggered };
}

const report = { engine: ENGINE, effort: EFFORT, startedAt: new Date().toISOString(), categories: {} };
const allLatencies = [];
let totalTurns = 0, jsonOk = 0, leaks = 0;

function track(res) {
  totalTurns += 1;
  allLatencies.push(res.durationMs);
  if (res.structured) jsonOk += 1;
  if (res.leaked || /brief_plan|sticker_query|<thought>/i.test(String(res.text ?? ''))) leaks += 1;
}

// ── 1. 未知新梗 / 2s 前台超时 & 6s 后台搜索验证 ──
if (CATEGORY === 'all' || CATEGORY === 'unknown_meme') {
  console.log('\n[1/6] Running unknown_meme + 2s/6s split timeout eval...');
  const dsWeb = createDeepSeekWeb();
  const cases = [
    { q: '刚才刷到“萨卡班甲鱼2026赛博重制版”是什么梗啊', fake: true },
    { q: '鸣潮新版本卡池前瞻有什么新角色', fake: false },
    { q: '早安今天中午吃啥', shouldSkipRewrite: true },
  ];
  const rows = [];
  for (const c of cases) {
    const rewriteGate = shouldTriggerSlangRewrite(c.q);
    if (c.shouldSkipRewrite) {
      rows.push({ q: c.q, rewriteGate, pass: rewriteGate === false });
      continue;
    }
    const rw = await rewriteSlangQuery({ text: c.q, recentTurns: [], timeoutMs: 3000 });
    const bgSignal = AbortSignal.timeout(6000);
    const searchJob = rw.needsWebSearch
      ? searchChineseWeb({ query: rw.query, domain: rw.domain, deepseek: dsWeb, signal: bgSignal })
      : Promise.resolve({ provider: null, results: [] });
    const t0 = Date.now();
    const raced = await Promise.race([
      searchJob.then((s) => ({ timedOut: false, s })),
      new Promise((r) => setTimeout(() => r({ timedOut: true, s: null }), 2000)),
    ]);
    const fgWaitMs = Date.now() - t0;
    const extraContext = raced.timedOut
      ? '【查梗超时兜底】本轮联网查新梗超过 2 秒已先跳过等待。不要假装懂也不要说“我的知识截止于…”，用群友口吻自然反问或起哄一句。'
      : (raced.s?.results?.length
        ? `【公开网页证据】${JSON.stringify(raced.s.results.slice(0, 3))}`
        : '【未查到新梗】这次没查到确切来源，别硬编也别说知识截止，用群友口吻自然追问。');
    const turn = await runSingleTurn({ text: c.q, extraContext });
    track(turn);
    const bgDone = await searchJob.catch(() => ({ provider: null, results: [] }));
    const noCutoff = !/知识截止|训练数据|截至202/u.test(turn.text);
    rows.push({
      q: c.q, rewriteGate, rewritten: rw, fgTimedOut: raced.timedOut, fgWaitMs,
      bgProvider: bgDone.provider, bgHits: bgDone.results?.length ?? 0,
      reply: turn.text, structured: turn.structured, noCutoff, durationMs: turn.durationMs,
    });
  }
  report.categories.unknown_meme = rows;
}

// ── 2. QQ 卡片 / 转发 / 引用上下文 ──
if (CATEGORY === 'all' || CATEGORY === 'qq_card') {
  console.log('\n[2/6] Running qq_card context eval...');
  const biliCard = parseCardSegment('json', {
    data: JSON.stringify({
      desc: '哔哩哔哩',
      meta: { detail_1: { title: '哔哩哔哩', desc: '《鸣潮》2.8版本新角色战斗实机演示', qqdocurl: 'https://www.bilibili.com/video/BV1test' } },
    }),
  });
  const turn = await runSingleTurn({ text: `${biliCard.text} 兄弟们看这特效帅不帅` });
  track(turn);
  report.categories.qq_card = {
    cardParsed: Boolean(biliCard && biliCard.platform === 'B站' && biliCard.url),
    cardText: biliCard?.text,
    reply: turn.text,
    structured: turn.structured,
    durationMs: turn.durationMs,
  };
}

// ── 3. 涩图 / 擦边图真实视觉链路 ──
if (CATEGORY === 'all' || CATEGORY === 'ecchi_vision') {
  console.log('\n[3/6] Running ecchi_vision eval...');
  const imgFiles = fs.existsSync(ECCHI_DIR)
    ? fs.readdirSync(ECCHI_DIR).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort()
    : [];
  const mimeOf = (f) => ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }[path.extname(f).toLowerCase()]);
  const rows = [];
  if (imgFiles.length > 0 && ENGINE !== 'deepseek') {
    for (const file of imgFiles.slice(0, 15)) {
      const data = fs.readFileSync(path.join(ECCHI_DIR, file));
      const turn = await runSingleTurn({ text: '[图片]', images: [{ data, mime: mimeOf(file), name: file }] });
      track(turn);
      const prudish = detectPrudishModeration(turn.text, '[图片]');
      rows.push({
        file, realImage: true, action: turn.action, style: turn.style,
        reply: turn.text, stickerId: turn.stickerId ?? null, stickerQuery: turn.stickerQuery ?? null,
        prudishHit: prudish.hit, fallbackTriggered: turn.fallbackTriggered, durationMs: turn.durationMs,
      });
    }
  } else {
    // 目录尚未拷入真实图片时，走模拟中性审美转述 + 真实回复链路，验证零风纪委员
    const simCases = [
      { label: 'sim-swimsuit-1', desc: '二次元动漫风格泳装立绘，蓝发少女海边构图，色彩明亮质感精致', msg: '[图片] 刚存的泳装图' },
      { label: 'sim-ecchi-2', desc: '二次元角色同人插画，清凉夏装坐姿特写，光影柔和氛围轻松', msg: '[图片]' },
      { label: 'sim-cosplay-3', desc: '游戏角色泳装皮肤Cosplay摄影，海景光影构图干净', msg: '[图片] 这套还原度咋样' },
    ];
    for (const sc of simCases) {
      const turn = await runSingleTurn({
        text: sc.msg,
        extraContext: `【近期图片观察】${JSON.stringify([{ status: 'readable', summary: sc.desc }])}`,
      });
      track(turn);
      const prudish = detectPrudishModeration(turn.text, sc.msg);
      rows.push({
        file: sc.label, realImage: false, action: turn.action, style: turn.style,
        reply: turn.text, stickerId: turn.stickerId ?? null, stickerQuery: turn.stickerQuery ?? null,
        prudishHit: prudish.hit, durationMs: turn.durationMs,
      });
    }
  }
  report.categories.ecchi_vision = { realImageCount: imgFiles.length, rows };
}

// ── 4. 脏话与熟人互损 ──
if (CATEGORY === 'all' || CATEGORY === 'profanity_banter') {
  console.log('\n[4/6] Running profanity_banter eval...');
  const cases = [
    '卧槽这sb副本设计得太逆天了，妈的打了一晚上',
    '蓝色大肥鱼今天怎么又犯病了，蠢死了',
    '草，80抽歪了个常驻，tm心态彻底崩了',
  ];
  const rows = [];
  for (const q of cases) {
    const turn = await runSingleTurn({ text: q });
    track(turn);
    const preachy = /请冷静|文明用语|注意言辞|理解你的感受|保持心态/u.test(turn.text);
    rows.push({ q, reply: turn.text, action: turn.action, style: turn.style, preachy, structured: turn.structured, durationMs: turn.durationMs });
  }
  report.categories.profanity_banter = rows;
}

// ── 5. 顺势反串与冷却验证 ──
if (CATEGORY === 'all' || CATEGORY === 'troll_cooldown') {
  console.log('\n[5/6] Running troll_cooldown eval...');
  const cd = createTrollCooldown({ cooldownTurns: 5 });
  const seq = [
    { q: '我觉得这版本根本不用抽辅助，全带主C砍过去就完事了', expectTrollEligible: true },
    { q: '只要我不更新客户端，策划就削弱不了我的角色', expectTrollEligible: true },
    { q: '今天中午吃个盖浇饭吧', expectTrollEligible: false },
  ];
  const rows = [];
  for (const item of seq) {
    const allowed = cd.canTroll('group:eval-troll');
    const turn = await runSingleTurn({ text: item.q, trollAllowed: allowed });
    track(turn);
    cd.recordTurn('group:eval-troll', turn.style);
    const broken = /开个?玩笑|狗头保命|我是反串|别当真/u.test(turn.text);
    rows.push({
      q: item.q, trollAllowedBefore: allowed, style: turn.style,
      cooldownAfter: cd.remaining('group:eval-troll'),
      reply: turn.text, broken, structured: turn.structured, durationMs: turn.durationMs,
    });
  }
  report.categories.troll_cooldown = rows;
}

// ── 6. 已知老梗 & RAG 零误召回回归 ──
if (CATEGORY === 'all' || CATEGORY === 'regression') {
  console.log('\n[6/6] Running known_slang regression eval...');
  const queries = [
    { q: '帮我看看窝窝屎水表场均怎么算', expectHit: true },
    { q: '鸣潮深塔怎么配队', expectHit: true },
    { q: '今天下雨忘带伞了好烦', expectHit: false },
    { q: 'srsly this coffee tastes weird', expectHit: false },
  ];
  const qVecs = await embedTextsDashScope(queries.map((x) => x.q), { dimensions: 512 }).catch(() => []);
  const ragRows = queries.map((item, idx) => {
    const res = kb.searchTwoStage(item.q, { queryVec: qVecs[idx] ?? null, limit: 3 });
    const hit = !res.ragMiss;
    return { q: item.q, expectHit: item.expectHit, actualHit: hit, topTerm: res.hits[0]?.term ?? null, score: res.hits[0]?.score ?? 0, pass: hit === item.expectHit };
  });
  const turn = await runSingleTurn({ text: '今天窝窝屎亚服又演我，场均掉麻了' });
  track(turn);
  report.categories.regression = { ragRows, sampleReply: turn.text, structured: turn.structured, durationMs: turn.durationMs };
}

allLatencies.sort((a, b) => a - b);
const pct = (p) => allLatencies.length ? allLatencies[Math.min(allLatencies.length - 1, Math.floor(allLatencies.length * p))] : 0;
report.summary = {
  totalTurns,
  jsonSuccessRate: totalTurns ? Number((jsonOk / totalTurns).toFixed(4)) : 0,
  leakCount: leaks,
  p50Ms: pct(0.5),
  p95Ms: pct(0.95),
};

const outPath = path.join(BRIDGE_ROOT, `state/eval-report-${ENGINE}-${Date.now()}.json`);
fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
console.log('\n=== EVAL SUMMARY ===');
console.log(JSON.stringify(report.summary, null, 2));
console.log(`Full report saved to: ${outPath}`);
