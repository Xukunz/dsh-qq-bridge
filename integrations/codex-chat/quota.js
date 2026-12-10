const quotaCode = 'CODEX_QUOTA_EXHAUSTED';
const providerQuotaCodes = new Set(['usage_limit_reached', 'quota_exceeded', 'insufficient_quota']);

function quotaError() {
  return Object.assign(new Error('Codex quota exhausted'), {code: quotaCode});
}

// 外部引擎（Codex / Claude / Gemini）额度耗尽或限流：同一套熔断与回退 DSH 语义。
export function isCodexQuotaError(error) {
  return error?.code === quotaCode || error?.code === 'CLAUDE_QUOTA_EXHAUSTED' || error?.code === 'GEMINI_QUOTA_EXHAUSTED';
}

function isQuotaFailure(error) {
  if (providerQuotaCodes.has(error?.code) || providerQuotaCodes.has(error?.type)) return true;
  // Codex 0.169 drops provider codes in turn.failed, retaining these CLI diagnostics.
  const message = error?.message;
  if (typeof message !== 'string') return false;
  return /^You['’]ve hit your usage limit(?:\.| for [^\n]+?\.)/u.test(message)
    || message === 'Quota exceeded. Check your plan and billing details.'
    || message.startsWith('Your workspace is out of credits.')
    || /^You hit your spend cap set (?:in|by the owner of) your workspace\./u.test(message);
}

// stdout is codex exec --json. Only a failed turn on a normal CLI error exit is
// evidence of exhaustion. Model replies, tools, stderr and retry events can echo input.
export function readCodexExecResult(processError, stdout) {
  const unavailable = () => new Error('Codex chat unavailable');
  if (processError && (processError.code !== 1 || processError.signal || processError.killed)) {
    throw unavailable();
  }
  let reply = '';
  let terminal;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { throw unavailable(); }
    if (event?.type === 'item.completed' && event.item?.type === 'agent_message') {
      reply = typeof event.item.text === 'string' ? event.item.text.trim() : '';
    } else if (event?.type === 'turn.failed' || event?.type === 'turn.completed') {
      terminal = event;
    }
  }
  if (processError && terminal?.type === 'turn.failed' && isQuotaFailure(terminal.error)) {
    throw quotaError();
  }
  if (processError || terminal?.type !== 'turn.completed' || !reply) throw unavailable();
  return reply;
}

export function createCodexQuotaCircuit({now = Date.now, initialDelayMs = 5 * 60_000, maxDelayMs = 30 * 60_000} = {}) {
  if (!Number.isSafeInteger(initialDelayMs) || initialDelayMs <= 0 ||
      !Number.isSafeInteger(maxDelayMs) || maxDelayMs < initialDelayMs) {
    throw new RangeError('Invalid Codex quota retry interval');
  }
  let nextDelayMs = initialDelayMs;
  let retryAt = null;
  let probing = false;
  let generation = 0;

  function isActive() {
    return probing || (retryAt !== null && now() < retryAt);
  }

  function clearCooldown() {
    nextDelayMs = initialDelayMs;
    retryAt = null;
  }

  async function run(operation) {
    if (isActive()) throw quotaError();
    const currentGeneration = generation;
    const probe = retryAt !== null;
    if (probe) probing = true;
    try {
      const result = await operation();
      if (probe) clearCooldown();
      return result;
    } catch (error) {
      // Several healthy turns may start concurrently. A late result from a turn
      // started before a cooldown must not re-open or prolong a recovered circuit.
      if (currentGeneration === generation && isCodexQuotaError(error)) {
        generation++;
        retryAt = now() + nextDelayMs;
        nextDelayMs = Math.min(maxDelayMs, nextDelayMs * 2);
      } else if (probe) {
        clearCooldown();
      }
      throw error;
    } finally {
      if (probe) probing = false;
    }
  }

  return {run, isActive, status: () => ({active: isActive(), retryAt: probing ? null : retryAt})};
}
