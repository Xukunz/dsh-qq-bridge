import test from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeEngineArtifact } from '../../src/pipeline/reply-guard.js';
import { createContextStore } from '../../src/router/context.js';

// 线上 2026-11-25：聊咖啡时机器人凭空发了一句「Opus 5.5」。
test('a reply that is only a model name is dropped unless the chat is about models', () => {
  for (const t of ['Opus 5.5', 'claude-opus-5-5', 'Sonnet', 'GPT-6.2 Sol', 'deepseek-flash', 'Gemini 4 Neon', 'gemini-4-argon-low', 'Antigravity']) assert.equal(looksLikeEngineArtifact(t, '下次还是直接点拿铁了'), true, t);
  for (const t of ['咖啡沉底了吧', 'opus真贵', 'Opus 5.5 太贵了', 'Gemini 4 挺快的', 'GPT牛逼', '6', '']) assert.equal(looksLikeEngineArtifact(t, '下次还是直接点拿铁了'), false, t);
  assert.equal(looksLikeEngineArtifact('Opus', 'Claude 哪个模型最强'), false, 'a real answer to a model question stays');
  assert.equal(looksLikeEngineArtifact('Gemini 4 Neon', '你用的是哪个模型'), false, 'a real answer to a model question stays');
});

test('a bot reply already recorded per message is not recorded again as one block', () => {
  const c = createContextStore({});
  const key = 'group:1';
  c.push({key, text: 'hi', userId: 'u', messageId: '1'});
  c.push({key, text: '急了', isBot: true, messageId: 'a'});
  c.push({key, text: '你接了api', isBot: true, messageId: 'b'});
  c.push({key, text: '急了\n你接了api', isBot: true});
  c.push({key, text: '独立一句', isBot: true});
  assert.deepEqual(c.snapshot(key).recentTurns.map(t => t.text), ['hi', '急了', '你接了api', '独立一句']);
});

// 线上 2026-11-25：Claude 把考虑怎么回的英文自言自语当正文发进群。
test('reasoning written as the reply is recognised; normal short replies are not', async () => {
  const { looksLikeReasoningLeak } = await import('../../src/pipeline/reply-guard.js');
  assert.equal(looksLikeReasoningLeak('ⓘ5🐔 said "wc" after I said "刚炸完还没缓过来 别惹鱼". Short reaction. Could reply or silence. Maybe "wc什么" or silence. A light short reply.'), true);
  assert.equal(looksLikeReasoningLeak("The sticker candidate is the 大肥鱼 image — that's my 雷点, so don't use it."), true);
  for (const t of ['？wc啥\n说了别惹鱼', "You're absolutely right——咳，你说得对", 'GG, well played, nice game everyone, see you tomorrow lol', 'Opus 5.5', '']) assert.equal(looksLikeReasoningLeak(t), false, t);
});

test('Claude CLI: an empty final result falls back to the last non-empty text the model wrote', async () => {
  const { readClaudeStream } = await import('../../integrations/claude-chat/claude.mjs');
  const out = [
    JSON.stringify({type: 'assistant', message: {content: [{type: 'text', text: '?'}]}}),
    JSON.stringify({type: 'assistant', message: {content: [{type: 'thinking', thinking: ''}]}}),
    JSON.stringify({type: 'result', subtype: 'success', is_error: false, result: '', stop_reason: 'end_turn'}),
  ].join('\n');
  assert.equal(readClaudeStream({out, code: 0}), '?');
});
