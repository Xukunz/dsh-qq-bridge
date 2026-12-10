// ACCOUNT-STATUS-30 bridge-level proof: real `createBridge` + real authenticated console HTTP.
//
// Only EXTERNAL TRANSPORTS are stubbed: a local in-process fake OneBot v11 HTTP server. The real
// production `createOneBotApi` (`getStatus`/`getLoginInfo` deadlines + at-most-one read retry) and
// the real console server/provider assembly are exercised end to end. No real QQ/NapCat, no DSH,
// no backend, no model, no network egress and no message send happens here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, includes, notIncludes, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';
import { createConsoleServer } from '../../src/console/server.js';
import { startMockOneBot } from '../mock/onebot-mock.js';

const TOKEN = 'console-token-account-health-0123456789abcdef';
const EXPECTED = '1000000001';
const ROOT = path.resolve(import.meta.dirname, '../..');
const PERSONA = path.join(ROOT, 'persona', '鲸鱼娘', 'persona.md');
const ACCOUNT_KEYS = ['actualId', 'checkedAt', 'expectedId', 'lastHealthyAt', 'reason', 'severity', 'stale', 'status', 'supported'];
const PRE_EXISTING_OVERVIEW_KEYS = [
  'ok', 'now', 'uptime', 'onebot', 'dsh', 'allow', 'audit',
  'uptimeMs', 'sessions', 'recentMessages', 'turnHealth', 'pricing',
];

function fakeRpc() {
  const calls = [];
  const rpc = {
    calls,
    async call(method, args) {
      calls.push({ method, args });
      throw new Error('SECRET_SENTINEL_DSH_RPC');
    },
  };
  return rpc;
}

function writeConfig(dir, { platform, actionMode, selfId, httpUrl, accessToken }) {
  const state = path.join(dir, 'state');
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(state, 'sessions.json'), JSON.stringify({ version: 1, sessions: {} }), { mode: 0o600 });
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    dsh: {
      baseUrl: 'http://127.0.0.1:1', authToken: 'test-dsh-token', sessionCwd: state,
      provider: 'deepseek-official', model: 'deepseek-flash', agentPreset: 'qq-chat',
    },
    onebot: {
      platform, mode: 'reverse-ws', actionMode, httpUrl, accessToken,
      inboundToken: 'test-inbound-token', listenHost: '127.0.0.1', listenPort: 31400,
      selfId,
    },
    backend: { enabled: false, wsToken: 'test-backend-token', baseUrl: 'http://127.0.0.1:1' },
    voice: { personaFile: PERSONA },
    allow: { groups: ['20001'], private: ['30001'], commandsWithoutMention: true, denyUsers: [], allowAllWhenEmpty: false },
    stickers: { enabled: false, dir: path.join(dir, 'stickers') },
    knowledge: { enabled: false },
    console: { enabled: false, host: '127.0.0.1', port: 0, token: TOKEN },
    social: { enabled: false, analysis: { enabled: false } },
    socialTopics: { enabled: false },
    offlineRecovery: { enabled: false },
    deliveryRecovery: { enabled: false },
    log: { level: 'error', auditPath: path.join(dir, 'audit.log') },
  }), { mode: 0o600 });
  return configPath;
}

async function harness({ platform, actionMode, selfId, mockUrl, mockToken }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-health-bridge-'));
  const configPath = writeConfig(dir, { platform, actionMode, selfId, httpUrl: mockUrl, accessToken: mockToken });
  const contextRpc = fakeRpc();
  const intent = { calls: 0, judge: async () => { intent.calls += 1; throw new Error('SECRET_SENTINEL_MODEL'); } };
  const bridge = await createBridge({ configPath, env: {}, deps: { contextRpc, intentJudge: intent.judge } });
  // Count backend query executions without replacing health() semantics.
  const backend = bridge.backend;
  const originalExecute = backend.execute;
  const backendQueries = { execute: 0 };
  backend.execute = async (...args) => { backendQueries.execute += 1; return originalExecute(...args); };
  const close = async () => {
    try { await bridge.stop(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  return { bridge, contextRpc, intent, backendQueries, close };
}

test('ACCTBR-01 real createBridge + authenticated console HTTP: account state present in overview, no side effects', async () => {
  const mock = await startMockOneBot({ selfId: EXPECTED });
  const h = await harness({
    platform: 'qq-account', actionMode: 'http', selfId: EXPECTED,
    mockUrl: mock.baseUrl, mockToken: mock.token,
  });
  let server = null;
  try {
    eq(typeof h.bridge.consoleProviders.overview, 'function', 'existing overview provider stays');
    eq(h.bridge.consoleProviders.account, undefined, 'no new console provider entry: block is added to overview only');

    server = createConsoleServer({ config: h.bridge.config, log: h.bridge.log, providers: h.bridge.consoleProviders });
    const addr = await server.listen();
    const base = `http://127.0.0.1:${addr.port}`;

    // Existing auth boundary unchanged.
    eq((await fetch(`${base}/api/overview`)).status, 401, 'unauthenticated overview remains 401');

    const res = await fetch(`${base}/api/overview`, { headers: { 'x-console-token': TOKEN } });
    eq(res.status, 200);
    eq(res.headers.get('cache-control'), 'no-store');
    includes(res.headers.get('content-type') ?? '', 'application/json');
    const body = await res.json();

    // Existing overview semantics/keys remain untouched.
    for (const key of PRE_EXISTING_OVERVIEW_KEYS) ok(Object.prototype.hasOwnProperty.call(body, key), `pre-existing overview key remains: ${key}`);
    eq(typeof body.ok, 'boolean');
    eq(body.onebot.actionMode, 'http');
    eq(body.onebot.mode, 'reverse-ws');
    eq(Object.hasOwn(body, 'backend'), false);
    eq(typeof body.dsh.baseUrl, 'string');

    // `account` is the only added field, with the fixed bounded contract.
    eq(Object.keys(body.account).sort(), ACCOUNT_KEYS, 'fixed account contract');
    eq(body.account.supported, true);
    eq(body.account.status, 'online');
    eq(body.account.severity, 'ok');
    eq(body.account.expectedId, EXPECTED);
    eq(body.account.actualId, EXPECTED);
    eq(body.account.reason, 'online');
    eq(body.account.stale, false);
    ok(Number.isFinite(body.account.checkedAt), 'checkedAt epochMs');
    ok(Number.isFinite(body.account.lastHealthyAt), 'lastHealthyAt epochMs');

    // The observation used exactly the two bounded read-only OneBot actions; nothing was sent,
    // no backend query / model / DSH RPC ran.
    eq(mock.calls.map((c) => c.action).sort(), ['get_login_info', 'get_status']);
    ok(mock.calls.every((c) => c.action === 'get_status' || c.action === 'get_login_info'), 'read-only actions only');
    ok(mock.calls.every((c) => !String(c.action).startsWith('send')), 'no message send');
    eq(h.backendQueries.execute, 0, 'no backend query execution');
    eq(h.contextRpc.calls.length, 0, 'no DSH RPC / model call');
    eq(h.intent.calls, 0, 'no model intent judge call');
    const serialized = JSON.stringify(body.account);
    notIncludes(serialized, 'mock-bot');
    notIncludes(serialized, mock.token);
    notIncludes(serialized, 'SECRET');

    // Cache is part of the production path: a second overview read inside 10s reuses the observation.
    const checkedAt = body.account.checkedAt;
    const again = await (await fetch(`${base}/api/overview?token=${encodeURIComponent(TOKEN)}`)).json();
    eq(mock.calls.length, 2, 'second overview read inside TTL makes no new OneBot calls');
    eq(again.account.checkedAt, checkedAt);
    eq(again.account.status, 'online');

    // statusSnapshot consumers / health protocol are unchanged: account is not leaked elsewhere.
    const system = await (await fetch(`${base}/api/system`, { headers: { 'x-console-token': TOKEN } })).json();
    eq(system.account, undefined, 'account is overview-only');
    ok(Object.prototype.hasOwnProperty.call(system, 'connections'));
    eq(h.bridge.consoleProviders.overview.constructor.name, 'AsyncFunction', 'overview remains an async provider');
    const health = await h.bridge.health();
    eq(Object.keys(health).sort(), ['backend', 'catalog', 'dsh', 'onebot', 'orchestrator', 'queue']);
    eq(health.onebot.clientId, EXPECTED);
    eq(health.backend.ok, false);
    eq(health.backend.code, 'BACKEND_DISABLED');
  } finally {
    if (server) await server.close();
    await h.close();
    await mock.close();
  }
});

test('ACCTBR-02 unsupported official+synthetic-WS bridge: account unsupported, zero OneBot/backend/model actions', async () => {
  const mock = await startMockOneBot({ selfId: '10001' });
  const h = await harness({
    platform: 'qq-official', actionMode: 'ws', selfId: '10001',
    mockUrl: mock.baseUrl, mockToken: mock.token,
  });
  try {
    mock.setFailMode('none');
    const body = await h.bridge.consoleProviders.overview();
    for (const key of PRE_EXISTING_OVERVIEW_KEYS) ok(Object.prototype.hasOwnProperty.call(body, key), `pre-existing overview key remains: ${key}`);
    eq(Object.keys(body.account).sort(), ACCOUNT_KEYS);
    eq(body.account.supported, false);
    eq(body.account.status, 'unsupported');
    eq(body.account.severity, 'neutral');
    eq(body.account.expectedId, null, 'official platform has no numeric QQ account authority');
    eq(body.account.actualId, null);
    eq(body.account.reason, 'unsupported');
    eq(mock.calls.length, 0, 'unsupported mode is rejected before any OneBot action');
    eq(h.backendQueries.execute, 0);
    eq(h.contextRpc.calls.length, 0);
    eq(h.intent.calls, 0);
  } finally {
    await h.close();
    await mock.close();
  }
});

await runAll();
