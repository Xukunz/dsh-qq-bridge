// P1-E2E-01：mock 环境端到端（收事件 → 准入/去重/seq → 回发消息），不联网、不发真实 QQ 消息。
import fs from 'node:fs';
import path from 'node:path';
import { test, eq, ok, waitFor, runAll } from '../harness.mjs';
import { createOneBotClient } from '../../src/onebot/client.js';
import { createLogger } from '../../src/log.js';
import { intake } from '../../src/pipeline/intake.js';
import { createDedupe } from '../../src/pipeline/dedupe.js';
import { createQueue } from '../../src/pipeline/queue.js';
import { createWatermark } from '../../src/pipeline/watermark.js';
import { startMockOneBot, connectMockWs } from '../mock/onebot-mock.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const INBOUND = 'inbound-token-abcdef0123456789';

function makeConfig(mock) {
  return {
    dsh: { baseUrl: 'http://127.0.0.1:1', authToken: '', provider: 'x', model: 'x', reasoningEffort: 'max', agentPreset: 'qq-chat', workspaceTitle: 'x', sessionCwd: '/tmp' },
    onebot: { mode: 'reverse-ws', listenHost: '127.0.0.1', listenPort: 0, httpUrl: mock.baseUrl, accessToken: mock.token, inboundToken: INBOUND, selfId: '', actionTimeoutMs: 2000 },
    allow: { groups: ['20001'], private: [], denyGroups: [], denyPrivate: [], allowAllWhenEmpty: false, lurkGroups: [] },
    backend: { enabled: false, baseUrl: '', wsToken: '', botId: 'x', botSelfId: '', timeoutMs: 1000, readonlyAllow: [], deny: ['x'], pathMap: {} },
    router: { high: 0.85, mid: 0.55, marginMin: 0.15, contextBoost: 0.08, ambiguityPenalty: 0.1, maxCandidates: 5, fastPath: false },
    voice: { mode: 'auto', personaFile: '', personaFallbackFile: '', softLimit: 60, hardLimit: 150 },
    send: { gapMs: 0, maxChars: 500, replyToTrigger: true, dedupeWindowMs: 5000, queueMax: 50, queueMaxTotal: 500, imageMaxBytes: 1024 },
    agentApi: { host: '127.0.0.1', port: 0 },
  };
}

test('E2E-01 群消息 → 准入 → 去重 → seq → 回发（含重复消息只回一次）', async () => {
  const mock = await startMockOneBot({ selfId: '10001' });
  const log = createLogger({ level: 'error' });
  const config = makeConfig(mock);
  const dedupe = createDedupe({ windowMs: config.send.dedupeWindowMs });
  const queue = createQueue({ perKeyMax: config.send.queueMax, totalMax: config.send.queueMaxTotal, log });
  const watermark = createWatermark({});
  const handled = [];

  const client = createOneBotClient({ config, log });
  // 业务侧：准入 → 去重 → seq → 串行回发（这就是 P6 orchestrator 的最小骨架）
  client.onEvent(async (event) => {
    // §2.4 的唯一实现：self_id（已在 events.js 归一化时过滤）→ 去重 → 黑/白名单 → 旁观门
    const verdict = intake(event, { allow: config.allow, dedupe });
    if (!verdict.accept) {
      log.audit('message.rejected', { key: event.key, reason: verdict.reason });
      return;
    }
    const seq = watermark.next(event.key);
    await queue.runSerial(event.key, async () => {
      const payload = `收到：${event.text}（seq=${seq}）`;
      handled.push({ key: event.key, payload });
      await client.api.sendGroupMsg(event.groupId, [
        client.api.segment.reply(event.messageId),
        client.api.segment.text(payload),
      ]);
    });
  });

  await client.start();
  const ws = connectMockWs({ port: client.port, token: INBOUND });
  await ws.open();

  // §2.4：群聊必须点名（或群在 lurkGroups）才会投递，所以消息里带 @bot。
  const message = (id) => ({ post_type: 'message', message_type: 'group', self_id: 10001, group_id: 20001, user_id: 30001, message_id: id, message: [{ type: 'at', data: { qq: 10001 } }, { type: 'text', data: { text: '你好' } }] });
  ws.send(message(101));
  await waitFor(() => handled.length === 1, { message: '未处理首条消息' });
  ws.send(message(101)); // 重复 message_id → 去重（不占用白名单判定也不回发）
  ws.send({ ...message(102), group_id: 20002 }); // 非白名单群
  ws.send({ ...message(103), message: [{ type: 'text', data: { text: '这条没点名' } }] }); // 未点名 → 旁观门拦下
  ws.send({ ...message(104), message: [{ type: 'text', data: { text: '点我' } }, { type: 'at', data: { qq: 10001 } }] });
  await waitFor(() => handled.length === 2, { message: '第二条合法消息未处理' });

  const sends = mock.callsTo('send_group_msg');
  eq(sends.length, 2, `只应回发 2 条，实际 ${sends.length}`);
  eq(sends[0].params.group_id, '20001');
  eq(sends[0].params.message[0], { type: 'reply', data: { id: '101' } });
  eq(sends[0].params.message[1].data.text, '收到：你好（seq=1）');
  eq(sends[1].params.message[1].data.text, '收到：点我（seq=2）', 'seq 应在同一会话内自增；未点名/非白名单消息不占 seq');
  eq(watermark.get('group:20001'), 2);
  eq(watermark.get('group:20002'), 0, '被拒的群不应分配 seq');

  ws.close();
  await client.stop();
  await mock.close();
});

test('E2E-01 依赖为零：package.json 的 dependencies/devDependencies 为空', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  eq(Object.keys(pkg.dependencies ?? {}), []);
  eq(Object.keys(pkg.devDependencies ?? {}), []);
  ok(pkg.engines.node.includes('22'), 'engines.node 必须声明 >=22.13');
});

test('E2E-01 源码里不出现 require/第三方 import（只允许 node: 与相对路径）', () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) files.push(full);
    }
  };
  walk(path.join(ROOT, 'src'));
  const bad = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/^\s*import\s+[^'"]*from\s+['"]([^'"]+)['"]/gm)) {
      const spec = m[1];
      if (!spec.startsWith('node:') && !spec.startsWith('./') && !spec.startsWith('../')) bad.push(`${path.relative(ROOT, file)} → ${spec}`);
    }
    if (/\brequire\s*\(/.test(text)) bad.push(`${path.relative(ROOT, file)} → require()`);
  }
  eq(bad, [], 'src/ 只允许 node: 内置模块与相对导入');
});

await runAll();
