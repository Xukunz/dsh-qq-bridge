// 动态风格 Few-shot 检索库（纯 In-Context Learning，零微调）+ 待审池防自污染自沉淀。
//
// 职责：
//   1. 从 state/style-fewshot.json + 二进制 L2 归一化 Float32Array 索引（state/style-fewshot-embeddings.bin + .meta.json，
//      向下兼容旧 style-fewshot-embeddings.json）加载经清洗打标的高信噪比短评
//      （分类：反串 / 锐评 / 涩图点评 / 熟人互损），按“适用语境”动态召回 2~3 条注入 Prompt（3,500 条检索 < 5ms）；
//   2. 当群友对机器人自然回复产生连续起哄反应（草/乐/典/6/蚌埠住了）时，仅将脱敏候选写入
//      待审池 state/style-fewshot-pending.json，严禁直接写入正式库，彻底防自强化污染。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { detectPrudishModeration } from '../pipeline/structured-reply.js';

export const STYLE_CATEGORIES = Object.freeze(['反串', '锐评', '涩图点评', '熟人互损']);
const PRIVACY_RE = /https?:\/\/|\[CQ:|@\d{5,}|\b\d{7,}\b|密码|手机号|身份证|住址|token|cookie/i;
const POSITIVE_REACT_RE = /^(?:草+|哈哈+|乐|典|绷|蚌埠住了|6+|笑死|神评|好活|绝了|太串了|串麻了|好图|确实)[！!。.\s]*$/u;

function tokenizeBigrams(text) {
  const s = String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  const set = new Set();
  for (const w of s.match(/[a-z0-9]{2,}/g) ?? []) set.add(w);
  const cjk = s.replace(/[^\u3400-\u9fff]/g, ' ');
  for (const seg of cjk.split(/\s+/)) {
    if (seg.length === 1) set.add(seg);
    for (let i = 0; i + 1 < seg.length; i += 1) set.add(seg.slice(i, i + 2));
  }
  return set;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter / (a.size + b.size - inter);
}

function normalizeQueryVec(vec) {
  if (!vec || typeof vec.length !== 'number' || vec.length === 0) return null;
  const out = new Float32Array(vec.length);
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = Number(vec[i]) || 0;
    out[i] = v;
    normSq += v * v;
  }
  if (normSq <= 0) return null;
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < out.length; i += 1) out[i] *= inv;
  return out;
}

/**
 * @param {{file:string, embFile?:string, binFile?:string, metaFile?:string, pendingFile?:string, fsImpl?:object, log?:object}} opts
 */
export function createStyleFewshot({
  file,
  embFile = null,
  binFile = null,
  metaFile = null,
  pendingFile = null,
  fsImpl = fs,
  log = null,
} = {}) {
  const resolvedEmb = embFile || (file ? file.replace(/\.json$/i, '-embeddings.json') : null);
  const resolvedBin = binFile || (file ? file.replace(/\.json$/i, '-embeddings.bin') : null);
  const resolvedMeta = metaFile || (file ? file.replace(/\.json$/i, '-embeddings.meta.json') : null);
  const resolvedPending = pendingFile || (file ? file.replace(/\.json$/i, '-pending.json') : null);

  let cache = null; // { mtimeMs, embSig, items, matrix: Float32Array|null, dim: number, rowByIndex: Int32Array|null, embCount: number }

  function statMtime(p) {
    if (!p) return 0;
    try { return fsImpl.statSync(p).mtimeMs || 0; } catch { return 0; }
  }

  function loadVectors(items) {
    // 优先读取二进制 L2 归一化 Float32Array 索引（.bin + .meta.json）
    const binMtime = statMtime(resolvedBin);
    const metaMtime = statMtime(resolvedMeta);
    if (binMtime > 0 && metaMtime > 0) {
      try {
        const meta = JSON.parse(fsImpl.readFileSync(resolvedMeta, 'utf8'));
        const dim = Number(meta?.dimensions ?? 512);
        const ids = Array.isArray(meta?.ids) ? meta.ids : [];
        const rawBuf = fsImpl.readFileSync(resolvedBin);
        if (dim > 0 && ids.length > 0 && rawBuf.byteLength >= ids.length * dim * 4) {
          // 对齐拷贝成独立 Float32Array（防止 Node Buffer pool byteOffset 不对齐）
          const aligned = new Uint8Array(ids.length * dim * 4);
          aligned.set(rawBuf.subarray(0, aligned.byteLength));
          const matrix = new Float32Array(aligned.buffer);
          const idToRow = new Map();
          for (let i = 0; i < ids.length; i += 1) idToRow.set(ids[i], i);
          const rowByIndex = new Int32Array(items.length);
          let matched = 0;
          for (let i = 0; i < items.length; i += 1) {
            const r = idToRow.get(items[i].id);
            if (r !== undefined) { rowByIndex[i] = r; matched += 1; }
            else rowByIndex[i] = -1;
          }
          return { matrix, dim, rowByIndex, embCount: matched, format: 'bin' };
        }
      } catch { /* fall through to legacy JSON */ }
    }

    // 向下兼容旧版 JSON 向量缓存，启动时一次性转为紧凑 L2 归一化 Float32Array
    const embMtime = statMtime(resolvedEmb);
    if (embMtime > 0) {
      try {
        const ep = JSON.parse(fsImpl.readFileSync(resolvedEmb, 'utf8'));
        const byId = ep?.byId && typeof ep.byId === 'object' ? ep.byId : null;
        if (byId) {
          let dim = Number(ep?.dimensions ?? 0);
          const rows = [];
          const rowByIndex = new Int32Array(items.length).fill(-1);
          for (let i = 0; i < items.length; i += 1) {
            const v = byId[items[i].id]?.vec;
            if (!Array.isArray(v) || v.length === 0) continue;
            if (!dim) dim = v.length;
            if (v.length !== dim) continue;
            rowByIndex[i] = rows.length;
            rows.push(v);
          }
          if (dim > 0 && rows.length > 0) {
            const matrix = new Float32Array(rows.length * dim);
            for (let r = 0; r < rows.length; r += 1) {
              const v = rows[r];
              let normSq = 0;
              for (let d = 0; d < dim; d += 1) normSq += v[d] * v[d];
              const inv = normSq > 0 ? 1 / Math.sqrt(normSq) : 0;
              const base = r * dim;
              for (let d = 0; d < dim; d += 1) matrix[base + d] = v[d] * inv;
            }
            return { matrix, dim, rowByIndex, embCount: rows.length, format: 'json' };
          }
        }
      } catch { /* ignore */ }
    }
    return { matrix: null, dim: 0, rowByIndex: null, embCount: 0, format: 'none' };
  }

  function load() {
    if (!file) return { items: [], matrix: null, dim: 0, rowByIndex: null, embCount: 0, format: 'none' };
    const mtimeMs = statMtime(file);
    if (mtimeMs <= 0) return { items: [], matrix: null, dim: 0, rowByIndex: null, embCount: 0, format: 'none' };
    const embSig = `${statMtime(resolvedBin)}:${statMtime(resolvedMeta)}:${statMtime(resolvedEmb)}`;
    if (cache && cache.mtimeMs === mtimeMs && cache.embSig === embSig) return cache;

    let items = [];
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      items = (Array.isArray(parsed?.items) ? parsed.items : [])
        .filter((it) => it && typeof it.sharp_reply === 'string' && it.sharp_reply.trim())
        .map((it) => ({
          id: String(it.id ?? ''),
          category: STYLE_CATEGORIES.includes(it.category) ? it.category : '锐评',
          trigger_context: String(it.trigger_context ?? '').slice(0, 120),
          user_msg: String(it.user_msg ?? '').slice(0, 120),
          sharp_reply: String(it.sharp_reply ?? '').slice(0, 100),
          source: String(it.source ?? 'curated'),
          _tokens: tokenizeBigrams(`${it.category} ${it.trigger_context} ${it.user_msg}`),
        }));
    } catch { items = []; }

    const vecState = loadVectors(items);
    cache = { mtimeMs, embSig, items, ...vecState };
    return cache;
  }

  /** 判断某条群消息是不是对上一句的起哄/好评反应。 */
  function isPositiveReaction(text) {
    return POSITIVE_REACT_RE.test(String(text ?? '').trim());
  }

  /**
   * 检索 2~3 条与当前氛围最契合的风格参考短评（3,500 条预归一化 Float32Array 点积 < 2ms）。
   */
  function selectExamples(queryText, { queryVec = null, limit = 3, hasImage = false, allowTroll = true, minScore = 0.36 } = {}) {
    const state = load();
    const { items, matrix, dim, rowByIndex } = state;
    if (items.length === 0) return [];

    const qNorm = (matrix && dim > 0 && queryVec && queryVec.length === dim) ? normalizeQueryVec(queryVec) : null;
    const qTokens = qNorm ? null : tokenizeBigrams(`${hasImage ? '图片 涩图 美图 立绘 皮肤 泳装 鉴赏 锐评 ' : ''}${String(queryText ?? '')}`);
    const floor = qNorm ? minScore : 0.08;

    // 仅维护 Top-(limit * 4) 候选取样，避免对 3,500 条全量排序
    const topK = Math.max(limit * 4, 12);
    const best = []; // sorted descending by score

    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (!allowTroll && it.category === '反串') continue;

      let score = 0;
      if (qNorm) {
        const row = rowByIndex[i];
        if (row < 0) continue;
        const base = row * dim;
        let dot = 0;
        for (let d = 0; d < dim; d += 1) dot += qNorm[d] * matrix[base + d];
        score = dot + (hasImage && it.category === '涩图点评' ? 0.14 : 0);
      } else {
        score = jaccard(qTokens, it._tokens) + (hasImage && it.category === '涩图点评' ? 0.25 : 0);
      }
      if (score < floor) continue;

      if (best.length < topK || score > best[best.length - 1].score) {
        let pos = best.length;
        while (pos > 0 && best[pos - 1].score < score) pos -= 1;
        best.splice(pos, 0, { it, score });
        if (best.length > topK) best.pop();
      }
    }

    const picked = [];
    const seenReply = new Set();
    for (const { it, score } of best) {
      if (seenReply.has(it.sharp_reply)) continue;
      seenReply.add(it.sharp_reply);
      picked.push({
        id: it.id,
        category: it.category,
        trigger_context: it.trigger_context,
        user_msg: it.user_msg,
        sharp_reply: it.sharp_reply,
        score: Number(score.toFixed(4)),
      });
      if (picked.length >= limit) break;
    }
    return picked;
  }

  /** 格式化为可直接拼入 Prompt 的极简风格参考段。 */
  function formatPromptBlock(examples) {
    if (!Array.isArray(examples) || examples.length === 0) return '';
    const rows = examples.map((e) => ({
      风格: e.category,
      语境: e.trigger_context,
      示例问: e.user_msg,
      示例答: e.sharp_reply,
    }));
    return [
      '【动态风格参考（仅借鉴松弛语感、锐评节奏与反讽结构，严禁照抄原句或套用不相关梗）】',
      JSON.stringify(rows),
    ].join('\n');
  }

  /**
   * 群聊高互动自然回复自沉淀 → 仅写入待审池 state/style-fewshot-pending.json，绝不直写正式库！
   */
  function proposeToPending({ key, userMsg, botReply, reactionText = '', category = '锐评' } = {}) {
    if (!resolvedPending) return { queued: false, reason: 'no-pending-path' };
    const u = String(userMsg ?? '').replace(/\s+/g, ' ').trim();
    const r = String(botReply ?? '').replace(/\s+/g, ' ').trim();
    if (!u || !r || r.length < 2 || r.length > 60 || u.length > 120) return { queued: false, reason: 'length' };
    if (PRIVACY_RE.test(u) || PRIVACY_RE.test(r)) return { queued: false, reason: 'privacy' };
    if (detectPrudishModeration(r, u).hit) return { queued: false, reason: 'prudish-blocked' };

    let store = { version: 1, pending: [] };
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(resolvedPending, 'utf8'));
      if (Array.isArray(parsed?.pending)) store = parsed;
    } catch { /* fresh */ }

    const sig = createHash('sha256').update(`${u}||${r}`).digest('hex').slice(0, 12);
    if (store.pending.some((p) => p.id === `pend-${sig}`)) return { queued: false, reason: 'duplicate' };

    store.pending.push({
      id: `pend-${sig}`,
      category: STYLE_CATEGORIES.includes(category) ? category : '锐评',
      trigger_context: `群聊高互动沉淀（群友反应：${String(reactionText).slice(0, 12)}）`,
      user_msg: u,
      sharp_reply: r,
      source: 'group-pending',
      createdAt: new Date().toISOString(),
    });
    if (store.pending.length > 200) store.pending = store.pending.slice(-200);
    try {
      fsImpl.mkdirSync(path.dirname(resolvedPending), { recursive: true, mode: 0o700 });
      const tmp = `${resolvedPending}.tmp`;
      fsImpl.writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
      fsImpl.renameSync(tmp, resolvedPending);
      log?.audit?.('style-fewshot.pending-added', { key, id: `pend-${sig}` });
      return { queued: true, id: `pend-${sig}` };
    } catch (err) {
      log?.warn?.('style-fewshot.pending-write-failed', { error: String(err?.message ?? err) });
      return { queued: false, reason: 'io-error' };
    }
  }

  return {
    selectExamples,
    formatPromptBlock,
    proposeToPending,
    isPositiveReaction,
    stats: () => {
      const { items, embCount, format } = load();
      let pendingCount = 0;
      try {
        pendingCount = (JSON.parse(fsImpl.readFileSync(resolvedPending, 'utf8'))?.pending ?? []).length;
      } catch { /* 0 */ }
      return {
        count: items.length,
        embedded: embCount,
        embeddingFormat: format,
        pending: pendingCount,
        byCategory: items.reduce((acc, it) => { acc[it.category] = (acc[it.category] ?? 0) + 1; return acc; }, {}),
      };
    },
  };
}
