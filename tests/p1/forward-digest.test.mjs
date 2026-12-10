import test from 'node:test';
import assert from 'node:assert/strict';
import { createContextStore } from '../../src/router/context.js';
import { extractForwardParts, createForwardRecords } from '../../src/onebot/forward-record.js';

// 线上 2026-11-26：群友发转发后说「居然还有轮椅」，机器人没读过转发，只能回「转发我点不开」。
test('a forward digest is available to reply prompts only, never in the history snapshot, and is gone on recall', () => {
  const c = createContextStore({});
  const key = 'group:1';
  c.push({key, text: '[合并转发]', userId: 'u1', messageId: 'f1'});
  c.push({key, text: '居然还有轮椅', userId: 'u1', messageId: 'm2'});
  assert.equal(c.annotateForward({key, messageId: 'f1', userId: 'u1', digest: 'QQ用户：阿里巴巴将千问娘化 / QQ用户：[图片1：蓝发少女]'}), true);
  assert.deepEqual(c.recentForwards(key), [{messageId: 'f1', author: 'u1', content: 'QQ用户：阿里巴巴将千问娘化 / QQ用户：[图片1：蓝发少女]'}]);
  assert.ok(!JSON.stringify(c.snapshot(key)).includes('千问'), 'history (persisted offline, seen by the intent judge) never carries forward content');
  c.revokeVisual(key, {userId: 'other', messageId: 'f1'});
  assert.equal(c.recentForwards(key).length, 1, 'someone else cannot revoke it');
  c.revokeVisual(key, {userId: 'u1', messageId: 'f1'});
  assert.deepEqual(c.recentForwards(key), []);
});

test('forward image links are kept (QQ image hosts only, in order) for the background description', async () => {
  const content = [
    {sender: {nickname: 'QQ用户'}, message: [{type: 'text', data: {text: '阿里巴巴正式将千问娘化'}}]},
    {sender: {nickname: 'QQ用户'}, message: [{type: 'image', data: {url: 'https://multimedia.nt.qq.com.cn/download?a=1'}}]},
    {sender: {nickname: 'QQ用户'}, message: [{type: 'image', data: {url: 'http://127.0.0.1/evil'}}]},
    {sender: {nickname: 'QQ用户'}, message: [{type: 'image', data: {url: 'https://gchat.qpic.cn/x'}}]},
  ];
  const parts = extractForwardParts([{type: 'forward', data: {id: 'F', content}}]);
  assert.deepEqual(parts.images, ['https://multimedia.nt.qq.com.cn/download?a=1', 'https://gchat.qpic.cn/x']);
  const records = createForwardRecords({api: {}, allowed: () => true, recalled: () => false, masked: () => false});
  records.observe({kind: 'group', key: 'group:1', userId: 'u1', messageId: 'f1', forwardParts: parts});
  const out = await records.read('group:1', {messageId: 'f1', userId: 'u1'}, () => {});
  assert.equal(out.rows.length, 4);
  assert.deepEqual(out.images, parts.images);
});
