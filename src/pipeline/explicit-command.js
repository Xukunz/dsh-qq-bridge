// A policy/catalog match is not evidence of intent: arbitrary template text must be judged.
import { normalize } from '../router/catalog.js';
import { checkPolicy } from '../backend/policy.js';
export function isExplicitReadOnlyCommand(text, catalog, policy) {
  const raw = checkPolicy(text, policy);
  if (raw.code === 'PERMISSION_DENIED' || String(raw.reason ?? '').includes('不可见')) return false;
  const target = normalize(text);
  if (!target) return false;
  for (const item of catalog?.items ?? []) {
    if (item.readonly !== true) continue;
    const forms = [item.command, ...(item.aliases ?? [])].filter(s => typeof s === 'string' && s);
    const roles = catalog.rolesByDomain?.[item.domain] ?? catalog.roles ?? [];
    for (const form of forms) {
      const slots = [...form.matchAll(/\{([^{}]+)\}/g)].map(m => m[1]);
      if (!slots.length) {
        if (normalize(form) === target && (raw.allowed || checkPolicy(item.command, policy, item).allowed)) return true;
        continue;
      }
      // Only known role values have authoritative vocabulary today. New/ambiguous slots use the judge.
      if (!normalize(form.replace(/\{[^{}]+\}/g, '')) || slots.some(name => name !== 'role') || !Array.isArray(roles)) continue;
      for (const role of roles) {
        if (typeof role !== 'string' || !role) continue;
        if (normalize(form.replaceAll('{role}', role)) !== target) continue;
        const canonical = item.command.replaceAll('{role}', role);
        if (!canonical.includes('{') && checkPolicy(canonical, policy, item).allowed) return true;
      }
    }
  }
  return false;
}
