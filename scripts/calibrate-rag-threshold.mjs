#!/usr/bin/env node
// RAG 术语库向量预计算 + 正负样本阈值实测校准脚本（阿里云百炼 text-embedding-v4, 512d）。
// 对每个词条分别计算 term+aliases 向量与 definition 向量，取 max(cos_term, cos_def) 以避免短词与长句匹配偏低。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { embedTextsDashScope, denseCosine } from '../src/llm/deepseek-fast.js';

const BRIDGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KB_FILE = path.join(BRIDGE_ROOT, 'state/knowledge.json');
const EMB_FILE = path.join(BRIDGE_ROOT, 'state/knowledge-embeddings.json');

const sha = (s) => createHash('sha256').update(String(s ?? '')).digest('hex').slice(0, 16);

const kb = JSON.parse(fs.readFileSync(KB_FILE, 'utf8'));
const entries = (kb.entries ?? []).filter((e) => e.status !== 'invalidated');
console.log(`Loaded ${entries.length} active KB entries from ${KB_FILE}`);

let cache = { version: 1, model: 'text-embedding-v4', dimensions: 512, byId: {} };
try {
  const prev = JSON.parse(fs.readFileSync(EMB_FILE, 'utf8'));
  if (prev?.model === cache.model && prev?.dimensions === cache.dimensions && prev?.byId) {
    cache = prev;
  }
} catch { /* fresh */ }

// 1. 增量计算词条双向量（termText = term + aliases, defText = term + definition + tags）
const pending = [];
for (const e of entries) {
  const termText = [e.term, ...(e.aliases ?? [])].filter(Boolean).join(' / ');
  const defText = `${e.term}（${e.category || '通用'}）：${e.definition} ${(e.tags ?? []).join(' ')}`.trim();
  const h = sha(`${termText}||${defText}`);
  if (cache.byId[e.id]?.hash === h && Array.isArray(cache.byId[e.id]?.termVec) && Array.isArray(cache.byId[e.id]?.defVec)) {
    continue;
  }
  pending.push({ id: e.id, termText, defText, hash: h });
}

console.log(`Need to embed ${pending.length} entries (${pending.length * 2} vectors)...`);
if (pending.length > 0) {
  const allTexts = pending.flatMap((p) => [p.termText, p.defText]);
  const vecs = await embedTextsDashScope(allTexts, { model: 'text-embedding-v4', dimensions: 512 });
  for (let i = 0; i < pending.length; i += 1) {
    cache.byId[pending[i].id] = {
      hash: pending[i].hash,
      termVec: vecs[i * 2].map((v) => Math.round(v * 1e5) / 1e5),
      defVec: vecs[i * 2 + 1].map((v) => Math.round(v * 1e5) / 1e5),
    };
  }
  cache.savedAt = new Date().toISOString();
  fs.writeFileSync(`${EMB_FILE}.tmp`, JSON.stringify(cache), { mode: 0o600 });
  fs.renameSync(`${EMB_FILE}.tmp`, EMB_FILE);
  console.log(`Saved embeddings cache to ${EMB_FILE}`);
}

// 2. 正负样本实测校准（覆盖语义改写/谐音/长句提问 vs 无关新梗/日常寒暄）
const POSITIVES = [
  { q: '帮我看看战舰世界的胜率和场均数据表', expect: ['水表', '场均', '胜率', '窝窝屎'] },
  { q: '今天刷鸣潮的怪物掉落装备词条全歪了', expect: ['声骸', '无音区', '残像', '鸣潮'] },
  { q: '这版本抽卡歪了，下个限定池子能吃必出规则吗', expect: ['保底', '卡池'] },
  { q: '星穹铁道那个回合制肉鸽闯关模式太费时间了', expect: ['模拟宇宙', '崩铁'] },
  { q: '库洛新出的那个火系主C热熔音感仪妹子强不强', expect: ['爱弥斯', '安可', '热熔', '库洛游戏'] },
  { q: '幻塔工作室做的都市超自然开车开放世界什么时候公测', expect: ['异环', 'Hotta Studio', '都市开放世界', '怪谈'] },
  { q: '战舰世界里开雷击小船占点丢鱼雷好难玩', expect: ['驱逐舰', '窝窝屎'] },
  { q: '提前流出来的下版本角色数值爆料靠谱吗', expect: ['内鬼', '前瞻'] },
  { q: '崩铁那个超击破火系机甲少女怎么配队', expect: ['流萤', '崩铁'] },
  { q: '我的波片溢出了一天没清副本', expect: ['结晶波片', '体力'] },
  { q: '猫咪配音蜂蜜谐音那个可爱小猫视频', expect: ['哈基米'] },
  { q: '军团7v7排位赛今晚打不打', expect: ['cw', '工会', 'rank'] },
  { q: '崩铁刷光锥和遗器主词条太坐牢了', expect: ['光锥', '遗器', '崩铁'] },
  { q: '满链需要抽几个重复角色啊', expect: ['共鸣链'] },
  { q: '鸣潮深渊逐层挑战这期满星好难', expect: ['深塔', '鸣潮'] },
];

const NEGATIVES = [
  { q: '中午吃啥好，点个黄焖鸡还是麦当劳' },
  { q: '今天外面下大雨忘带伞了真倒霉' },
  { q: '哈哈哈笑死我了，草' },
  { q: '早安各位，今天又要早起上班好困' },
  { q: '刚才听说有个叫“萨卡班甲鱼2026重制版”的新梗是啥' },
  { q: '苹果新款 MacBook Pro M6 发布会定档了吗' },
  { q: '我路由器断网了重启半天还是红灯' },
  { q: '这杯冰美式苦得像中药一样' },
  { q: '周末准备去杭州西湖逛逛，有什么吃的推荐' },
  { q: '快递卡在转运中心三天不动了烦死' },
  { q: '刚才刷到一个“奶龙大战赛博格”的抽象视频' },
  { q: '明天降温记得多穿点衣服别感冒' },
  { q: '显卡风扇嗡嗡响是不是该清灰了' },
  { q: '这个番茄炒蛋放糖还是放盐' },
  { q: '晚上十一点睡不着刷手机刷到两点' },
];

const allQ = [...POSITIVES.map((x) => x.q), ...NEGATIVES.map((x) => x.q)];
const qVecs = await embedTextsDashScope(allQ, { model: 'text-embedding-v4', dimensions: 512 });

function bestDualMatch(qVec) {
  let best = { term: '', score: 0, termScore: 0, defScore: 0 };
  for (const e of entries) {
    const emb = cache.byId[e.id];
    if (!emb) continue;
    const ts = denseCosine(qVec, emb.termVec);
    const ds = denseCosine(qVec, emb.defVec);
    const s = Math.max(ts, ds);
    if (s > best.score) best = { term: e.term, score: s, termScore: ts, defScore: ds };
  }
  return best;
}

const posResults = POSITIVES.map((p, i) => {
  const m = bestDualMatch(qVecs[i]);
  const hitExpected = p.expect.includes(m.term);
  return { q: p.q, topTerm: m.term, hitExpected, score: Number(m.score.toFixed(4)) };
});
const negResults = NEGATIVES.map((n, i) => {
  const m = bestDualMatch(qVecs[POSITIVES.length + i]);
  return { q: n.q, topTerm: m.term, score: Number(m.score.toFixed(4)) };
});

const posScores = posResults.map((r) => r.score).sort((a, b) => a - b);
const negScores = negResults.map((r) => r.score).sort((a, b) => a - b);

let bestTh = 0.55;
let bestF1 = -1;
const grid = [];
for (let th = 0.35; th <= 0.75; th = Math.round((th + 0.02) * 100) / 100) {
  const tp = posResults.filter((r) => r.score >= th && r.hitExpected).length;
  const fp = negResults.filter((r) => r.score >= th).length;
  const fn = posResults.length - tp;
  const prec = tp + fp ? tp / (tp + fp) : 1;
  const rec = tp / posResults.length;
  const f1 = prec + rec ? (2 * prec * rec) / (prec + rec) : 0;
  grid.push({ th, tp, fp, prec: Number(prec.toFixed(3)), rec: Number(rec.toFixed(3)), f1: Number(f1.toFixed(3)) });
  if (f1 > bestF1 || (f1 === bestF1 && fp === 0)) {
    bestF1 = f1;
    bestTh = th;
  }
}

const report = {
  model: 'text-embedding-v4',
  dimensions: 512,
  kbEntries: entries.length,
  positiveSummary: { min: posScores[0], p25: posScores[Math.floor(posScores.length * 0.25)], median: posScores[Math.floor(posScores.length * 0.5)], max: posScores.at(-1), top1Accuracy: posResults.filter((r) => r.hitExpected).length / posResults.length },
  negativeSummary: { min: negScores[0], median: negScores[Math.floor(negScores.length * 0.5)], p90: negScores[Math.floor(negScores.length * 0.9)], max: negScores.at(-1) },
  recommendedThreshold: bestTh,
  bestF1: Number(bestF1.toFixed(4)),
  grid,
  posResults,
  negResults,
};

const reportPath = path.join(BRIDGE_ROOT, 'state/rag-calibration-report.json');
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify({
  positiveSummary: report.positiveSummary,
  negativeSummary: report.negativeSummary,
  recommendedThreshold: report.recommendedThreshold,
  bestF1: report.bestF1,
  grid: report.grid.filter((g) => g.th >= 0.45 && g.th <= 0.67),
}, null, 2));
