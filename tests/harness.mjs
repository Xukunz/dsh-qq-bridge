// 极简测试框架：零依赖，PASS/FAIL 明细 + 退出码语义。
// 约定：每个 tests/**/*.test.mjs 末尾 `await runAll()`；全绿退出码 0，任一失败非 0。
const registry = [];

export function test(name, fn) {
  registry.push({ name, fn });
}

export function ok(cond, message = 'expected truthy') {
  if (!cond) throw new Error(message);
}

export function eq(actual, expected, message = 'values differ') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${message}: expected ${b}, got ${a}`);
}

export function includes(haystack, needle, message = 'missing substring') {
  if (!String(haystack).includes(needle)) throw new Error(`${message}: ${JSON.stringify(String(haystack).slice(0, 200))} !⊃ ${JSON.stringify(needle)}`);
}

export function notIncludes(haystack, needle, message = 'unexpected substring') {
  if (String(haystack).includes(needle)) throw new Error(`${message}: found ${JSON.stringify(needle)}`);
}

export async function rejects(fn, codeOrPredicate, message = 'expected rejection') {
  let threw = null;
  try {
    await fn();
  } catch (err) {
    threw = err;
  }
  if (!threw) throw new Error(message);
  if (typeof codeOrPredicate === 'string' && threw.code !== codeOrPredicate) {
    throw new Error(`${message}: expected code ${codeOrPredicate}, got ${threw.code ?? threw.message}`);
  }
  if (typeof codeOrPredicate === 'function' && !codeOrPredicate(threw)) {
    throw new Error(`${message}: predicate failed (${threw.message})`);
  }
  return threw;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 轮询直到条件成立或超时（避免固定 sleep 造成的偶发失败）。 */
export async function waitFor(fn, { timeoutMs = 3000, intervalMs = 20, message = 'condition not met' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > deadline) throw new Error(`timeout: ${message}`);
    await sleep(intervalMs);
  }
}

export async function runAll() {
  let passed = 0;
  const failures = [];
  for (const { name, fn } of registry) {
    try {
      await fn();
      passed += 1;
      process.stdout.write(`PASS ${name}\n`);
    } catch (err) {
      failures.push({ name, error: err });
      process.stdout.write(`FAIL ${name}\n     ${err?.message ?? err}\n`);
    }
  }
  process.stdout.write(`\n${passed}/${registry.length} passed${failures.length ? `, ${failures.length} FAILED` : ''}\n`);
  const code = failures.length > 0 ? 1 : 0;
  // 显式退出：用例跑完后连接池/定时器可能仍让事件循环存活（undici keep-alive 可挂几分钟），
  // 不退出会让 `timeout` 把"全绿"的用例判成失败。清理工作由各用例的 finally 负责。
  process.exit(code);
}
