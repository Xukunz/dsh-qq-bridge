// P1-STICKERS-01：表情库——扫描/清单、轻量向量检索、标签改写、字节读取与大小限制。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, runAll } from '../harness.mjs';
import { createStickerLibrary, tokenize } from '../../src/stickers/library.js';

const log = { info() {}, warn() {}, debug() {}, error() {} };
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63fcffff3f0300050001027d8b5a450000000049454e44ae426082', 'hex');

function makeLib(manifest = null, files = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stk-'));
  for (const name of files) fs.writeFileSync(path.join(dir, name), PNG);
  if (manifest) fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return createStickerLibrary({ dir, log });
}

test('STICKERS-01 扫描目录 + manifest 合并（enabled:false 跳过）', () => {
  const lib = makeLib({
    version: 1,
    items: [
      { id: 'happy', file: 'a.png', tags: ['开心', '笑'], desc: '开心地笑' },
      { id: 'off', file: 'b.png', enabled: false },
    ],
  }, ['a.png', 'b.png', 'c.png']);
  const items = lib.list();
  eq(items.length, 2, 'a.png + 未入 manifest 的 c.png');
  ok(items.some((i) => i.id === 'happy' && i.tags.includes('开心')));
  ok(items.some((i) => i.id === 'c'), '未写 manifest 的图片自动入库（id=文件名）');
  ok(!items.some((i) => i.id === 'off'), 'enabled:false 不入库');
  eq(lib.stats().count, 2);
});

test('STICKERS-02 向量检索：标签命中优先，无关查询不返回', () => {
  const lib = makeLib({ version: 1, items: [
    { id: 'happy', file: 'a.png', tags: ['开心', '笑'], desc: '笑得很开心' },
    { id: 'sad', file: 'b.png', tags: ['难过', '哭'], desc: '委屈地哭' },
  ] }, ['a.png', 'b.png']);
  const hit = lib.search('今天好开心啊', { limit: 2 });
  ok(hit.length >= 1);
  eq(hit[0].id, 'happy', '开心应该排第一');
  const miss = lib.search('zzzzzz', { limit: 2 });
  eq(miss.length, 0, '完全无关查询不应返回候选');
});

test('STICKERS-03 tokenize：中文 bigram + 英文词', () => {
  const t = tokenize('开心 happy');
  ok(t.has('c:开心'));
  ok(t.has('w:happy'));
});

test('STICKERS-04 读取字节 + 超过上限返回 tooLarge', () => {
  const lib = makeLib(null, ['x.png']);
  const got = lib.readBytes('x');
  ok(Buffer.isBuffer(got.bytes) && got.mime === 'image/png');
  const big = lib.readBytes('x', { maxBytes: 1 });
  eq(big.tooLarge, true);
  eq(lib.readBytes('nope'), null);
});

test('STICKERS-05 setTags 写回 manifest 并立即可检索', () => {
  const lib = makeLib(null, ['m.png']);
  const updated = lib.setTags('m', { tags: ['无语', '翻白眼'], desc: '无语的表情' });
  eq(updated.tags, ['无语', '翻白眼']);
  const manifest = JSON.parse(fs.readFileSync(path.join(lib.dir, 'manifest.json'), 'utf8'));
  eq(manifest.items[0].file, 'm.png');
  const hit = lib.search('无语', { limit: 3 });
  eq(hit[0].id, 'm');
});

test('STICKERS-06 add：写入文件+manifest、sha 去重并合并标签、source 记录', () => {
  const lib = makeLib(null, []);
  const r1 = lib.add({ data: PNG, mime: 'image/png', tags: ['无语'], desc: '无语表情', source: 'auto' });
  eq(r1.added, true);
  eq(r1.sticker.source, 'auto');
  ok(fs.existsSync(path.join(lib.dir, r1.sticker.file)));
  const hit = lib.search('无语', { limit: 3 });
  eq(hit[0].id, r1.sticker.id, '新加入的表情应立即可检索（向量库刷新）');
  // 同图再收：不重复写文件，合并标签
  const r2 = lib.add({ data: PNG, mime: 'image/png', tags: ['翻白眼'], source: 'manual' });
  eq(r2.added, false);
  eq(r2.sticker.id, r1.sticker.id);
  eq(r2.sticker.tags.sort(), ['无语', '翻白眼'].sort());
  const files = fs.readdirSync(lib.dir).filter((n) => n.endsWith('.png'));
  eq(files.length, 1, '同 sha 不应重复写文件');
});

test('STICKERS-07 add：超过 maxAutoEntries 丢最旧 auto 条目（文件也删）', () => {
  const mk = (bytes) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stk-prune-'));
    return createStickerLibrary({ dir, log, maxAutoEntries: 2 });
  };
  const lib = mk();
  const a = lib.add({ data: Buffer.concat([PNG, Buffer.from([1])]), mime: 'image/png', source: 'auto', tags: ['a'] });
  const b = lib.add({ data: Buffer.concat([PNG, Buffer.from([2])]), mime: 'image/png', source: 'auto', tags: ['b'] });
  const c = lib.add({ data: Buffer.concat([PNG, Buffer.from([3])]), mime: 'image/png', source: 'auto', tags: ['c'] });
  eq(lib.list().length, 2);
  ok(!fs.existsSync(path.join(lib.dir, a.sticker.file)), '最旧 auto 文件应被删除');
  ok(fs.existsSync(path.join(lib.dir, b.sticker.file)));
  ok(fs.existsSync(path.join(lib.dir, c.sticker.file)));
});

test('STICKERS-08 add：非法格式/超大报错（不写盘）', () => {
  const lib = makeLib(null, []);
  let e1 = null;
  try { lib.add({ data: Buffer.from('hello'), mime: 'text/plain' }); } catch (e) { e1 = e; }
  eq(e1?.code, 'IMAGE_UNSUPPORTED');
  let e2 = null;
  const big = Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024, 1)]);
  try { lib.add({ data: big, mime: 'image/png' }); } catch (e) { e2 = e; }
  eq(e2?.code, 'IMAGE_TOO_LARGE');
  eq(lib.list().length, 0);
});

await runAll();
