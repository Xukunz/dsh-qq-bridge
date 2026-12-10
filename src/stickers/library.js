// 表情包库（控制台「表情库」+ 模型工具 qq_sticker_search / qq_send_sticker）。
//
// 「向量化」用零依赖的轻量实现：文本（标签 + 描述 + 文件名）做字符 n-gram / 英文词袋，
// TF-IDF 加权后 L2 归一化，检索用余弦相似度。语义能力不如真 embedding，但在
// "按情绪/标签挑表情" 这个场景足够用，且不引入外部服务与网络请求。
//
// 目录约定（默认 dsh-qq-bridge/stickers/）：
//   · manifest.json（可选）：{"version":1,"items":[{"file":"happy.png","tags":["开心","笑"],"desc":"...","enabled":true}]}
//   · 没写 manifest 的图片会自动入库（标签用文件名）
//   · 支持 png/jpg/jpeg/webp/gif；单文件默认上限 2MB（发送时再按 send.imageMaxBytes 校验）
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { denseCosine } from '../llm/deepseek-fast.js';
import {stickerMeaning, isSelfSticker, stickerDescription, selfStickerPriority} from './chat-hint.js';
import {BridgeError} from '../errors.js';
import {assertLocalTarget,commitLocalFile} from '../pipeline/local-commit.js';

export const STICKER_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const CATEGORY_TAGS = new Set(['首批常用','日常回应','抽象反应','打工摸鱼','亲密陪伴','情绪状态','祝福庆祝','梗图','插画','漫画','立绘','设定图','其他','表情','表情包']);

function normalizeText(text) {
  return String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** 文本 → 稀疏 token 计数：英文/数字按词，CJK 按字符 bigram（单字时用单字）。 */
export function tokenize(text) {
  const s = normalizeText(text);
  const counts = new Map();
  const bump = (t, n = 1) => counts.set(t, (counts.get(t) ?? 0) + n);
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

/**
 * @param {{dir:string, log?:object, fsImpl?:object, maxFileBytes?:number}} opts
 */
export function createStickerLibrary(opts) {
  const { dir, log, fsImpl = fs, maxFileBytes = 2 * 1024 * 1024, maxAutoEntries = 300 } = opts;
  let cache = null; // {sig, items, idf}
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();

  function readManifest() {
    for (const name of ['manifest.json', 'manifest.example.json']) {
      try {
        const parsed = JSON.parse(fsImpl.readFileSync(path.join(dir, name), 'utf8'));
        return Array.isArray(parsed?.items) ? parsed.items : [];
      } catch {
        /* try next */
      }
    }
    return null;
  }

  function load() {
    const manifest = readManifest();
    const files = new Set();
    try {
      for (const name of fsImpl.readdirSync(dir)) {
        const ext = path.extname(name).toLowerCase();
        if (!STICKER_EXTENSIONS.includes(ext)) continue;
        try {
          const stat = fsImpl.statSync(path.join(dir, name));
          if (stat.isFile() && stat.size <= maxFileBytes) files.add(name);
        } catch {
          /* skip */
        }
      }
    } catch (err) {
      log?.warn?.('stickers.dir-unreadable', { dir, error: String(err?.message ?? err) });
    }

    const items = [];
    const used = new Set();
    const byFile = new Map((manifest ?? []).filter((m) => m && m.file).map((m) => [m.file, m]));
    for (const name of files) {
      const meta = byFile.get(name) ?? {};
      if (meta.enabled === false) continue;
      used.add(name);
      const id = String(meta.id || path.basename(name, path.extname(name))).replace(/[^\w.-]/g, '_');
      const usageContexts = Array.isArray(meta.usage_contexts) ? meta.usage_contexts.map((s) => String(s).trim()).filter(Boolean).slice(0, 6) : [];
      items.push({
        id,
        file: name,
        tags: Array.isArray(meta.tags) ? meta.tags.map(String).slice(0, 12) : [],
        usageContexts,
        desc: String(meta.desc ?? ''),
        ...(isSelfSticker(meta) ? {pack: meta.pack} : {}),
        ...(meta.type ? {type: String(meta.type).slice(0, 16)} : {}),
        ...(/^[a-f0-9]{64}$/.test(meta.sha256 ?? '') ? {sha256: meta.sha256} : {}),
        enabled: true,
        ...(meta.source ? { source: String(meta.source) } : {}),
        ...(meta.addedAt ? { addedAt: String(meta.addedAt) } : {}),
        bytes: (() => {
          try {
            return fsImpl.statSync(path.join(dir, name)).size;
          } catch {
            return 0;
          }
        })(),
        mime: MIME[path.extname(name).toLowerCase()] ?? 'application/octet-stream',
        indexText: normalizeText([name.replace(/[._-]/g, ' '), ...usageContexts, ...stickerMeaning(meta).tags, stickerMeaning(meta).desc].join(' ')),
      });
    }

    // TF-IDF 权重
    const df = new Map();
    const docTokens = items.map((it) => {
      const counts = tokenize(it.indexText);
      for (const key of counts.keys()) df.set(key, (df.get(key) ?? 0) + 1);
      return counts;
    });
    const N = Math.max(items.length, 1);
    const idf = new Map();
    for (const [key, n] of df) idf.set(key, Math.log((N + 1) / (n + 0.5)) + 1);
    items.forEach((it, idx) => {
      const vec = new Map();
      for (const [key, count] of docTokens[idx]) {
        const tf = 1 + Math.log(count);
        vec.set(key, tf * (idf.get(key) ?? 0));
      }
      it.vector = vec;
    });
    // 可选加载预计算的百炼 text-embedding-v4 稠密向量索引（stickers/embeddings.json）
    let denseById = null;
    try {
      const embParsed = JSON.parse(fsImpl.readFileSync(path.join(dir, 'embeddings.json'), 'utf8'));
      if (embParsed?.byId && typeof embParsed.byId === 'object') denseById = embParsed.byId;
    } catch { /* 无向量缓存时自动走 TF-IDF */ }
    cache = { items, idf, denseById, sig: items.map((i) => `${i.id}:${i.bytes}`).join('|') };
    return cache;
  }

  function current() {
    const manifest = readManifest();
    let sig = '';
    try {
      sig = fsImpl.readdirSync(dir).map((n) => {
        try {
          return `${n}:${fsImpl.statSync(path.join(dir, n)).mtimeMs}`;
        } catch {
          return n;
        }
      }).join('|');
    } catch {
      sig = 'missing';
    }
    const manifestSig = JSON.stringify(manifest ?? null);
    if (!cache || cache.sig !== `${sig}#${manifestSig}`) {
      load();
      cache.sig = `${sig}#${manifestSig}`;
    }
    return cache;
  }

  function safePath(item) {
    // 只允许库里已扫描到的文件（防路径穿越）
    return path.join(dir, item.file);
  }

  return {
    dir,
    list: () => current().items.map(({ vector, indexText, ...rest }) => rest),
    get(id) {
      return current().items.find((it) => it.id === String(id)) ?? null;
    },
    identify(data) {
      if (!data?.length) return null;
      const state = current();
      if (!state.selfHashes) {
        state.selfHashes = new Map();
        for (const it of state.items.filter(isSelfSticker)) {
          try {
            // Imported digests already identify a verified pack asset; avoid re-reading the whole gallery on the first image.
            const digest = it.sha256 ?? createHash('sha256').update(fsImpl.readFileSync(safePath(it))).digest('hex');
            state.selfHashes.set(digest, {id: it.id, desc: it.desc});
          } catch { /* An unreadable asset is not identity evidence. */ }
        }
      }
      return state.selfHashes.get(createHash('sha256').update(data).digest('hex')) ?? null;
    },
    stats: () => ({ dir, count: current().items.length, enabled: current().items.length }),
    /** 按自然语言/情绪查询候选（余弦相似度 + 标签子串加权）。 */
    search(query, { limit = 5 } = {}) {
      const q = normalizeText(query);
      const { items, idf } = current();
      if (!q) return items.slice(0, limit).map(({ vector, ...rest }) => ({ ...rest, score: 0 }));
      const qvec = new Map();
      for (const [key, count] of tokenize(q)) {
        const tf = 1 + Math.log(count);
        qvec.set(key, tf * (idf.get(key) ?? Math.log((items.length + 1) / 0.5) + 1));
      }
      const scored = items.map((it) => {
        let score = cosine(qvec, it.vector);
        for (const tag of [...it.tags, ...(it.usageContexts ?? [])]) {
          const t = normalizeText(tag);
          if (t && t.length >= 2 && (q.includes(t) || t.includes(q))) score += 0.25;
        }
        return { id: it.id, file: it.file, tags: it.tags, usageContexts: it.usageContexts ?? [], desc: stickerDescription(it), ...(isSelfSticker(it) ? {pack: it.pack} : {}), mime: it.mime, bytes: it.bytes, score: Number(score.toFixed(4)) };
      }).filter((it) => it.score > 0);
      // Preference only among sufficiently relevant matches; it cannot create a match.
      const best = Math.max(0, ...scored.map(it => it.score));
      const directMeaning = it => it.tags.some(tag => {
        const t = normalizeText(tag);
        return t.length >= 2 && !CATEGORY_TAGS.has(t) && q.includes(t);
      });
      const preferred = it => isSelfSticker(it) && it.score >= 0.25 && (it.score >= best * 0.75 || directMeaning(it));
      const priority = it => preferred(it) ? selfStickerPriority(it) : 0;
      scored.sort((a, b) => priority(b) - priority(a) || b.score - a.score);
      return scored.slice(0, Math.max(1, limit));
    },
    /** 稠密向量语义检索（使用预计算的 text-embedding-v4 向量 + 反向语境融合）。 */
    searchSemantic(queryVec, queryText = '', { limit = 6, minScore = 0.35 } = {}) {
      const { items, denseById } = current();
      if (!denseById || !Array.isArray(queryVec) || queryVec.length === 0) {
        return this.search(queryText, { limit });
      }
      const q = normalizeText(queryText);
      const scored = [];
      for (const it of items) {
        const emb = denseById[it.id]?.vec;
        if (!Array.isArray(emb)) continue;
        let score = denseCosine(queryVec, emb);
        if (q) {
          for (const ctx of (it.usageContexts ?? [])) {
            const c = normalizeText(ctx);
            if (c.length >= 2 && (q.includes(c) || c.includes(q))) score += 0.08;
          }
        }
        if (score >= minScore) {
          scored.push({
            id: it.id, file: it.file, tags: it.tags, usageContexts: it.usageContexts ?? [],
            desc: stickerDescription(it), ...(isSelfSticker(it) ? { pack: it.pack } : {}),
            mime: it.mime, bytes: it.bytes, score: Number(score.toFixed(4)),
          });
        }
      }
      scored.sort((a, b) => b.score - a.score);
      return scored.length ? scored.slice(0, Math.max(1, limit)) : this.search(queryText, { limit });
    },
    /**
     * 把一张图片加入表情库（自动收集 / 模型收藏都走这里）。
     * · 按 sha256 去重：已存在则合并标签（不重复写文件）；
     * · manifest 记 source（auto/manual）与 addedAt；auto 条目超过 maxAutoEntries 时丢最旧的；
     * · 写文件 0600、原子写 manifest；成功后 cache=null 让下次检索重建向量索引。
     * @returns {{added:boolean, sticker:{id,file,tags,desc,bytes,mime,source}}}
     */
    add({ data, mime, tags = [], desc = '', source = 'auto', name = '' } = {},{durable=false}={}) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
      if (buf.length === 0) throw Object.assign(new Error('图片为空'), { code: 'IMAGE_UNRESOLVED' });
      if (buf.length > maxFileBytes) throw Object.assign(new Error(`图片过大（${buf.length} > ${maxFileBytes}）`), { code: 'IMAGE_TOO_LARGE' });
      const effectiveMime = mime || this.sniff?.(buf) || null;
      const ext = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' }[effectiveMime];
      if (!ext) throw Object.assign(new Error(`不支持的图片格式：${effectiveMime}`), { code: 'IMAGE_UNSUPPORTED' });
      const sha = createHash('sha256').update(buf).digest('hex');
      const id = name ? String(name).replace(/[^\w.-]/g, '_').slice(0, 40) : `auto-${sha.slice(0, 12)}`;

      const manifestPath = path.join(dir, 'manifest.json');
      if(durable)assertLocalTarget(manifestPath,{fsImpl});
      const commitManifest=manifest=>{if(durable)commitLocalFile(manifestPath,JSON.stringify(manifest,null,2),{fsImpl});else fsImpl.writeFileSync(manifestPath,JSON.stringify(manifest,null,2),{mode:0o600});};
      let manifest = { version: 1, items: [] };
      try {
        const parsed = JSON.parse(fsImpl.readFileSync(manifestPath, 'utf8'));
        if (parsed && Array.isArray(parsed.items)) manifest = parsed;else if(durable)throw new BridgeError('CONFIG_INVALID','表情清单状态无效');
      } catch (error) {
        if(durable&&error.code!=='ENOENT')throw new BridgeError('CONFIG_INVALID','表情清单不能持久更新');
        /* 首次 */
      }
      const nextTags = [...new Set((Array.isArray(tags) ? tags : []).map((t) => String(t).trim()).filter(Boolean))].slice(0, 12);
      // 去重：先按 id，再按内容 sha（种子/手工表情常是同一张图换名字，不能重复入库）
      let existing = this.get(id);
      if (!existing) {
        const sha2 = (b) => createHash('sha256').update(b).digest('hex');
        for (const it of current().items) {
          if (it.bytes !== buf.length) continue;
          try {
            if (sha2(fsImpl.readFileSync(path.join(dir, it.file))) === sha) { existing = it; break; }
          } catch {
            /* 读不到就跳过 */
          }
        }
      }
      if (existing) {
        if(durable)assertLocalTarget(path.join(dir,existing.file),{fsImpl});
        const merged = [...new Set([...(existing.tags ?? []), ...nextTags])].slice(0, 12);
        const entry = {
          id: existing.id, file: existing.file, tags: merged, desc: desc || existing.desc, enabled: true,
          source: existing.source ?? 'manual', // 合并不得把手工/种子表情改成 auto（否则会被自动清理误删）
          addedAt: existing.addedAt ?? new Date(now()).toISOString(),
        };
        const idx = manifest.items.findIndex((e) => e && (e.id === existing.id || e.file === existing.file));
        if (idx >= 0) manifest.items[idx] = { ...manifest.items[idx], ...entry };
        else manifest.items.push(entry);
        commitManifest(manifest);
        cache = null;
        return { added: false, sticker: { ...entry, bytes: existing.bytes, mime: existing.mime } };
      }
      const file = `${id}${ext}`;
      fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if(durable)commitLocalFile(path.join(dir,file),buf,{fsImpl});else fsImpl.writeFileSync(path.join(dir, file), buf, { mode: 0o600 });
      const entry = {
        id, file,
        tags: nextTags.length > 0 ? nextTags : ['表情'],
        desc: String(desc ?? '').slice(0, 300),
        enabled: true,
        source,
        addedAt: new Date(now()).toISOString(),
      };
      manifest.items.push(entry);

      // 自动收集的条目有上限：按 addedAt/顺序删最旧的 auto 文件，避免无限占盘
      const autos = manifest.items.filter((e) => e && e.source === 'auto');
      if (autos.length > maxAutoEntries) {
        const remove = autos.slice(0, autos.length - maxAutoEntries);
        for (const old of remove) {
          try {
            fsImpl.unlinkSync(path.join(dir, old.file));
          } catch {
            /* 文件可能已被手动删除 */
          }
        }
        const removeIds = new Set(remove.map((e) => e.id));
        manifest.items = manifest.items.filter((e) => !removeIds.has(e.id));
        log?.info?.('stickers.auto-pruned', { removed: remove.length, cap: maxAutoEntries });
      }
      commitManifest(manifest);
      cache = null;
      log?.info?.('stickers.added', { id, source, bytes: buf.length, tags: entry.tags.length });
      return { added: true, sticker: { ...entry, bytes: buf.length, mime: effectiveMime } };
    },

    /** 更新某表情的标签/描述（写回 manifest.json；控制台用）。 */
    setTags(id, { tags, desc } = {}) {
      const item = this.get(id);
      if (!item) return null;
      const target = path.join(dir, 'manifest.json');
      let manifest = { version: 1, items: [] };
      try {
        const parsed = JSON.parse(fsImpl.readFileSync(target, 'utf8'));
        if (parsed && Array.isArray(parsed.items)) manifest = parsed;
      } catch {
        /* 首次创建 */
      }
      const nextTags = Array.isArray(tags) ? tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 12) : item.tags;
      const nextDesc = desc === undefined ? item.desc : String(desc).slice(0, 300);
      const idx = manifest.items.findIndex((entry) => entry && (entry.id === id || entry.file === item.file));
      const entry = { id: item.id, file: item.file, tags: nextTags, desc: nextDesc, enabled: true };
      if (idx >= 0) manifest.items[idx] = { ...manifest.items[idx], ...entry };
      else manifest.items.push(entry);
      fsImpl.writeFileSync(target, JSON.stringify(manifest, null, 2), { mode: 0o600 });
      cache = null;
      return { id: item.id, file: item.file, tags: nextTags, desc: nextDesc };
    },

    /** 读文件字节（发送时用 base64）。 */
    readBytes(id, { maxBytes = 2 * 1024 * 1024 } = {}) {
      const item = this.get(id);
      if (!item) return null;
      const filePath = safePath(item);
      const stat = fsImpl.statSync(filePath);
      if (stat.size > maxBytes) return { tooLarge: true, bytes: stat.size, item };
      return { bytes: fsImpl.readFileSync(filePath), item, mime: item.mime };
    },
  };
}
