// 引用消息解析：被引用的原消息不在最近历史/图片缓存里时，按平台消息 ID 取回图片、转发和文字。
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test, eq, ok, runAll} from '../harness.mjs';
import {createBridge} from '../../src/index.js';
import {normalizeEvent} from '../../src/onebot/events.js';

const PNG = 'base64://' + Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex').toString('base64');
const txt = text => ({type: 'text', data: {text}});
const at = {type: 'at', data: {qq: '10001'}};
const reply = id => ({type: 'reply', data: {id}});
const msg = (id, message, user = '30001', group = '20001') => normalizeEvent({post_type: 'message', self_id: '10001', message_type: 'group', group_id: group, user_id: user, message_id: id, message}, {selfId: '10001'});
const platform = (id, message, user = '30002', group = '20001') => ({message_type: 'group', group_id: Number(group), message_id: Number(id), user_id: Number(user), sender: {user_id: Number(user), card: '小笼包武士'}, message});
const record = input => input.prompt.split('\n').find(s => s.startsWith('【合并转发资料】'));

async function fixture(read) {
  const dir = mkdtempSync(path.join(tmpdir(), 'qq-quote-test-')), state = path.join(dir, 'state');
  mkdirSync(state); writeFileSync(path.join(state, 'behavior.json'), JSON.stringify({participation: 0, maxPerHour: 0, groupChatEngine: 'dsh', stickerChance: 0}));
  const configPath = path.join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({socialTopics: {enabled: true}, offlineRecovery: {enabled: false}, deliveryRecovery: {enabled: false}, dsh: {sessionCwd: state, baseUrl: 'http://127.0.0.1:1'}, send: {gapMs: 1}, onebot: {selfId: '10001', accessToken: 'fixture-qq-token', inboundToken: 'fixture-in-token', httpUrl: 'http://127.0.0.1:1'}, backend: {enabled: true, wsToken: 'fixture-back-token', baseUrl: 'http://127.0.0.1:1'}, voice: {personaFile: path.resolve(import.meta.dirname, '../../persona/鲸鱼娘/persona.md')}, allow: {groups: ['20001', '20002'], denyUsers: ['30009']}, stickers: {enabled: false, dir: path.join(dir, 'stickers')}, log: {level: 'error', auditPath: path.join(dir, 'audit')}}));
  const turns = [], calls = [];
  const bridge = await createBridge({configPath, env: {}, deps: {
    intentJudge: async () => '{"kind":"chat"}',
    searchPublicWeb: async () => ({text: '{"results":[]}'}),
    turnRunner: async i => { turns.push(i); return {text: '看到了'}; },
  }});
  bridge.sessions.ensure = async () => 'mock-remote';
  bridge.onebotApi.call = async (action, args) => { calls.push([action, args]); return read(action, args); };
  bridge.onebotApi.sendGroupMsg = async () => ({message_id: 900});
  return {turns, calls, event: e => bridge.onEvent(e), close: async () => { await bridge.stop(); rmSync(dir, {recursive: true, force: true}); }};
}

test('quoting an old image attaches that image to the turn and tells the model whose it is', async () => {
  const h = await fixture(action => action === 'get_msg' ? platform('500', [{type: 'image', data: {file: 'a.png', url: PNG}}]) : null);
  try {
    await h.event(msg('501', [reply('500'), at, txt(' 就是这个图啊')]));
    ok(h.turns.length, 'bot answered');
    const turn = h.turns.at(-1);
    eq(turn.message.images.length, 1);
    eq(turn.message.quoted.images, 1);
    eq(turn.message.quoted.userId, '30002');
    ok(turn.prompt.includes('"source":"platform"'), 'reply block is filled from the platform message');
    eq(h.calls.filter(([a]) => a === 'get_msg').length, 1);
  } finally { await h.close(); }
});

test('quoting an old forward reads the forward even without record keywords', async () => {
  const h = await fixture((action, args) => {
    if (action === 'get_msg') return platform('600', [{type: 'forward', data: {id: 'FWD1', content: [{sender: {nickname: '甲'}, message: [txt('周六下午打篮球')]}]}}]);
    if (action === 'get_forward_msg') return {messages: [{sender: {nickname: '甲'}, message: [txt('周六下午打篮球')]}]};
    return null;
  });
  try {
    await h.event(msg('601', [reply('600'), at, txt(' 你看看这个')]));
    ok(h.turns.length);
    ok(String(record(h.turns.at(-1))).includes('周六下午打篮球'));
  } finally { await h.close(); }
});

test('"这里面…" follow-up after a forward reads it without quoting or keywords', async () => {
  const h = await fixture(() => ({messages: [{sender: {nickname: '甲'}, message: [txt('跑了十来分钟测试')]}]}));
  try {
    await h.event(msg('700', [{type: 'forward', data: {id: 'FWD2'}}]));
    await h.event(msg('701', [at, txt('这里面有多久在做测试')], '30002'));
    ok(h.turns.length);
    ok(String(record(h.turns.at(-1))).includes('十来分钟'));
  } finally { await h.close(); }
});

test('quotes from denied users or other groups are not fetched into the turn', async () => {
  const h = await fixture((action, args) => action === 'get_msg'
    ? (args.message_id === '800' ? platform('800', [{type: 'image', data: {url: PNG}}], '30009') : platform('801', [{type: 'image', data: {url: PNG}}], '30002', '20002'))
    : null);
  try {
    await h.event(msg('802', [reply('800'), at, txt(' 这图呢')]));
    await h.event(msg('803', [reply('801'), at, txt(' 这图呢')]));
    eq(h.turns.map(t => t.message.images.length), [0, 0]);
  } finally { await h.close(); }
});

await runAll();
