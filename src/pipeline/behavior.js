// 行为微调（控制台「性格与行为」页）：参与意愿、发言频率、静默时段、额外人设提示、
// 思考预算（推理强度 / 单轮超时 / 每轮最多发几条）、表情包使用倾向。
//
// 落盘 state/behavior.json（0700/0600，原子写）；所有字段白名单校验，非法值抛错（控制台→400）。
import fs from 'node:fs';
import path from 'node:path';

export const BEHAVIOR_DEFAULTS = Object.freeze({
  /** 未点名闲聊的参与概率（0~1）；0=只在被 @ 时说话 */
  participation: 0.35,
  /** 同一会话主动发言冷却（秒） */
  cooldownSec: 90,
  /** 同一会话每小时主动发言上限 */
  maxPerHour: 6,
  /** 静默时段（只影响"主动参与"，被 @ 永远回）：[{start:'23:30', end:'07:30'}] */
  quietHours: [],
  /** 额外性格/行为微调提示词（注入每轮 prompt，<=2000 字） */
  personaExtra: '',
  /** 思考强度：low / high / max（空 = 用 config.dsh.reasoningEffort） */
  reasoningEffort: 'max',
  // 引擎默认 dsh：codex 依赖本机 ~/.local/bin/codex 与个人登录态，只能由 behavior.json/控制台显式开启
  // （生产 state/behavior.json 已显式设为 codex）。否则离线测试/新装环境会意外调用真实 codex。
  codexEffort: 'medium',
  codexModel: 'gpt-6.2-sol',
  groupChatEngine: 'dsh',
  imageEngine: 'dsh',
  /** Claude 引擎（控制台可选 Opus / Sonnet / Haiku 5.5 与思考强度）；backend: auto=有 API 密钥走 API，否则本机订阅 */
  claudeModel: 'claude-opus-5-5',
  claudeEffort: 'medium',
  claudeBackend: 'auto',
  /** Gemini 4 引擎（本机 Antigravity 订阅 CLI 或 Gemini API 密钥）；backend: auto=有 API 密钥走 API，否则本机订阅 */
  geminiModel: 'gemini-4-neon',
  geminiEffort: 'medium',
  geminiBackend: 'auto',
  /** Gemini API 费用限额保护：按日 / 按月 / 累计限制美元花费（0 = 不限），达限自动回退本机 Antigravity 订阅 */
  geminiApiBudgetPeriod: 'daily',
  geminiApiBudgetUsd: 0,
  /** 外部引擎（Codex / Claude / Gemini）额度耗尽或限流时，本条临时改由 DSH 回复（字段名沿用旧名以兼容已保存配置） */
  codexQuotaFallbackToDsh: false,
  dragonSecretEnabled: false,
  /** Claude 大小姐彩蛋：群聊引擎是 Claude 时，被识破会露馅（每群 24 小时最多一次） */
  claudeSecretEnabled: false,
  /** Gemini 哈基米猫娘彩蛋：群聊引擎是 Gemini 时，被识破会露馅（每群 24 小时最多一次） */
  geminiSecretEnabled: false,
  /** 群聊说话习惯学习：每天从群友真实聊天总结本群说话习惯，回复时作语气参考（人格卡优先） */
  styleLearningEnabled: false,
  /** 按场景自动调档思考强度：默认关闭（完全尊重控制台手动配置）；开启后日常闲聊降 low、复杂答疑/查证升 medium */
  autoEffortScaling: false,
  /** 单轮等待超时（ms） */
  turnTimeoutMs: 120000,
  /** 每轮最多发几条（防刷屏） */
  maxReplyMessages: 3,
  /** 每轮允许发一张表情包的概率（0=关闭表情），配合表情冷却 */
  stickerChance: 0.35,
  /** 同一会话表情冷却（秒） */
  stickerCooldownSec: 600,
  /** 主动介入后"跟进这场对话"的窗口（秒）：窗口内新消息不再走概率闸门，可直接接话 */
  engagementWindowSec: 180,
  /** 跟话模式下的最小间隔（秒），防止每句都插嘴 */
  followCooldownSec: 20,
  /** 一次跟进最多额外接几条（超出后回到概率闸门） */
  maxFollowReplies: 3,
});

const NUM = {
  participation: [0, 1], cooldownSec: [0, 86400], maxPerHour: [0, 240],
  turnTimeoutMs: [10000, 600000], maxReplyMessages: [1, 10],
  stickerChance: [0, 1], stickerCooldownSec: [0, 86400],
  engagementWindowSec: [0, 3600], followCooldownSec: [0, 600], maxFollowReplies: [0, 20],
  geminiApiBudgetUsd: [0, 100_000],
};
export const REASONING_EFFORTS = ['low', 'high', 'max'];
export const CHAT_ENGINES = ['dsh', 'codex', 'claude', 'gemini'];
export const CLAUDE_MODEL_IDS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
export const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const GEMINI_MODEL_IDS = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen'];
export const GEMINI_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh'];

function hhmm(value) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? ''));
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function inQuietWindow(nowMs, window) {
  const start = hhmm(window?.start);
  const end = hhmm(window?.end);
  if (start === null || end === null) return false;
  const d = new Date(nowMs);
  const cur = d.getHours() * 60 + d.getMinutes();
  if (start === end) return false;
  return start < end ? cur >= start && cur < end : cur >= start || cur < end; // 跨零点
}

/**
 * @param {{file?:string, log?:object, fsImpl?:object, now?:Function, random?:Function}} opts
 */
export function createBehaviorState(opts = {}) {
  const {
    file, log, fsImpl = fs, now = () => Date.now(), random = Math.random,
  } = opts;
  let state = { ...BEHAVIOR_DEFAULTS };
  /** key → 最近主动发言时间戳数组（只存内存，重启清空） */
  const spoke = new Map();
  /** key → 最近表情发送时间戳 */
  const stickers = new Map();
  /** key → {until, count, lastAt}：主动介入后的"跟话"窗口 */
  const engaged = new Map();
  let writable = true;

  if (file) {
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      // ⚠️ 只取 schema 内的字段：持久化时我们额外写了 `updatedAt`，
      // 早期直接把整个对象喂给 validatePatch 会因"未知字段 updatedAt"抛错，
      // 外层 catch 吞掉后回落默认值 —— 表现为"控制台设置一重启就被重置"。
      const allowed = new Set(Object.keys(BEHAVIOR_DEFAULTS));
      const patch = {};
      const ignored = [];
      for (const [key, value] of Object.entries(parsed ?? {})) {
        if (allowed.has(key)) patch[key] = value;
        else ignored.push(key);
      }
      state = mergeValidated({ ...BEHAVIOR_DEFAULTS }, patch);
      if (ignored.length > 0) log?.debug?.('behavior.load-ignored-fields', { file, ignored });
      log?.info?.('behavior.loaded', {
        file,
        participation: state.participation,
        cooldownSec: state.cooldownSec,
        maxPerHour: state.maxPerHour,
        personaExtraBytes: String(state.personaExtra ?? '').length,
      });
    } catch (err) {
      log?.warn?.('behavior.load-failed', { file, error: String(err?.message ?? err) });
    }
  }

  function persist() {
    if (!file || !writable) return;
    try {
      fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      fsImpl.writeFileSync(tmp, JSON.stringify({ ...state, updatedAt: new Date(now()).toISOString() }, null, 2), { mode: 0o600 });
      fsImpl.renameSync(tmp, file);
      try {
        fsImpl.chmodSync(file, 0o600);
      } catch {
        /* ignore */
      }
    } catch (err) {
      writable = false;
      log?.warn?.('behavior.persist-failed', { file, error: String(err?.message ?? err) });
    }
  }

  function validatePatch(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw Object.assign(new Error('behavior 补丁必须是对象'), { code: 'BAD_BEHAVIOR' });
    }
    const out = {};
    for (const [key, value] of Object.entries(patch)) {
      if (NUM[key]) {
        const num = Number(value);
        if (!Number.isFinite(num) || num < NUM[key][0] || num > NUM[key][1]) {
          throw Object.assign(new Error(`${key} 必须是 [${NUM[key][0]}, ${NUM[key][1]}] 的数字`), { code: 'BAD_BEHAVIOR' });
        }
        out[key] = num;
      } else if (key === 'dragonSecretEnabled' || key === 'claudeSecretEnabled' || key === 'geminiSecretEnabled' || key === 'styleLearningEnabled' || key === 'codexQuotaFallbackToDsh' || key === 'autoEffortScaling') {
        if (typeof value !== 'boolean') {
          const label = key === 'dragonSecretEnabled' ? '龙娘彩蛋' : key === 'claudeSecretEnabled' ? 'Claude 彩蛋' : key === 'geminiSecretEnabled' ? 'Gemini 彩蛋' : key === 'styleLearningEnabled' ? '说话习惯学习' : key === 'autoEffortScaling' ? '自动调档思考强度' : '外部引擎配额回退';
          throw Object.assign(new Error(label + '开关须为布尔值'), { code: 'BAD_BEHAVIOR' });
        }
        out[key] = value;
      } else if (key === 'personaExtra') {
        const text = String(value ?? '');
        if (text.length > 2000) throw Object.assign(new Error('personaExtra 最长 2000 字'), { code: 'BAD_BEHAVIOR' });
        out[key] = text;
      } else if (key === 'codexModel') {
        if (!['gpt-6.2-sol','gpt-6.2-astra'].includes(value)) {
          throw Object.assign(new Error('无效 Codex 模型'), {code:'BAD_BEHAVIOR'});
        }
        out[key] = value;
      } else if (key === 'claudeModel' || key === 'claudeEffort' || key === 'claudeBackend') {
        const choices = key === 'claudeModel' ? CLAUDE_MODEL_IDS : key === 'claudeEffort' ? CLAUDE_EFFORT_LEVELS : ['auto','subscription','api'];
        if (!choices.includes(value)) throw Object.assign(new Error('无效配置 ' + key), {code:'BAD_BEHAVIOR'});
        out[key] = value;
      } else if (key === 'geminiModel' || key === 'geminiEffort' || key === 'geminiBackend' || key === 'geminiApiBudgetPeriod') {
        const normalized = key === 'geminiModel' && value === 'gemini-4-argon' ? 'gemini-4-carbon' : value;
        const choices = key === 'geminiModel' ? GEMINI_MODEL_IDS : key === 'geminiEffort' ? GEMINI_EFFORT_LEVELS : key === 'geminiBackend' ? ['auto','subscription','api'] : ['daily','monthly','total'];
        if (!choices.includes(normalized)) throw Object.assign(new Error('无效配置 ' + key), {code:'BAD_BEHAVIOR'});
        out[key] = normalized;
      } else if (['codexEffort','groupChatEngine','imageEngine'].includes(key)) {
        const choices = key === 'codexEffort' ? ['low','medium','high','xhigh'] : CHAT_ENGINES;
        if (!choices.includes(value)) throw Object.assign(new Error('无效配置 ' + key), {code:'BAD_BEHAVIOR'});
        out[key] = value;
      } else if (key === 'reasoningEffort') {
        if (value !== '' && value !== null && !REASONING_EFFORTS.includes(value)) {
          throw Object.assign(new Error(`reasoningEffort 只能是 ${REASONING_EFFORTS.join('/')} 或空`), { code: 'BAD_BEHAVIOR' });
        }
        out[key] = value == null ? '' : value;
      } else if (key === 'quietHours') {
        if (!Array.isArray(value)) throw Object.assign(new Error('quietHours 必须是数组'), { code: 'BAD_BEHAVIOR' });
        out[key] = value.map((w) => {
          if (!w || hhmm(w.start) === null || hhmm(w.end) === null) {
            throw Object.assign(new Error('quietHours 每段需要 HH:MM 的 start/end'), { code: 'BAD_BEHAVIOR' });
          }
          return { start: String(w.start), end: String(w.end) };
        });
        if (out[key].length > 8) throw Object.assign(new Error('quietHours 最多 8 段'), { code: 'BAD_BEHAVIOR' });
      } else {
        throw Object.assign(new Error(`未知字段 ${key}`), { code: 'BAD_BEHAVIOR' });
      }
    }
    return out;
  }
  function mergeValidated(base, patch) {
    return { ...base, ...validatePatch(patch) };
  }


  // 主动插话和跟话共用硬限制；跟话仅免去概率抽取（共享冷却保护，迁移 COMPAT19）。
  // proactiveLimitsFor 是同一套非随机硬限制的只读视图（普通账号 sourced 回访使用），
  // 不掷概率、不分配/清理 spoke 状态；chatLimits 保留原有的 pruning 副作用。
  function proactiveLimitsFor(key, at) {
    if (state.participation <= 0) return { ok: false, reason: 'participation-0' };
    if ((state.quietHours ?? []).some((w) => inQuietWindow(at, w))) return { ok: false, reason: 'quiet-hours' };
    const k = String(key);
    const list = (spoke.get(k) ?? []).filter((ts) => at - ts < 3600_000);
    if (list.length >= state.maxPerHour) return { ok: false, reason: 'hourly-cap' };
    const last = list[list.length - 1];
    if (last !== undefined && at - last < state.cooldownSec * 1000) return { ok: false, reason: 'cooldown' };
    const e = engaged.get(k);
    if (e && at < e.until && at - e.lastAt < state.followCooldownSec * 1000) {
      return { ok: false, reason: 'follow-cooldown' };
    }
    return { ok: true };
  }
  function chatLimits(key, at) {
    const verdict = proactiveLimitsFor(key, at);
    // 保留历史副作用：除 participation-0 / quiet-hours 的早退外，访问时清理过期窗口。
    if (verdict.ok || !['participation-0', 'quiet-hours'].includes(verdict.reason)) {
      const k = String(key);
      spoke.set(k, (spoke.get(k) ?? []).filter((ts) => at - ts < 3600_000));
    }
    return verdict;
  }

  return {
    get: () => ({ ...state }),
    update(patch) {
      state = mergeValidated(state, patch);
      persist();
      return { ...state };
    },
    /** 当前是否处于主动参与静默时段 */
    inQuietHours: (at = now()) => (state.quietHours ?? []).some((w) => inQuietWindow(at, w)),
    /** 只读主动硬限制（参与率/静默/小时上限/冷却/跟话间隔；无概率、无状态分配）。 */
    proactiveLimits: (key, at = now()) => proactiveLimitsFor(key, at),
    /**
     * 未点名闲聊是否应该参与：静默时段/冷却/小时上限/概率 四道闸。
     * @returns {{ok:boolean, reason?:string}}
     */
    shouldJoinChat(key, at = now()) {
      const limits = chatLimits(key, at);
      if (!limits.ok) return limits;
      if (random() > state.participation) return { ok: false, reason: 'probability' };
      return { ok: true };
    },
    markSpoke(key, at = now()) {
      const list = spoke.get(String(key)) ?? [];
      list.push(at);
      spoke.set(String(key), list.filter((ts) => at - ts < 3600_000));
    },
    /** 机器人刚刚说过话：开启窗口；活动窗口内保留原到期时间和已用次数。 */
    markEngaged(key, at = now()) {
      const k = String(key);
      const current = engaged.get(k);
      if (current && at < current.until) current.lastAt = at;
      else engaged.set(k, { until: at + Number(state.engagementWindowSec) * 1000, count: 0, lastAt: at });
    },
    /** 当前是否处在跟进窗口内（窗口内可主动介入，不必再掷概率）。 */
    engagementActive(key, at = now()) {
      const e = engaged.get(String(key));
      return Boolean(e && at < e.until);
    },
    /** 窗口内是否允许再跟一条：共用硬限制（参与/静默/小时上限/冷却/跟话间隔），并检查最多跟几条。 */
    shouldFollowUp(key, at = now()) {
      if (!chatLimits(key, at).ok) return false;
      const e = engaged.get(String(key));
      if (!e || at >= e.until) return false;
      if (Number(state.maxFollowReplies) <= 0) return false;
      if (e.count >= Number(state.maxFollowReplies)) return false;
      if (at - e.lastAt < Number(state.followCooldownSec) * 1000) return false;
      return true;
    },
    markFollowUp(key, at = now()) {
      const e = engaged.get(String(key));
      if (!e) return;
      e.count += 1;
      e.lastAt = at;
      this.markSpoke(key, at);
    },
    /** 只读：当前跟进状态（控制台/测试用）。 */
    engagementOf(key, at = now()) {
      const e = engaged.get(String(key));
      if (!e || at >= e.until) return null;
      return { ...e, remainingMs: Math.max(0, e.until - at) };
    },
    canSendSticker(key, at = now(), {explicit = false} = {}) {
      if (state.stickerChance <= 0) return false;
      const last = stickers.get(String(key));
      if (last && at - last < state.stickerCooldownSec * 1000) return false;
      return explicit || random() <= state.stickerChance;
    },
    markSticker(key, at = now()) {
      stickers.set(String(key), at);
    },
    isWritable: () => writable,
    /** 给控制台展示用 */
    defaults: BEHAVIOR_DEFAULTS,
  };
}
