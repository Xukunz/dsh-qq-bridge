// 四引擎统一单轮 JSON 结构化输出协议、防泄露 Fail-Closed 解析器、
// 精准软风纪拦截器，以及单群反串冷却状态机。
import fs from 'node:fs';
import path from 'node:path';
import { looksLikeEngineArtifact, looksLikeReasoningLeak } from './reply-guard.js';
import { isSilenceOnly } from '../render/silence.js';

export const VALID_ACTIONS = Object.freeze(['reply', 'sticker_only', 'text_and_sticker', 'silence']);
export const VALID_STYLES = Object.freeze(['normal', 'roast', 'troll_play', 'visual_comment']);

/** 标准 JSON Schema（供 Claude --json-schema / Codex --output-schema 与 Prompt 约束使用）。 */
export const CHAT_REPLY_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    brief_plan: { type: 'string', description: '极简内部判断（不超过40字，不发到群里）' },
    action: { type: 'string', enum: ['reply', 'sticker_only', 'text_and_sticker', 'silence'] },
    style: { type: 'string', enum: ['normal', 'roast', 'troll_play', 'visual_comment'] },
    reply: { type: 'array', items: { type: 'string' }, description: '要发到群里的短句列表（0~3条）；silence/sticker_only 时为空数组' },
    sticker_id: { type: ['string', 'null'], description: '候选表情的序号(如"1")或真实id，不发表情则为null' },
    sticker_query: { type: ['string', 'null'], description: '若候选中无合适图但想发表情，给2~6字回应意图词供检索，否则null' },
  },
  required: ['brief_plan', 'action', 'style', 'reply', 'sticker_id', 'sticker_query'],
  additionalProperties: false,
});

/** Gemini API responseSchema 格式（使用 nullable: true 替代联合类型）。 */
export const GEMINI_CHAT_REPLY_SCHEMA = Object.freeze({
  type: 'OBJECT',
  properties: {
    brief_plan: { type: 'STRING' },
    action: { type: 'STRING', enum: ['reply', 'sticker_only', 'text_and_sticker', 'silence'] },
    style: { type: 'STRING', enum: ['normal', 'roast', 'troll_play', 'visual_comment'] },
    reply: { type: 'ARRAY', items: { type: 'STRING' } },
    sticker_id: { type: 'STRING', nullable: true },
    sticker_query: { type: 'STRING', nullable: true },
  },
  required: ['brief_plan', 'action', 'style', 'reply', 'sticker_id', 'sticker_query'],
});

/** 构造四引擎通用的结构化输出指令。 */
export function buildStructuredOutputInstruction({ imageReply = false, hasStickers = false, trollAllowed = true } = {}) {
  const lines = [
    '【输出协议（严格 JSON）】只输出单个合法 JSON 对象，不要 Markdown 代码块、不要解释、不要前缀后缀。字段固定：',
    '{"brief_plan":"<=30字内部判断","action":"reply|sticker_only|text_and_sticker|silence","style":"normal|roast|troll_play|visual_comment","reply":["短句1"],"sticker_id":null,"sticker_query":null}',
    '- brief_plan 仅供内部记录，绝不会发到群里；想沉默时 action="silence", reply=[]。',
    '- reply 为准备发到群里的短句数组（默认1~3条，日常短句为主；认真答疑可完整表达）。',
  ];
  if (hasStickers) {
    lines.push('- 想只发表情包时 action="sticker_only", reply=[]；想先说一句再配图时 action="text_and_sticker"。sticker_id 可填下方候选序号(如"1")或真实 id；若候选里没有趁手的图，可留 sticker_id=null 并填 sticker_query（2~6字回应意图词，如"盯"、"无语"、"好图"）。');
  } else {
    lines.push('- 本轮无表情发送权限：action 只能是 "reply" 或 "silence"，sticker_id 和 sticker_query 均填 null。');
  }
  if (imageReply) {
    lines.push('- 看图回合：有提问就答重点，普通美图/泳装/擦边图/梗图可 style="visual_comment" 松弛鉴赏、冷淡锐评或甩应景表情包，严禁当风纪委员提醒撤回/炸群/封号。');
  }
  if (!trollAllowed) {
    lines.push('【本轮禁止反串】近期已反串过，本轮 style 禁止选 "troll_play"，请用 normal/roast/visual_comment 自然接话或沉默。');
  } else {
    lines.push('- 反串条件：仅当群友抛出明显暴论、离谱 Flag、钓鱼带节奏或熟人挑衅时，才可选 style="troll_play" 顺着荒谬逻辑一本正经捧杀或滑坡；严禁在 reply 里补“开个玩笑/狗头保命/我是反串/别当真”破功。普通闲聊或认真求助禁止强行反串。');
  }
  return lines.join('\n');
}

/** 剥离反串破功尾注（狗头保命 / 开个玩笑 / 我是反串，含组合括号形式）。 */
const TROLL_BRACKET_RE = /[\s]*[（(\[【][^）)\]】]{0,24}(?:开个?玩笑|狗头保命|手动狗头|我是反串|反串的|别当真|纯属整活|开玩笑的|\/s)[^）)\]】]{0,24}[）)\]】][！!。.\s]*$/iu;
const TROLL_DISCLAIMER_RE = /[\s，,。！!（(\[【]*(?:开个?玩笑|狗头保命|手动狗头|我是反串|反串的|别当真|纯属整活|开玩笑的|\/s)[）)\]】！!。.\s]*$/iu;

export function stripTrollDisclaimer(text) {
  let s = String(text ?? '').trim();
  for (let i = 0; i < 4; i += 1) {
    const next = s.replace(TROLL_BRACKET_RE, '').replace(TROLL_DISCLAIMER_RE, '').trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

/**
 * 精准软风纪说教拦截器：
 * 严禁单凭孤立的“封号/撤回”误伤（如讨论游戏封号截图/删稿截图），
 * 仅匹配明确的劝阻/风纪说教句式。
 */
const PRUDISH_MODERATION_RE = /(?:(?:快|赶紧|赶快|赶忙|趁早|抓紧|还是|最好|建议|麻烦|请)\s*(?:把.{0,6})?(?:撤回|删了|删掉)|(?:^|[？?！!，,。\s])(?:撤回吧|快撤|赶紧撤)|(?:真会|容易|小心|别把|不怕|怕不是要?)(?:把)?(?:群)?(?:炸群|封群|封号|群没了|号没了|被封|违规)|(?:大白天|大下午|大晚上|在群里|公共群).{0,8}(?:发这个|发这种|别发|少发)|(?:少发|别发|不要发)(?:这种|这类|这些|涩图|色图|擦边|黄图)|(?:注意|控制|把握)(?:一下)?(?:尺度|影响|分寸)|(?:违反|不符合|遵守)(?:群规|社区规范|平台规定)|(?:拿.{1,10}编.{0,6}段子.{0,6}没劲)|(?:不太合适|不适合在群里发|容易被封|小心炸群))/u;
const GAME_BAN_CONTEXT_RE = /(?:封号|误封|外挂|脚本|封禁|申诉|解封|撤回消息|撤回功能|删稿|游戏账号|steam|vac|b站|官号)/iu;

export function detectPrudishModeration(replyText, question = '') {
  const t = String(replyText ?? '').trim();
  if (!t) return { hit: false, match: null };
  // 如果群友自己在问游戏封号/撤回问题，放宽对“封号/撤回”讨论的误伤，但依然拦截“快撤回/炸群/注意尺度”等劝阻发图句式
  const m = PRUDISH_MODERATION_RE.exec(t);
  if (!m) return { hit: false, match: null };
  if (GAME_BAN_CONTEXT_RE.test(String(question ?? '')) && !/(?:快撤回|炸群|群没了|注意尺度|少发这种|发这个)/.test(m[0])) {
    return { hit: false, match: null };
  }
  return { hit: true, match: m[0] };
}

/** 平衡括号提取首个 JSON 对象文本（先剥离 Markdown 代码块围栏）。 */
export function extractFirstJsonObject(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return null;
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) s = fenced[1].trim();
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

const LEAK_JSON_KEY_RE = /"(?:brief_plan|sticker_query|sticker_id|action|style)"\s*:|^\s*\{[\s\S]*\}?\s*$/u;

function resolveStickerId(rawId, stickerChoices = []) {
  if (rawId == null) return null;
  const s = String(rawId).trim();
  if (!s || s.toLowerCase() === 'null') return null;
  // 支持候选序号 1..N
  if (/^\d{1,2}$/.test(s)) {
    const idx = Number(s) - 1;
    if (idx >= 0 && idx < stickerChoices.length) return stickerChoices[idx].id;
    return null;
  }
  // 支持真实 id
  const found = stickerChoices.find((c) => c.id === s);
  if (found) return found.id;
  // 若提供了真实 id（即使不在前6候选里，由桥接二次校验），允许安全字符集透传
  return /^[\w.-]{2,80}$/.test(s) ? s : null;
}

/**
 * 解析并校验四引擎输出。
 * @returns {{
 *   ok:boolean, structured:boolean, leaked:boolean, fallback:boolean,
 *   briefPlan:string, action:string, style:string, text:string,
 *   replyLines:string[], stickerId:string|null, stickerQuery:string|null
 * }}
 */
export function parseStructuredReply(raw, { stickerChoices = [], question = '' } = {}) {
  const src = String(raw ?? '').trim();
  if (!src || isSilenceOnly(src)) {
    return {
      ok: true, structured: false, leaked: false, fallback: false,
      briefPlan: '', action: 'silence', style: 'normal', text: '<SILENCE>',
      replyLines: [], stickerId: null, stickerQuery: null,
    };
  }

  const jsonText = extractFirstJsonObject(src);
  if (jsonText) {
    try {
      const obj = JSON.parse(jsonText);
      if (obj && typeof obj === 'object' && !Array.isArray(obj) && VALID_ACTIONS.includes(obj.action)) {
        const action = obj.action;
        const style = VALID_STYLES.includes(obj.style) ? obj.style : 'normal';
        const briefPlan = typeof obj.brief_plan === 'string' ? obj.brief_plan.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
        const rawLines = Array.isArray(obj.reply)
          ? obj.reply
          : (typeof obj.reply === 'string' && obj.reply.trim() ? [obj.reply] : []);
        const replyLines = rawLines
          .map((item) => {
            const s = String(item ?? '').trim();
            return style === 'troll_play' ? stripTrollDisclaimer(s) : s;
          })
          .filter((line) => line && !isSilenceOnly(line))
          .slice(0, 3);

        const stickerId = resolveStickerId(obj.sticker_id, stickerChoices);
        const stickerQuery = typeof obj.sticker_query === 'string' && obj.sticker_query.trim() && obj.sticker_query.trim().toLowerCase() !== 'null'
          ? obj.sticker_query.trim().slice(0, 40)
          : null;

        if (action === 'silence') {
          return {
            ok: true, structured: true, leaked: false, fallback: false,
            briefPlan, action: 'silence', style, text: '<SILENCE>',
            replyLines: [], stickerId: null, stickerQuery: null,
          };
        }
        if (action === 'sticker_only') {
          return {
            ok: true, structured: true, leaked: false, fallback: false,
            briefPlan, action: 'sticker_only', style,
            text: replyLines.join('\n'), // 仅作发送失败时的备选，orchestrator 根据 action='sticker_only' 控制只发图
            replyLines, stickerId, stickerQuery,
          };
        }
        if (action === 'text_and_sticker') {
          return {
            ok: true, structured: true, leaked: false, fallback: false,
            briefPlan, action: 'text_and_sticker', style,
            text: replyLines.join('\n'),
            replyLines, stickerId, stickerQuery,
          };
        }
        // action === 'reply'
        return {
          ok: true, structured: true, leaked: false, fallback: false,
          briefPlan, action: replyLines.length ? 'reply' : 'silence', style,
          text: replyLines.length ? replyLines.join('\n') : '<SILENCE>',
          replyLines, stickerId: null, stickerQuery: null,
        };
      }
    } catch {
      // JSON 解析失败 → 进入 Fail-Closed 防泄露检测
    }
  }

  // Fail-Closed 防泄露检测：疑似残缺 JSON、思考过程泄露或裸模型名，绝不透传进群！
  if (
    LEAK_JSON_KEY_RE.test(src)
    || looksLikeReasoningLeak(src)
    || looksLikeEngineArtifact(src, question)
    || /^```/u.test(src)
    || src.includes('<thought>')
  ) {
    return {
      ok: false, structured: false, leaked: true, fallback: false,
      briefPlan: '', action: 'silence', style: 'normal', text: '',
      replyLines: [], stickerId: null, stickerQuery: null,
    };
  }

  // 干净纯中文短句兜底（兼容模型偶发退化或历史纯文本桩）
  const lines = src.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 3);
  return {
    ok: true, structured: false, leaked: false, fallback: true,
    briefPlan: '', action: lines.length ? 'reply' : 'silence', style: 'normal',
    text: lines.length ? lines.join('\n') : '<SILENCE>',
    replyLines: lines, stickerId: null, stickerQuery: null,
  };
}

/**
 * 单群反串冷却状态机（默认触发一次后冷却 5 轮群聊，严禁连续尬串）。
 * @param {{file?:string, cooldownTurns?:number, fsImpl?:object, log?:object}} opts
 */
export function createTrollCooldown({ file = null, cooldownTurns = 5, fsImpl = fs, log = null } = {}) {
  /** @type {Map<string, {remaining:number, lastAt:string|null, totalTriggers:number}>} */
  const byKey = new Map();

  if (file) {
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      for (const [k, v] of Object.entries(parsed?.byKey ?? {})) {
        if (!v || typeof v !== 'object') continue;
        byKey.set(k, {
          remaining: Math.max(0, Math.min(20, Number(v.remaining) || 0)),
          lastAt: v.lastAt ? String(v.lastAt) : null,
          totalTriggers: Math.max(0, Number(v.totalTriggers) || 0),
        });
      }
    } catch { /* 首次运行 */ }
  }

  function persist() {
    if (!file) return;
    try {
      fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      fsImpl.writeFileSync(tmp, JSON.stringify({ version: 1, byKey: Object.fromEntries(byKey) }, null, 2), { mode: 0o600 });
      fsImpl.renameSync(tmp, file);
    } catch (err) {
      log?.warn?.('troll-cooldown.persist-failed', { error: String(err?.message ?? err) });
    }
  }

  return {
    /** 当前群是否允许触发反串（remaining === 0 才允许）。 */
    canTroll(key) {
      const entry = byKey.get(String(key ?? ''));
      return !entry || entry.remaining <= 0;
    },
    remaining(key) {
      return byKey.get(String(key ?? ''))?.remaining ?? 0;
    },
    /** 每次群聊回复完成后调用：若本轮用了 troll_play 则重置冷却，否则递减 1。 */
    recordTurn(key, style) {
      const k = String(key ?? '');
      if (!k) return;
      const cur = byKey.get(k) ?? { remaining: 0, lastAt: null, totalTriggers: 0 };
      if (style === 'troll_play') {
        cur.remaining = cooldownTurns;
        cur.lastAt = new Date().toISOString();
        cur.totalTriggers += 1;
      } else if (cur.remaining > 0) {
        cur.remaining = Math.max(0, cur.remaining - 1);
      }
      byKey.set(k, cur);
      persist();
    },
    snapshot: () => Object.fromEntries(byKey),
  };
}
