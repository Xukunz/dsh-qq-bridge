// 2026-11-19 复盘：每条群消息都串行过一次约 5.5s 的意图判别，群里一刷屏就排队，
// 收到→开始处理中位数 26s、最长 54s，机器人回的是半分钟前的话（"接岔"）。
// 积压时非点名的旧消息不再逐条判别；附和短句不判别；点名/命令永远逐条处理。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, waitFor, runAll } from '../harness.mjs';
import { createBridge } from '../../src/index.js';
const ROOT = path.resolve(import.meta.dirname, '../..');

async function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coalesce-bridge-')), state = path.join(dir, 'state');
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, 'behavior.json'), JSON.stringify({ participation: 0, cooldownSec: 0, maxPerHour: 0 }));
  fs.writeFileSync(path.join(state, 'runtime.json'), JSON.stringify({ mode: 'normal', backendEnabled: true }));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    dsh: { sessionCwd: state, baseUrl: 'http://127.0.0.1:1', authToken: 'test-dsh-token' },
    onebot: { selfId: '10001', accessToken: 'test-qq-token', inboundToken: 'test-inbound-token', httpUrl: 'http://127.0.0.1:1' },
    backend: { enabled: true, wsToken: 'test-backend-token', baseUrl: 'http://127.0.0.1:1' },
    voice: { personaFile: path.join(ROOT, 'persona/鲸鱼娘/persona.md') },
    allow: { groups: ['20001'], private: ['30001'], commandsWithoutMention: true, allowAllWhenEmpty: false },
    stickers: { enabled: false }, log: { level: 'error', auditPath: path.join(dir, 'audit.log') },
  }));
  const judged = [], gates = [];
  const bridge = await createBridge({ configPath, env: {}, deps: {
    // 判别结果用 external：本用例只关心"哪些消息进了判别"，不产生任何回复回合。
    intentJudge: async data => { judged.push(data.message.text); await (gates.shift() ?? Promise.resolve()); return JSON.stringify({ kind: 'external' }); },
    turnRunner: async () => ({ text: '<SILENCE>' }),
  } });
  bridge.sessions.ensure = async () => 'chat-fixture';
  bridge.onebotApi.sendGroupMsg = async () => ({ message_id: 1 });
  let seq = 0;
  const run = (text, extra = {}) => bridge.onEvent({ kind: 'group', key: 'group:20001', groupId: '20001', userId: '30001', messageId: `m-${++seq}`, text, nickname: '甲', mentionedSelf: false, mentionedOthers: false, atList: [], imageFiles: [], ...extra });
  const hold = () => { let release; gates.push(new Promise(r => { release = r; })); return () => release(); };
  const audit = () => fs.existsSync(path.join(dir, 'audit.log')) ? fs.readFileSync(path.join(dir, 'audit.log'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  return { bridge, judged, run, hold, audit, close: async () => { await bridge.stop(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('COALESCE-01 queued unaddressed messages are not judged one by one; only the newest substantive one is', async () => {
  const h = await harness();
  try {
    const release = h.hold();
    const first = h.run('第一句正在判别');
    await waitFor(() => h.judged.length === 1, { timeoutMs: 2000 });
    const queued = [h.run('排队的旧话一'), h.run('排队的旧话二'), h.run('最新的一句')];
    release();
    const results = await Promise.all([first, ...queued]);
    eq(h.judged, ['第一句正在判别', '最新的一句']);
    eq(results.map(r => r.action), ['intent-external', 'intent-external', 'intent-external', 'intent-external']);
    await waitFor(() => h.audit().filter(e => e.event === 'intent.coalesced' && e.reason === 'burst').length === 2, { timeoutMs: 3000 });
  } finally { await h.close(); }
});

test('COALESCE-02 a trailing filler does not swallow the substantive message before it, and is itself skipped', async () => {
  const h = await harness();
  try {
    const release = h.hold();
    const first = h.run('先占住串行链');
    await waitFor(() => h.judged.length === 1, { timeoutMs: 2000 });
    const queued = [h.run('这句是正经话'), h.run('6'), h.run('好好好')];
    release();
    await Promise.all([first, ...queued]);
    eq(h.judged, ['先占住串行链', '这句是正经话']);
    await waitFor(() => h.audit().filter(e => e.event === 'intent.coalesced' && e.reason === 'filler').length === 2, { timeoutMs: 3000 });
  } finally { await h.close(); }
});

test('COALESCE-03 mentions, name/explicit commands and replies to the bot are always judged individually', async () => {
  const h = await harness();
  try {
    const release = h.hold();
    const first = h.run('先占住串行链');
    await waitFor(() => h.judged.length === 1, { timeoutMs: 2000 });
    const queued = [h.run('点名的旧消息', { mentionedSelf: true }), h.run('6', { mentionedSelf: true }), h.run('最新的一句')];
    release();
    await Promise.all([first, ...queued]);
    ok(h.judged.includes('点名的旧消息'), 'mentioned message must be judged');
    ok(h.judged.includes('最新的一句'));
  } finally { await h.close(); }
});

await runAll();
