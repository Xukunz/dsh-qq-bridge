#!/usr/bin/env node
// 一次性清理长期记忆里的低价值事实（与写入闸门同一套规则）。
//
//   node scripts/prune-low-value-memory.mjs <state/social/memory.json>          # 只预览
//   node scripts/prune-low-value-memory.mjs <state/social/memory.json> --apply  # 备份后写回
//
// 必须在桥接服务停止时执行：运行中的进程持有内存状态，会覆盖这里的修改。
import fs from 'node:fs';
import path from 'node:path';
import {lowValueStoredFact} from '../src/social/memory-quality.js';
import {extractSocialClaims} from '../src/social/memory.js';

// 规则抽取写入的事实（自述的边界、likes/plays/wants/general 偏好）：按现行规则重抽一遍原句，
// 抽不出同一项就说明是旧规则误判（「可以找个地方」→允许主动、「现在可以烧角色了」→更正）。
function staleRuleFact(fact) {
  if (fact?.truthKind !== 'self-report' || !fact.text) return null;
  const rule = fact.category === 'boundary' || (fact.category === 'preference' && ['likes', 'plays', 'wants', 'general'].includes(fact.aspect));
  if (!rule) return null;
  const again = extractSocialClaims(fact.text);
  return again.some(c => c.category === fact.category && (c.aspect === fact.aspect || fact.aspect === 'general')) ? null : 'stale-rule-claim';
}

const [file, flag] = process.argv.slice(2);
if (!file || !path.isAbsolute(file)) {
  console.error('用法: prune-low-value-memory.mjs <memory.json 绝对路径> [--apply]');
  process.exit(2);
}
const raw = fs.readFileSync(file, 'utf8');
const state = JSON.parse(raw);
if (!Array.isArray(state.facts)) throw new Error('memory.json 缺少 facts 数组');
const reasons = {};
const kept = [];
for (const fact of state.facts) {
  const reason = lowValueStoredFact(fact) ?? staleRuleFact(fact);
  if (reason) reasons[reason] = (reasons[reason] ?? 0) + 1;
  else kept.push(fact);
}
const removedIds = new Set(state.facts.filter(f => !kept.includes(f)).map(f => f.id));
const derived = Array.isArray(state.derived) ? state.derived.filter(d => !(d.derivedFrom ?? []).some(id => removedIds.has(id))) : state.derived;
if (process.env.VERBOSE) for (const f of state.facts) if (!kept.includes(f)) console.log('-', f.category, f.aspect, f.text);
console.log(JSON.stringify({before: state.facts.length, after: kept.length, removed: removedIds.size, reasons, derivedRemoved: (state.derived?.length ?? 0) - (derived?.length ?? 0)}));
if (flag !== '--apply') process.exit(0);
const backup = `${file}.bak-before-quality-${new Date().toISOString().replace(/[:.]/g, '')}`;
fs.copyFileSync(file, backup);
fs.chmodSync(backup, 0o600);
const next = {...state, facts: kept, ...(Array.isArray(state.derived) ? {derived} : {}), savedAt: new Date().toISOString()};
const tmp = `${file}.tmp-${process.pid}`;
fs.writeFileSync(tmp, JSON.stringify(next), {mode: 0o600});
fs.renameSync(tmp, file);
console.log(JSON.stringify({applied: true, backup}));
