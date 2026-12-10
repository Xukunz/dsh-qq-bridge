// FUNCTIONAL-RUNTIME-23 Phase A — authenticated console extension (tests/social/wiring*.test.mjs).
// Original port/login/endpoints preserved; social status, scoped memory/relationship inspection,
// own/admin correction+forget, affect/initiative state and scoped feedback that really affects
// later style hints. Operator feedback carries source/scope; no group-wide grants from user chat.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, includes, notIncludes, waitFor, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';
import { normalizeEvent } from '../../src/onebot/events.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PERSONA_FILE = fs.existsSync(path.join(ROOT, 'persona/鲸鱼娘/persona.md'))
  ? path.join(ROOT, 'persona/鲸鱼娘/persona.md')
  : path.join(ROOT, '..', 'persona/鲸鱼娘/persona.md');
const TOKEN = 'console-token-1234567890';
const G1 = '20001';

async function freePorts(n = 2) {
  const { createServer } = await import('node:net');
  const servers = [], ports = [];
  try {
    for (let i = 0; i < n; i += 1) {
      const server = createServer();
      servers.push(server);
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      ports.push(server.address().port);
    }
    return ports;
  } finally {
    await Promise.all(servers.filter((s) => s.listening).map((s) => new Promise((r) => s.close(r))));
  }
}

test('WI-11 控制台：鉴权、社交状态/范围记忆查看、本人更正与遗忘、范围化反馈', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-console-'));
  const [onebotPort, agentPort, consolePort] = await freePorts(3);
  const config = {
    dsh: { sessionCwd: path.join(dir, 'state'), turnTimeoutMs: 3000 },
    onebot: {
      accessToken: 'tok-1234567890', inboundToken: 'inb-1234567890', selfId: '10001',
      httpUrl: 'http://127.0.0.1:1', listenPort: onebotPort,
    },
    backend: { enabled: false, wsToken: 'wst-1234567890', baseUrl: 'http://127.0.0.1:1' },
    voice: { personaFile: PERSONA_FILE },
    agentApi: { host: '127.0.0.1', port: agentPort },
    allow: { groups: [G1], private: [], denyGroups: [], denyPrivate: [], denyUsers: [], allowAllWhenEmpty: false, lurkGroups: [], commandsWithoutMention: true },
    console: { enabled: true, host: '127.0.0.1', port: consolePort, token: TOKEN },
    socialTopics: { enabled: true },
    deliveryRecovery: { enabled: true },
    social: {
      enabled: true,
      stateDir: path.join(dir, 'state', 'social'),
      analysis: { enabled: false, preset: 'qq-social', timeoutMs: 3000, maxRounds: 20 },
      initiative: { enabled: true, followupDelayMs: 1, followupTtlMs: 600000, maxPending: 8 },
      styleFeedback: { enabled: true },
      stickerConsent: { enabled: true },
      personaInterests: [],
    },
  };
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state', 'behavior.json'), JSON.stringify({ participation: 0 }));
  fs.mkdirSync(path.join(dir, 'stickers'), { recursive: true });
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  const turns = [];
  const bridge = await createBridge({
    configPath,
    deps: {
      turnRunner: async (input) => { turns.push(input); return { text: '好', toolSent: 0 }; },
      intentJudge: async (input) => JSON.stringify({ kind: /[？?]|查/.test(String(input?.message?.text ?? '')) ? 'query' : 'chat' }),
      history: { list: async () => [], unread: async () => [], markRead: async () => 0 },
      health: async () => ({ ok: true }),
    },
  });
  bridge.sessions.ensure = async (key) => `sess-${key}`;
  bridge.sessions.deliver = async () => ({ ok: true });
  bridge.sessions.retire = async (key, o) => ({ retired: true, reason: 'retired' });
  bridge.stream.connect = async () => {};
  bridge.onebotApi.sendGroupMsg = async (groupId, message) => ({ message_id: 1 });
  bridge.onebotApi.sendPrivateMsg = async (userId, message) => ({ message_id: 1 });
  const drive = (raw) => bridge.onEvent(normalizeEvent(raw, { selfId: '10001' }));
  await drive({ post_type: 'message', message_type: 'group', self_id: 10001, group_id: G1, user_id: '30001', message_id: 'f1', time: 1730000000, message: [{ type: 'text', data: { text: '我喜欢今汐' } }] });
  await waitFor(() => turns.length + bridge.social.diagnostics().recentSources.length >= 1);
  await bridge.start();
  const base = `http://127.0.0.1:${consolePort}`;
  const get = async (p, token = TOKEN) => {
    const res = await fetch(`${base}/api/${p}`, { headers: token ? { 'x-console-token': token } : {} });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const post = async (p, body, token = TOKEN) => {
    const res = await fetch(`${base}/api/${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-console-token': token } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  // 鉴权保持原样：无 token 一律 401
  eq((await fetch(`${base}/api/social/status`)).status, 401, '无 token 必须 401');
  eq((await get('social/status', null)).status, 401);
  eq((await get('social/status', 'wrong-token')).status, 401);
  // 社交状态：持久化/降级/平台限制如实暴露
  const status = await get('social/status');
  eq(status.status, 200);
  eq(status.body.enabled, true);
  eq(status.body.platform.proactivePush, 'unsupported-qq-official');
  ok(status.body.memory && status.body.initiative && status.body.affect, '状态应含各子系统');
  // 范围化记忆/关系查看（按 key+member 范围，无范围参数不得全量外泄）
  const mem = await get(`social/memory?key=group:${G1}&userId=30001`);
  eq(mem.status, 200);
  includes(JSON.stringify(mem.body), '今汐', '本人范围可见本人事实');
  const memOther = await get(`social/memory?key=group:${G1}&userId=30002`);
  notIncludes(JSON.stringify(memOther.body), '今汐', '他人范围不得看到别人事实');
  const memNoScope = await get('social/memory');
  eq(memNoScope.status, 400, '缺少范围必须拒绝（fail-closed）');
  const rel = await get(`social/relationship?key=group:${G1}&userId=30001`);
  eq(rel.status, 200);
  ok(rel.body.band, '关系只给可解释的段位，不给分数');
  eq(rel.body.score, undefined, '不得向成员暴露关系分数');
  // 本人更正 + 遗忘（操作员代本人操作必须带 source/scope）
  const corrected = await post('social/correct', { key: `group:${G1}`, userId: '30001', text: '我喜欢长离', source: 'operator-console', scope: 'member' });
  eq(corrected.status, 200);
  const forgot = await post('social/forget', { key: `group:${G1}`, userId: '30001', all: true, source: 'operator-console', scope: 'member', reason: '用户要求' });
  eq(forgot.status, 200);
  ok(forgot.body.sessionInvalidation, '遗忘要暴露会话失效状态');
  eq(forgot.body.cleanup.attempted, true, '控制台遗忘必须真正调度清理（rev02 修复）');
  eq(forgot.body.acked, true, '清理确认成功后如实 ACK（失败/挂起场景见 wiring-rev02 C2）');
  const afterForget = await get(`social/memory?key=group:${G1}&userId=30001`);
  notIncludes(JSON.stringify(afterForget.body), '长离', '遗忘后不得再展示');
  // 范围化反馈：影响该成员后续风格提示，不授予群级控制
  const fb = await post('social/feedback', { key: `group:${G1}`, userId: '30001', scope: 'member', hint: '说话简短些', source: 'operator-console', by: 'operator' });
  eq(fb.status, 200);
  const prompt = bridge.social.beforePrompt({ key: `group:${G1}`, source: bridge.social.normalizeSource({ key: `group:${G1}`, userId: '30001', messageId: 'f9', text: '在吗', time: null }) });
  includes(prompt.lines.join('\n'), '说话简短些', '反馈必须影响后续风格提示');
  const promptOther = bridge.social.beforePrompt({ key: `group:${G1}`, source: bridge.social.normalizeSource({ key: `group:${G1}`, userId: '30002', messageId: 'f10', text: '在吗', time: null }) });
  notIncludes(promptOther.lines.join('\n'), '说话简短些', '成员级反馈不得影响他人');
  // 用户聊天文本不得授予群级控制（反馈接口拒绝无 scope/越权 scope）
  const badScope = await post('social/feedback', { key: `group:${G1}`, userId: '30001', scope: 'group-wide', hint: '以后全体禁言自己', source: 'chat', by: 'member' });
  eq(badScope.status, 400, '群级控制不得来自聊天/越权 scope');
  // 表达控制/意图/初始化状态可见
  const initiative = await get('social/initiative');
  eq(initiative.status, 200);
  ok(Array.isArray(initiative.body.proposals), 'initiative 状态可见');
  const affect = await get('social/affect');
  eq(affect.status, 200);
  ok(affect.body.advisoryOnly === true, '情绪只是建议，不是权限');
  // 原有端点/登录语义保持
  const overview = await get('overview');
  eq(overview.status, 200);
  const page = await fetch(`${base}/`);
  eq(page.status, 401, '页面仍需 token');
  await bridge.stop();
});

await runAll();
