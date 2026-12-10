// 业务知识库（RAG）：群里的游戏术语/黑话/业务词，以及模型上网查回来自动补充的词条。
//
// 设计：
//   · 零依赖轻量向量：字符 n-gram（中文 bigram）+ 英文词袋 + TF-IDF 余弦（与表情库同思路）；
//   · 条目 {term, aliases, definition, tags, category, source:{type,url?,conversation?}, ...}；
//   · 去重：按 term/aliases 归一化合并（同义词只更新内容，不重复堆条目）；
//   · 持久化 state/knowledge.json（0600，原子写），有界 maxEntries，超出丢最久未更新的；
//   · 提供 search(query) 给每轮 prompt 注入 + 控制台/模型工具使用。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {BridgeError} from '../errors.js';
import {assertLocalTarget,commitLocalFile} from '../pipeline/local-commit.js';
import { denseCosine } from '../llm/deepseek-fast.js';

const MAX_TERM = 80;
const MAX_DEFINITION = 2000;
const MAX_ALIASES = 8;
const MAX_TAGS = 8;
const MAX_VIBE = 40;
const MAX_EXAMPLES = 3;
const MAX_EXAMPLE_LEN = 120;
/** 阿里云百炼 text-embedding-v4 (512d) 双路余弦实测校准阈值（正样本中位 0.6793 / 负样本最大 0.5353 → 0.56 零误召回）。 */
export const DEFAULT_DENSE_THRESHOLD = 0.56;
const RRF_K = 60;

function normalizeText(s) {
  return String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function tokenize(text) {
  const s = normalizeText(text);
  const counts = new Map();
  const bump = (t) => counts.set(t, (counts.get(t) ?? 0) + 1);
  for (const word of s.match(/[a-z0-9_]{2,}/g) ?? []) bump(`w:${word}`);
  const cjk = s.replace(/[^\u3400-\u9fff]/g, ' ');
  for (const seg of cjk.split(/\s+/)) {
    if (!seg) continue;
    if (seg.length === 1) bump(`c:${seg}`);
    for (let i = 0; i + 1 < seg.length; i += 1) bump(`c:${seg.slice(i, i + 2)}`);
  }
  return counts;
}

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const v of a.values()) na += v * v;
  for (const [k, v] of b) {
    nb += v * v;
    const av = a.get(k);
    if (av) dot += av * v;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

function cleanList(value, max) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((v) => String(v).trim()).filter(Boolean))].slice(0, max);
}

export function normalizeKnowledgeInput({term,definition,aliases=[],tags=[],category=''}={}){
 const cleanTerm=String(term??'').trim().slice(0,MAX_TERM),cleanDef=String(definition??'').trim().slice(0,MAX_DEFINITION);
 if(!cleanTerm||!cleanDef)throw Object.assign(new Error('term和definition不能为空'),{code:'KNOWLEDGE_INVALID'});
 return {term:cleanTerm,definition:cleanDef,aliases:cleanList(aliases,MAX_ALIASES),tags:cleanList(tags,MAX_TAGS),category:String(category??'').slice(0,40)};
}

// ---- TASK22 culture: scope / provenance / status (backward-compatible) -------
// 群内词义、通用词义、成员昵称各自成条；同词可在不同 scope 共存（不互相覆盖）。
// 范围读取按“交集/精确匹配”语义：只放行 global（通用）或与宿主 scope 精确匹配的条目，
// 绝不跨群/私聊泄漏。**严格校验**：
//   · 老条目缺省 scope（absent）= 背景兼容的 global；这是有意的公开语义；
//   · 一旦显式给了 scope 就必须完全合法，否则**拒绝/隔离/fail-closed**，绝不退化成 global（公开）；
//   · 标识符必须非空、有界、精确（拒绝超长，不截断），拒绝数组/原型污染。
const SCOPE_TYPES = new Set(['global', 'group', 'private']);
const SCOPE_ID_MAX = 64;
const SENSE_MAX = 40;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// 真正的 plain object：仅 Object.prototype 或 null 原型；自定义原型/继承字段一律拒绝。
function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
/** 严格解析 scope：返回 {ok:true, scope} 或 {ok:false, reason}。
 *  仅 scope===undefined（真正缺省）才是 legacy global；显式 null/非法一律拒绝，绝不退化成 global。 */
export function parseScope(scope, { allowAbsent = true } = {}) {
  if (scope === undefined) {
    return allowAbsent ? { ok: true, scope: { type: 'global', id: '' }, legacy: true } : { ok: false, reason: 'absent' };
  }
  if (scope === null) return { ok: false, reason: 'null-scope' };   // 显式 null = 现存非法，不是缺省
  if (!isPlainObject(scope)) return { ok: false, reason: 'not-plain-object' };
  for (const k of Object.keys(scope)) if (DANGEROUS_KEYS.has(k)) return { ok: false, reason: 'prototype-key' };
  if (!Object.hasOwn(scope, 'type')) return { ok: false, reason: 'inherited-or-missing-type' };
  const type = scope.type;
  const id = scope.id;
  if (!SCOPE_TYPES.has(type)) return { ok: false, reason: 'bad-type' };
  if (type === 'global') {
    if (!(id === undefined || id === null || id === '')) return { ok: false, reason: 'global-id-must-be-empty' };
    return { ok: true, scope: { type: 'global', id: '' } };
  }
  if (typeof id !== 'string' || id.length === 0) return { ok: false, reason: 'missing-id' };
  if (id.length > SCOPE_ID_MAX) return { ok: false, reason: 'id-too-long' };
  if (/[\u0000-\u001f\u007f]/.test(id)) return { ok: false, reason: 'id-control-chars' };
  return { ok: true, scope: { type, id } };
}
/** 归一化：absent(undefined)→global(legacy)，合法→{type,id}，显式非法(含 null)→null（绝不退化成 global）。 */
export function normalizeScope(scope) {
  const p = parseScope(scope, { allowAbsent: true });
  return p.ok ? p.scope : null;
}
function scopeKeyOf(scope) { const s = normalizeScope(scope); return s ? `${s.type}:${s.id}` : 'invalid'; }
/** 昵称 sense 用成员身份；普通 sense 用显式 sense 标签。精确、不截断（超长在 add 校验时拒绝）。 */
function senseKeyOf({ senseType, sense, member } = {}) {
  if (senseType === 'nickname') return `nick:${member?.id ?? ''}`;
  return `sense:${sense ?? ''}`;
}
const CERTAINTY = new Set(['unverified', 'verified', 'disputed']);
const STATUS = new Set(['active', 'invalidated', 'conflicting']);
function validCertainty(c) { return typeof c === 'string' && CERTAINTY.has(c); }
function validStatus(s) { return typeof s === 'string' && STATUS.has(s); }
const UNTRUSTED_ORIGIN = new Set(['model', 'web', 'unknown']);
function isUntrustedOrigin(type) { return UNTRUSTED_ORIGIN.has(String(type ?? 'unknown')); }
function validConfirm(confirm) {
  return !!confirm && typeof confirm === 'object' && ['user', 'admin', 'verified'].includes(confirm.by) && !!confirm.at;
}
const HISTORY_MAX = 10;

/** 条目 scope 对宿主 scope 是否可见：global 恒可见；非法 host/entry scope 一律 fail-closed。 */
export function isScopeVisible(entryScope, hostScope) {
  const h = parseScope(hostScope, { allowAbsent: false });
  if (!h.ok) return false;                 // invalid/absent host -> fail closed
  const e = parseScope(entryScope, { allowAbsent: true });
  if (!e.ok) return false;                 // malformed entry scope -> NOT public (fail closed)
  if (e.scope.type === 'global') return true;
  return e.scope.type === h.scope.type && e.scope.id === h.scope.id;
}
function normalizeEntry(e) {
  const p = parseScope(e.scope, { allowAbsent: true });
  return {
    ...e,
    scope: p.ok ? p.scope : { type: 'invalid', id: '' },
    scopeInvalid: !p.ok,
    certainty: validCertainty(e.certainty) ? e.certainty : 'unverified',
    status: validStatus(e.status) ? e.status : 'active',
    senseType: e.senseType === 'nickname' ? 'nickname' : 'term',
    senseKey: typeof e.senseKey === 'string' ? e.senseKey : senseKeyOf(e),
    origin: e.origin && typeof e.origin === 'object' ? e.origin : { type: String(e.source?.type ?? 'unknown'), at: e.createdAt ?? '' },
    sourceHistory: Array.isArray(e.sourceHistory) ? e.sourceHistory.slice(-HISTORY_MAX) : [],
  };
}

/**
 * @param {{file:string, maxEntries?:number, log?:object, fsImpl?:object, now?:Function, uuid?:Function}} opts
 */
export function createKnowledgeStore(opts) {
  const {
    file, maxEntries = 3000, log, fsImpl = fs, now = () => Date.now(), uuid = randomUUID,
  } = opts;
  /** @type {Array<object>} */
  let entries = [];
  let vectors = null; // {idf, cache}
  let writable = true, loaded = true;

  try {
    const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed?.entries)) entries = parsed.entries.slice(-maxEntries).map(normalizeEntry);else loaded=false;
  } catch (error) {
    if(error.code!=='ENOENT')loaded=false;
    /* 首次启动 */
  }

  function persist({required=false}={}) {
    if(!writable){if(required)throw new BridgeError('CONFIG_INVALID','知识库不能持久提交');return;}
    try {
      if(required){commitLocalFile(file,JSON.stringify({version:1,savedAt:new Date(now()).toISOString(),entries}),{fsImpl});return;}
      fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      fsImpl.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: new Date(now()).toISOString(), entries }), { mode: 0o600 });
      fsImpl.renameSync(tmp, file);
      try {
        fsImpl.chmodSync(file, 0o600);
      } catch {
        /* ignore */
      }
    } catch (err) {
      writable = false;
      log?.warn?.('knowledge.persist-failed', { file, error: String(err?.message ?? err) });
      if(required)throw new BridgeError('CONFIG_INVALID','知识库持久提交失败，结果未确认');
    }
  }

  function indexText(entry) {
    return normalizeText([entry.term, ...(entry.aliases ?? []), entry.definition ?? '', ...(entry.tags ?? []), entry.category ?? ''].join(' '));
  }

  function ensureVectors() {
    if (vectors) return vectors;
    const df = new Map();
    const docs = entries.map((entry) => {
      const counts = tokenize(indexText(entry));
      for (const key of counts.keys()) df.set(key, (df.get(key) ?? 0) + 1);
      return counts;
    });
    const N = Math.max(entries.length, 1);
    const idf = new Map();
    for (const [key, n] of df) idf.set(key, Math.log((N + 1) / (n + 0.5)) + 1);
    const cache = new Map();
    entries.forEach((entry, idx) => {
      const vec = new Map();
      for (const [key, count] of docs[idx]) vec.set(key, (1 + Math.log(count)) * (idf.get(key) ?? 0));
      cache.set(entry.id, vec);
    });
    vectors = { idf, cache };
    return vectors;
  }

  // 同一 scope + 同一 sense 身份内按 term/aliases 合并；不同 scope/sense 的同词各自成条（多义共存）。
  // 失效条目不参与合并（add 不隐式复活失效内容）；隔离条目不参与。
  function findExisting(term, aliases, scopeKey, senseKey) {
    const names = new Set([normalizeText(term), ...aliases.map(normalizeText)]);
    return entries.find((entry) => {
      if (entry.status === 'invalidated' || entry.scopeInvalid) return false;
      if (scopeKeyOf(entry.scope) !== scopeKey) return false;
      if ((entry.senseKey ?? 'sense:') !== senseKey) return false;
      const own = new Set([normalizeText(entry.term), ...(entry.aliases ?? []).map(normalizeText)]);
      for (const n of names) if (own.has(n)) return true;
      return false;
    }) ?? null;
  }

  /** 模型可见条目：排除隔离(非法 scope)与失效内容；审计用 get()/includeInvalidated 仍可读 tombstone。 */
  function modelRows(includeInvalidated = false) {
    return entries.filter((e) => !e.scopeInvalid && (includeInvalidated || e.status !== 'invalidated'));
  }
  function pushHistory(entry, action, source, extra = {}) {
    entry.sourceHistory = Array.isArray(entry.sourceHistory) ? entry.sourceHistory : [];
    entry.sourceHistory.push({ action, type: String(source?.type ?? entry.source?.type ?? 'unknown'), at: new Date(now()).toISOString(), ...extra });
    entry.sourceHistory = entry.sourceHistory.slice(-HISTORY_MAX);
  }
  /** 变更提交：durable 走 commitLocalFile + 回滚；非 durable 失败也如实回滚并抛错，绝不破坏性覆盖。 */
  function commitMutation(apply, { durable = false } = {}) {
    if (!loaded) throw new BridgeError('CONFIG_INVALID', '知识库既有状态不可信，拒绝变更');
    if (durable) {
      if (!writable) throw new BridgeError('CONFIG_INVALID', '知识库不能持久提交');
      assertLocalTarget(file, { fsImpl });
    }
    const previous = structuredClone(entries);
    try {
      apply();
      persist({ required: durable });
    } catch (error) {
      entries = previous; vectors = null;
      throw error;
    }
    if (!durable && !writable) { entries = previous; vectors = null; throw new BridgeError('CONFIG_INVALID', '知识库持久提交失败，结果未确认'); }
  }

  function exactBoundaryMatch(queryNorm, nameRaw) {
    const n = normalizeText(nameRaw);
    if (!n) return false;
    if (queryNorm === n) return true;
    if (n.length < 2) return false;
    if (/^[a-z0-9_]+$/.test(n)) {
      const escaped = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(^|[^a-z0-9_])${escaped}($|[^a-z0-9_])`, 'i').test(queryNorm);
    }
    return queryNorm.includes(n);
  }

  function cleanExamples(value) {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.map((v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_EXAMPLE_LEN)).filter(Boolean))].slice(0, MAX_EXAMPLES);
  }

  const embFile = file ? path.join(path.dirname(file), 'knowledge-embeddings.json') : null;
  let denseCache = null;
  function loadDenseCache() {
    if (!embFile) return null;
    try {
      const stat = fsImpl.statSync(embFile);
      if (denseCache && denseCache.mtimeMs === stat.mtimeMs) return denseCache.byId;
      const parsed = JSON.parse(fsImpl.readFileSync(embFile, 'utf8'));
      if (parsed?.byId && typeof parsed.byId === 'object') {
        denseCache = { mtimeMs: stat.mtimeMs, byId: parsed.byId };
        return denseCache.byId;
      }
    } catch { /* 无向量文件时优雅降级 */ }
    return null;
  }

  function scoreBm25(queryNorm, pool) {
    const { idf } = ensureVectors();
    const qTokens = [...tokenize(queryNorm).keys()];
    if (qTokens.length === 0 || pool.length === 0) return new Map();
    const docCounts = pool.map((e) => tokenize(indexText(e)));
    const avgLen = Math.max(1, docCounts.reduce((s, c) => s + [...c.values()].reduce((a, b) => a + b, 0), 0) / pool.length);
    const k1 = 1.2, b = 0.75;
    const scores = new Map();
    pool.forEach((entry, idx) => {
      const counts = docCounts[idx];
      const dl = [...counts.values()].reduce((a, b) => a + b, 0);
      let s = 0;
      for (const tok of qTokens) {
        const tf = counts.get(tok) ?? 0;
        if (!tf) continue;
        const w = idf.get(tok) ?? 1;
        s += w * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / avgLen))));
      }
      if (s > 0) scores.set(entry.id, s);
    });
    return scores;
  }

  return {
    enabled: true,
    size: () => entries.length,
    stats: () => ({
      count: entries.length,
      categories: [...new Set(entries.map((e) => e.category).filter(Boolean))],
      sources: entries.reduce((acc, e) => { const k = e.source?.type ?? 'unknown'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
      writable,
    }),
    list({ limit = 100, category = null, query = '', scope, includeInvalidated = false } = {}) {
      let rows = modelRows(includeInvalidated);
      if (scope !== undefined) rows = rows.filter((e) => isScopeVisible(e.scope, scope));
      if (category) rows = rows.filter((e) => e.category === category);
      const q = normalizeText(query);
      if (q) rows = rows.filter((e) => normalizeText([e.term, ...(e.aliases ?? []), e.definition, ...(e.tags ?? [])].join(' ')).includes(q));
      return rows.slice(-Math.max(1, limit)).reverse();
    },
    get: (id) => entries.find((e) => e.id === id) ?? null,
    /** 轻量向量检索（词边界精确别名加权；杜绝短词子串误伤）。scope 传入时只返回对该 scope 可见的条目。模型读取排除失效内容。 */
    search(query, { limit = 5, scope, includeInvalidated = false } = {}) {
      const q = normalizeText(query);
      const { idf, cache } = ensureVectors();
      if (!q || entries.length === 0) return [];
      let pool = modelRows(includeInvalidated);
      if (scope !== undefined) pool = pool.filter((e) => isScopeVisible(e.scope, scope));
      if (pool.length === 0) return [];
      const qvec = new Map();
      for (const [key, count] of tokenize(q)) {
        qvec.set(key, (1 + Math.log(count)) * (idf.get(key) ?? Math.log((entries.length + 1) / 0.5) + 1));
      }
      const scored = pool.map((entry) => {
        let score = cosine(qvec, cache.get(entry.id));
        let exactHit = false;
        for (const name of [entry.term, ...(entry.aliases ?? [])]) {
          if (exactBoundaryMatch(q, name)) {
            exactHit = true;
            score += 0.45;
            break;
          }
        }
        return { ...entry, score: Number(score.toFixed(4)), exactHit };
      }).filter((e) => e.score > 0);
      scored.sort((a, b) => b.score - a.score);
      return scored.slice(0, Math.max(1, limit));
    },
    /**
     * 两段式混合检索（Stage 1 独立绝对相关度门槛 → Stage 2 RRF 融合排序）：
     * - Stage 1 放行条件（满足任一即可）：
     *   ① 长度>=2 精确别名词边界命中；
     *   ② 百炼 text-embedding-v4 双路余弦 max(cos_term, cos_def) >= denseThreshold（实测校准 0.56）；
     *   ③ 若无 Embedding 缓存，回落 TF-IDF 余弦 >= 0.28。
     * - 未过线直接返回 { hits: [], ragMiss: true }，绝不塞低相关词条。
     * - Stage 2 仅对过线候选做 BM25 + Dense RRF(k=60) 融合排序。
     */
    searchTwoStage(query, { queryVec = null, limit = 3, scope, denseThreshold = DEFAULT_DENSE_THRESHOLD, includeInvalidated = false } = {}) {
      const q = normalizeText(query);
      if (!q || entries.length === 0) return { hits: [], ragMiss: true, exactHits: 0, denseHits: 0 };
      let pool = modelRows(includeInvalidated);
      if (scope !== undefined) pool = pool.filter((e) => isScopeVisible(e.scope, scope));
      if (pool.length === 0) return { hits: [], ragMiss: true, exactHits: 0, denseHits: 0 };

      const byIdEmb = Array.isArray(queryVec) && queryVec.length > 0 ? loadDenseCache() : null;
      const { idf, cache } = ensureVectors();
      const qvec = new Map();
      for (const [key, count] of tokenize(q)) {
        qvec.set(key, (1 + Math.log(count)) * (idf.get(key) ?? Math.log((entries.length + 1) / 0.5) + 1));
      }

      const gated = [];
      let exactHits = 0;
      let denseHits = 0;
      for (const entry of pool) {
        const exact = [entry.term, ...(entry.aliases ?? [])].some((n) => exactBoundaryMatch(q, n));
        let denseScore = 0;
        if (byIdEmb && byIdEmb[entry.id]) {
          const eEmb = byIdEmb[entry.id];
          denseScore = Math.max(denseCosine(queryVec, eEmb.termVec), denseCosine(queryVec, eEmb.defVec));
        }
        const lexCos = cosine(qvec, cache.get(entry.id));
        const passDense = byIdEmb ? denseScore >= denseThreshold : lexCos >= 0.28;
        if (exact || passDense) {
          if (exact) exactHits += 1;
          if (byIdEmb && denseScore >= denseThreshold) denseHits += 1;
          gated.push({ entry, exact, denseScore, lexCos });
        }
      }
      if (gated.length === 0) return { hits: [], ragMiss: true, exactHits: 0, denseHits: 0 };

      const bm25Scores = scoreBm25(q, gated.map((g) => g.entry));
      const byBm25 = [...gated].sort((a, b) => (bm25Scores.get(b.entry.id) ?? 0) - (bm25Scores.get(a.entry.id) ?? 0));
      const bySem = [...gated].sort((a, b) => (byIdEmb ? (b.denseScore - a.denseScore) : (b.lexCos - a.lexCos)));
      const bm25Rank = new Map(byBm25.map((g, idx) => [g.entry.id, idx + 1]));
      const semRank = new Map(bySem.map((g, idx) => [g.entry.id, idx + 1]));

      const ranked = gated.map((g) => {
        const r1 = bm25Rank.get(g.entry.id) ?? gated.length;
        const r2 = semRank.get(g.entry.id) ?? gated.length;
        const rrf = (1 / (RRF_K + r1)) + (1 / (RRF_K + r2)) + (g.exact ? 0.02 : 0);
        return {
          ...g.entry,
          score: Number((byIdEmb ? Math.max(g.denseScore, g.exact ? 0.9 : 0) : Math.max(g.lexCos, g.exact ? 0.9 : 0)).toFixed(4)),
          rrfScore: Number(rrf.toFixed(5)),
          exactHit: g.exact,
          denseScore: Number(g.denseScore.toFixed(4)),
        };
      });
      ranked.sort((a, b) => b.rrfScore - a.rrfScore || b.score - a.score);
      return { hits: ranked.slice(0, Math.max(1, limit)), ragMiss: false, exactHits, denseHits };
    },
    /**
     * 新增/更新词条（按 term/aliases 在同一 scope+同一 sense 内去重合并；不同 scope/sense 的同词共存）。
     * 可选：scope（absent→global 通用，显式则必须合法否则拒绝）、certainty、status、senseType、member、sense。
     * 模型/网络来源（untrusted origin）不会被升级为 fact（certainty 恒 unverified）。
     * @returns {{added:boolean, entry:object}}
     */
    add({ term, definition, aliases = [], tags = [], category = '', vibe = '', examples = [], source = { type: 'model' }, scope, certainty, status, senseType, member, sense } = {},{durable=false}={}) {
      if(durable){if(!writable||!loaded)throw new BridgeError('CONFIG_INVALID','知识库既有状态无法持久更新');assertLocalTarget(file,{fsImpl});}
      const previous=durable?structuredClone(entries):null;
      const commit=()=>{try{persist({required:durable});}catch(error){if(durable){entries=previous;vectors=null;}throw error;}};
      const cleanTerm = String(term ?? '').trim().slice(0, MAX_TERM);
      if (!cleanTerm) throw Object.assign(new Error('term 不能为空'), { code: 'KNOWLEDGE_INVALID' });
      const cleanDef = String(definition ?? '').trim().slice(0, MAX_DEFINITION);
      if (!cleanDef) throw Object.assign(new Error('definition 不能为空'), { code: 'KNOWLEDGE_INVALID' });
      const cleanAliases = cleanList(aliases, MAX_ALIASES);
      const cleanTags = cleanList(tags, MAX_TAGS);
      const cleanVibe = String(vibe ?? '').trim().slice(0, MAX_VIBE);
      const cleanExamplesList = cleanExamples(examples);
      // 严格 scope：absent→global(legacy)；显式非法→拒绝，绝不退化成 global。
      const scopeParsed = parseScope(scope, { allowAbsent: true });
      if (!scopeParsed.ok) throw Object.assign(new Error(`非法 scope: ${scopeParsed.reason}`), { code: 'KNOWLEDGE_INVALID' });
      const cleanScope = scopeParsed.scope;
      // 枚举校验
      if (certainty !== undefined && !validCertainty(certainty)) throw Object.assign(new Error('certainty 枚举非法'), { code: 'KNOWLEDGE_INVALID' });
      if (status !== undefined && !validStatus(status)) throw Object.assign(new Error('status 枚举非法'), { code: 'KNOWLEDGE_INVALID' });
      const cleanSenseType = senseType === 'nickname' ? 'nickname' : 'term';
      // 身份字段精确、不截断：超长/畸形 member.id / sense 一律拒绝（避免前缀相同的两个身份被合并）。
      let cleanMember;
      if (cleanSenseType === 'nickname') {
        const mid = member?.id;
        if (typeof mid !== 'string' || mid.length === 0 || mid.length > SCOPE_ID_MAX || /[\u0000-\u001f\u007f]/.test(mid)) {
          throw Object.assign(new Error('nickname 成员身份非法/超长'), { code: 'KNOWLEDGE_INVALID' });
        }
        cleanMember = { id: mid, nick: String(member.nick ?? '').slice(0, 64) };  // id 精确；nick 仅显示可截断
      }
      if (sense !== undefined) {
        const s = String(sense);
        if (s.length > SENSE_MAX) throw Object.assign(new Error('sense 身份超长'), { code: 'KNOWLEDGE_INVALID' });
      }
      const cleanSource = { ...source };
      const untrustedOrigin = isUntrustedOrigin(cleanSource.type);
      // untrusted model/web origin is never upgraded to a fact
      const cleanCertainty = untrustedOrigin ? 'unverified' : (certainty ?? 'unverified');
      const cleanStatus = status ?? 'active';
      const cleanSenseKey = senseKeyOf({ senseType: cleanSenseType, sense, member: cleanMember });
      const scopeKey = scopeKeyOf(cleanScope);
      const existing = findExisting(cleanTerm, cleanAliases, scopeKey, cleanSenseKey);
      const at = new Date(now()).toISOString();
      if (existing) {
        const curatedOrigin = ['seed', 'admin', 'user', 'manual'].includes(String(existing.origin?.type ?? ''));
        const blockOverwrite = curatedOrigin && untrustedOrigin;
        if (!blockOverwrite) {
          existing.term = cleanTerm;
          existing.definition = cleanDef;
        }
        existing.aliases = cleanList([...(existing.aliases ?? []), ...cleanAliases], MAX_ALIASES);
        existing.tags = cleanList([...(existing.tags ?? []), ...cleanTags], MAX_TAGS);
        if (cleanVibe && (!existing.vibe || !blockOverwrite)) existing.vibe = cleanVibe;
        if (cleanExamplesList.length > 0) {
          existing.examples = cleanExamples([...(existing.examples ?? []), ...cleanExamplesList]);
        }
        if (category && !blockOverwrite) existing.category = String(category).slice(0, 40);
        existing.source = { ...(existing.source ?? {}), ...cleanSource, updatedAt: at };
        existing.updatedAt = at;
        existing.hits = Number(existing.hits ?? 0) + 1;
        if (cleanMember) existing.member = cleanMember;
        // 不可变 origin 决定能否 verified：模型/网络来源的条目，即便本次 source 改写成 admin，也不因 add-merge 升级。
        existing.certainty = isUntrustedOrigin(existing.origin?.type) ? 'unverified' : cleanCertainty;
        if (status !== undefined && validStatus(status) && !blockOverwrite) existing.status = status;
        pushHistory(existing, blockOverwrite ? 'add-merge-protected' : 'add-merge', cleanSource, { senseKey: cleanSenseKey });
        vectors = null;
        commit();
        return { added: false, entry: existing };
      }
      // 不经 add 原样重放已失效内容：同 scope+sense+term+definition 的失效条目不能被原样重新写回。
      const replay = entries.find((e) => e.status === 'invalidated' && !e.scopeInvalid
        && scopeKeyOf(e.scope) === scopeKey && (e.senseKey ?? 'sense:') === cleanSenseKey
        && normalizeText(e.term) === normalizeText(cleanTerm) && e.definition === cleanDef);
      if (replay) throw Object.assign(new Error('该内容已失效，不能原样重放；请用更正定义或 restore'), { code: 'KNOWLEDGE_INVALID' });
      const entry = {
        id: `kb-${uuid().replace(/-/g, '').slice(0, 12)}`,
        term: cleanTerm,
        aliases: cleanAliases,
        definition: cleanDef,
        ...(cleanVibe ? { vibe: cleanVibe } : {}),
        ...(cleanExamplesList.length ? { examples: cleanExamplesList } : {}),
        tags: cleanTags,
        category: String(category ?? '').slice(0, 40),
        source: { ...cleanSource, createdAt: at },
        origin: { type: String(cleanSource.type ?? 'unknown'), at },
        sourceHistory: [{ action: 'create', type: String(cleanSource.type ?? 'unknown'), at }],
        scope: cleanScope,
        senseKey: cleanSenseKey,
        certainty: cleanCertainty,
        status: cleanStatus,
        senseType: cleanSenseType,
        ...(sense !== undefined ? { sense: String(sense).slice(0, 40) } : {}),
        ...(cleanMember ? { member: cleanMember } : {}),
        hits: 0,
        createdAt: at,
        updatedAt: at,
      };
      entries.push(entry);
      // 有界：超上限丢最久未更新的
      if (entries.length > maxEntries) {
        entries.sort((a, b) => String(a.updatedAt ?? '').localeCompare(String(b.updatedAt ?? '')));
        entries = entries.slice(-maxEntries);
      }
      vectors = null;
      commit();
      log?.info?.('knowledge.added', { term: cleanTerm, category: entry.category, source: entry.source?.type ?? 'unknown' });
      return { added: true, entry };
    },
    remove(id) {
      const idx = entries.findIndex((e) => e.id === id);
      if (idx < 0) return false;
      entries.splice(idx, 1);
      vectors = null;
      persist();
      return true;
    },
    /** 记录命中次数（prompt 注入/工具检索时调用，用于排序与清理参考）。 */
    touch(ids = []) {
      let changed = false;
      for (const id of ids) {
        const entry = entries.find((e) => e.id === id);
        if (entry) {
          entry.hits = Number(entry.hits ?? 0) + 1;
          changed = true;
        }
      }
      if (changed) persist();
    },
    /**
     * 更正（TASK22）：保留 origin/sourceHistory 时间线，绝不覆盖原始来源。
     * status 只能通过 invalidate/markConflicting/restore 显式变更（不隐式复活）。
     * untrusted(model/web) origin 未经真实确认(confirm)不会升级为 verified。
     * @returns {object|null} 更新后的 entry
     */
    update(id, fields = {}, { source, confirm, durable = false } = {}) {
      if (!loaded) throw new BridgeError('CONFIG_INVALID', '知识库既有状态不可信，拒绝变更');
      const entry = entries.find((e) => e.id === id);
      if (!entry) return null;
      if (fields.status !== undefined) throw Object.assign(new Error('status 需经 invalidate/markConflicting/restore 显式变更'), { code: 'KNOWLEDGE_INVALID' });
      if (fields.certainty !== undefined && !validCertainty(fields.certainty)) throw Object.assign(new Error('certainty 枚举非法'), { code: 'KNOWLEDGE_INVALID' });
      commitMutation(() => {
        const at = new Date(now()).toISOString();
        if (fields.definition !== undefined) { const d = String(fields.definition).trim().slice(0, MAX_DEFINITION); if (d) entry.definition = d; }
        if (fields.term !== undefined) { const t = String(fields.term).trim().slice(0, MAX_TERM); if (t) entry.term = t; }
        if (fields.aliases !== undefined) entry.aliases = cleanList(fields.aliases, MAX_ALIASES);
        if (fields.tags !== undefined) entry.tags = cleanList(fields.tags, MAX_TAGS);
        if (fields.category !== undefined) entry.category = String(fields.category).slice(0, 40);
        if (fields.vibe !== undefined) entry.vibe = String(fields.vibe ?? '').trim().slice(0, MAX_VIBE);
        if (fields.examples !== undefined) entry.examples = cleanExamples(fields.examples);
        let promoted = false;
        if (fields.certainty !== undefined) {
          const untrusted = isUntrustedOrigin(entry.origin?.type);
          if (fields.certainty === 'verified' && untrusted && !validConfirm(confirm)) {
            entry.certainty = 'unverified';   // model/web 不能仅凭改写来源/枚举升级为事实
          } else {
            entry.certainty = fields.certainty;
            promoted = fields.certainty === 'verified' && validConfirm(confirm);
          }
        }
        if (source) entry.source = { ...(entry.source ?? {}), ...source, updatedAt: at };
        entry.updatedAt = at;
        pushHistory(entry, promoted ? 'promote' : 'correct', source, validConfirm(confirm) ? { confirmed: true, confirmedBy: confirm.by } : {});
        vectors = null;
      }, { durable });
      return entry;
    },
    /**
     * 失效/遗忘（tombstone）：标记为不再使用，条目保留可追溯（审计），模型检索/上下文不再使用。
     * @returns {boolean}
     */
    invalidate(id, { reason = '', source = { type: 'user' }, durable = false } = {}) {
      if (!loaded) throw new BridgeError('CONFIG_INVALID', '知识库既有状态不可信，拒绝变更');
      const entry = entries.find((e) => e.id === id);
      if (!entry) return false;
      commitMutation(() => {
        const at = new Date(now()).toISOString();
        entry.status = 'invalidated';
        entry.invalidatedAt = at;
        entry.invalidatedReason = String(reason).slice(0, 200);
        entry.source = { ...(entry.source ?? {}), ...source, updatedAt: at };
        entry.updatedAt = at;
        pushHistory(entry, 'invalidate', source, { reason: String(reason).slice(0, 200) });
        vectors = null;
      }, { durable });
      return true;
    },
    /** 标记冲突/未定论：保留争议，不当作已核实事实。 */
    markConflicting(id, { reason = '', source = { type: 'user' }, durable = false } = {}) {
      if (!loaded) throw new BridgeError('CONFIG_INVALID', '知识库既有状态不可信，拒绝变更');
      const entry = entries.find((e) => e.id === id);
      if (!entry) return false;
      commitMutation(() => {
        entry.status = 'conflicting';
        entry.conflictReason = String(reason).slice(0, 200);
        entry.updatedAt = new Date(now()).toISOString();
        pushHistory(entry, 'conflict', source, { reason: String(reason).slice(0, 200) });
        vectors = null;
      }, { durable });
      return true;
    },
    /** 显式恢复（唯一复活路径）：invalidated → active。update/add 不隐式复活。 */
    restore(id, { source = { type: 'user' }, confirm, durable = false } = {}) {
      if (!loaded) throw new BridgeError('CONFIG_INVALID', '知识库既有状态不可信，拒绝变更');
      const entry = entries.find((e) => e.id === id);
      if (!entry) return null;
      if (entry.status !== 'invalidated') return entry;
      commitMutation(() => {
        const at = new Date(now()).toISOString();
        entry.status = 'active';
        entry.restoredAt = at;
        entry.source = { ...(entry.source ?? {}), ...source, updatedAt: at };
        entry.updatedAt = at;
        pushHistory(entry, 'restore', source, validConfirm(confirm) ? { confirmed: true, confirmedBy: confirm.by } : {});
        vectors = null;
      }, { durable });
      return entry;
    },
  };
}

/**
 * 注入提示词前的相关度门槛：检索按向量打分总会返回几条，低分的只是字面碰巧重叠
 * （「窝窝屎的阿斯兰插件」会带出 0.03 分的「nte指令」「sr」）。只留够格的命中。
 */
export function relevantHits(hits, {min = 0.12, ratio = 0.25} = {}) {
  const list = Array.isArray(hits) ? hits : [];
  const top = Math.max(0, ...list.map((h) => Number(h?.score) || 0));
  return list.filter((h) => { const score = Number(h?.score); return !Number.isFinite(score) || (score >= min && score >= top * ratio); });
}
