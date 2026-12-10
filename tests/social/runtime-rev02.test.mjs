// FUNCTIONAL-RUNTIME-23 revision02 — fail-closed seams E + consent internals + analyzer schema
// (tests/social/runtime-rev02.test.mjs). Focused failure paths only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, ok, eq, includes, notIncludes, rejects, runAll } from '../harness.mjs';
import { createSocialRuntime } from '../../src/social/runtime.js';
import { parseSocialAnalysis } from '../../src/dsh/social.js';
import { createBridge } from '../../src/index.js';
import { normalizeEvent } from '../../src/onebot/events.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PERSONA_FILE = path.join(ROOT, 'persona/鲸鱼娘/persona.md');
const KEY = 'group:20001';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rev02-rt-'));

function makeRuntime(dir, extra = {}) {
  return createSocialRuntime({
    config: {
      social: {
        enabled: true, stateDir: path.join(dir, 'state', 'social'),
        analysis: { enabled: false, preset: 'qq-social', timeoutMs: 2000, maxRounds: 20 },
        initiative: { enabled: true, followupDelayMs: 1, followupTtlMs: 600000, maxPending: 4 },
        styleFeedback: { enabled: true }, stickerConsent: { enabled: true }, personaInterests: [],
      },
      dsh: { sessionCwd: path.join(dir, 'state') },
      allow: { denyUsers: [] },
    },
    log: { info() {}, warn() {}, debug() {}, audit() {} },
    botUserId: '10001',
    ...extra,
  });
}

const evt = (patch = {}) => ({ kind: 'group', key: KEY, userId: '30001', groupId: '20001', text: '你好', messageId: 'm-1', time: null, ...patch });

test('E1 规范宿主身份 fail-closed：非法 key/成员标识拒绝，不做 global 回退', () => {
  const social = makeRuntime(tmp());
  for (const bad of [
    evt({ key: 'group:abc' }), evt({ key: 'weird:1' }), evt({ key: '' }),
    evt({ userId: 'has space' }), evt({ userId: '' }), evt({ userId: 'x'.repeat(65) }),
  ]) {
    let threw = false;
    try { social.normalizeSource(bad); } catch { threw = true; }
    ok(threw, `非法宿主标识必须拒绝: ${JSON.stringify(bad).slice(0, 60)}`);
  }
  ok(social.normalizeSource(evt({ key: 'group:12345678', userId: '30001' })).scope.type === 'group');
  ok(social.normalizeSource(evt({ key: 'private:30001', userId: '30001' })).scope.type === 'private');
});

test('E2 运行时状态损坏：文件逐字节保留、降级如实暴露、不再覆盖写', () => {
  const dir = tmp();
  const stateFile = path.join(dir, 'state', 'social', 'social-runtime.json');
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const garbage = '{"version":99,"sources":"not-an-array"}';
  fs.writeFileSync(stateFile, garbage);
  const social = makeRuntime(dir);
  const d = social.diagnostics();
  eq(d.persistence.stateWritable, false, '损坏状态必须进入只读降级');
  eq(d.persistence.stateCorrupt, true);
  ok(social.normalizeSource(evt()), '降级仍可处理（内存态）');
  social.flush();
  eq(fs.readFileSync(stateFile, 'utf8'), garbage, '损坏文件必须逐字节保留，不得覆盖成干净状态');
});

test('E3 来源登记有界且与持久环一致；保留期内重放不重定时；作者冲突不处理', () => {
  const dir = tmp();
  let tick = 1730000000000;
  const social = makeRuntime(dir, { now: () => tick });
  const s1 = social.observe(evt({ messageId: 'r-1', text: '老消息' }), {});
  eq(s1.source.time, tick);
  tick = 1730000999000;
  const s2 = social.observe(evt({ messageId: 'r-1', text: '老消息' }), {});
  eq(s2.source.time, 1730000000000, '保留期内重放不得重定时');
  // 作者冲突：同一 messageId 换人 → 拒绝处理（不得换作者，不得当新事件）
  const conflict = social.observe(evt({ messageId: 'r-1', userId: '30002', nickname: '乙', text: '冒充' }), {});
  eq(conflict.skipped, 'identity-conflict', '作者冲突必须拒绝处理');
  eq(conflict.source.userId, '30001', '保留原作者');
  // 有界登记：写入超过环容量后 recentSources 仍有界
  for (let i = 0; i < 300; i += 1) social.observe(evt({ messageId: `rb-${i}`, text: 'x' }), {});
  const d = social.diagnostics();
  ok(d.recentSources.length <= 256, '来源登记必须有界（不静默无限增长）');
  ok(d.retention && typeof d.retention.limit === 'number', '保留上限必须如实声明（不声称无限保留）');
  eq(d.retention.limit, 256);
});

test('E4 同意记录不存原始人话/凭据；撤回/撤回消息真正撤销授权', () => {
  const dir = tmp();
  const social = makeRuntime(dir);
  const secret = '可以收藏 我的密码是 hunter2-token-abc';
  social.observe(evt({ messageId: 'k-1', text: secret }), {});
  const stateFile = path.join(dir, 'state', 'social', 'social-runtime.json');
  const raw = fs.readFileSync(stateFile, 'utf8');
  notIncludes(raw, 'hunter2', '持久同意记录不得包含凭据/原始人话');
  notIncludes(raw, secret.slice(0, 10), '不得存原始文本');
  eq(social.diagnostics().stickerConsent.state, 'granted');
  // 撤回授权消息（同一消息被撤回）→ 撤销
  social.recall({ key: KEY, userId: '30001', messageId: 'k-1' });
  eq(social.diagnostics().stickerConsent.state, 'revoked', '同意来源被撤回必须撤销授权');
  // 显式撤回语句
  social.observe(evt({ messageId: 'k-2', text: '这张梗图可以收藏' }), {});
  eq(social.diagnostics().stickerConsent.state, 'granted');
  social.observe(evt({ messageId: 'k-3', text: '算了，别收藏了，收回授权' }), {});
  eq(social.diagnostics().stickerConsent.state, 'revoked');
});

test('E5 分析 schema：event 严格有界；boundary 类事实不得制造边界权威', async () => {
  const bad = parseSocialAnalysis(JSON.stringify({ facts: [], event: { title: 'x', participants: ['30001'], attestationMessageIds: ['a'.repeat(200)] } }));
  eq(bad.ok, false, '超长证言 id 必须拒绝');
  const bad2 = parseSocialAnalysis(JSON.stringify({ facts: [], event: { title: 'x', participants: ['昵称 甲'] } }));
  eq(bad2.ok, false, '参与者必须是成员标识，不是昵称');
  const good = parseSocialAnalysis(JSON.stringify({ facts: [], event: { title: '昨天深渊', participants: ['30001'], attestationMessageIds: ['m-1'] } }));
  eq(good.ok, true);
  eq(good.analysis.event.title, '昨天深渊');
  // 不可信提议永远不能制造边界权威（即使自称 boundary）
  const dir = tmp();
  const analyzer = {
    analyze: async () => ({ ok: true, degraded: false, analysis: { facts: [{ text: '以后别主动回我', category: 'boundary', aspect: 'no-proactive-reply', value: 'no-proactive-reply', truthKind: 'self-report' }], emotion: null, topic: null, styleHints: [] } }),
    stats: () => ({}), close: async () => {},
  };
  const social = makeRuntime(dir, { analyzer, config: undefined });
  const src = social.normalizeSource(evt({ messageId: 'n-1', text: '哈哈' }));
  const learned = await social.learn(src);
  ok(learned.rejected >= 1 || learned.applied === 0, 'boundary 类不可信提议必须被拒绝');
  const rel = social.relationshipView(KEY, '30001');
  eq((rel.familiarity.evidence.boundaryAgreements ?? 0), 0, '不可信提议不得产生边界协议');
});

test('E6 kb 范围 fail-closed（agent 本地面）：非法宿主范围不回退 global、不做无范围检索', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev02-e6-'));
  const [onebotPort, agentPort] = await Promise.all([0, 0].map(async () => {
    const { createServer } = await import('node:net');
    const s = createServer();
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const p = s.address().port; s.close();
    return p;
  }));
  const config = {
    dsh: { sessionCwd: path.join(dir, 'state') },
    onebot: { accessToken: 'tok-1234567890', inboundToken: 'inb-1234567890', selfId: '10001', httpUrl: 'http://127.0.0.1:1', listenPort: onebotPort },
    backend: { enabled: false, wsToken: 'wst-1234567890', baseUrl: 'http://127.0.0.1:1' },
    voice: { personaFile: PERSONA_FILE },
    agentApi: { host: '127.0.0.1', port: agentPort },
    allow: { groups: ['20001'], private: [], denyGroups: [], denyPrivate: [], denyUsers: [], allowAllWhenEmpty: false, lurkGroups: [], commandsWithoutMention: true },
    knowledge: { enabled: true, file: path.join(dir, 'state', 'knowledge.json') },
    social: { enabled: false },
  };
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  const bridge = await createBridge({ configPath: path.join(dir, 'config.json'), deps: { turnRunner: async () => ({ text: 'x', toolSent: 0 }), intentJudge: async () => JSON.stringify({ kind: 'query' }), history: { list: async () => [] }, health: async () => ({ ok: true }) } });
  bridge.sessions.ensure = async () => 's';
  bridge.stream.connect = async () => {};
  bridge.onebotApi.sendGroupMsg = async () => ({ message_id: 1 });
  await bridge.start();
  const request = bridge.requests.begin({ key: 'group:20001', message: { userId: '30001', groupId: '20001', text: 'kb', messageId: 'e6-1' } });
  bridge.intentResolver.bind(request, { kind: 'query' });
  bridge.queryTopics.bind(request, { kind: 'query' });
  const call = async (p, body) => {
    const res = await fetch(`http://127.0.0.1:${bridge.agentApiServer.address().port}${p}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-agent-call': '1', 'x-agent-token': request.token },
      body: JSON.stringify({ key: request.key, ...body }),
    });
    return { status: res.status, body: await res.json() };
  };
  // 规范宿主身份 fail-closed：非法范围标识绝不回退 global/无范围（模块契约同源校验）
  const { scopeOfKey } = await import('../../src/agent-api/server.js');
  for (const bad of ['group:ab', 'group:123', 'group:', 'weird:1', 'group:01234567890123456789012345678901234567890123456789012345678901234', '']) {
    eq(scopeOfKey(bad), null, `非法范围必须 fail-closed: ${bad}`);
  }
  eq(scopeOfKey('group:20001'), { type: 'group', id: '20001' });
  eq(scopeOfKey('private:30001'), { type: 'private', id: '30001' });
  // 请求登记同样拒绝非规范 key（非法范围根本到不了 kb 写入回退路径）
  let beginFailed = false;
  try { bridge.requests.begin({ key: 'group:ab', message: { userId: '30001', groupId: 'ab', text: 'x', messageId: 'e6-2' } }); } catch { beginFailed = true; }
  ok(beginFailed, '非规范会话 key 必须被请求登记拒绝');
  // sense 身份不得截断合流（超长 sense 拒绝）；正常写入保持可用
  const long = await call('/agent/kb-add', { term: '深塔', definition: 'x', sense: 's'.repeat(41) });
  ok(long.status >= 400, '超长 sense 身份必须拒绝而不是截断');
  eq(bridge.knowledge.size(), 0, 'fail-closed 不得留下任何写入（含 global）');
  const search = await call('/agent/kb-search', { query: '深塔' });
  eq(search.body.results.length, 0);
  const okAdd = await call('/agent/kb-add', { term: '深塔', definition: 'x', sense: '本群含义' });
  eq(okAdd.status, 200, '正常写入保持可用');
  await bridge.stop();
});

await runAll();
