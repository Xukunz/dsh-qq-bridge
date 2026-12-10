// 命令目录（api-spec §10.5）：静态种子 × 后台导出合并 → 统一 CatalogItem。
//
// 设计要点：
//   · **离线可用**：后台不可达时只用静态种子（功能降级而不是瞎猜）
//   · domain 取值受控（api-spec §10.5），插件没声明就落 `unknown`，不用关键词表反推域
//   · 合并以 `command` 去重，导出优先（导出比种子新）
//   · `readonly !== true` 的条目**不会被执行**（policy 层只放行只读）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const DOMAINS = ['wuthering-waves', 'star-rail', 'nte', 'wows', 'general', 'unknown'];

/**
 * 目录条数上限（终审 F-8：5000 条 × 500 字实测 271ms，单线程桥上会被拖慢）。
 * 超出部分**丢弃并告警**（不是静默截断），保证路由耗时有界。
 */
export const MAX_CATALOG_ITEMS = 2000;

/** 归一化：全角→半角、小写、去掉所有空白。打分与匹配都以它为准。 */
export function normalize(text) {
  return String(text ?? '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .toLowerCase()
    .replace(/\s+/g, '');
}

/** Prefer more literal command skeletons; a tied writable match must not be hidden. */
export function byCommandSpecificity(items = []) {
  const literal = item => normalize(String(item.command ?? '').replace(/\{[a-zA-Z]+\}/g, '')).length;
  return [...items].sort((a,b)=>literal(b)-literal(a) || Number(a.readonly===true)-Number(b.readonly===true));
}

function toItem(raw, source) {
  if (!raw || typeof raw.command !== 'string' || raw.command.length === 0) return null;
  const domain = DOMAINS.includes(raw.domain) ? raw.domain : 'unknown';
  return {
    command: raw.command,
    domain,
    ...(typeof raw.plugin === 'string' ? { plugin: raw.plugin } : {}),
    aliases: Array.isArray(raw.aliases) ? raw.aliases.filter((a) => typeof a === 'string' && a) : [],
    keywords: Array.isArray(raw.keywords) ? raw.keywords.filter((k) => typeof k === 'string' && k) : [],
    // 显式 token 簇（同义变体）：目录作者/导出插件可以声明"今日/今天/每日"是同一个槽位，
    // 让「异环今天有什么」也能判成高置信（api-spec §10.5）。
    tokens: Array.isArray(raw.tokens) ? raw.tokens.filter((t) => typeof t === 'string' && t) : [],
    slots: Array.isArray(raw.slots)
      ? raw.slots.filter((s) => s && typeof s.name === 'string').map((s) => ({ name: s.name, required: s.required !== false, ...(s.pattern ? { pattern: s.pattern } : {}) }))
      : [],
    readonly: raw.readonly === true,
    examples: Array.isArray(raw.examples) ? raw.examples.filter((e) => typeof e === 'string') : [],
    source,
  };
}

/**
 * 读取后台插件导出的目录（api-spec §10.5 的 `data/dsh_tool/catalog.json`）。
 * 字段映射：command/aliases/keywords 直取；`domain` 未声明则 unknown；`readonly` 只有 true 才算只读；
 * `plugin` → `source` 之外的来源标记（保留在 item.plugin 里便于排查）。
 * 文件不存在/损坏/版本不认识 → 返回 null（调用方回落到种子，绝不猜）。
 * 可选 onDiagnostic 只接收固定 reason，不暴露文件内容、路径或底层错误。
 */
export function loadExportedCatalog(filePath, { onDiagnostic } = {}) {
  // Diagnostic payloads contain fixed reasons only: no file contents or OS/JSON error text.
  const fail = (reason) => { onDiagnostic?.({ reason }); return null; };
  let text;
  try { text = fs.readFileSync(filePath, 'utf8'); }
  catch { return fail('read-failed'); }
  let doc;
  try { doc = JSON.parse(text); }
  catch { return fail('invalid-json'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !Array.isArray(doc.items)) return fail('invalid-document');
  if (doc.schema !== undefined && doc.schema !== 1) return fail('unsupported-schema');
  if (doc.items.some((raw) => !raw || typeof raw !== 'object' || Array.isArray(raw)
      || typeof raw.command !== 'string' || !raw.command.trim())) return fail('invalid-document');
  const items = doc.items.map((raw) => ({ ...raw, readonly: raw.readonly === true }));
  const count = Number.isSafeInteger(doc.count) && doc.count >= 0 ? doc.count : items.length;
  return {
    version: `export-${items.length}-${count}`,
    items,
    roles: [],
    domainAliases: {},
    unsupportedGames: [],
  };
}

/** 读取静态种子（缺文件时返回空目录而不是抛错：目录不是启动前提）。 */
export function loadSeed(seedPath = path.join(ROOT, 'catalog.seed.json')) {
  try {
    const doc = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
    return {
      version: typeof doc.version === 'string' ? doc.version : 'seed-unknown',
      roles: Array.isArray(doc.roles) ? doc.roles.filter((r) => typeof r === 'string') : [],
      rolesByDomain: doc.rolesByDomain && typeof doc.rolesByDomain === 'object' ? doc.rolesByDomain : {},
      domainAliases: doc.domainAliases && typeof doc.domainAliases === 'object' ? doc.domainAliases : {},
      unsupportedGames: Array.isArray(doc.unsupportedGames) ? doc.unsupportedGames : [],
      items: (doc.items ?? []).map((raw) => toItem(raw, 'seed')).filter(Boolean),
    };
  } catch {
    return { version: 'seed-missing', roles: [], rolesByDomain: {}, domainAliases: {}, unsupportedGames: [], items: [] };
  }
}

/**
 * 合并种子与导出目录。
 * @param {{seed?:{version:string,roles:string[],items:Array}, exported?:{version?:string,items?:Array}|null}} sources
 */
export function buildCatalog(sources = {}) {
  const seed = sources.seed ?? loadSeed();
  const exported = sources.exported;
  const byCommand = new Map();
  for (const item of seed.items) byCommand.set(item.command, item);
  for (const raw of exported?.items ?? []) {
    const item = toItem(raw, 'export');
    if (item) byCommand.set(item.command, item); // 导出优先
  }
  let items = [...byCommand.values()];
  const truncated = Math.max(0, items.length - MAX_CATALOG_ITEMS);
  if (truncated > 0) items = items.slice(0, MAX_CATALOG_ITEMS);
  return {
    truncated,
    version: exported?.version ?? seed.version,
    roles: [...new Set([...(seed.roles ?? []), ...(exported?.roles ?? [])])],
    domainAliases: { ...(seed.domainAliases ?? {}), ...(exported?.domainAliases ?? {}) },
    rolesByDomain: { ...(seed.rolesByDomain ?? {}), ...(exported?.rolesByDomain ?? {}) },
    unsupportedGames: [...new Set([...(seed.unsupportedGames ?? []), ...(exported?.unsupportedGames ?? [])])],
    items,
    stats: {
      total: items.length,
      truncated,
      fromSeed: items.filter((i) => i.source === 'seed').length,
      fromExport: items.filter((i) => i.source === 'export').length,
      byDomain: items.reduce((acc, i) => ({ ...acc, [i.domain]: (acc[i.domain] ?? 0) + 1 }), {}),
    },
  };
}

/** 关键词/别名检索。 */
export function searchCatalog(catalog, { query, domain, limit = 10 } = {}) {
  let items = catalog.items;
  if (domain) items = items.filter((i) => i.domain === domain);
  if (query) {
    const q = normalize(query);
    items = items.filter((i) => normalize(i.command).includes(q)
      || i.aliases.some((a) => normalize(a).includes(q))
      || i.keywords.some((k) => normalize(k).includes(q)));
  }
  return items.slice(0, limit);
}
