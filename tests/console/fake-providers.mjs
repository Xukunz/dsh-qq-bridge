// CONSOLE31 browser/UI harness data source.
//
// Every route exercised by the browser tests goes through the REAL `createConsoleServer`
// with these fake providers: no DSH/QQ/backend/network calls are made, no production
// config/state is read or written. The only synthetic response (`/api/context`) is
// intercepted in the browser (CONSOLE32 owns the real read-only route).
//
// The fixture data deliberately contains HTML/script injection samples, long fields,
// unknown/null context values and Chinese UI text so the browser check can prove
// escaping and honest "unknown vs 0" rendering.
import zlib from 'node:zlib';
import { createConsoleServer } from '../../src/console/server.js';

export const DEFAULT_TOKEN = 'console-token-web-test-41b7c9';
export const ROTATED_TOKEN = 'console-token-web-test-rotated-7f2e';
export const KEY_GROUP_A = 'group:20001';
export const KEY_GROUP_B = 'group:20002';
export const KEY_PRIVATE = 'private:30001';

export const XSS_TAG = '<img src=x onerror="window.__xss=1">';
export const XSS_SCRIPT = '<script>window.__xss_chat=1</script>';
export const XSS_ATTR = '" onmouseover="window.__xss_attr=1" data-evil="';

const silentLog = { info() {}, warn() {}, debug() {}, error() {}, audit() {} };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => Date.now();

// ---------------------------------------------------------------------------
// tiny PNG encoder (no external deps): 160x160 solid/pattern thumbnails.
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}
function makePng(size, pixel) {
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 3 + 1)] = 0; // filter type 0
    for (let x = 0; x < size; x += 1) {
      const [r, g, b] = pixel(x, y);
      const off = y * (size * 3 + 1) + 1 + x * 3;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
function stickerPng(tone) {
  const palettes = {
    teal: [23, 179, 163],
    slate: [96, 125, 156],
    amber: [217, 160, 63],
  };
  const [r, g, b] = palettes[tone] ?? palettes.teal;
  return makePng(160, (x, y) => {
    const ring = Math.min(255, Math.round(70 + 120 * (Math.sin((x + y) / 14) + 1) / 2));
    return [Math.round(r * (0.55 + ring / 512)), Math.round(g * (0.55 + ring / 512)), Math.round(b * (0.55 + ring / 512))];
  });
}

// ---------------------------------------------------------------------------
// fixture state + request recording
// ---------------------------------------------------------------------------
export function createFixtureState() {
  return {
    /** every provider call: {name, args} — used to prove exact mutation payloads. */
    calls: [],
    controls: {
      sessionsDelayMs: 0,
      chatDelayMs: 0,
      personaSaveDelayMs: 0,
      failPersonaSave: false,
      failPersonaSaveOnce: false,
      failOverviewOnce: false,
      failStickers: false,
      failKbSearch: false,
      failMemory: false,
      emptyStickers: false,
      emptyKb: false,
      emptyTurns: false,
      emptyAudit: false,
      noSessions: false,
    },
    mutated: { runtime: null, allow: null, behavior: null, persona: null },
  };
}

function record(state, name, args) {
  state.calls.push({ name, args });
}

function sessionRows() {
  return [
    {
      key: KEY_GROUP_A, sessionId: 'sess-a-9f3c2e71b455', title: '鸣潮频道', turns: 12, steps: 34,
      tokens: { cacheMiss: 1200, cacheHit: 3400, cacheWrite: 0, output: 900, total: 5500 },
      cost: 0.0123, costTier: '空闲时段', model: 'DeepSeek V4.1 Flash',
      recent: [
        { ts: now() - 600000, dir: 'in', text: '今天还打深塔吗？', nickname: '群友甲', userId: '30001' },
        { ts: now() - 560000, dir: 'out', text: '可以，晚点一起。', userId: '10001' },
        { ts: now() - 300000, dir: 'in', text: XSS_SCRIPT, nickname: XSS_TAG, userId: '30002', accepted: false, reason: 'duplicate-window' },
      ],
    },
    {
      key: KEY_GROUP_B, sessionId: 'sess-b-11aa22bb', title: `战舰世界 ${XSS_TAG}`, turns: 4, steps: 9,
      tokens: { cacheMiss: 800, cacheHit: 1200, cacheWrite: 0, output: 400, total: 2400 },
      cost: 0.0041, costTier: '空闲时段', model: 'DeepSeek V4.1 Flash',
      recent: [{ ts: now() - 900000, dir: 'in', text: '窝窝屎启动', nickname: '群友乙', userId: '30003' }],
    },
    {
      key: KEY_PRIVATE, sessionId: null, title: '(未建会话)', turns: 0, steps: 0,
      tokens: { cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0, total: 0 },
      cost: 0, costTier: '', model: '',
      recent: [{ ts: now() - 1200000, dir: 'in', text: '私聊测试消息', nickname: '私聊用户', userId: '30009' }],
    },
  ];
}

function chatMessages(key) {
  const base = [
    { ts: now() - 600000, dir: 'in', text: '今天还打深塔吗？', nickname: '群友甲', userId: '30001', accepted: true },
    { ts: now() - 560000, dir: 'out', text: '可以，晚点一起。', userId: '10001', accepted: true },
    { ts: now() - 300000, dir: 'in', text: XSS_SCRIPT, nickname: XSS_TAG, userId: '30002', accepted: false, reason: 'duplicate-window' },
    { ts: now() - 240000, dir: 'in', text: '收到，那我先去做日常。', nickname: '群友丙', userId: '30004', accepted: true },
  ];
  return key === KEY_GROUP_A ? base : base.slice(0, 2);
}

function behaviorFixture() {
  return {
    participation: 0.35, cooldownSec: 90, maxPerHour: 6,
    quietHours: [{ start: '23:30', end: '07:30' }],
    personaExtra: '在群里话少一点，多用短句。',
    reasoningEffort: 'max', turnTimeoutMs: 120000, maxReplyMessages: 3,
    stickerChance: 0.35, stickerCooldownSec: 600,
    engagementWindowSec: 180, followCooldownSec: 20, maxFollowReplies: 3,
  };
}

function socialStatusFixture() {
  return {
    enabled: true,
    platform: {
      proactivePush: 'unsupported-qq-official',
      arbitraryColdPush: false,
      passiveWindowFollowup: 'supported-inside-eligible-new-message',
    },
    memory: {
      facts: {
        total: 37, active: 31, conflicted: 2, superseded: 0, forgotten: 4, expired: 0,
        byValidity: { active: 31, conflicted: 2, forgotten: 4 },
        byCategory: { preference: 20, boundary: 5, profile: 12 },
        byTruthKind: { 'self-report': 24, observation: 11, hearsay: 2 },
      },
      derived: { total: 6, active: 5, invalid: 1 },
      sources: 52, events: 18, relationships: 4, tombstones: 3, watermarks: 2,
      sessionInvalidations: 2, pendingSessionInvalidations: 1,
      limits: { maxFacts: 5000, maxSources: 2000 },
      persistence: { file: 'state/social/memory.json', loaded: true, corrupt: false, writable: true, persistedWrites: 12, savedAt: now() - 45000, lastError: null },
    },
    affect: {
      interests: [
        { topic: '鸣潮', weight: 0.82, repeats: 7, reason: '多次主动提到', source: { key: KEY_GROUP_A } },
        { topic: '战舰世界', weight: 0.4, repeats: 3, reason: '群内话题重复出现', source: null },
      ],
      decisions: 12, degraded: false, writable: true, advisoryOnly: true,
    },
    initiative: {
      writable: true, degraded: false, pending: 2, acked: 1,
      proposals: [
        {
          id: 'ini-01', key: KEY_GROUP_A, target: KEY_GROUP_A, kind: 'followup',
          source: { key: KEY_GROUP_A, userId: '30001', messageId: 'm-55', text: '那明天还打吗？', time: now() - 7200000 },
          content: '可以明晚再一起打。', dueAt: now() + 60000, expiresAt: now() + 3600000,
          reason: '未完成的约定', status: 'pending', createdAt: now() - 3600000,
        },
        {
          id: 'ini-02', key: KEY_GROUP_B, target: '30003', kind: 'new-topic',
          source: { key: KEY_GROUP_B, userId: '30003', messageId: 'm-61', text: '新版本什么时候开？', time: now() - 5400000 },
          content: '新版本明天下午更新。', dueAt: now() + 120000, expiresAt: now() + 7200000,
          reason: '未回答问题', status: 'pending', createdAt: now() - 1800000,
        },
      ],
      followups: [],
    },
    analysis: { enabled: false, preset: 'qq-social', inflight: 0, dropped: 0, attempted: 0, completed: 0, failed: 0, queueBound: 16, stats: null },
    events: [
      { id: 'evt-1', title: '成员自述偏好', truthKind: 'self-report', attestedParticipants: ['30001'] },
      { id: 'evt-2', title: '群内约定复述', truthKind: 'observation', attestedParticipants: ['30001', '30003'] },
    ],
    feedback: {
      enabled: true, count: 2,
      scoped: [
        { id: 'fb-1', key: KEY_GROUP_A, userId: '30001', scope: 'member', hint: '说话简短些', by: 'operator', source: 'operator-console', at: now() - 86400000 },
        { id: 'fb-2', key: KEY_GROUP_A, userId: '30002', scope: 'conversation', hint: '少用网络梗', by: 'operator', source: 'operator-console', at: now() - 43200000 },
      ],
    },
    stickerConsent: { enabled: true, granted: 1, revoked: 0, state: 'granted', records: [] },
    persistence: {
      stateFile: 'state/social/social-runtime.json', stateWritable: true, stateCorrupt: false,
      memoryFile: 'state/social/memory.json', affectFile: 'state/social/affect.json', initiativeFile: 'state/social/initiative.json',
    },
    retention: { limit: 1024, note: '来源登记有界；超过上限的旧来源不再保留，不声称无限保留' },
    recentSources: [
      { key: KEY_GROUP_A, messageId: 'm-55', userId: '30001', time: now() - 7200000, timeSource: 'platform', observedAt: now() - 7199000 },
    ],
    sessionInvalidations: { pending: 1 },
    retirement: { pending: 1, inProgress: false, failures: [], lastError: null, capacity: 64, memoryPersistence: { writable: true } },
  };
}

function knowledgeItems() {
  return [
    {
      id: 'kb-1', term: '窝窝屎', aliases: ['wws', 'WOWS'],
      definition: '战舰世界（World of Warships）的群内俗称。',
      tags: ['战舰世界', '俗称'], category: '群黑话',
      source: { type: 'model', url: 'https://example.invalid/wiki' },
      status: 'active', certainty: 'unverified', hits: 3, updatedAt: '2026-10-28T12:00:00.000Z',
      origin: { type: 'model' }, history: [],
    },
    {
      id: 'kb-2', term: `爱弥斯${XSS_TAG}`, aliases: [],
      definition: `鸣潮角色，使用 ${XSS_ATTR} 属性。`,
      tags: ['鸣潮'], category: '鸣潮',
      source: { type: 'manual' }, status: 'active', certainty: 'verified', hits: 1,
      updatedAt: '2026-10-29T09:30:00.000Z', origin: { type: 'user' }, history: [],
    },
    {
      id: 'kb-3', term: '深塔', aliases: ['深渊'],
      definition: '鸣潮的高难副本。',
      tags: ['鸣潮', '副本'], category: '鸣潮',
      source: { type: 'model' }, status: 'conflicting', certainty: 'unverified', hits: 0,
      updatedAt: '2026-10-27T18:00:00.000Z', origin: { type: 'model' }, history: [],
    },
  ];
}

function stickerItems() {
  return [
    { id: 'sticker-01', file: 'sticker-01.png', tags: ['开心', '笑'], desc: '开心地摇尾巴', enabled: true, bytes: 1234, mime: 'image/png', source: 'manual' },
    { id: 'sticker-02', file: 'sticker-02.png', tags: ['无语', '呆滞'], desc: '不知道说什么', enabled: true, bytes: 2345, mime: 'image/png', source: 'auto' },
    { id: 'sticker-03', file: 'sticker-03.png', tags: [], desc: '', enabled: true, bytes: 3456, mime: 'image/png', source: 'auto' },
  ];
}

function turnRows() {
  return [
    {
      ts: now() - 120000, key: KEY_GROUP_A,
      prompt: '今天还打深塔吗？', thinking: '用户在问今晚的安排；先直接回答，再补一句轻松的邀约。'.repeat(6),
      tools: [{ name: 'qq_send_message', args: '{"text":"可以，晚点一起。"}' }],
      usage: { cacheMiss: 20, cacheHit: 100, cacheWrite: 0, output: 15, total: 135 },
      cost: 0.0008, costTier: '空闲时段', model: 'DeepSeek V4.1 Flash',
      reply: '可以，晚点一起。', durationMs: 1200, action: 'replied', images: 0,
    },
    {
      ts: now() - 600000, key: KEY_GROUP_B,
      prompt: '窝窝屎启动', thinking: '',
      tools: [], usage: { cacheMiss: 12, cacheHit: 40, cacheWrite: 0, output: 0, total: 52 },
      cost: 0.0002, costTier: '空闲时段', model: 'DeepSeek V4.1 Flash',
      reply: '', durationMs: 640, action: 'silent', images: 0,
    },
  ];
}

function auditRows() {
  return [
    { ts: '2026-10-29T20:00:00.000Z', event: 'bridge.started', data: { port: 31400, mode: 'reverse-ws' } },
    { ts: '2026-10-29T20:05:00.000Z', event: 'orchestrator.routed', data: { key: KEY_GROUP_A, score: 0.82, topic: '鸣潮' } },
    { ts: '2026-10-29T20:06:00.000Z', event: 'console.persona-saved', data: { source: 'persona/鲸鱼娘/persona.md', bytes: 4812, note: XSS_TAG } },
    { ts: '2026-10-29T20:07:00.000Z', event: 'social.correct', data: { key: KEY_GROUP_A, userId: '30001', scope: 'member', note: XSS_ATTR } },
    { ts: '2026-10-29T20:08:00.000Z', event: 'bridge.inbound-failed', data: { message: 'timeout', retry: 2 } },
  ];
}

// ---------------------------------------------------------------------------
// providers
// ---------------------------------------------------------------------------
export function createFakeProviders(state) {
  const controls = state.controls;
  const stickerPngs = { 'sticker-01': stickerPng('teal'), 'sticker-02': stickerPng('slate'), 'sticker-03': stickerPng('amber') };
  let personaText = '# 鲸鱼娘人设\n\n你是大肥鱼群里的鲸鱼娘。\n\n测试注入样本：</textarea><img src=x onerror="window.__xss_persona=1">\n\n保持温柔、简短。';

  const providers = {
    overview: async () => {
      record(state, 'overview');
      if (controls.failOverviewOnce) {
        controls.failOverviewOnce = false;
        throw new Error('overview 测试注入失败（只失败一次）');
      }
      return {
        ok: true, now: now(), uptime: '3h12m', uptimeMs: 11520000,
        sessions: controls.noSessions ? 0 : 3, recentMessages: 42, pricing: '2026-11-04',
        onebot: { mode: 'reverse-ws', actionMode: 'ws', connections: 1 },
        dsh: { baseUrl: 'http://127.0.0.1:3081', preset: 'qq-chat', sessions: 2 },
        allow: { groups: ['20001'], groupsAll: false, private: 1, allowAllWhenEmpty: false, commandsWithoutMention: true, denyGroups: [] },
        audit: auditRows(),
        turnHealth: { inflight: 0, lastTurnAgoMs: 125000, lastInboundAgoMs: 600000, stalled: true },
      };
    },
    sessions: {
      list: async () => {
        record(state, 'sessions.list');
        if (controls.sessionsDelayMs > 0) await sleep(controls.sessionsDelayMs);
        return controls.noSessions ? [] : sessionRows();
      },
      reset: async (key) => {
        record(state, 'sessions.reset', { key });
        return { retired: true, sessionId: 'sess-b-11aa22bb', archived: true };
      },
    },
    allow: {
      get: () => {
        record(state, 'allow.get');
        return state.mutated.allow ?? {
          groups: ['20001'], private: ['30009'], denyGroups: ['90001'],
          denyPrivate: [], allowAllWhenEmpty: false, lurkGroups: ['20009'],
          commandsWithoutMention: true, denyUsers: ['88888'],
        };
      },
      update: async (patch) => {
        record(state, 'allow.update', patch);
        state.mutated.allow = { ...(state.mutated.allow ?? providers.allow.get()), ...patch };
        return state.mutated.allow;
      },
    },
    persona: {
      get: () => {
        record(state, 'persona.get');
        return { text: personaText, source: 'persona/鲸鱼娘/persona.md', bytes: Buffer.byteLength(personaText) };
      },
      save: async (text) => {
        record(state, 'persona.save', { text });
        if (controls.personaSaveDelayMs > 0) await sleep(controls.personaSaveDelayMs);
        if (controls.failPersonaSave || controls.failPersonaSaveOnce) {
          controls.failPersonaSaveOnce = false;
          throw new Error('人格文件写入被测试注入拒绝（磁盘只读）');
        }
        personaText = text;
        state.mutated.persona = text;
        return {
          saved: true, bytes: Buffer.byteLength(text), source: 'persona/鲸鱼娘/persona.md',
          note: '错误话术/语气线索已即时生效；聊天人设需重跑 node scripts/install-dsh-mcp.mjs（会把人设写进 preset）并重启 DSH',
        };
      },
    },
    usage: async () => {
      record(state, 'usage');
      const rows = sessionRows().map((s) => ({
        key: s.key, title: s.title, tokens: s.tokens, cost: s.cost, costTier: s.costTier, model: s.model,
      }));
      const total = rows.reduce((acc, r) => {
        acc.tokens.cacheMiss += r.tokens.cacheMiss;
        acc.tokens.cacheHit += r.tokens.cacheHit;
        acc.tokens.output += r.tokens.output;
        acc.tokens.total += r.tokens.total;
        acc.cost += r.cost;
        return acc;
      }, { tokens: { cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0, total: 0 }, cost: 0 });
      return {
        ok: true, rows, total,
        priceTable: { version: '2026-11-04', currency: 'CNY', symbol: '¥', fallbackModel: 'deepseek-flash' },
        estimated: true,
        note: '金额按当前时段单价估算（命中/未命中/输出分桶计价）；token 数取 DSH 会话投影累计',
      };
    },
    behavior: {
      get: () => {
        record(state, 'behavior.get');
        const current = state.mutated.behavior ?? behaviorFixture();
        return { ...current, defaults: behaviorFixture(), efforts: ['low', 'high', 'max'], effectiveEffort: current.reasoningEffort || 'max', provider: 'deepseek-official', model: 'deepseek-flash' };
      },
      update: async (patch) => {
        record(state, 'behavior.update', patch);
        state.mutated.behavior = { ...(state.mutated.behavior ?? behaviorFixture()), ...patch };
        return { ...state.mutated.behavior, applyEffort: patch.reasoningEffort !== undefined ? { applied: 1, failed: 0 } : null };
      },
    },
    stickers: {
      stats: () => {
        record(state, 'stickers.stats');
        return { dir: 'stickers/', count: controls.emptyStickers ? 0 : 3, enabled: true, autoCollect: true, autoCount: 2 };
      },
      list: () => {
        if (controls.failStickers) throw new Error('表情库测试注入失败');
        return controls.emptyStickers ? [] : stickerItems();
      },
      search: (query, limit) => {
        record(state, 'stickers.search', { query, limit });
        const q = String(query ?? '').trim();
        if (!q) return [];
        return stickerItems()
          .filter((it) => it.tags.some((t) => t.includes(q)) || it.desc.includes(q) || it.id.includes(q))
          .slice(0, limit)
          .map((it) => ({ id: it.id, file: it.file, tags: it.tags, desc: it.desc, mime: it.mime, bytes: it.bytes, score: 0.82 }));
      },
      raw: (id) => {
        record(state, 'stickers.raw', { id });
        const buf = stickerPngs[id];
        if (!buf) return null;
        return { buf, mime: 'image/png', item: stickerItems().find((it) => it.id === id) };
      },
      setTags: (id, patch) => {
        record(state, 'stickers.setTags', { id, patch });
        const item = stickerItems().find((it) => it.id === id);
        return item ? { ...item, tags: patch.tags, desc: patch.desc ?? item.desc } : null;
      },
      send: async (key, id) => {
        record(state, 'stickers.send', { key, id });
        const item = stickerItems().find((it) => it.id === id);
        return { sent: 1, id, tags: item?.tags ?? [] };
      },
    },
    turns: {
      list: (limit) => {
        record(state, 'turns.list', { limit });
        return controls.emptyTurns ? [] : turnRows().slice(0, limit);
      },
      stats: () => {
        const rows = controls.emptyTurns ? [] : turnRows();
        return {
          count: rows.length,
          totalTokens: rows.reduce((n, r) => n + (r.usage?.total ?? 0), 0),
          totalCost: rows.reduce((n, r) => n + (r.cost ?? 0), 0),
          writable: true,
        };
      },
    },
    knowledge: {
      stats: () => {
        record(state, 'knowledge.stats');
        const items = knowledgeItems();
        return {
          count: controls.emptyKb ? 0 : items.length,
          categories: [...new Set(items.map((i) => i.category))],
          sources: items.reduce((acc, i) => { const k = i.source?.type ?? 'unknown'; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
          writable: true, enabled: true, file: 'state/knowledge.json',
        };
      },
      list: (opts = {}) => {
        record(state, 'knowledge.list', opts);
        if (controls.emptyKb) return [];
        let rows = knowledgeItems();
        const q = String(opts.query ?? '').trim();
        if (q) rows = rows.filter((it) => [it.term, ...(it.aliases ?? []), it.definition, ...(it.tags ?? [])].join(' ').includes(q));
        return rows.slice(-Math.max(1, opts.limit ?? 100)).reverse();
      },
      search: (q, limit) => {
        record(state, 'knowledge.search', { q, limit });
        if (controls.failKbSearch) throw new Error('知识库检索测试注入失败');
        if (!String(q ?? '').trim()) return [];
        return knowledgeItems()
          .filter((it) => it.term.includes(q) || it.definition.includes(q) || (it.aliases ?? []).some((a) => a.includes(q)))
          .slice(0, limit)
          .map((it) => ({ ...it, score: 0.91 }));
      },
      add: (payload) => {
        record(state, 'knowledge.add', payload);
        return {
          added: true,
          entry: {
            id: 'kb-9', term: payload.term, definition: payload.definition,
            aliases: payload.aliases ?? [], tags: payload.tags ?? [], category: payload.category ?? '',
            source: { type: 'operator' }, status: 'active', certainty: 'verified', hits: 0,
          },
        };
      },
      remove: (id) => {
        record(state, 'knowledge.remove', { id });
        return id === 'kb-1';
      },
    },
    chat: async (key, limit) => {
      record(state, 'chat.get', { key, limit });
      if (controls.chatDelayMs > 0) await sleep(controls.chatDelayMs);
      return { key, messages: chatMessages(key).slice(-limit) };
    },
    system: async () => {
      record(state, 'system');
      return {
        ok: true, bridgeVersion: '0.1.0-p1', node: process.version, pid: process.pid,
        platform: `${process.platform} ${process.arch}`, hostname: 'console-v2-test-host',
        uptimeMs: 7200000, processUptimeSec: 9000, memoryMB: 118.4,
        ports: {
          console: '127.0.0.1:3100', bridgeWs: '127.0.0.1:31400',
          agentApi: '127.0.0.1:31401', dsh: 'http://127.0.0.1:3081',
        },
        stateFiles: { sessions: 1024, recent: 2048, behavior: 512, runtime: 128, audit: 65536 },
        queues: { sessions: 3, dshPending: 0 },
        limits: { perMinuteCalls: 30, dedupeWindowMs: 5000, queueMax: 50, maxReplyMessages: 3, turnTimeoutMs: 120000 },
        connections: { mode: 'reverse-ws', actionMode: 'ws', connections: 1 },
        recentProblems: [
          { ts: '2026-10-29T19:40:00.000Z', event: 'bridge.inbound-failed', data: { message: 'timeout' } },
          { ts: '2026-10-29T19:45:00.000Z', event: 'backend.query-timeout', data: { ms: 22000 } },
        ],
      };
    },
    approvals: async () => {
      record(state, 'approvals');
      return {
        policy: '工具守卫前置拒绝（policy 层直接拦下高风险工具，不进入人工审批）',
        allowedTools: ['mcp__qq-safe__qq_*', 'mcp__web-safe__*'],
        deniedToolCount: 3,
        deniedToolSample: ['bash', 'write', 'edit'],
        agentApi: { calls: 5, rejected: 2, sent: 1, delivered: 1 },
        note: 'DSH 侧若出现 approval 请求目前不会被转发到 QQ（工具已被前置拦截）；如需人工审批流可后续接入 remote approval 通道。',
      };
    },
    runtime: {
      get: () => {
        record(state, 'runtime.get');
        const current = state.mutated.runtime ?? { mode: 'normal' };
        return {
          ...current,
          modes: ['normal', 'queries-only', 'mute'],
          labels: { normal: '正常回复', 'queries-only': '只回命令（闲聊静默）', mute: '静默（全部不回复）' },
        };
      },
      update: (patch) => {
        record(state, 'runtime.update', patch);
        state.mutated.runtime = { ...(state.mutated.runtime ?? { mode: 'normal' }), ...patch };
        return state.mutated.runtime;
      },
    },
    social: {
      status: () => {
        record(state, 'social.status');
        return socialStatusFixture();
      },
      memory: ({ key, userId }) => {
        record(state, 'social.memory', { key, userId });
        if (controls.failMemory) throw new Error('社交记忆读取测试注入失败');
        return {
          key, userId,
          facts: [
            {
              id: 'fact-1', memberId: userId, key, text: `喜欢鸣潮角色长离 ${XSS_TAG}`,
              category: 'preference', aspect: 'favorite_character', value: '长离',
              truthKind: 'self-report', validity: 'active', version: 2, conflictIds: [],
              observedAt: now() - 86400000, confirmedAt: now() - 80000000, expiresAt: null, seenCount: 3,
              provenance: [{ sourceId: 'src-1', messageId: 'm-11', userId, time: now() - 86400000 }],
            },
            {
              id: 'fact-2', memberId: userId, key, text: '不接受凌晨私聊打扰', category: 'boundary', aspect: 'quiet_hours',
              value: 'no-late-night-dm', truthKind: 'self-report', validity: 'active', version: 1, conflictIds: [],
              observedAt: now() - 172800000, confirmedAt: null, expiresAt: null, seenCount: 1,
              provenance: [{ sourceId: 'src-2', messageId: 'm-12', userId, time: now() - 172800000 }],
            },
          ],
          uncertain: [
            {
              id: 'fact-9', memberId: userId, key, text: '好像也玩绝区零', category: 'preference', aspect: 'game',
              value: '绝区零', truthKind: 'hearsay', validity: 'conflicted', version: 1,
              conflictIds: ['fact-10'], observedAt: now() - 400000000, confirmedAt: null,
              expiresAt: null, seenCount: 1, provenance: [{ sourceId: 'src-9', messageId: 'm-19', userId, time: now() - 400000000 }],
              uncertain: true, hearsay: true,
            },
          ],
          summaries: [
            { id: 'der-1', text: '喜欢鸣潮角色长离（由成员自述归纳）', derivedFrom: ['fact-1'], observedAt: now() - 80000000, provenance: [{ sourceId: 'src-1', messageId: 'm-11', userId, time: now() - 86400000 }] },
          ],
          events: [{ id: 'evt-1', title: '成员自述偏好', truthKind: 'self-report', at: now() - 86400000 }],
          suppressed: { superseded: 1, forgotten: 2, expired: 0, joke: 1, fiction: 0, conflicting: 1, nonFactual: 1, derivedInvalid: 0 },
        };
      },
      relationship: ({ key, userId }) => {
        record(state, 'social.relationship', { key, userId });
        return {
          key, userId, band: 'familiar', aliases: ['群友甲', '甲甲'],
          knownSince: now() - 30 * 86400000, lastInteractionAt: now() - 3600000,
          evidence: { sharedEvents: 3, exchanges: 14, activeDays: 5, boundaryAgreements: 1, confirmations: 2 },
          note: '只给可解释的熟悉段位与证据计数；不向成员暴露关系分数，关系不是权限来源',
        };
      },
      affect: ({ key } = {}) => {
        record(state, 'social.affect', { key });
        return {
          mood: { joy: 0.42, amusement: 0.3, frustration: 0.05, tiredness: 0.2, concern: 0.1 },
          summary: 'mood joy 0.42, amusement 0.30, frustration 0.05; willingness 0.78',
          willingness: 0.78, hints: ['playful framing fits', 'be considerate'],
          uncertainty: false, boundary: { active: false },
          interests: socialStatusFixture().affect.interests,
          advisoryOnly: true,
          note: '情绪/兴趣只影响可裁量闲聊表达，不改变查询权限与交付',
        };
      },
      initiative: () => {
        record(state, 'social.initiative');
        const d = socialStatusFixture();
        return {
          proposals: d.initiative.proposals, pending: d.initiative.pending,
          platform: { proactivePush: d.platform.proactivePush, arbitraryColdPush: d.platform.arbitraryColdPush, passiveWindowFollowup: d.platform.passiveWindowFollowup },
          writable: true, degraded: false,
        };
      },
      correct: async (body) => {
        record(state, 'social.correct', body);
        return { status: 'corrected', factIds: ['fact-1'], persisted: true, cleanup: { attempted: true, acked: true, deferred: false, error: null } };
      },
      forget: async (body) => {
        record(state, 'social.forget', body);
        return { status: 'forgotten', forgotten: 2, denied: 0, tombstones: 2, sessionInvalidation: { id: 'inv-1' }, acked: false, cleanup: { attempted: true, acked: false, deferred: true, error: null } };
      },
      feedback: (body) => {
        record(state, 'social.feedback', body);
        return { ok: true, status: 'recorded', feedback: { id: 'fb-9', key: body.key, userId: body.userId, scope: body.scope ?? 'member', hint: body.hint, by: body.by ?? 'operator' } };
      },
    },
    audit: async (limit) => {
      record(state, 'audit', { limit });
      if (controls.emptyAudit) return [];
      return auditRows().slice(0, Math.min(limit, auditRows().length));
    },
  };
  return providers;
}

// ---------------------------------------------------------------------------
// real console server backed by fake providers (loopback only)
// ---------------------------------------------------------------------------
export async function startFakeConsole({ token = DEFAULT_TOKEN, port = 0, state = null } = {}) {
  const fixtureState = state ?? createFixtureState();
  const providers = createFakeProviders(fixtureState);
  const server = createConsoleServer({
    config: { console: { enabled: true, host: '127.0.0.1', port, token } },
    log: silentLog,
    providers,
  });
  const addr = await server.listen();
  return {
    state: fixtureState,
    providers,
    server,
    addr,
    token,
    origin: `http://127.0.0.1:${addr.port}`,
    url: `http://127.0.0.1:${addr.port}/`,
  };
}

export async function stopFakeConsole(handle) {
  if (!handle?.server) return;
  try {
    handle.server.server?.closeAllConnections?.();
  } catch {
    /* ignore */
  }
  await handle.server.close();
}
