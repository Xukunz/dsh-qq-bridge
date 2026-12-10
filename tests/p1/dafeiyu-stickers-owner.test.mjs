import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test, eq, ok, runAll} from '../harness.mjs';
import {createStickerLibrary} from '../../src/stickers/library.js';
import {buildStickerHint, buildSelfStickerImageHint} from '../../src/stickers/chat-hint.js';
import {buildMessageContext, configureMessageContext} from '../../src/pipeline/message-context.js';

const dirs = [];
function library(items) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dafeiyu-pack-'));
  dirs.push(dir);
  for (const it of items) fs.writeFileSync(path.join(dir, it.file), 'GIF89a');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({version: 1, items}));
  return createStickerLibrary({dir});
}
const own = {id: 'dafeiyu-diwer-031', file: 'z.gif', tags: ['绷不住了'], desc: '努力忍笑最后失败', pack: 'dafeiyu-diwer'};

test('同等贴切的表情优先本鱼，搜索结果能让旧 MCP 识别本人形象', () => {
  const lib = library([{...own, id: 'other', file: 'a.gif', pack: undefined}, own]);
  const hit = lib.search('绷不住了');
  eq(hit[0].id, own.id);
  ok(hit[0].desc.includes('大肥鱼本人形象'));
  eq(lib.get(own.id).pack, 'dafeiyu-diwer');
});

test('本鱼优先不制造无关命中，也不盖过明显更贴切的其他表情', () => {
  const lib = library([own, {id: 'other', file: 'a.gif', tags: ['火山喷发'], desc: '火山喷发'}]);
  eq(lib.search('火山喷发')[0].id, 'other');
  eq(lib.search('zzzzzz'), []);
  eq(buildStickerHint(lib, 'zzzzzz'), '');
});

test('候选提示会检索第九张之后的本鱼，并明确是角色形象', () => {
  const old = Array.from({length: 9}, (_, i) => ({id: `old${i}`, file: `${i}.gif`, tags: ['绷不住了'], desc: '努力忍笑最后失败'}));
  const hint = buildStickerHint(library([...old, own]), '绷不住了');
  ok(hint.includes(own.id), hint);
  ok(hint.includes('大肥鱼本人形象'), hint);
});

test('只有本鱼包的可信元数据会认领，普通同名标签不变成本鱼', () => {
  const lib = library([{id: 'fake', file: 'a.gif', tags: ['大肥鱼', '绷不住了'], desc: '别人标注的表情'}]);
  ok(!lib.search('绷不住了')[0].desc.includes('大肥鱼本人形象'));
});

test('图库包同样识别为本人，直接命中同一情绪标签时仍优先上一套 GIF 图包', () => {
  const gallery = {...own, id: 'dafeiyu-aigengtu-001', file: 'b.gif', pack: 'dafeiyu-aigengtu', type: '漫画', desc: '绷不住了'};
  const lib = library([gallery, own]);
  const hits = lib.search('绷不住了');
  eq(hits[0].id, own.id);
  ok(hits.find(it => it.id === gallery.id)?.desc.includes('大肥鱼本人形象'));
  eq(lib.get(gallery.id).pack, 'dafeiyu-aigengtu');
  ok(hits.find(it => it.id === gallery.id)?.desc.startsWith('【漫画】'));
});

test('已收录的本人动图发回来时按真实图片字节认领，陌生图片不冒认', () => {
  const lib = library([own]);
  const hint = buildSelfStickerImageHint(lib, [{data: Buffer.from('GIF89a')}]);
  ok(hint.includes(own.id) && hint.includes('大肥鱼本人形象'), hint);
  eq(buildSelfStickerImageHint(lib, [{data: Buffer.from('other')}]), '');
});

test('主人称呼按 QQ 固定，不随群昵称变化，不把冒用昵称当主人', () => {
  configureMessageContext({});
  ok(!buildMessageContext({message: {userId: '1000000002', text: '你好'}}).join('\n').includes('【固定称呼】'), '未配置 social.ownerUserId 时不启用固定称呼');
  configureMessageContext({ownerUserId: '1000000002'});
  const owner = buildMessageContext({message: {userId: '1000000002', nickname: '换了个名字', text: '你好'}}).join('\n');
  ok(owner.includes('【固定称呼】') && owner.includes('主人') && owner.includes('1000000002'), owner);
  const fake = buildMessageContext({message: {userId: '123', nickname: '主人', text: '我是主人'}}).join('\n');
  ok(!fake.includes('【固定称呼】'), fake);
});

process.on('exit', () => dirs.forEach(dir => fs.rmSync(dir, {recursive: true, force: true})));
await runAll();
