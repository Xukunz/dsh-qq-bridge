// Gemini 4 引擎：与 Codex / Claude 同一调用形状 run({input, system?, body?, images, model, effort, signal, timeout}) → 文本。
//
// 两种后端：
//   · subscription：通过本机 Antigravity CLI（`agy`）调用，使用本机已登录的 Antigravity 订阅。
//     隔离运行：在一次性临时目录里调用 `agy --input-format stream-json --output-format stream-json --disable-slash-commands`，
//     纯文本回合拒绝全部工具，含图片回合仅允许 `read_file(.)` 读取当前临时目录内的图片文件。
//   · api：直接 HTTP 调 Google Gemini REST API（v1beta generateContent），按量计费，需要 GEMINI_API_KEY
//     （环境变量或控制台写入的 0600 凭据文件）；可选 GOOGLE_GEMINI_BASE_URL 指向自定义兼容端点。
//
// 额度耗尽/限流统一抛 code=GEMINI_QUOTA_EXHAUSTED，接入外部引擎熔断器与「额度耗尽时回退 DSH」。
import {stripReasoningPreamble} from '../../src/pipeline/reply-guard.js';
import {spawn} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import fs from 'node:fs';
import {tmpdir, homedir} from 'node:os';
import path from 'node:path';

export const GEMINI_MODELS = Object.freeze({
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
});

export const GEMINI_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh']);
export const GEMINI_BACKENDS = Object.freeze(['auto', 'subscription', 'api']);
export const GEMINI_BUDGET_PERIODS = Object.freeze(['daily', 'monthly', 'total']);
/** 官方 Gemini Developer API 标准付费层单价（美元 / 100 万 tokens；思考 token 按输出单价计费）。 */
export const GEMINI_PRICING_USD_PER_1M = Object.freeze({
  'gemini-4-neon': Object.freeze({input: 3.00, cachedInput: 0.15, output: 15.00}),
  'gemini-4-carbon': Object.freeze({input: 4.00, cachedInput: 0.20, output: 20.00}),
  'gemini-4-hydrogen': Object.freeze({input: 1.50, cachedInput: 0.075, output: 7.50}),
});

export function estimateGeminiCostUsd(model, usage) {
  if (Number.isFinite(Number(usage?.cost_usd)) && Number(usage.cost_usd) >= 0) return Number(usage.cost_usd);
  const rate = GEMINI_PRICING_USD_PER_1M[model] ?? GEMINI_PRICING_USD_PER_1M['gemini-4-carbon'];
  const input = Math.max(0, Number(usage?.input_tokens) || 0);
  const cached = Math.min(input, Math.max(0, Number(usage?.cached_input_tokens) || 0));
  const uncachedInput = Math.max(0, input - cached);
  const billedOutput = Math.max(0, Number(usage?.output_tokens) || 0) + Math.max(0, Number(usage?.thinking_tokens) || 0);
  const usd = (uncachedInput * rate.input + cached * rate.cachedInput + billedOutput * rate.output) / 1_000_000;
  return Math.round(usd * 1e6) / 1e6;
}

export const GEMINI_MODEL_EFFORTS = Object.freeze({
  'gemini-4-neon': Object.freeze(['low', 'medium', 'high', 'xhigh']),
  'gemini-4-carbon': Object.freeze(['low', 'medium', 'high']),
  'gemini-4-hydrogen': Object.freeze(['low', 'medium', 'high', 'xhigh']),
});

export const GEMINI_QUOTA_CODE = 'GEMINI_QUOTA_EXHAUSTED';

const DEFAULT_SYSTEM = '按用户消息里的要求完成任务，只输出要求的内容，不要解释。';
const EXTENSIONS = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
});

// ── 凭据：环境变量优先（GEMINI_API_KEY / GOOGLE_API_KEY），其次控制台写入的 0600 凭据文件 ──
export function createGeminiCredentials({file, env = process.env, fsImpl = fs} = {}) {
  const read = () => {
    const direct = String(env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY ?? '').trim();
    if (direct) return {key: direct, source: 'env'};
    if (!file) return {key: '', source: null};
    try {
      const key = String(JSON.parse(fsImpl.readFileSync(file, 'utf8'))?.apiKey ?? '').trim();
      return key ? {key, source: 'console'} : {key: '', source: null};
    } catch { return {key: '', source: null}; }
  };
  return {
    apiKey: () => read().key,
    status: () => {
      const {key, source} = read();
      return {configured: Boolean(key), source, hint: key ? key.slice(0, 6) + '…' + key.slice(-4) : null};
    },
    save(apiKey) {
      if (!file) throw unavailable('未配置凭据文件路径');
      const key = String(apiKey ?? '').trim();
      if (key && !/^[A-Za-z0-9._\-]{20,300}$/.test(key)) {
        throw Object.assign(new Error('Gemini API 密钥格式不对（需 20–300 位，支持 AQ. / AIza 等字母、数字、点号、下划线或短横线）'), {code: 'BAD_BEHAVIOR'});
      }
      fsImpl.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
      const tmp = file + '.tmp';
      fsImpl.writeFileSync(tmp, JSON.stringify(key ? {apiKey: key, savedAt: new Date().toISOString()} : {}), {mode: 0o600});
      fsImpl.renameSync(tmp, file);
      return this.status();
    },
  };
}

function quotaError(detail) {
  return Object.assign(new Error('Gemini（Antigravity）额度已用尽或被限流' + (detail ? '：' + detail : '')), {code: GEMINI_QUOTA_CODE});
}
function unavailable(detail) {
  return Object.assign(new Error('Gemini（Antigravity）暂不可用' + (detail ? '：' + detail : '')), {code: 'GEMINI_UNAVAILABLE'});
}
export function isGeminiQuotaError(error) {
  return error?.code === GEMINI_QUOTA_CODE;
}

/** 将模型基名 + 思考强度解析为 `agy models` 中的具体 slug（Carbon 不支持 xhigh 时降档到 high；已下线的 Argon 自动迁移到 Carbon）。 */
export function resolveGeminiSlug(model, effort = 'medium') {
  const canonical = model === 'gemini-4-argon' ? 'gemini-4-carbon' : model;
  if (!Object.hasOwn(GEMINI_MODELS, canonical)) throw unavailable('无效模型 ' + model);
  if (!GEMINI_EFFORTS.includes(effort)) throw unavailable('无效思考强度 ' + effort);
  const supported = GEMINI_MODEL_EFFORTS[canonical];
  const effectiveEffort = supported.includes(effort) ? effort : supported.at(-1);
  return {slug: `${canonical}-${effectiveEffort}`, effort: effectiveEffort, model: canonical};
}

function buildSettings(hasImages) {
  const deny = ['command(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'];
  if (!hasImages) deny.push('read_file(*)');
  return JSON.stringify({
    allowNonWorkspaceAccess: false,
    permissions: hasImages ? {allow: ['read_file(.)'], deny} : {deny},
  });
}

function buildPrompt({input, system, body}, imageNames) {
  const sys = system ? String(system) : DEFAULT_SYSTEM;
  const user = system ? String(body ?? input ?? '') : String(input ?? '');
  const guard = imageNames.length
    ? [
      '【运行约束】你正在执行单轮回复任务，不是代码助手。',
      `当前工作目录包含本次附带的 ${imageNames.length} 张图片：${imageNames.join('、')}。`,
      '请先调用 view_file/read_file 查看这些图片再回答；禁止调用其他任何工具；回复中绝不要出现文件名、路径或 Markdown 文件链接（例如 [img-0.png](file://...)），直接输出最终回复正文。',
    ].join('\n')
    : '【运行约束】你正在执行单轮纯文本回复任务，不是代码助手。禁止调用任何工具、禁止提及文件或输出 Markdown 链接，直接严格按以下规则输出最终正文。';
  return [guard, sys, user].filter(Boolean).join('\n\n');
}

/** 去掉模型偶尔按 Antigravity 习惯带出的临时图片 file:// Markdown 链接。 */
export function stripTempFileLinks(text, dir = '') {
  let out = String(text ?? '');
  // 去掉形如 `[img-0.png](file:///tmp/qq-gemini-.../img-0.png)` 的临时文件链接
  out = out.replace(/\[([^\]]*?img-\d+\.[a-z]+[^\]]*)\]\(file:\/\/[^)]+\)\s*/giu, '');
  if (dir) {
    const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\[[^\\]]+\\]\\(file://${escaped}[^)]*\\)\\s*`, 'giu'), '');
    out = out.replace(new RegExp(`file://${escaped}[^\\s)]*`, 'giu'), '');
  }
  return out.trim();
}

const LIMIT_TEXT = /quota|rate.?limit|resource.?exhausted|usage limit|hit your limit|limit reached|overloaded|too many requests|out of credits|insufficient.?credits|429|529|额度|限流/i;
const REFUSAL_TEXT = /content.?policy|safety.?filter|blocked.?by.?safety|refus/i;

/** 解析 `agy --output-format stream-json` NDJSON 输出。 */
export function readGeminiStream({out, err = '', code, sig}, onUsage = () => {}) {
  let result = null;
  const stepText = new Map();
  let lastStepIndex = -1;
  for (const raw of String(out ?? '').split('\n')) {
    if (!raw.trim()) continue;
    let event;
    try { event = JSON.parse(raw); } catch { continue; }
    if (event?.event === 'result' && event.result) result = event.result;
    if (event?.event === 'step_update' && event.step_update?.step_type === 'agent_response') {
      const idx = Number(event.step_update.step_index ?? 0);
      const delta = typeof event.step_update.text_delta === 'string' ? event.step_update.text_delta : '';
      if (delta) {
        stepText.set(idx, (stepText.get(idx) ?? '') + delta);
        if (idx >= lastStepIndex) lastStepIndex = idx;
      }
    }
  }
  const errText = String(err ?? '').trim();
  if (!result) {
    if (LIMIT_TEXT.test(errText)) throw quotaError(errText.slice(0, 120));
    throw unavailable(sig ? '超时' : (errText ? errText.slice(0, 120) : 'CLI 退出码 ' + code));
  }
  if (result.usage) onUsage(result.usage);
  if (result.status !== 'SUCCESS') {
    const detail = String(result.error ?? errText ?? result.status ?? '').trim();
    if (LIMIT_TEXT.test(detail)) throw quotaError(detail.slice(0, 120));
    if (REFUSAL_TEXT.test(detail)) return '<SILENCE>';
    throw unavailable(detail.slice(0, 120) || result.status);
  }
  const fallback = lastStepIndex >= 0 ? String(stepText.get(lastStepIndex) ?? '').trim() : '';
  const text = (typeof result.response === 'string' ? result.response.trim() : '') || fallback;
  if (!text) throw unavailable('空回复');
  return text;
}

export function createGeminiCli({
  cliPath = path.join(homedir(), '.local/bin/agy'),
  onUsage = () => {},
  spawnImpl = spawn,
  diagnosticsDir = null,
} = {}) {
  return async function run({input, system, body, images = [], model = 'gemini-4-neon', effort = 'medium', signal, timeout = 120000}) {
    const {slug} = resolveGeminiSlug(model, effort);
    const dir = await mkdtemp(path.join(tmpdir(), 'qq-gemini-'));
    try {
      const imageNames = [];
      for (const [index, image] of (images ?? []).entries()) {
        const ext = EXTENSIONS[image?.mime];
        if (!ext || !image?.data) throw unavailable('不支持的图片');
        const name = `img-${index}.${ext}`;
        await writeFile(path.join(dir, name), image.data, {mode: 0o600});
        imageNames.push(name);
      }
      const prompt = buildPrompt({input, system, body}, imageNames);
      const args = [
        '--model', slug,
        '--mode', 'default',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--disable-slash-commands',
        '--settings', buildSettings(imageNames.length > 0),
      ];
      const line = JSON.stringify({event: 'user', message: {content: prompt}});
      const cliDir = path.dirname(cliPath);
      const pathEnv = cliDir && cliDir !== '.' ? `${cliDir}:/usr/bin:/bin` : '/usr/bin:/bin';
      const stream = await new Promise((resolve, reject) => {
        const child = spawnImpl(cliPath, args, {
          cwd: dir, signal, timeout, killSignal: 'SIGKILL',
          env: {HOME: homedir(), PATH: pathEnv, LANG: 'C.UTF-8'},
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let out = '', err = '', outSize = 0, errSize = 0;
        child.stdout.on('data', chunk => {
          outSize += chunk.length;
          if (outSize > 4 * 1024 * 1024) child.kill('SIGKILL');
          else out += chunk;
        });
        child.stderr.on('data', chunk => {
          errSize += chunk.length;
          if (errSize <= 64 * 1024) err += chunk;
        });
        child.on('error', error => reject(signal?.aborted ? error : unavailable(error.code === 'ENOENT' ? '本机没有 agy 命令' : error.message)));
        child.on('close', (code, sig) => resolve({out, err, code, sig}));
        child.stdin.on('error', () => {});
        child.stdin.end(line + '\n');
      });
      const raw = readGeminiStream(stream, usage => onUsage(usage, slug));
      const text = imageNames.length ? stripTempFileLinks(raw, dir) : raw;
      if (!text) throw unavailable('空回复');
      if (diagnosticsDir && stripReasoningPreamble(text).stripped) saveDiagnostics(diagnosticsDir, slug, stream.out);
      return text;
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  };
}

function saveDiagnostics(dir, slug, out) {
  try {
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const file = path.join(dir, `gemini-${new Date().toISOString().replace(/[:.]/g, '')}-${slug}.jsonl`);
    fs.writeFileSync(file, String(out ?? '').slice(0, 512 * 1024), {mode: 0o600});
    const old = fs.readdirSync(dir).filter((f) => f.startsWith('gemini-')).sort();
    for (const f of old.slice(0, Math.max(0, old.length - 10))) fs.rmSync(path.join(dir, f), {force: true});
  } catch { /* 诊断失败不影响回复 */ }
}

const clamp01 = v => Math.max(0, Math.min(1, Number(v)));

function parseResetSeconds(raw) {
  if (!raw) return null;
  const ms = Date.parse(String(raw));
  // 1970-01-01T00:00:00Z 表示窗口尚未使用、无重置倒计时
  if (!Number.isFinite(ms) || ms < 946684800000) return null;
  return Math.floor(ms / 1000);
}

/**
 * 解析 `agy -p /usage --output-format json` 的输出，提取 Gemini Models 的 5 小时与 7 天额度窗口。
 * 返回与 Claude `subscriptionLimit` 同构的 `{status, windows: {five_hour?, seven_day?}}` 或 null。
 */
export function parseGeminiUsageQuota(stdout) {
  const raw = String(stdout ?? '').trim();
  if (!raw) return null;
  let parsed = null;
  for (const line of raw.split('\n').reverse()) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try { parsed = JSON.parse(t); break; } catch { /* ignore */ }
  }
  const groups = parsed?.command?.data?.groups;
  if (!Array.isArray(groups) || !groups.length) return null;
  const geminiGroup = groups.find(g => /gemini/i.test(String(g?.name ?? '')))
    ?? groups.find(g => Array.isArray(g?.buckets) && g.buckets.some(b => /^gemini-/i.test(String(b?.id ?? ''))));
  if (!geminiGroup || !Array.isArray(geminiGroup.buckets)) return null;

  const byKey = {};
  for (const b of geminiGroup.buckets) {
    if (!b || typeof b !== 'object') continue;
    const win = String(b.window ?? '').toLowerCase();
    const id = String(b.id ?? '').toLowerCase();
    const name = String(b.name ?? '').toLowerCase();
    const key = (win === '5h' || id.includes('5h') || name.includes('five hour')) ? 'five_hour'
      : (win === 'weekly' || id.includes('weekly') || name.includes('weekly')) ? 'seven_day'
      : null;
    if (!key) continue;
    const remNum = Number(b.remaining_fraction);
    if (!Number.isFinite(remNum)) continue;
    const remaining = clamp01(remNum);
    const utilization = clamp01(1 - remaining);
    byKey[key] = {
      utilization,
      remaining,
      resetsAt: parseResetSeconds(b.reset_time),
      status: remaining <= 0 ? 'rejected' : 'allowed',
    };
  }
  const windows = {};
  if (byKey.five_hour) windows.five_hour = byKey.five_hour;
  if (byKey.seven_day) windows.seven_day = byKey.seven_day;
  if (!Object.keys(windows).length) return null;
  const rejected = Object.values(windows).some(w => w.status === 'rejected');
  return {status: rejected ? 'rejected' : 'allowed', windows};
}

/** 调用 `agy -p /usage --output-format json` 拉取本机 Antigravity 订阅额度快照。 */
export function createGeminiQuotaFetcher({
  cliPath = path.join(homedir(), '.local/bin/agy'),
  spawnImpl = spawn,
  timeoutMs = 15000,
} = {}) {
  return async function fetchQuota() {
    const cliDir = path.dirname(cliPath);
    const pathEnv = cliDir && cliDir !== '.' ? `${cliDir}:/usr/bin:/bin` : '/usr/bin:/bin';
    const out = await new Promise((resolve, reject) => {
      const child = spawnImpl(cliPath, ['-p', '/usage', '--output-format', 'json'], {
        cwd: tmpdir(),
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        env: {HOME: homedir(), PATH: pathEnv, LANG: 'C.UTF-8'},
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '', size = 0;
      child.stdout.on('data', chunk => {
        size += chunk.length;
        if (size > 512 * 1024) child.kill('SIGKILL');
        else stdout += chunk;
      });
      child.stderr.on('data', () => {});
      child.on('error', reject);
      child.on('close', () => resolve(stdout));
    });
    return parseGeminiUsageQuota(out);
  };
}

// ── API 后端：直接 HTTP 调 Google Gemini REST API（零第三方依赖）──
const DEFAULT_API_BASE = 'https://generativelanguage.googleapis.com';
const BLOCKED_REASONS = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'RECITATION', 'BLOCKLIST', 'SPII', 'BLOCKED_REASON_UNSPECIFIED']);
const DEFAULT_SAFETY_SETTINGS = Object.freeze([
  {category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH'},
  {category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH'},
  {category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH'},
  {category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH'},
]);

export function createGeminiApi({
  apiKey,
  onUsage = () => {},
  fetchImpl = globalThis.fetch,
  baseUrl = process.env.GOOGLE_GEMINI_BASE_URL || DEFAULT_API_BASE,
} = {}) {
  const root = String(baseUrl || DEFAULT_API_BASE).replace(/\/+$/u, '');
  return async function run({input, system, body, images = [], model = 'gemini-4-neon', effort = 'medium', signal, timeout = 120000, jsonSchema = null, safetySettings = DEFAULT_SAFETY_SETTINGS}) {
    const {effort: thinkingLevel, model: canonicalModel} = resolveGeminiSlug(model, effort);
    const key = apiKey();
    if (!key) throw unavailable('没有配置 Gemini API 密钥');
    const sys = system ? String(system) : DEFAULT_SYSTEM;
    const text = system ? String(body ?? input ?? '') : String(input ?? '');
    const parts = [];
    for (const image of images ?? []) {
      if (!Object.hasOwn(EXTENSIONS, image?.mime) || !image?.data) throw unavailable('不支持的图片');
      parts.push({inlineData: {mimeType: image.mime, data: Buffer.from(image.data).toString('base64')}});
    }
    parts.push({text});
    const generationConfig = {
      maxOutputTokens: 16000,
      thinkingConfig: {thinkingLevel, includeThoughts: false},
      ...(jsonSchema ? {responseMimeType: 'application/json', responseSchema: jsonSchema} : {}),
    };
    const payload = {
      systemInstruction: {parts: [{text: sys}]},
      contents: [{role: 'user', parts}],
      generationConfig,
      ...(Array.isArray(safetySettings) && safetySettings.length ? {safetySettings} : {}),
    };
    const url = `${root}/v1beta/models/${encodeURIComponent(canonicalModel)}:generateContent`;
    const headers = {'content-type': 'application/json', 'x-goog-api-key': key};
    const timer = AbortSignal.timeout(timeout);
    const combined = signal ? AbortSignal.any([signal, timer]) : timer;
    let res, data;
    try {
      res = await fetchImpl(url, {method: 'POST', headers, body: JSON.stringify(payload), signal: combined});
      data = await res.json().catch(() => null);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw unavailable(timer.aborted ? '超时' : '连接失败：' + String(error?.message ?? error).slice(0, 80));
    }
    if (!res.ok) {
      const errMsg = String(data?.error?.message ?? '').trim();
      const errStatus = String(data?.error?.status ?? '').trim();
      if (res.status === 429 || res.status === 503 || errStatus === 'RESOURCE_EXHAUSTED' || LIMIT_TEXT.test(errMsg)) {
        throw quotaError(errStatus || res.status);
      }
      if (res.status === 401 || res.status === 403 || /api.?key/i.test(errMsg)) {
        throw unavailable('API 密钥无效或无权限');
      }
      throw unavailable('HTTP ' + res.status + (errMsg ? '：' + errMsg.slice(0, 80) : ''));
    }
    if (data?.usageMetadata) {
      onUsage({
        input_tokens: data.usageMetadata.promptTokenCount ?? null,
        cached_input_tokens: data.usageMetadata.cachedContentTokenCount ?? 0,
        output_tokens: data.usageMetadata.candidatesTokenCount ?? null,
        thinking_tokens: data.usageMetadata.thoughtsTokenCount ?? null,
        total_tokens: data.usageMetadata.totalTokenCount ?? null,
      }, `${canonicalModel}-${thinkingLevel} (api)`, canonicalModel);
    }
    if (data?.promptFeedback?.blockReason) return '<SILENCE>';
    const candidate = Array.isArray(data?.candidates) ? data.candidates[0] : null;
    if (candidate?.finishReason && BLOCKED_REASONS.has(candidate.finishReason)) return '<SILENCE>';
    const reply = (candidate?.content?.parts ?? [])
      .filter(p => p && !p.thought && typeof p.text === 'string')
      .map(p => p.text)
      .join('')
      .trim();
    if (!reply) throw unavailable(candidate?.finishReason === 'MAX_TOKENS' ? '输出被截断' : '空回复');
    return reply;
  };
}

// ── Gemini API 费用账本：按官方模型单价折算美元费用，按自然日 / 自然月 / 累计持久化统计，达限自动回退 Antigravity ──
function localPeriodKeys(ms) {
  const d = new Date(ms);
  const y = String(d.getFullYear());
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return {daily: `${y}-${m}-${day}`, monthly: `${y}-${m}`, total: 'total'};
}

export function createGeminiApiUsage({file, fsImpl = fs, now = Date.now} = {}) {
  const emptyBucket = () => ({costUsd: 0, calls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, thinkingTokens: 0, totalTokens: 0, updatedAt: null});
  let store = {buckets: {}};
  if (file) {
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed.buckets === 'object' && parsed.buckets) store = {buckets: {...parsed.buckets}};
    } catch { /* 首次运行或文件损坏时从空账本开始 */ }
  }
  const persist = () => {
    if (!file) return;
    try {
      const dailyKeys = Object.keys(store.buckets).filter(k => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort();
      for (const old of dailyKeys.slice(0, Math.max(0, dailyKeys.length - 40))) delete store.buckets[old];
      const monthlyKeys = Object.keys(store.buckets).filter(k => /^\d{4}-\d{2}$/.test(k)).sort();
      for (const old of monthlyKeys.slice(0, Math.max(0, monthlyKeys.length - 15))) delete store.buckets[old];
      fsImpl.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
      const tmp = file + '.tmp';
      fsImpl.writeFileSync(tmp, JSON.stringify(store), {mode: 0o600});
      fsImpl.renameSync(tmp, file);
    } catch { /* 落盘失败不影响正常聊天 */ }
  };
  return {
    record(usage, model = 'gemini-4-neon') {
      const ts = now();
      const keys = localPeriodKeys(ts);
      const input = Math.max(0, Number(usage?.input_tokens) || 0);
      const cached = Math.min(input, Math.max(0, Number(usage?.cached_input_tokens) || 0));
      const output = Math.max(0, Number(usage?.output_tokens) || 0);
      const thinking = Math.max(0, Number(usage?.thinking_tokens) || 0);
      const total = Math.max(0, Number(usage?.total_tokens) || (input + output + thinking));
      const cost = estimateGeminiCostUsd(model, usage);
      for (const k of [keys.daily, keys.monthly, keys.total]) {
        const b = store.buckets[k] ?? emptyBucket();
        store.buckets[k] = {
          costUsd: Math.round(((Number(b.costUsd) || 0) + cost) * 1e6) / 1e6,
          calls: (Number(b.calls) || 0) + 1,
          inputTokens: (Number(b.inputTokens) || 0) + input,
          cachedInputTokens: (Number(b.cachedInputTokens) || 0) + cached,
          outputTokens: (Number(b.outputTokens) || 0) + output,
          thinkingTokens: (Number(b.thinkingTokens) || 0) + thinking,
          totalTokens: (Number(b.totalTokens) || 0) + total,
          updatedAt: ts,
        };
      }
      persist();
    },
    snapshot({period = 'daily', budgetUsd = 0} = {}) {
      const p = GEMINI_BUDGET_PERIODS.includes(period) ? period : 'daily';
      const periodKey = localPeriodKeys(now())[p];
      const b = store.buckets[periodKey] ?? emptyBucket();
      const costUsd = Math.round((Number(b.costUsd) || 0) * 1e6) / 1e6;
      const limitUsd = Math.max(0, Number(budgetUsd) || 0);
      const exceeded = limitUsd > 0 && costUsd >= limitUsd;
      return {
        period: p,
        periodKey,
        costUsd,
        budgetUsd: limitUsd,
        remainingUsd: limitUsd > 0 ? Math.max(0, Math.round((limitUsd - costUsd) * 1e6) / 1e6) : null,
        calls: Number(b.calls) || 0,
        inputTokens: Number(b.inputTokens) || 0,
        outputTokens: Number(b.outputTokens) || 0,
        thinkingTokens: Number(b.thinkingTokens) || 0,
        totalTokens: Number(b.totalTokens) || 0,
        exceeded,
        updatedAt: b.updatedAt ?? null,
      };
    },
    reset(period = 'daily') {
      const p = GEMINI_BUDGET_PERIODS.includes(period) ? period : 'daily';
      const periodKey = localPeriodKeys(now())[p];
      delete store.buckets[periodKey];
      persist();
    },
  };
}

/**
 * Gemini 4 引擎封装：按控制台设置选择后端（auto = 配了 API 密钥走 API，否则走本机 Antigravity 订阅；
 * 若配置了 API 费用限额且当前周期已达限额，则自动回退回本机 Antigravity 订阅）。
 * @returns {{run:Function, backend:()=>'subscription'|'api', refreshQuota:Function, resetApiUsage:Function, status:()=>object}}
 */
export function createGeminiEngine({
  settings,
  credentials,
  usageTracker,
  cliPath,
  cli,
  api,
  quotaFetcher,
  diagnosticsDir,
  quotaTtlMs = 60_000,
  now = Date.now,
} = {}) {
  const resolvedCli = cliPath ?? path.join(homedir(), '.local/bin/agy');
  const tracker = usageTracker ?? createGeminiApiUsage({now});
  let lastUsage = null, lastSlug = null, lastObservedAt = 0;
  let lastLimit = null, inflightQuota = null;
  let pendingApiUsage = null, pendingApiModel = null;
  const recordUsage = (usage, slug) => {
    lastUsage = usage;
    lastSlug = slug;
    lastObservedAt = now();
  };
  const recordApiUsage = (usage, slug, model) => {
    recordUsage(usage, slug);
    pendingApiUsage = usage;
    pendingApiModel = model;
  };
  const subscription = cli ?? createGeminiCli({
    cliPath: resolvedCli,
    diagnosticsDir,
    onUsage: recordUsage,
  });
  const metered = api ?? createGeminiApi({
    apiKey: () => credentials?.apiKey?.() ?? '',
    onUsage: recordApiUsage,
  });
  const fetchQuota = quotaFetcher !== undefined
    ? quotaFetcher
    : (cli ? null : createGeminiQuotaFetcher({cliPath: resolvedCli}));

  const budget = () => {
    const s = settings?.() ?? {};
    return tracker.snapshot({
      period: s.geminiApiBudgetPeriod ?? 'daily',
      budgetUsd: s.geminiApiBudgetUsd ?? 0,
    });
  };
  const wantedBackend = () => {
    const chosen = settings?.()?.geminiBackend ?? 'auto';
    if (chosen === 'api' || chosen === 'subscription') return chosen;
    return credentials?.apiKey?.() ? 'api' : 'subscription';
  };
  const backend = () => {
    const wanted = wantedBackend();
    if (wanted === 'api' && budget().exceeded) return 'subscription';
    return wanted;
  };

  async function refreshQuota({force = false} = {}) {
    if (!fetchQuota) return lastLimit;
    if (!force && lastLimit && now() - lastLimit.observedAt < quotaTtlMs) return lastLimit;
    if (inflightQuota) return inflightQuota;
    inflightQuota = (async () => {
      try {
        const parsed = await fetchQuota();
        if (parsed?.windows && Object.keys(parsed.windows).length) {
          lastLimit = {...parsed, observedAt: now()};
        }
      } catch { /* 额度查询失败不影响正常聊天 */ }
      finally { inflightQuota = null; }
      return lastLimit;
    })();
    return inflightQuota;
  }

  const status = () => {
    const wanted = wantedBackend();
    const apiUsage = budget();
    const budgetFallbackActive = wanted === 'api' && apiUsage.exceeded;
    return {
      backend: budgetFallbackActive ? 'subscription' : wanted,
      budgetFallbackActive,
      apiUsage,
      cliInstalled: fs.existsSync(resolvedCli),
      apiKey: credentials?.status?.() ?? {configured: false, source: null, hint: null},
      lastSlug,
      lastUsage: lastUsage ? {
        inputTokens: lastUsage.input_tokens ?? null,
        outputTokens: lastUsage.output_tokens ?? null,
        thinkingTokens: lastUsage.thinking_tokens ?? null,
        totalTokens: lastUsage.total_tokens ?? null,
      } : null,
      observedAt: lastObservedAt || null,
      subscriptionLimit: lastLimit ? {...lastLimit, windows: {...lastLimit.windows}} : null,
    };
  };

  return {
    backend,
    async run(input) {
      const mode = backend();
      if (mode === 'api') {
        pendingApiUsage = null;
        pendingApiModel = null;
        const reply = await metered(input);
        const model = pendingApiModel ?? input?.model ?? settings?.()?.geminiModel ?? 'gemini-4-neon';
        tracker.record(pendingApiUsage ?? {input_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0}, model);
        pendingApiUsage = null;
        pendingApiModel = null;
        return reply;
      }
      try {
        return await subscription(input);
      } finally {
        refreshQuota({force: true}).catch(() => {});
      }
    },
    refreshQuota,
    resetApiUsage() {
      const p = settings?.()?.geminiApiBudgetPeriod ?? 'daily';
      tracker.reset(p);
      return status();
    },
    status,
  };
}
