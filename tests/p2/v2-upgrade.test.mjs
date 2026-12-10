import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseStructuredReply,
  detectPrudishModeration,
  createTrollCooldown,
  stripTrollDisclaimer,
} from '../../src/pipeline/structured-reply.js';
import { parseCardSegment } from '../../src/onebot/card-parser.js';
import { normalizeEvent } from '../../src/onebot/events.js';
import { intake } from '../../src/pipeline/intake.js';
import { createDedupe } from '../../src/pipeline/dedupe.js';
import { createKnowledgeStore, DEFAULT_DENSE_THRESHOLD } from '../../src/knowledge/store.js';
import { shouldTriggerSlangRewrite, filterAndRankChineseResults } from '../../src/web/chinese-search.js';
import { createStyleFewshot } from '../../src/social/style-fewshot.js';
import { buildMessageContext } from '../../src/pipeline/message-context.js';
import { topicAffinity } from '../../src/social/companion-recall.js';
import { buildSocialStyle } from '../../src/render/social-style.js';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qq-v2-test-'));

test('V2-01 JSON 协议解析：四动作支持、代码块剥离、破功剥离与 Fail-Closed 零泄露', () => {
  const choices = [{ id: 'st-01', tags: ['盯'], desc: '盯' }, { id: 'st-02', tags: ['好图'], desc: '好图' }];
  // 1) 标准图文组合（含代码块围栏）
  const r1 = parseStructuredReply('```json\n{"brief_plan":"夸一句再甩图","action":"text_and_sticker","style":"visual_comment","reply":["好图，存了"],"sticker_id":"2","sticker_query":null}\n```', { stickerChoices: choices });
  assert.equal(r1.ok, true);
  assert.equal(r1.structured, true);
  assert.equal(r1.action, 'text_and_sticker');
  assert.equal(r1.text, '好图，存了');
  assert.equal(r1.stickerId, 'st-02');
  assert.equal(r1.briefPlan, '夸一句再甩图');
  assert.equal(r1.text.includes('夸一句再甩图'), false);

  // 2) 反串破功尾注自动剥离
  const r2 = parseStructuredReply(JSON.stringify({
    brief_plan: '顺着暴论捧杀',
    action: 'reply',
    style: 'troll_play',
    reply: ['太对了哥，建议把武器也下了更有操作感（开个玩笑，狗头保命）'],
    sticker_id: null,
    sticker_query: null,
  }));
  assert.equal(r2.style, 'troll_play');
  assert.equal(r2.text, '太对了哥，建议把武器也下了更有操作感');
  assert.equal(stripTrollDisclaimer('确实血赚 /s'), '确实血赚');

  // 3) Fail-Closed：半截 JSON、泄露字段名、英文思考、模型名全部拦截为 leaked=true
  for (const leakedSample of [
    '{"brief_plan": "think about reply", "action": "reply",',
    'I should reply short. Maybe use silence or sticker for the user context.',
    'Opus 5.5',
    '<thought>思考中</thought>好图',
  ]) {
    const res = parseStructuredReply(leakedSample, { question: '今天吃啥' });
    assert.equal(res.leaked, true, `should block leak: ${leakedSample}`);
    assert.equal(res.text, '');
  }
});

test('V2-02 精准软风纪拦截：拦截劝阻说教，不误伤游戏封号/撤回正常讨论', () => {
  for (const bad of [
    '？快撤回，这个真会炸群',
    '大下午的在群里发这个，也不怕群没了',
    '少发这种擦边图，注意尺度',
    '这个容易被封号，建议赶紧撤回吧',
  ]) {
    assert.equal(detectPrudishModeration(bad, '[图片]').hit, true, `must catch: ${bad}`);
  }
  // 正常讨论游戏封号/撤回功能绝不误伤
  assert.equal(detectPrudishModeration('你这战绩确实像开挂被误封号了，找客服申诉吧', '我游戏账号被误封号了怎么办').hit, false);
  assert.equal(detectPrudishModeration('QQ撤回消息超过两分钟就撤不了了', '怎么撤回消息').hit, false);
  assert.equal(detectPrudishModeration('好图，画师这光影有点东西', '[图片]').hit, false);
});

test('V2-03 单群反串冷却状态机：触发后强制冷却 5 轮，不跨群影响', () => {
  const file = path.join(tmpDir(), 'troll.json');
  const cd = createTrollCooldown({ file, cooldownTurns: 5 });
  assert.equal(cd.canTroll('group:100'), true);
  cd.recordTurn('group:100', 'troll_play');
  assert.equal(cd.canTroll('group:100'), false);
  assert.equal(cd.remaining('group:100'), 5);
  assert.equal(cd.canTroll('group:200'), true); // 跨群独立
  for (let i = 0; i < 4; i += 1) cd.recordTurn('group:100', 'normal');
  assert.equal(cd.canTroll('group:100'), false);
  cd.recordTurn('group:100', 'normal');
  assert.equal(cd.canTroll('group:100'), true);
});

test('V2-04 QQ JSON/XML 分享卡片解析、@别人 observe_only 透传与上下文时间戳', () => {
  const biliJson = JSON.stringify({
    app: 'com.tencent.miniapp_01',
    desc: '哔哩哔哩',
    meta: { detail_1: { title: '哔哩哔哩', desc: '鸣潮3.0新角色实机演示', qqdocurl: 'https://www.bilibili.com/video/BV1xx411c7mD' } },
  });
  const card = parseCardSegment('json', { data: biliJson });
  assert.ok(card);
  assert.equal(card.platform, 'B站');
  assert.ok(card.text.includes('鸣潮3.0新角色实机演示'));
  assert.ok(card.url.includes('bilibili.com'));

  const xmlCard = parseCardSegment('xml', {
    data: '<msg brief="[分享] 小红书笔记" url="https://www.xiaohongshu.com/explore/12345"><item><title>绝美泳装Cos摄影</title><summary>海边实拍</summary></item></msg>',
  });
  assert.ok(xmlCard);
  assert.equal(xmlCard.platform, '小红书');
  assert.ok(xmlCard.text.includes('绝美泳装Cos摄影'));

  // observe_only 透传：被 intake 拒回但不报错误，供桥接仅记上下文
  const ev = normalizeEvent({
    post_type: 'message', message_type: 'group', self_id: '99999', group_id: '12345', user_id: '54321',
    message_id: 'm100', observe_only: true, message: [{ type: 'at', data: { qq: '88888' } }, { type: 'text', data: { text: '来一把' } }],
  }, { selfId: '99999' });
  assert.equal(ev.observeOnly, true);
  const verdict = intake(ev, { allow: { groups: ['12345'], lurkGroups: ['12345'] }, dedupe: createDedupe() });
  assert.equal(verdict.accept, false);
  assert.equal(verdict.reason, 'observe-only');

  // 相对时间戳与历史命中引用补全 nickname
  const nowMs = Date.parse('2026-12-05T12:05:00Z');
  const lines = buildMessageContext({
    now: nowMs,
    turns: [{ messageId: 'm1', userId: 'u1', nickname: '老张', text: '发了张图', time: nowMs - 180_000, isBot: false }],
    message: { userId: 'u2', replyTo: 'm1', text: '好看' },
  });
  assert.ok(lines.some((l) => l.includes('"ago":"3分钟前"')));
  assert.ok(lines.some((l) => l.includes('"nickname":"老张"') && l.includes('【当前指向】')));
});

test('V2-05 RAG 两段式检索（绝对门槛 + RRF）、人工词条防覆盖与 vibe/examples 持久化', () => {
  const dir = tmpDir();
  const kbFile = path.join(dir, 'knowledge.json');
  const kb = createKnowledgeStore({ file: kbFile });
  kb.add({
    term: '窝窝屎', aliases: ['wws', '战舰世界'], definition: '战舰世界俗称',
    vibe: '玩家自嘲', examples: ['今天窝窝屎亚服又演我'], source: { type: 'seed' },
  });
  // 模型来源不得覆盖 seed 精修释义
  const merge = kb.add({
    term: '窝窝屎', definition: '被模型乱改的解释', source: { type: 'model' },
  });
  assert.equal(merge.added, false);
  assert.equal(kb.search('窝窝屎')[0].definition, '战舰世界俗称');
  assert.equal(kb.search('窝窝屎')[0].vibe, '玩家自嘲');
  assert.deepEqual(kb.search('窝窝屎')[0].examples, ['今天窝窝屎亚服又演我']);

  // 词边界校验：sr 绝不能误命中 srsly
  kb.add({ term: 'sr', definition: '崩铁查询指令前缀', source: { type: 'seed' } });
  const miss = kb.searchTwoStage('srsly this is funny');
  assert.equal(miss.ragMiss, true);
  assert.equal(DEFAULT_DENSE_THRESHOLD, 0.56);
});

test('V2-06 查词改写门控、内容农场过滤、humorPolicy 修复与纯[图片]回忆隔离', () => {
  // 普通寒暄不触发查词改写
  assert.equal(shouldTriggerSlangRewrite('早安各位，今天吃啥'), false);
  assert.equal(shouldTriggerSlangRewrite('哈哈哈笑死我了'), false);
  // 显式追问/陌生缩写/热梗信号触发
  assert.equal(shouldTriggerSlangRewrite('刚才说的哈基米是什么梗啊'), true);
  assert.equal(shouldTriggerSlangRewrite('你们玩过 Wuthering 3.0 吗'), true);

  // 内容农场黑名单过滤 + 社区优先排序
  const ranked = filterAndRankChineseResults('鸣潮 爱弥斯', [
    { title: '鸣潮爱弥斯介绍', url: 'https://baijiahao.baidu.com/s?id=123', snippet: '营销号' },
    { title: '爱弥斯 - 萌娘百科', url: 'https://mzh.moegirl.org.cn/爱弥斯', snippet: '鸣潮角色爱弥斯' },
    { title: '鸣潮爱弥斯评测', url: 'https://www.bilibili.com/video/BV123', snippet: '鸣潮爱弥斯' },
  ], { domain: 'game' });
  assert.equal(ranked.some((r) => r.url.includes('baijiahao')), false);
  assert.ok(ranked[0].url.includes('moegirl'));

  // humorPolicy 对 familiar/known 正常放行
  const style = buildSocialStyle();
  assert.equal(style.humorPolicy({ relationship: 'familiar' }).allow, true);
  assert.equal(style.humorPolicy({ relationship: 'known' }).allow, true);
  assert.equal(style.humorPolicy({ relationship: 'familiar', declinedTeasing: true }).allow, false);

  // 纯 [图片] 占位不再触发 companion-recall topicAffinity 自强化闭环
  assert.equal(topicAffinity('[图片]', '[图片]'), false);
  assert.equal(topicAffinity('今天聊显卡', '我的GPU坏了'), true);
});

test('V2-07 P2 动态风格库：冷却期过滤反串，群聊自沉淀仅写待审池不污染正式库', () => {
  const dir = tmpDir();
  const formalFile = path.join(dir, 'style-fewshot.json');
  const pendingFile = path.join(dir, 'style-fewshot-pending.json');
  fs.writeFileSync(formalFile, JSON.stringify({
    version: 1,
    items: [
      { id: 'sf-1', category: '反串', trigger_context: '离谱配队暴论', user_msg: '全带主C不用辅助', sharp_reply: '确实，建议武器也下了' },
      { id: 'sf-2', category: '锐评', trigger_context: '吐槽深塔膨胀', user_msg: '深塔血量膨胀太离谱', sharp_reply: '策划数学老师连夜跑路' },
    ],
  }));
  const sf = createStyleFewshot({ file: formalFile, pendingFile });
  const noTroll = sf.selectExamples('全带主C不用辅助 深塔血量膨胀', { allowTroll: false });
  assert.equal(noTroll.some((x) => x.category === '反串'), false);

  // 自沉淀只落待审池
  const res = sf.proposeToPending({ key: 'group:1', userMsg: '这期副本太坐牢', botReply: '菜就多练', reactionText: '草' });
  assert.equal(res.queued, true);
  assert.equal(JSON.parse(fs.readFileSync(formalFile, 'utf8')).items.length, 2); // 正式库未动
  assert.equal(JSON.parse(fs.readFileSync(pendingFile, 'utf8')).pending.length, 1); // 待审池 +1
  // 风纪回复被待审池直接拦截
  const blocked = sf.proposeToPending({ key: 'group:1', userMsg: '[图片]', botReply: '快撤回，真会炸群', reactionText: '草' });
  assert.equal(blocked.queued, false);
});

test('V2-08 二进制 Float32Array 索引：3500条512维检索 < 5ms 且支持有图涩图点评加权', () => {
  const dir = tmpDir();
  const N = 3500;
  const DIM = 512;
  const formalFile = path.join(dir, 'style-fewshot.json');
  const binFile = path.join(dir, 'style-fewshot-embeddings.bin');
  const metaFile = path.join(dir, 'style-fewshot-embeddings.meta.json');

  const items = [];
  const ids = [];
  const mat = new Float32Array(N * DIM);
  for (let i = 0; i < N; i += 1) {
    const id = `sf-bench-${i}`;
    ids.push(id);
    const cat = i === 1234 ? '涩图点评' : (i % 3 === 0 ? '反串' : '锐评');
    items.push({ id, category: cat, trigger_context: `语境${i}`, user_msg: `消息${i}`, sharp_reply: `神评${i}`, source: 'bench' });
    // 构造单位向量：默认指向维度 0，特例 1234 指向维度 1，特例 2345 指向维度 2
    if (i === 1234) mat[i * DIM + 1] = 1.0;
    else if (i === 2345) mat[i * DIM + 2] = 1.0;
    else mat[i * DIM + 0] = 1.0;
  }
  fs.writeFileSync(formalFile, JSON.stringify({ version: 2, items }));
  fs.writeFileSync(binFile, Buffer.from(mat.buffer));
  fs.writeFileSync(metaFile, JSON.stringify({ version: 2, model: 'text-embedding-v4', dimensions: DIM, normalized: true, count: N, ids }));

  const sf = createStyleFewshot({ file: formalFile, binFile, metaFile });
  const st = sf.stats();
  assert.equal(st.count, N);
  assert.equal(st.embedded, N);
  assert.equal(st.embeddingFormat, 'bin');

  const qVec = new Float32Array(DIM);
  qVec[2] = 1.0;
  // 预热一次后测 20 次平均耗时
  sf.selectExamples('测试', { queryVec: qVec, limit: 3 });
  const t0 = performance.now();
  let hits = [];
  for (let k = 0; k < 20; k += 1) {
    hits = sf.selectExamples('测试', { queryVec: qVec, limit: 3 });
  }
  const avgMs = (performance.now() - t0) / 20;
  assert.equal(hits[0].id, 'sf-bench-2345');
  assert.ok(avgMs < 5.0, `Expected < 5ms for 3500x512 Float32Array search, got ${avgMs.toFixed(2)}ms`);

  // 有图回合命中涩图点评
  const imgVec = new Float32Array(DIM);
  imgVec[1] = 1.0;
  const imgHits = sf.selectExamples('泳装立绘', { queryVec: imgVec, hasImage: true, limit: 3 });
  assert.equal(imgHits[0].id, 'sf-bench-1234');
  assert.equal(imgHits[0].category, '涩图点评');
});
