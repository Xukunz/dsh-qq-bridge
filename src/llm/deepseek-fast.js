// 轻量直连 DeepSeek / DashScope 客户端（零第三方依赖）：
// 1. DeepSeek Chat（deepseek-chat / DeepSeek 4.1 Flash）：供前置查词改写、涩图风纪兜底短评、术语提炼使用；
// 2. 阿里云百炼 DashScope Embeddings（text-embedding-v4）：供 RAG、表情包反向语境索引与 P2 风格库使用。
import fs from 'node:fs';
import path from 'node:path';

function parseEnvFile(filePath) {
  const out = {};
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of raw.split('\n')) {
      const s = line.trim();
      if (!s || s.startsWith('#') || !s.includes('=')) continue;
      const idx = s.indexOf('=');
      const k = s.slice(0, idx).trim();
      const v = s.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
      if (k && v) out[k] = v;
    }
  } catch { /* ignore */ }
  return out;
}

/** 从进程环境变量或仓库/桥接 .env 解析指定键（绝不写日志）。 */
export function resolveEnvKey(names, { env = process.env, cwd = process.cwd() } = {}) {
  const list = Array.isArray(names) ? names : [names];
  for (const name of list) {
    const direct = String(env?.[name] ?? '').trim();
    if (direct) return direct;
  }
  const candidates = [
    path.resolve(cwd, '.env'),
    path.resolve(cwd, '../.env'),
    path.resolve(cwd, '../../.env'),
    path.resolve(cwd, '../../../.env'),
    path.resolve(cwd, 'state/shared-config/.env'),
  ];
  for (const file of candidates) {
    const parsed = parseEnvFile(file);
    for (const name of list) {
      if (parsed[name]) return parsed[name];
    }
  }
  return '';
}

/**
 * 调用 DeepSeek 轻量快速聊天（默认 deepseek-chat，支持 JSON mode 与硬超时）。
 */
export async function callDeepSeekFast({
  system = '',
  prompt = '',
  jsonMode = false,
  temperature = 0.7,
  maxTokens = 400,
  timeoutMs = 8000,
  signal = null,
  model = 'deepseek-chat',
  apiKey = null,
  baseUrl = 'https://api.deepseek.com/v1',
  fetchImpl = globalThis.fetch,
} = {}) {
  const key = apiKey || resolveEnvKey(['DEEPSEEK_API_KEY']);
  if (!key) throw Object.assign(new Error('DEEPSEEK_API_KEY 未配置'), { code: 'DEEPSEEK_NO_KEY' });
  const timer = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timer]) : timer;
  const messages = [];
  if (system) messages.push({ role: 'system', content: String(system) });
  messages.push({ role: 'user', content: String(prompt) });
  const body = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
    ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
  };
  const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal: combined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw Object.assign(new Error(`DeepSeek HTTP ${res.status}: ${data?.error?.message ?? ''}`), { code: 'DEEPSEEK_HTTP_ERROR' });
  }
  const text = String(data?.choices?.[0]?.message?.content ?? '').trim();
  if (!text) throw Object.assign(new Error('DeepSeek 空回复'), { code: 'DEEPSEEK_EMPTY' });
  return text;
}

/**
 * 调用阿里云百炼 DashScope 兼容 Embeddings API（text-embedding-v4）。
 * 单次最多传 10 条（DashScope v4 batch 上限），内部自动分批。
 * @returns {Promise<number[][]>}
 */
export async function embedTextsDashScope(texts, {
  model = 'text-embedding-v4',
  dimensions = 512,
  apiKey = null,
  baseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  timeoutMs = 15000,
  signal = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const list = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? '').trim() || ' ');
  if (list.length === 0) return [];
  const key = apiKey || resolveEnvKey(['QWEN_API_KEY', 'DASHSCOPE_API_KEY']);
  if (!key) throw Object.assign(new Error('QWEN_API_KEY / DASHSCOPE_API_KEY 未配置'), { code: 'EMBED_NO_KEY' });
  const out = [];
  const BATCH = 10;
  for (let i = 0; i < list.length; i += BATCH) {
    const chunk = list.slice(i, i + BATCH);
    const timer = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timer]) : timer;
    const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, '')}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, input: chunk, dimensions, encoding_format: 'float' }),
      signal: combined,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw Object.assign(new Error(`DashScope Embedding HTTP ${res.status}: ${data?.error?.message ?? ''}`), { code: 'EMBED_HTTP_ERROR' });
    }
    const items = Array.isArray(data?.data) ? [...data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)) : [];
    if (items.length !== chunk.length) {
      throw Object.assign(new Error(`Embedding 返回条数不匹配: ${items.length} != ${chunk.length}`), { code: 'EMBED_MISMATCH' });
    }
    for (const item of items) out.push(item.embedding);
  }
  return out;
}

/** 稠密向量余弦相似度（数组）。 */
export function denseCosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i];
    const bv = b[i];
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}
