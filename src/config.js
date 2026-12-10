// 配置加载、校验与脱敏：契约见 docs/api-spec.md §8.1/§8.2。
//
// 三条硬规则：
//   1. 相对路径一律相对 **config.json 所在目录** 解析（不是 cwd）。
//   2. `.env` 的**非空值覆盖** config.json 同名键；空值不覆盖。
//   3. 必填项缺失/类型不对 → 抛 CONFIG_INVALID 并列出全部问题（不做静默降级、不崩 TypeError）。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BridgeError } from './errors.js';
import { normalizeBotNames } from './pipeline/wake.js';

/** 默认值 = api-spec §8.1 的 schema（config.example.json 只列出常用键，其余取这里的默认值）。 */
export const DEFAULTS = Object.freeze({
  // 可选后台导出命令目录；留空只使用静态种子。
  catalogFile: '',
  socialTopics: { enabled: false },
  deliveryRecovery: { enabled: false },
  offlineRecovery: { enabled: false },
  // FUNCTIONAL-RUNTIME-23：社交运行时（记忆/关系/情绪/兴趣/有界主动/风格/文化/反馈）。
  // 默认全关（旧调用方零行为变化）；release override（见 patch/config.release.example.json）整体开启。
  social: {
    enabled: false,
    stateDir: '',
    // 主人 QQ 号（可选）：机器人会用「主人」称呼该用户；不改变任何权限。
    ownerUserId: '',
    analysis: { enabled: false, preset: 'qq-social', timeoutMs: 15000, maxRounds: 20 },
    initiative: { enabled: false, followupDelayMs: 900000, followupTtlMs: 3600000, maxPending: 8, dispatchIntervalMs: 60000, dispatchCooldownMs: 60000 },
    styleFeedback: { enabled: true },
    stickerConsent: { enabled: true },
    personaInterests: [],
  },
  dsh: {
    baseUrl: 'http://127.0.0.1:3080',
    authToken: '',
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    reasoningEffort: 'max',
    agentPreset: 'qq-chat',
    workspaceTitle: 'QQ 聊天',
    // DSH 数据目录（读已安装预设的人设版本）；空 = $DSH_HOME 或 ~/.dsh
    home: '',
    sessionCwd: 'state/agents',
    // 一轮对话（从投递到 turn/end）的最长等待；超时按"空回合"处理（不静默重试）
    turnTimeoutMs: 120000,
  },
  onebot: {
    // 平台能力声明：官方通道（默认）或普通 QQ 账号（显式 + 数字 selfId）。
    // 只有本配置项是能力权威；调用方/宿主布尔不得授予平台权限（见 src/onebot/capabilities.js）。
    platform: 'qq-official',
    mode: 'reverse-ws',
    listenHost: '127.0.0.1',
    listenPort: 31400,
    httpUrl: 'http://127.0.0.1:3000',
    accessToken: '',
    inboundToken: '',
    selfId: '',
    // 动作通道：`http` = POST httpUrl/<action>（NapCat HTTP 入口）；`ws` = 沿反向 WS 下发
    // `{action,params,echo}`（官方 bot 的 AstrBot 传输插件用这条，生产无需 NapCat/HTTP 端口）。
    actionMode: 'http',
    actionTimeoutMs: 10000,
  },
  allow: { groups: [], private: [], denyGroups: [], denyPrivate: [], denyUsers: [], allowAllWhenEmpty: false, lurkGroups: [], commandsWithoutMention: true },
  // 后台查询：公开发行版不附带查询传输（见 src/backend/adapter.js），恒为关闭。
  // readonlyAllow/deny 仍供 policy 层做命令安全判定（deny 是硬边界，不能为空）。
  backend: {
    enabled: false,
    mode: 'none',
    replyQuietMs: 700,
    baseUrl: '',
    wsToken: '',
    botId: '',
    botSelfId: '',
    timeoutMs: 22000,
    readonlyAllow: [],
    deny: ['登录', '登陆', '登入', 'login', '添加token', 'addtoken', '绑定', 'bind', '切换', '删除', '重置', '签到',
      'cookie', 'token', '密码', 'password'],
    pathMap: {},
  },
  // 阈值在 70 条标注集上校准（见 tests/router/golden.jsonl + phase-4-score.md）：高置信但泛词的句子
  // 会被 margin/specific 双重拦住，因此可以把 high 降到 0.60 而不引入误触发。
  router: { high: 0.6, mid: 0.15, marginMin: 0.12, contextBoost: 0.08, ambiguityPenalty: 0.1, maxCandidates: 5 },
  voice: {
    mode: 'auto',
    personaFile: 'persona/鲸鱼娘/persona.md',
    personaFallbackFile: '../persona/鲸鱼娘/persona.md',
    softLimit: 60,
    hardLimit: 150,
    // 出站敏感词（正则字符串）：命中即拒发（§11.4）。留空为不启用。
    sensitivePatterns: [],
  },
  log: { level: 'info', auditPath: 'state/audit.log' },
  send: { gapMs: 800, maxChars: 500, replyToTrigger: true, dedupeWindowMs: 5000, queueMax: 50, queueMaxTotal: 500, imageMaxBytes: 8388608 },
  // 名字唤醒（群里不 @、直接打「大肥鱼查一下…」时也当作被点名）
  wake: { botNames: ['大肥鱼', '大肥', '肥鱼'] },
  // 业务知识库（RAG）：游戏术语/黑话/业务词，模型可检索并自主补充；联网搜索由常驻 web-safe MCP 提供
  knowledge: { enabled: false, file: '', maxEntries: 3000 },
  // 表情包库（控制台「表情库」+ 模型工具 qq_sticker_search/qq_send_sticker）
  stickers: { enabled: false, dir: 'stickers', autoCollect: false, autoMaxBytes: 1048576 },
  // 运维控制台（局域网/手机用；默认关闭，开启必须配 token）
  console: { enabled: false, host: '127.0.0.1', port: 3100, token: '' },
  agentApi: { host: '127.0.0.1', port: 31401 },
});

/** config.json 键 → .env 键（api-spec §8.2 的映射表）。 */
export const ENV_SECRET_MAP = Object.freeze({
  'onebot.accessToken': 'QQ_BRIDGE_ONEBOT_TOKEN',
  'onebot.inboundToken': 'QQ_BRIDGE_INBOUND_TOKEN',
  'console.token': 'QQ_BRIDGE_CONSOLE_TOKEN',
  'dsh.authToken': 'DSH_LAUNCH_TOKEN',
});

/** 相对路径键（相对 config.json 所在目录解析）。 */
const RELATIVE_KEYS = ['catalogFile', 'dsh.sessionCwd', 'voice.personaFile', 'voice.personaFallbackFile', 'log.auditPath'];
/** 允许指向项目外的键（刻意：人设主本在仓库根、后台路径在容器挂载点）。 */
const MAY_ESCAPE_KEYS = new Set(['voice.personaFallbackFile']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function getPath(obj, dotted) {
  return dotted.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
}

function setPath(obj, dotted, value) {
  const parts = dotted.split('.');
  const last = parts.pop();
  let cur = obj;
  for (const p of parts) {
    if (typeof cur[p] !== 'object' || cur[p] === null) cur[p] = {};
    cur = cur[p];
  }
  cur[last] = value;
}

/** 深合并：跳过原型污染键；**数组深拷贝**（避免与 DEFAULTS 共享引用）。 */
function cloneValue(v) {
  if (Array.isArray(v)) return v.slice();
  if (v !== null && typeof v === 'object') {
    const out = {};
    for (const [k, cv] of Object.entries(v)) out[k] = cloneValue(cv);
    return out;
  }
  return v;
}

function deepMerge(base, override) {
  if (Array.isArray(base)) return Array.isArray(override) ? override.slice() : base.slice();
  const out = {};
  // 未被覆盖的键也要**深拷贝**：否则 config.allow 与 DEFAULTS.allow 是同一个对象，
  // 运行期 push 会污染全局默认值（P1-15）。
  for (const [k, v] of Object.entries(base)) out[k] = cloneValue(v);
  for (const [k, v] of Object.entries(override ?? {})) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    if (Array.isArray(v)) {
      out[k] = v.slice();
    } else if (v && typeof v === 'object' && base?.[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

/** 解析 .env（KEY=VALUE；# 注释；支持去引号；不做变量展开）。 */
export function parseEnv(text) {
  const out = {};
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** 结构闸门：在合并/派生之前拦住类型错误（避免 TypeError 冒充内部错误）。 */
export function validateStructure(raw) {
  const problems = [];
  const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isPlainObject(raw)) {
    return [`config.json 顶层必须是对象（实际 ${raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw}）`];
  }
  for (const section of ['dsh', 'onebot', 'allow', 'backend', 'router', 'voice', 'send', 'agentApi', 'console', 'stickers', 'wake', 'knowledge', 'socialTopics', 'deliveryRecovery', 'offlineRecovery', 'social']) {
    if (raw[section] !== undefined && !isPlainObject(raw[section])) {
      problems.push(`${section} 必须是对象（实际 ${raw[section] === null ? 'null' : typeof raw[section]}）`);
    }
  }
  for (const section of ['social.analysis', 'social.initiative', 'social.styleFeedback', 'social.stickerConsent']) {
    const v = getPath(raw, section);
    if (v !== undefined && !isPlainObject(v)) problems.push(`${section} 必须是对象（实际 ${v === null ? 'null' : typeof v}）`);
  }
  const arrayOfStrings = (dotted) => {
    const v = getPath(raw, dotted);
    if (v === undefined) return;
    if (!Array.isArray(v)) {
      problems.push(`${dotted} 必须是数组`);
      return;
    }
    v.forEach((item, i) => {
      if (typeof item !== 'string') problems.push(`${dotted}[${i}] 必须是字符串（实际 ${typeof item}）`);
    });
  };
  for (const key of ['allow.groups', 'allow.private', 'allow.denyGroups', 'allow.denyPrivate', 'allow.lurkGroups', 'backend.readonlyAllow', 'backend.deny']) {
    arrayOfStrings(key);
  }
  const pathMap = raw.backend?.pathMap;
  if (pathMap !== undefined) {
    if (!isPlainObject(pathMap)) problems.push('backend.pathMap 必须是对象');
    else for (const [k, v] of Object.entries(pathMap)) if (typeof v !== 'string') problems.push(`backend.pathMap["${k}"] 必须是字符串（实际 ${typeof v}）`);
  }
  for (const key of ['catalogFile', 'dsh.baseUrl', 'onebot.httpUrl', 'backend.baseUrl', 'backend.wsBotId', 'knowledge.file', 'onebot.listenHost', 'agentApi.host', 'console.host', 'console.token', 'stickers.dir',
    'onebot.accessToken', 'onebot.inboundToken', 'backend.wsToken', 'dsh.authToken', 'dsh.model', 'dsh.agentPreset',
    'dsh.workspaceTitle', 'dsh.sessionCwd', 'voice.personaFile', 'voice.personaFallbackFile', 'backend.botId', 'backend.botSelfId', 'onebot.selfId', 'onebot.platform', 'social.ownerUserId']) {
    const v = getPath(raw, key);
    if (v !== undefined && typeof v !== 'string') problems.push(`${key} 必须是字符串（实际 ${typeof v}）`);
  }
  for (const key of ['onebot.listenPort', 'onebot.actionTimeoutMs', 'backend.timeoutMs', 'router.high', 'router.mid',
    'router.marginMin', 'router.contextBoost', 'router.ambiguityPenalty', 'router.maxCandidates', 'send.gapMs',
    'send.maxChars', 'send.dedupeWindowMs', 'send.queueMax', 'send.queueMaxTotal', 'send.imageMaxBytes',
    'voice.softLimit', 'voice.hardLimit', 'agentApi.port', 'backend.replyQuietMs', 'console.port',
    'social.initiative.dispatchIntervalMs', 'social.initiative.dispatchCooldownMs']) {
    const v = getPath(raw, key);
    if (v !== undefined && typeof v !== 'number') problems.push(`${key} 必须是数字（实际 ${typeof v}）`);
  }
  if (typeof raw.catalogFile === 'string' && raw.catalogFile.length > 0 && !raw.catalogFile.trim()) {
    problems.push('catalogFile 必须为空字符串或非空白路径');
  }
  const mode = getPath(raw, 'backend.mode');
  if (mode !== undefined && mode !== 'none') {
    problems.push(`backend.mode 只能是 none（本发行版不附带后台查询传输；实际 ${JSON.stringify(mode)}）`);
  }
  if (raw.wake) {
    try {
      normalizeBotNames(raw.wake.botNames);
    } catch (err) {
      problems.push(String(err?.message ?? err));
    }
  }
  for (const key of ['offlineRecovery.enabled', 'deliveryRecovery.enabled', 'socialTopics.enabled', 'allow.allowAllWhenEmpty', 'allow.commandsWithoutMention', 'console.enabled', 'stickers.enabled', 'stickers.autoCollect', 'knowledge.enabled', 'backend.enabled', 'send.replyToTrigger',
    'social.enabled', 'social.analysis.enabled', 'social.initiative.enabled', 'social.styleFeedback.enabled', 'social.stickerConsent.enabled']) {
    const v = getPath(raw, key);
    if (v !== undefined && typeof v !== 'boolean') problems.push(`${key} 必须是布尔（实际 ${typeof v}）`);
  }
  for (const key of ['social.stateDir', 'social.analysis.preset']) {
    const v = getPath(raw, key);
    if (v !== undefined && typeof v !== 'string') problems.push(`${key} 必须是字符串（实际 ${typeof v}）`);
  }
  for (const key of ['social.analysis.timeoutMs', 'social.analysis.maxRounds', 'social.initiative.followupDelayMs', 'social.initiative.followupTtlMs', 'social.initiative.maxPending']) {
    const v = getPath(raw, key);
    if (v !== undefined && typeof v !== 'number') problems.push(`${key} 必须是数字（实际 ${typeof v}）`);
  }
  if (raw.social?.personaInterests !== undefined && !Array.isArray(raw.social.personaInterests)) {
    problems.push('social.personaInterests 必须是数组');
  }
  return problems;
}

/**
 * 加载配置。
 * @param {{configPath?: string, envPath?: string, env?: Record<string,string>, baseDir?: string}} opts
 */
export function loadConfig(opts = {}) {
  const configPath = opts.configPath ?? process.env.QQ_BRIDGE_CONFIG ?? path.join(process.cwd(), 'config.json');
  const baseDir = opts.baseDir ?? path.dirname(path.resolve(configPath));
  if (!fs.existsSync(configPath)) {
    throw new BridgeError('CONFIG_INVALID', `配置文件不存在: ${configPath}`, { hint: '复制 config.example.json 为 config.json' });
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new BridgeError('CONFIG_INVALID', `配置文件不是合法 JSON: ${configPath}`, { cause: String(err.message) });
  }

  const structural = validateStructure(raw);
  if (structural.length > 0) {
    throw new BridgeError('CONFIG_INVALID', `配置结构非法（${structural.length} 项）`, { errors: structural });
  }

  const envPath = opts.envPath ?? path.join(baseDir, '.env');
  const fileEnv = fs.existsSync(envPath) ? parseEnv(fs.readFileSync(envPath, 'utf8')) : {};
  const env = { ...fileEnv, ...(opts.env ?? {}) };

  const config = deepMerge(DEFAULTS, raw);
  const applied = [];
  for (const [dotted, envKey] of Object.entries(ENV_SECRET_MAP)) {
    const value = env[envKey];
    // 只有**有效**值才覆盖：空白串不算（否则会把已配置的密钥清成空白并计入 envApplied）。
    if (typeof value === 'string' && value.trim().length > 0) {
      setPath(config, dotted, value.trim());
      applied.push(envKey);
    }
  }
  // 相对路径解析
  for (const dotted of RELATIVE_KEYS) {
    const value = getPath(config, dotted);
    if (typeof value === 'string' && value && !path.isAbsolute(value)) setPath(config, dotted, path.resolve(baseDir, value));
  }
  config.backend.pathMap = Object.fromEntries(
    Object.entries(config.backend.pathMap ?? {}).map(([k, v]) => [k, typeof v === 'string' && !path.isAbsolute(v) ? path.resolve(baseDir, v) : v]),
  );

  const errors = validateConfig(config);
  if (errors.length > 0) throw new BridgeError('CONFIG_INVALID', `配置校验失败（${errors.length} 项）`, { errors });
  return { config, meta: { configPath, baseDir, envPath, envApplied: applied } };
}

/** 校验必填与取值范围；返回错误字符串数组（空 = 通过）。 */
export function validateConfig(config) {
  const errors = [];
  const need = (dotted, label, re) => {
    const v = getPath(config, dotted);
    if (typeof v !== 'string' || v.trim().length === 0) {
      errors.push(`${label} 必填（${dotted}）`);
      return;
    }
    if (re && !re.test(v.trim())) errors.push(`${label} 格式非法（${dotted}=${JSON.stringify(v)}）`);
  };
  need('dsh.baseUrl', 'DSH 地址', /^https?:\/\/.+/);
  need('onebot.accessToken', 'QQ 网关出站令牌');
  need('onebot.inboundToken', '入站令牌（未配置则拒绝监听）');
  // selfId **允许留空**：留空时由 onebot/client.js 启动探测 get_login_info，探测失败才启动失败（api-spec §8.2）。
  // 给了就必须是合法身份（否则会把所有真实事件按 foreign-self-id 静默丢掉）。
  // 数字 QQ 号（NapCat）；也允许平台式身份（QQ 官方机器人走 AstrBot 传输插件时 self_id 是
  // `qq_official` 这类 token），只要是安全字符集且不超长。
  const selfIdValue = getPath(config, 'onebot.selfId');
  if (typeof selfIdValue === 'string' && selfIdValue.trim().length > 0) {
    const v = selfIdValue.trim();
    const okNumeric = /^\d{5,12}$/.test(v);
    // 平台式身份必须带下划线（如 `qq_official`），避免把 `abc` 这类笔误当成合法 selfId
    const okPlatform = /^[a-z][a-z0-9]*_[a-z0-9_.:-]{1,63}$/.test(v);
    if (!okNumeric && !okPlatform) {
      errors.push(`机器人身份格式非法（onebot.selfId=${JSON.stringify(selfIdValue)}）`);
    }
  }
  // 平台能力显式声明：默认官方；普通账号必须同时给出数字 selfId（不从调用方布尔推断权限）。
  const platform = getPath(config, 'onebot.platform');
  if (!['qq-official', 'qq-account'].includes(platform)) {
    errors.push(`onebot.platform 必须是 qq-official 或 qq-account（实际 ${JSON.stringify(platform)}）`);
  } else if (platform === 'qq-account' && !/^\d{5,12}$/.test(String(selfIdValue ?? '').trim())) {
    errors.push('onebot.platform=qq-account 时必须配置数字 QQ 号（onebot.selfId 必须是 5-12 位数字，不能留空或被探测）');
  }
  need('onebot.httpUrl', 'QQ 网关 HTTP 地址', /^https?:\/\/.+/);

  const num = (dotted, min, max) => {
    const v = getPath(config, dotted);
    if (typeof v !== 'number' || Number.isNaN(v) || v < min || v > max) errors.push(`${dotted} 必须是 [${min}, ${max}] 的数字`);
  };
  num('onebot.listenPort', 1, 65535);
  num('onebot.actionTimeoutMs', 100, 120000);
  num('backend.timeoutMs', 1000, 120000);
  num('router.high', 0, 1);
  num('router.mid', 0, 1);
  if (typeof config.router?.mid === 'number' && typeof config.router?.high === 'number' && config.router.mid > config.router.high) {
    errors.push('router.mid 不能大于 router.high');
  }
  num('router.marginMin', 0, 1);
  num('send.queueMax', 1, 10000);
  num('send.queueMaxTotal', 1, 100000);
  num('send.imageMaxBytes', 1024, 64 * 1024 * 1024);
  num('agentApi.port', 1, 65535);
  if (!['reverse-ws', 'http-push'].includes(config.onebot?.mode)) errors.push('onebot.mode 必须是 reverse-ws 或 http-push');
  if (!['http', 'ws'].includes(config.onebot?.actionMode)) errors.push('onebot.actionMode 必须是 http 或 ws');
  if (config.backend?.mode !== 'none') errors.push('backend.mode 必须是 none');
  if (config.console?.enabled && !String(config.console.token ?? '').trim()) {
    errors.push('console.enabled=true 时必须配置 console.token（控制台必须鉴权）');
  }
  num('backend.replyQuietMs', 100, 10000);
  num('social.initiative.dispatchIntervalMs', 100, 3600000);
  num('social.initiative.dispatchCooldownMs', 0, 86400000);
  num('stickers.autoMaxBytes', 1024, 16 * 1024 * 1024);
  num('knowledge.maxEntries', 10, 100000);
  if (!['auto', 'llm', 'template'].includes(config.voice?.mode)) errors.push('voice.mode 必须是 auto/llm/template');
  for (const key of ['groups', 'private', 'denyGroups', 'denyPrivate', 'denyUsers', 'lurkGroups']) {
    if (!Array.isArray(config.allow?.[key])) errors.push(`allow.${key} 必须是数组`);
  }
  if (!Array.isArray(config.backend?.deny) || config.backend.deny.length === 0) {
    errors.push('backend.deny 不能为空（高危名单是硬边界）');
  }
  if (!Array.isArray(config.backend?.readonlyAllow)) errors.push('backend.readonlyAllow 必须是数组');
  if(config.offlineRecovery?.enabled===true&&config.deliveryRecovery?.enabled!==true)errors.push('offlineRecovery.enabled=true 要求 deliveryRecovery.enabled=true');
  return errors;
}

/** 非致命提示（不阻止启动，但必须打印）：api-spec §8.2 的 fail-closed 默认 + 路径加固提示。 */
export function warningsOf(config, meta) {
  const warnings = [];
  if (config.backend?.enabled) warnings.push('backend.enabled=true 无效：本发行版不附带后台查询传输，查询工具会返回 BACKEND_DISABLED');
  if (!config.allow?.allowAllWhenEmpty && ['groups', 'private'].every((k) => (config.allow[k] ?? []).length === 0)) {
    warnings.push('allow.groups 与 allow.private 全空且 allowAllWhenEmpty=false → 桥接不会响应任何消息（刻意的 fail-closed 默认）');
  }
  if (config.stickers?.enabled) {
    try {
      const dir = path.resolve(config.stickers.dir ?? 'stickers');
      if (!fs.existsSync(dir)) warnings.push(`stickers.dir 不存在（${dir}）→ 表情工具会返回空库`);
    } catch {
      /* ignore */
    }
  }
  if (meta?.baseDir) {
    for (const dotted of RELATIVE_KEYS) {
      if (MAY_ESCAPE_KEYS.has(dotted)) continue;
      const value = getPath(config, dotted);
      if (typeof value !== 'string' || !value) continue;
      const relative = path.relative(path.resolve(meta.baseDir), path.resolve(value));
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        warnings.push(`${dotted} 解析到项目目录之外（${value}）——确认这是有意为之（配置属可信输入，但部署时应避免）`);
      }
    }
  }
  return warnings;
}

/** 脱敏摘要：秘密只显示 {exists, len, prefix≤3}。 */
export function summarizeConfig(config) {
  const secret = (v) => ({ exists: typeof v === 'string' && v.length > 0, len: typeof v === 'string' ? v.length : 0, prefix: typeof v === 'string' ? v.slice(0, 3) : '' });
  return {
    dsh: { baseUrl: config.dsh.baseUrl, model: config.dsh.model, agentPreset: config.dsh.agentPreset, authToken: secret(config.dsh.authToken) },
    onebot: { mode: config.onebot.mode, platform: config.onebot.platform, listen: `${config.onebot.listenHost}:${config.onebot.listenPort}`, httpUrl: config.onebot.httpUrl, selfId: config.onebot.selfId || '(探测)', accessToken: secret(config.onebot.accessToken), inboundToken: secret(config.onebot.inboundToken) },
    allow: { groups: config.allow.groups.length, private: config.allow.private.length, lurkGroups: config.allow.lurkGroups.length, allowAllWhenEmpty: config.allow.allowAllWhenEmpty, commandsWithoutMention: config.allow.commandsWithoutMention !== false },
    console: { enabled: config.console.enabled, host: config.console.host, port: config.console.port, token: config.console.token ? '***' : '' },
    router: config.router,
    send: config.send,
  };
}

/** CLI：`node src/config.js --check [--config path]` */
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--config');
  const configPath = idx >= 0 ? args[idx + 1] : undefined;
  try {
    const { config, meta } = loadConfig({ configPath });
    const warnings = warningsOf(config, meta);
    for (const w of warnings) process.stderr.write(`WARN: ${w}\n`);
    process.stdout.write(JSON.stringify({ ok: true, meta, warnings, summary: summarizeConfig(config) }, null, 2) + '\n');
  } catch (err) {
    process.stderr.write(`FAIL: ${err.code ?? 'INTERNAL'} ${err.message}${err.detail ? ` ${JSON.stringify(err.detail)}` : ''}\n`);
    process.exitCode = 1;
  }
}
