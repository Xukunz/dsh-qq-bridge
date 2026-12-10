#!/usr/bin/env node
// 把 knowledge/seed.json 里的基础业务知识（四大游戏术语/角色/机制）合并进本地知识库。
//
// 用法：
//   node scripts/seed-knowledge.mjs                 # 合并写入（默认 state/knowledge.json）
//   node scripts/seed-knowledge.mjs --check         # 只统计差异，不写文件
//   node scripts/seed-knowledge.mjs --dry-run       # 打印将新增/合并的词条数
//   node scripts/seed-knowledge.mjs --file <kb>     # 指定知识库文件
//   node scripts/seed-knowledge.mjs --seed <json>   # 指定种子文件（默认 knowledge/seed.json）
//
// 特性：幂等（按 term/别名去重合并）、不覆盖用户已有词条内容（同词条会更新解释为种子版本？
// → 这里选择**合并**：若已有词条则只补别名/标签、保留已有解释，避免把用户手写的解释冲掉）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKnowledgeStore } from '../src/knowledge/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = { file: path.join(ROOT, 'state', 'knowledge.json'), seed: path.join(ROOT, 'knowledge', 'seed.json'), mode: 'apply' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--check') out.mode = 'check';
    else if (a === '--dry-run') out.mode = 'dry-run';
    else if (a === '--file') out.file = path.resolve(argv[++i]);
    else if (a === '--seed') out.seed = path.resolve(argv[++i]);
    else throw new Error(`未知参数：${a}`);
  }
  return out;
}

export function loadSeedEntries(seedPath) {
  const parsed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
  if (!Array.isArray(parsed?.entries)) throw new Error(`种子文件缺少 entries 数组：${seedPath}`);
  return parsed.entries;
}

const norm = (value) => String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

/** 按 term/别名精确匹配已有词条（不做模糊检索，避免把同音词当成已存在）。 */
function findExisting(store, item) {
  const names = new Set([norm(item.term), ...(item.aliases ?? []).map(norm)]);
  return store.list({ limit: 100000 }).find((entry) => {
    const own = new Set([norm(entry.term), ...(entry.aliases ?? []).map(norm)]);
    for (const name of names) if (own.has(name)) return true;
    return false;
  }) ?? null;
}

export function applySeeds({ file, seedPath, mode = 'apply', entries = null }) {
  const seed = entries ?? loadSeedEntries(seedPath);
  const exists = fs.existsSync(file);
  const log = { info() {}, warn: (e, f) => process.stderr.write(`warn ${e} ${JSON.stringify(f ?? {})}\n`), debug() {} };
  const store = createKnowledgeStore({ file: exists ? file : file, log }); // 不存在时为空库
  let added = 0;
  let merged = 0;
  for (const item of seed) {
    const existing = findExisting(store, item);
    if (existing) {
      merged += 1;
      if (mode === 'apply') {
        // 已有词条：保留用户解释，只补别名/标签/分类
        store.add({
          term: existing.term,
          definition: existing.definition,
          aliases: [...(existing.aliases ?? []), ...(item.aliases ?? [])],
          tags: [...(existing.tags ?? []), ...(item.tags ?? [])],
          category: existing.category || item.category,
          source: { type: 'seed' },
        });
      }
    } else {
      added += 1;
      if (mode === 'apply') store.add({ ...item, source: { type: 'seed' } });
    }
  }
  if (mode === 'check') return { total: seed.length, missing: added, merged, applied: 0 };
  if (mode === 'dry-run') return { total: seed.length, added, merged, applied: 0 };
  return { total: seed.length, added, merged, applied: added };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(args.seed)) {
    process.stderr.write(`FAIL 找不到种子文件：${args.seed}\n`);
    process.exitCode = 1;
    return;
  }
  const report = applySeeds({ file: args.file, seedPath: args.seed, mode: args.mode });
  const label = args.mode === 'check' ? '缺失' : args.mode === 'dry-run' ? '将新增' : '已新增';
  process.stdout.write(`${label} ${report.added ?? report.missing} 条，合并 ${report.merged ?? 0} 条，共 ${report.total} 条种子 → ${args.file}\n`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) main();
