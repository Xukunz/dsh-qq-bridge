// Independent adaptation of the single/multi-value mechanism described in the
// companion plugin research. Unknown dimensions remain conservative single slots.
const MULTI = new Set(['likes', 'dislikes', 'plays', 'wants']);
const factual = f => ['self-report', 'confirmed'].includes(f.truthKind);
const live = f => ['active', 'conflicted'].includes(f.validity);
const norm = value => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s。！？!?，,、；;：:“”"'（）()]/g, '');
const sameScope = (a,b) => a.key === b.key && a.memberId === b.memberId && a.category === b.category;
export function preferenceMode(fact) {
  if (!MULTI.has(fact.aspect)) return 'single';
  if (/(?:我(?:只|仅|僅|唯独|唯獨)(?:喜欢|喜歡|爱|愛|讨厌|討厭|玩|想要)|\bonly\b)/i.test(fact.text)) return 'only';
  if (/(?:我最(?:喜欢|喜歡|爱|愛|讨厌|討厭)|\bfavou?rite\b)/i.test(fact.text)) return 'favorite';
  return 'multi';
}
export function preferencesConflict(a,b) {
  if (!sameScope(a,b) || a.category !== 'preference') return false;
  const equal = norm(a.value) === norm(b.value);
  if (a.aspect !== b.aspect) return equal && new Set([a.aspect,b.aspect]).size === 2
    && [a.aspect,b.aspect].every(aspect => ['likes','dislikes'].includes(aspect));
  if (equal) return false;
  const left = preferenceMode(a), right = preferenceMode(b);
  if (left === 'single' || right === 'single' || left === 'only' || right === 'only') return true;
  return left === 'favorite' && right === 'favorite';
}

// Rebuild only understood edges. An opaque/missing/cross-scope edge poisons its
// entire connected component: never turn absent evidence into certainty.
export function reconcilePreferences(facts, at = Date.now()) {
  const eligible = facts.filter(f => f.category === 'preference' && MULTI.has(f.aspect) && factual(f) && live(f) && (!f.expiresAt || f.expiresAt >= at));
  const byId = new Map(facts.map(f => [f.id,f])), allowed = new Set(eligible.map(f => f.id));
  const opaque = new Set();
  for (const f of eligible) for (const id of f.conflictIds ?? []) {
    const peer = byId.get(id);
    if (!peer || !sameScope(f,peer) || (live(peer) && !allowed.has(id))) opaque.add(f.id);
  }
  // Persisted graphs need not be symmetric. An opaque incoming reference is
  // still uncertainty; not having a reverse edge does not disprove it.
  for (const f of facts.filter(live)) for (const id of f.conflictIds ?? []) {
    if (allowed.has(id) && (!allowed.has(f.id) || !sameScope(f,byId.get(id)))) opaque.add(id);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const f of eligible) for (const id of f.conflictIds ?? []) {
      if (!allowed.has(id)) continue;
      if (opaque.has(f.id) !== opaque.has(id)) { opaque.add(f.id); opaque.add(id); changed = true; }
    }
  }
  const revisions = new Map();
  for (const f of eligible) {
    const actual = eligible.filter(g => g.id !== f.id && preferencesConflict(f,g)).map(g => g.id);
    const ids = [...new Set([...(opaque.has(f.id) ? f.conflictIds ?? [] : []), ...actual.sort()])].slice(0,64);
    const validity = ids.length || opaque.has(f.id) ? 'conflicted' : 'active';
    if (validity !== f.validity || JSON.stringify([...f.conflictIds].sort()) !== JSON.stringify([...ids].sort())) revisions.set(f.id,{...f,validity,conflictIds:ids});
  }
  return { facts: facts.map(f => revisions.get(f.id) ?? f), changedIds: [...revisions.keys()] };
}
