// CONSOLE32 真实 createBridge 接线：注入 fake RPC，证明 server-owned 会话映射选择正确、
// 只调用 session/projections、social 管理器为 null 时禁用、HTTP 路由可端到端服务。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, includes, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';
import { createConsoleServer } from '../../src/console/server.js';
import { TOKEN, K, fakeRpc, projection, pressure, route, noticeCodes } from './context-helpers.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PERSONA = path.join(ROOT, 'persona', '鲸鱼娘', 'persona.md');

function valuesBySession() {
  return {
    'session-chat-1': {
      title: 'chat-合成',
      tokenUsage: { uncachedInputTokens: 8_100_000, outputTokens: 7_200_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      modelSelection: { lastUsed: route('deepseek-official', 'deepseek-flash', 'low'), next: route('deepseek-official', 'deepseek-flash', 'low') },
      contextPressure: pressure({ projectedTokens: 1111, pressureTokens: 1000, contextWindow: 1000000 }),
    },
    'session-intent-1': {
      title: 'intent-合成',
      modelSelection: { lastUsed: route('deepseek-official', 'deepseek-flash', 'low'), next: route('deepseek-official', 'deepseek-flash', 'low') },
      contextPressure: pressure({ projectedTokens: 2222, pressureTokens: 2000, contextWindow: 1000000 }),
    },
  };
}

async function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'console32-bridge-'));
  const state = path.join(dir, 'state');
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(state, 'sessions.json'), JSON.stringify({
    version: 1, sessions: { [K]: 'session-chat-1' }, sessionPolicies: {},
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(state, 'intent-sessions.json'), JSON.stringify({
    version: 1, sessions: { [K]: 'session-intent-1' }, sessionPolicies: {},
  }), { mode: 0o600 });
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    dsh: {
      baseUrl: 'http://127.0.0.1:1', authToken: 'test-dsh-token', sessionCwd: state,
      provider: 'deepseek-official', model: 'deepseek-flash', agentPreset: 'qq-chat',
    },
    onebot: {
      selfId: '10001', accessToken: 'test-qq-token', inboundToken: 'test-inbound-token',
      httpUrl: 'http://127.0.0.1:1', listenHost: '127.0.0.1', listenPort: 45678,
    },
    backend: { enabled: false, wsToken: 'test-backend-token', baseUrl: 'http://127.0.0.1:1' },
    voice: { personaFile: PERSONA },
    allow: { groups: ['20001'], private: ['30001'], commandsWithoutMention: true, denyUsers: [], allowAllWhenEmpty: false },
    stickers: { enabled: false, dir: path.join(dir, 'stickers') },
    knowledge: { enabled: false },
    console: { enabled: true, host: '127.0.0.1', port: 0, token: TOKEN },
    social: { enabled: false, analysis: { enabled: false } },
    socialTopics: { enabled: false },
    offlineRecovery: { enabled: false },
    deliveryRecovery: { enabled: false },
    log: { level: 'error', auditPath: path.join(dir, 'audit.log') },
  }), { mode: 0o600 });

  const rpc = fakeRpc((_method, args) => projection(valuesBySession()[args.sessionId] ?? null, 31));
  const bridge = await createBridge({ configPath, env: {}, deps: { contextRpc: rpc } });
  const close = async () => {
    try { await bridge.stop(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  return { dir, bridge, rpc, close };
}

test('CTXBRIDGE-01 真实 createBridge：只从 server-owned 三张映射取 sessionId，且只发 projection RPC', async () => {
  const h = await harness();
  try {
    eq(typeof h.bridge.consoleProviders.context?.get, 'function', 'consoleProviders.context 必须接线');
    eq(h.bridge.socialSessions, null, 'social 未启用时管理器必须为 null');

    const chat = await h.bridge.consoleProviders.context.get(K, 'chat');
    eq(chat.status, 'available');
    eq(chat.key, K);
    eq(chat.kind, 'chat');
    eq(chat.context.usedTokens, 1111);
    eq(chat.model.id, 'deepseek-flash');
    includes(noticeCodes(chat), 'observation_time_unknown');
    eq(chat.compaction, { status: 'unknown', observedAt: null });

    const intent = await h.bridge.consoleProviders.context.get(K, 'intent');
    eq(intent.status, 'available');
    eq(intent.context.usedTokens, 2222);

    const social = await h.bridge.consoleProviders.context.get(K, 'social');
    eq(social.status, 'not-created');
    eq(noticeCodes(social), ['kind_disabled']);

    eq(await h.bridge.consoleProviders.context.get('group:UNKNOWNKEY', 'chat'), null);

    eq(h.rpc.calls.map((c) => c.method), ['session/projections', 'session/projections']);
    eq(h.rpc.calls.map((c) => c.args.sessionId), ['session-chat-1', 'session-intent-1']);
    ok(h.rpc.calls.every((c) => c.args.request === undefined), '不得二次包装 request');
    ok(h.rpc.calls.every((c) => c.opts?.timeout === 1500), '必须使用 1.5s 有界超时');
  } finally {
    await h.close();
  }
});

test('CTXBRIDGE-02 真实 createBridge + 真实 console HTTP 服务器：/api/context 端到端可用', async () => {
  const h = await harness();
  let server = null;
  try {
    server = createConsoleServer({ config: h.bridge.config, log: h.bridge.log, providers: h.bridge.consoleProviders });
    const addr = await server.listen();
    const base = `http://127.0.0.1:${addr.port}`;
    const res = await fetch(`${base}/api/context?key=${encodeURIComponent(K)}&kind=chat`, {
      headers: { 'x-console-token': TOKEN },
    });
    eq(res.status, 200);
    eq(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    eq(body.status, 'available');
    eq(body.context.usedTokens, 1111);
    eq(body.context.observedAt, null);
    eq(body.compaction.status, 'unknown');
    // 401 保持原样。
    eq((await fetch(`${base}/api/context?key=${encodeURIComponent(K)}&kind=chat`)).status, 401);
  } finally {
    if (server) await server.close();
    await h.close();
  }
});

await runAll();
