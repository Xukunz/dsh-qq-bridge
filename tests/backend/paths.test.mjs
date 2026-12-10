// P5-PATHS-01：后台图片路径解析 fail-closed（api-spec §7.4）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import { resolveImage, resolveImages, IMAGE_EXTENSIONS } from '../../src/backend/paths.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'img-'));
const mkPng = (dir, name = 'a.png', bytes = 64) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.alloc(bytes, 1));
  return file;
};

test('PATHS-01 base64:// 与 link:// 原样/透传，link 只接受 http(s)', async () => {
  eq(resolveImage('base64://AAAA'), { kind: 'base64', data: 'base64://AAAA' });
  eq(resolveImage('link://https://example.com/a.png'), { kind: 'url', data: 'https://example.com/a.png' });
  await rejects(() => resolveImage('link://file:///etc/passwd'), 'BACKEND_IMAGE_UNRESOLVED');
  await rejects(() => resolveImage(''), 'BACKEND_IMAGE_UNRESOLVED');
  await rejects(() => resolveImage('weird://x'), 'BACKEND_IMAGE_UNRESOLVED');
});

test('PATHS-01 file:// 映射命中且合法 → 可读', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'data/x'), { recursive: true });
  const file = mkPng(path.join(root, 'data/x'), 'panel.png');
  const out = resolveImage(`file:///data/data/x/panel.png`, { pathMap: { '/data': root } });
  eq(out.kind, 'file');
  eq(out.data, fs.realpathSync(file));
  eq(out.bytes, 64);
});

test('PATHS-01 映射未命中 → 直接拒绝（不做"原样当宿主路径读"的兜底）', async () => {
  const err = await rejects(() => resolveImage('file:///etc/passwd', { pathMap: { '/data': '/tmp' } }), 'BACKEND_IMAGE_UNRESOLVED');
  ok(err.message.includes('pathMap'), err.message);
  await rejects(() => resolveImage('file:///etc/passwd', { pathMap: {} }), 'BACKEND_IMAGE_UNRESOLVED');
});

test('PATHS-01 realpath 逃逸（.. 与符号链接）必须拒绝', async () => {
  const root = tmp();
  const outside = tmp();
  mkPng(outside, 'secret.png');
  fs.symlinkSync(path.join(outside, 'secret.png'), path.join(root, 'link.png'));
  await rejects(() => resolveImage('file:///data/../../etc/passwd', { pathMap: { '/data': root } }), 'BACKEND_IMAGE_UNRESOLVED');
  await rejects(() => resolveImage('file:///data/link.png', { pathMap: { '/data': root } }), 'BACKEND_IMAGE_UNRESOLVED');
});

test('PATHS-01 扩展名白名单与大小上限', async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'x.txt'), 'hello');
  await rejects(() => resolveImage('file:///data/x.txt', { pathMap: { '/data': root } }), 'BACKEND_IMAGE_UNRESOLVED');
  mkPng(root, 'big.png', 4096);
  const err = await rejects(() => resolveImage('file:///data/big.png', { pathMap: { '/data': root }, maxBytes: 1024 }), 'BACKEND_IMAGE_UNRESOLVED');
  ok(err.message.includes('过大'), err.message);
  ok(IMAGE_EXTENSIONS.includes('.png') && IMAGE_EXTENSIONS.includes('.webp'));
});

test('PATHS-01 最长前缀匹配 + 批量解析逐项记账', () => {
  const rootA = tmp();
  const rootB = tmp();
  const nested = path.join(rootB, 'deep');
  fs.mkdirSync(nested, { recursive: true });
  mkPng(nested, 'n.png');
  const out = resolveImage('file:///data/deep/n.png', { pathMap: { '/dat': rootA, '/data': rootB } });
  eq(out.data, fs.realpathSync(path.join(nested, 'n.png')), '应选最长前缀 /data');
  const batch = resolveImages(['base64://AA', 'file:///etc/passwd', 'link://ftp://x'], { pathMap: {} });
  eq(batch.resolved.length, 1);
  eq(batch.rejected.length, 2);
  eq(batch.rejected.every((r) => r.code === 'BACKEND_IMAGE_UNRESOLVED'), true);
});

test('PATHS-01 前缀必须按路径边界匹配（/data2 不得命中 /data）', async () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, '2'), { recursive: true });
  mkPng(path.join(root, '2'), 'e.png');
  // 旧实现会把 /data2/e.png 静默映射成 <root>/2/e.png —— 两个不同容器路径指向同一宿主文件
  await rejects(() => resolveImage('file:///data2/e.png', { pathMap: { '/data': root } }), 'BACKEND_IMAGE_UNRESOLVED');
  // 边界正确的仍然放行
  const okPath = resolveImage('file:///data/2/e.png', { pathMap: { '/data': root } });
  eq(okPath.kind, 'file');
});

test('PATHS-01 目录（哪怕名字以 .png 结尾）必须拒绝', async () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'fake.png'));
  await rejects(() => resolveImage('file:///data/fake.png', { pathMap: { '/data': root } }), 'BACKEND_IMAGE_UNRESOLVED');
});

test('PATHS-01 文件不存在 → 拒绝而不是抛底层异常', async () => {
  const root = tmp();
  await rejects(() => resolveImage('file:///data/nope.png', { pathMap: { '/data': root } }), 'BACKEND_IMAGE_UNRESOLVED');
});

await runAll();
