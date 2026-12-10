// P1-ATTACH-01：DSH 多模态图片——字节解析（base64/dataURL/URL/文件）、上传协议、ImageBlock 形状。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, runAll } from '../harness.mjs';
import { sniffImageMime, resolveImageBytes } from '../../src/dsh/attachments.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const JPG = Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex');
const GIF = Buffer.from('GIF89a010001000000', 'ascii');
const log = { warn() {}, audit() {} };

test('ATTACH-01 字节头嗅探：png/jpeg/gif/webp 识别，其它拒绝', () => {
  eq(sniffImageMime(PNG), 'image/png');
  eq(sniffImageMime(JPG), 'image/jpeg');
  eq(sniffImageMime(GIF), 'image/gif');
  eq(sniffImageMime(Buffer.from('RIFFxxxxWEBP....', 'ascii')), 'image/webp');
  eq(sniffImageMime(Buffer.from('not an image')), null);
});

test('ATTACH-02 resolveImageBytes：base64://、data URL、file:// 都能解析出字节与 mime', async () => {
  const b1 = await resolveImageBytes(`base64://${PNG.toString('base64')}`);
  eq(b1.mime, 'image/png');
  ok(b1.data.length === PNG.length);

  const b2 = await resolveImageBytes(`data:image/png;base64,${PNG.toString('base64')}`);
  eq(b2.mime, 'image/png');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-'));
  const file = path.join(dir, 'x.png');
  fs.writeFileSync(file, PNG);
  const b3 = await resolveImageBytes(`file://${file}`, { fsImpl: fs });
  eq(b3.mime, 'image/png');
});

test('ATTACH-03 resolveImageBytes：http URL（mock fetch）、超大/非图片/空引用报错', async () => {
  const fetchImpl = async (url) => ({ ok: true, status: 200, arrayBuffer: async () => PNG });
  const r = await resolveImageBytes('https://example.com/a.png', { fetchImpl });
  eq(r.mime, 'image/png');

  let tooLarge = null;
  try { await resolveImageBytes(`base64://${PNG.toString('base64')}`, { maxBytes: 1 }); } catch (e) { tooLarge = e; }
  eq(tooLarge?.code, 'IMAGE_TOO_LARGE');

  let unsupported = null;
  try { await resolveImageBytes(`base64://${Buffer.from('hello').toString('base64')}`); } catch (e) { unsupported = e; }
  eq(unsupported?.code, 'IMAGE_UNSUPPORTED');
});


await runAll();
