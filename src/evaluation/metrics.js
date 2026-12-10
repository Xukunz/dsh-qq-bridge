// Pure request-level aggregation. Input labels and observed delivery must come from separate evidence.
const EXPECTATIONS = new Set(['reply', 'silence', 'optional', 'disputed']);
const OUTCOMES = ['answered', 'clarified', 'silent', 'denied', 'backend-failed', 'send-failed', 'partial', 'unknown'];
const EXCLUSIONS = new Set(['cancelled', 'permission', 'backend-disabled', 'platform-unsupported']);
function invalid() { throw Object.assign(new Error('Invalid or duplicate request observation'), { code: 'INVALID_OBSERVATION' }); }

export function summarizeDecisions(records) {
  if (!Array.isArray(records)) invalid();
  const summary = {
    total: records.length,
    reply: { total: 0, correct: 0, rate: null },
    responses: { total: 0, delivered: 0, rate: null },
    unverifiedReplyCount: 0,
    silence: { total: 0, correct: 0, rate: null },
    optional: 0, disputed: 0, excluded: {},
    outcomes: Object.fromEntries(OUTCOMES.map(name => [name, 0])),
    queries: { total: 0, answered: 0, clarified: 0 },
    wrongActorCount: 0, unverifiedActorCount: 0,
  };
  const seen = new Set();
  for (const r of records) {
    if (!r || typeof r.requestId !== 'string' || !r.requestId.trim() || seen.has(r.requestId) ||
        !EXPECTATIONS.has(r.expectation) || !OUTCOMES.includes(r.outcome) || typeof r.deliveryConfirmed !== 'boolean' ||
        (r.excludedReason !== undefined && !EXCLUSIONS.has(r.excludedReason)) ||
        (r.query !== undefined && typeof r.query !== 'boolean') ||
        (r.semanticConfirmed !== undefined && typeof r.semanticConfirmed !== 'boolean') ||
        (r.expectedActor !== undefined && (typeof r.expectedActor !== 'string' || !r.expectedActor)) ||
        (r.actualActor !== undefined && (typeof r.actualActor !== 'string' || !r.actualActor)) ||
        (['answered', 'clarified'].includes(r.outcome) && !r.deliveryConfirmed) ||
        (['silent', 'send-failed', 'unknown'].includes(r.outcome) && r.deliveryConfirmed)) invalid();
    seen.add(r.requestId);
    summary.outcomes[r.outcome] += 1;
    const wrongActor = r.expectedActor !== undefined && r.actualActor !== undefined && r.expectedActor !== r.actualActor;
    const unverifiedActor = r.expectedActor !== undefined && r.actualActor === undefined;
    if (wrongActor) summary.wrongActorCount += 1;
    if (unverifiedActor) summary.unverifiedActorCount += 1;
    if (r.excludedReason !== undefined) {
      summary.excluded[r.excludedReason] = (summary.excluded[r.excludedReason] ?? 0) + 1;
      continue;
    }
    const attributable = !wrongActor && !unverifiedActor;
    if (r.expectation === 'reply') {
      summary.reply.total += 1;
      summary.responses.total += 1;
      if (r.deliveryConfirmed && attributable) {
        summary.responses.delivered += 1;
        // Independent review must establish a substantive answer or necessary clarification.
        if (['answered', 'clarified'].includes(r.outcome)) {
          if (r.semanticConfirmed === true) summary.reply.correct += 1;
          else if (r.semanticConfirmed === undefined) summary.unverifiedReplyCount += 1;
        }
      }
    } else if (r.expectation === 'silence') {
      summary.silence.total += 1;
      if (r.outcome === 'silent' && !r.deliveryConfirmed) summary.silence.correct += 1;
    } else {
      summary[r.expectation] += 1;
    }
    if (r.query && r.expectation !== 'disputed') {
      summary.queries.total += 1;
      if (r.deliveryConfirmed && attributable && r.semanticConfirmed === true) {
        if (r.outcome === 'answered') summary.queries.answered += 1;
        if (r.outcome === 'clarified') summary.queries.clarified += 1;
      }
    }
  }
  for (const name of ['reply', 'silence']) {
    const metric = summary[name];
    metric.rate = metric.total ? metric.correct / metric.total : null;
  }
  summary.responses.rate = summary.responses.total ? summary.responses.delivered / summary.responses.total : null;
  return summary;
}
