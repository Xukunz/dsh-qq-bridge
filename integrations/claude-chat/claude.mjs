// Claude 引擎：与 Codex 同一调用形状 run({input, system?, body?, images, model, effort, signal, timeout}) → 文本。
//
// 两种后端：
//   · subscription：调用本机 Claude Code CLI（`claude -p`），使用这台机器上已登录的 Claude 订阅。
//     隔离运行：不给任何内置工具（--tools ""）、不加载 MCP / 斜杠命令 / 用户设置来源、不保存会话，
//     人设整体替换系统提示词，在一次性临时目录里运行。与本机 Claude Code 共用同一份订阅额度。
//   · api：直接 HTTP 调 Anthropic Messages API，按量计费，需要 ANTHROPIC_API_KEY（环境变量或控制台写入的凭据文件）。
//
// 额度/限流（订阅额度用尽、HTTP 429、529 过载）统一抛 code=CLAUDE_QUOTA_EXHAUSTED，
// 交给外部引擎熔断器与「额度耗尽时回退 DSH」处理；其它失败抛普通错误（聊天模型暂不可用）。
import {stripReasoningPreamble} from '../../src/pipeline/reply-guard.js';
import {spawn} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import fs from 'node:fs';
import {tmpdir, homedir} from 'node:os';
import path from 'node:path';

export const CLAUDE_MODELS = Object.freeze({
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude-haiku-5-5': 'Claude Haiku 5.5',
});
export const CLAUDE_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
export const CLAUDE_BACKENDS = Object.freeze(['auto', 'subscription', 'api']);
export const CLAUDE_QUOTA_CODE = 'CLAUDE_QUOTA_EXHAUSTED';

const DEFAULT_SYSTEM = '按用户消息里的要求完成任务，只输出要求的内容，不要解释。';
const MEDIA = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

function quotaError(detail) {
  return Object.assign(new Error('Claude 额度已用尽或被限流' + (detail ? '：' + detail : '')), {code: CLAUDE_QUOTA_CODE});
}
function unavailable(detail) {
  return Object.assign(new Error('Claude 暂不可用' + (detail ? '：' + detail : '')), {code: 'CLAUDE_UNAVAILABLE'});
}
export function isClaudeQuotaError(error) {
  return error?.code === CLAUDE_QUOTA_CODE;
}

function validate(model, effort) {
  if (!Object.hasOwn(CLAUDE_MODELS, model)) throw unavailable('无效模型 ' + model);
  if (!CLAUDE_EFFORTS.includes(effort)) throw unavailable('无效思考强度 ' + effort);
}

function userContent(text, images) {
  const blocks = [];
  for (const image of images ?? []) {
    if (!MEDIA.has(image?.mime) || !image?.data) throw unavailable('不支持的图片');
    blocks.push({type: 'image', source: {type: 'base64', media_type: image.mime, data: Buffer.from(image.data).toString('base64')}});
  }
  blocks.push({type: 'text', text: String(text ?? '')});
  return blocks;
}

function split({input, system, body}) {
  return system ? {system, text: body ?? input} : {system: DEFAULT_SYSTEM, text: input};
}

// ── 凭据：环境变量优先，其次控制台写入的 0600 凭据文件 ──
export function createClaudeCredentials({file, env = process.env, fsImpl = fs} = {}) {
  const read = () => {
    const direct = String(env.ANTHROPIC_API_KEY ?? '').trim();
    if (direct) return {key: direct, source: 'env'};
    if (!file) return {key: '', source: null};
    try {
      const key = String(JSON.parse(fsImpl.readFileSync(file, 'utf8'))?.apiKey ?? '').trim();
      return key ? {key, source: 'console'} : {key: '', source: null};
    } catch { return {key: '', source: null}; }
  };
  return {
    apiKey: () => read().key,
    status: () => { const {key, source} = read(); return {configured: Boolean(key), source, hint: key ? key.slice(0, 7) + '…' + key.slice(-4) : null}; },
    save(apiKey) {
      if (!file) throw unavailable('未配置凭据文件路径');
      const key = String(apiKey ?? '').trim();
      if (key && !/^sk-ant-[A-Za-z0-9_\-]{20,300}$/.test(key)) throw Object.assign(new Error('API 密钥格式不对（应以 sk-ant- 开头）'), {code: 'BAD_BEHAVIOR'});
      fsImpl.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
      const tmp = file + '.tmp';
      fsImpl.writeFileSync(tmp, JSON.stringify(key ? {apiKey: key, savedAt: new Date().toISOString()} : {}), {mode: 0o600});
      fsImpl.renameSync(tmp, file);
      return this.status();
    },
  };
}

// ── 订阅后端：Claude Code CLI ──
export function createClaudeCli({cliPath = path.join(homedir(), '.local/bin/claude'), onRateLimit = () => {}, spawnImpl = spawn, diagnosticsDir = null} = {}) {
  return async function run({input, system, body, images = [], model, effort, signal, timeout = 120000, jsonSchema = null}) {
    validate(model, effort);
    const parts = split({input, system, body});
    const dir = await mkdtemp(path.join(tmpdir(), 'qq-claude-'));
    try {
      const args = ['-p', '--model', model, '--effort', effort,
        '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
        '--disable-slash-commands', '--no-session-persistence', '--setting-sources', '',
        '--system-prompt', parts.system,
        ...(jsonSchema ? ['--json-schema', typeof jsonSchema === 'string' ? jsonSchema : JSON.stringify(jsonSchema)] : []),
        '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
      const line = JSON.stringify({type: 'user', message: {role: 'user', content: userContent(parts.text, images)}});
      const stdout = await new Promise((resolve, reject) => {
        const child = spawnImpl(cliPath, args, {
          cwd: dir, signal, timeout, killSignal: 'SIGKILL',
          env: {HOME: homedir(), PATH: '/usr/bin:/bin', LANG: 'C.UTF-8'},
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let out = '', size = 0;
        child.stdout.on('data', chunk => { size += chunk.length; if (size > 4 * 1024 * 1024) child.kill('SIGKILL'); else out += chunk; });
        child.stderr.on('data', () => {});
        child.on('error', error => reject(signal?.aborted ? error : unavailable(error.code === 'ENOENT' ? '本机没有 claude 命令' : error.message)));
        child.on('close', (code, sig) => resolve({out, code, sig}));
        child.stdin.on('error', () => {});
        child.stdin.end(line + '\n');
      });
      const text = readClaudeStream(stdout, onRateLimit);
      // 结果里混进乱码/英文推理时留存原始事件流，便于查 CLI 侧原因（最多 10 份，0600）。
      if (diagnosticsDir && stripReasoningPreamble(text).stripped) saveDiagnostics(diagnosticsDir, model, stdout.out);
      return text;
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  };
}

function saveDiagnostics(dir, model, out) {
  try {
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const file = path.join(dir, `claude-${new Date().toISOString().replace(/[:.]/g, '')}-${model}.jsonl`);
    fs.writeFileSync(file, String(out ?? '').slice(0, 512 * 1024), {mode: 0o600});
    const old = fs.readdirSync(dir).filter((f) => f.startsWith('claude-')).sort();
    for (const f of old.slice(0, Math.max(0, old.length - 10))) fs.rmSync(path.join(dir, f), {force: true});
  } catch { /* 诊断失败不影响回复 */ }
}

const LIMIT_TEXT = /usage limit|hit your limit|limit reached|rate.?limit|overloaded|too many requests|额度|限流/i;

/** 解析 `claude -p --output-format stream-json` 输出；只信任 result 事件。 */
export function readClaudeStream({out, code, sig}, onRateLimit = () => {}) {
  let result = null, limit = null, lastText = '';
  for (const raw of String(out ?? '').split('\n')) {
    if (!raw.trim()) continue;
    let event;
    try { event = JSON.parse(raw); } catch { continue; }
    if (event?.type === 'rate_limit_event' && event.rate_limit_info) { limit = event.rate_limit_info; onRateLimit(limit); }
    if (event?.type === 'result') result = event;
    // 模型偶尔先写正文再思考，result 只取最后一段（可能为空）；记下最后一段非空正文作兜底。
    if (event?.type === 'assistant') {
      const text = (event.message?.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('').trim();
      if (text) lastText = text;
    }
  }
  if (!result) {
    if (limit?.status === 'rejected') throw quotaError(limit.rateLimitType);
    throw unavailable(sig ? '超时' : 'CLI 退出码 ' + code);
  }
  const structuredText = result.structured_output && typeof result.structured_output === 'object'
    ? JSON.stringify(result.structured_output)
    : (typeof result.structured_output === 'string' ? result.structured_output.trim() : '');
  const text = structuredText || (typeof result.result === 'string' ? result.result.trim() : '') || lastText;
  if (result.is_error || result.subtype !== 'success') {
    if (limit?.status === 'rejected' || LIMIT_TEXT.test(text)) throw quotaError(limit?.rateLimitType);
    throw unavailable(text.slice(0, 120) || result.subtype);
  }
  if (result.stop_reason === 'refusal') return '<SILENCE>';
  if (!text) throw unavailable('空回复');
  return text;
}

// ── API 后端：直接 HTTP 调 Messages API（项目约定零第三方依赖，不引入 SDK）──
const API_URL = 'https://api.anthropic.com/v1/messages';
const API_VERSION = '2023-06-01';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export function createClaudeApi({apiKey, onUsage = () => {}, fetchImpl = globalThis.fetch, url = API_URL} = {}) {
  return async function run({input, system, body, images = [], model, effort, signal, timeout = 120000}) {
    validate(model, effort);
    const key = apiKey();
    if (!key) throw unavailable('没有配置 Anthropic API 密钥');
    const parts = split({input, system, body});
    const params = {
      model, max_tokens: 16000,
      system: [{type: 'text', text: parts.system, cache_control: {type: 'ephemeral'}}],
      messages: [{role: 'user', content: userContent(parts.text, images)}],
      output_config: {effort},
    };
    const headers = {'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': API_VERSION};
    // Opus 5.5 / Sonnet 5.5：被安全分类器拒绝时由服务端按类别改用备用模型续答；Haiku 5.5 没有服务端回退。
    if (model !== 'claude-haiku-5-5') { params.fallbacks = 'default'; headers['anthropic-beta'] = FALLBACK_BETA; }
    const timer = AbortSignal.timeout(timeout);
    const combined = signal ? AbortSignal.any([signal, timer]) : timer;
    let res, data;
    try {
      res = await fetchImpl(url, {method: 'POST', headers, body: JSON.stringify(params), signal: combined});
      data = await res.json().catch(() => null);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw unavailable(timer.aborted ? '超时' : '连接失败：' + String(error?.message ?? error).slice(0, 80));
    }
    if (!res.ok) {
      if (res.status === 429 || res.status === 529) throw quotaError(res.status);
      if (res.status === 401 || res.status === 403) throw unavailable('API 密钥无效或无权限');
      throw unavailable('HTTP ' + res.status + (data?.error?.message ? '：' + String(data.error.message).slice(0, 80) : ''));
    }
    onUsage(data?.usage);
    if (data?.stop_reason === 'refusal') return '<SILENCE>';
    const text = (data?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('').trim();
    if (!text) throw unavailable(data?.stop_reason === 'max_tokens' ? '输出被截断' : '空回复');
    return text;
  };
}

/**
 * 按控制台设置选择后端：auto = 配了 API 密钥走 API，否则走本机订阅。
 * @returns {{run:Function, backend:()=>'subscription'|'api', status:()=>object}}
 */
export function createClaudeEngine({settings, credentials, cliPath, cli, api, diagnosticsDir} = {}) {
  let lastLimit = null, lastLimitAt = 0;
  const subscription = cli ?? createClaudeCli({cliPath, diagnosticsDir, onRateLimit: info => { lastLimit = info; lastLimitAt = Date.now(); }});
  const metered = api ?? createClaudeApi({apiKey: () => credentials?.apiKey?.() ?? ''});
  const backend = () => {
    const chosen = settings().claudeBackend ?? 'auto';
    if (chosen === 'api' || chosen === 'subscription') return chosen;
    return credentials?.apiKey?.() ? 'api' : 'subscription';
  };
  return {
    backend,
    run: input => (backend() === 'api' ? metered : subscription)(input),
    status: () => ({
      backend: backend(),
      cliInstalled: fs.existsSync(cliPath ?? path.join(homedir(), '.local/bin/claude')),
      apiKey: credentials?.status?.() ?? {configured: false, source: null, hint: null},
      subscriptionLimit: lastLimit ? {...pickLimit(lastLimit), observedAt: lastLimitAt} : null,
    }),
  };
}

function pickLimit(info) {
  const windows = {};
  for (const [name, w] of Object.entries(info.unifiedWindows ?? {})) {
    if (w && typeof w === 'object') windows[name] = {utilization: w.utilization ?? null, resetsAt: w.resetsAt ?? null, status: w.status ?? null};
  }
  return {status: info.status ?? null, rateLimitType: info.rateLimitType ?? null, windows};
}
