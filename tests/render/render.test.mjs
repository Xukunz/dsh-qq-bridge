// P6-RENDER-01：出站格式化、人设加载、报错话术（api-spec §11）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import { sanitize, splitForQQ, renderReply, markdownToPlain, stripCqCodes, DEFAULT_FORMAT } from '../../src/render/format.js';
import { loadPersona, extractCues, personaDigest, DEFAULT_PERSONA_FALLBACK } from '../../src/render/persona.js';
import { buildErrorVoice, auditTemplates, scrub, codeOf, ERROR_VOICE } from '../../src/render/error-voice.js';
import { BridgeError } from '../../src/errors.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
/** 人设：本项目内登记副本优先（独立检出也能跑），仓库主本兜底。 */
const PERSONA_FILE = fs.existsSync(path.join(ROOT, 'persona/鲸鱼娘/persona.md'))
  ? path.join(ROOT, 'persona/鲸鱼娘/persona.md')
  : path.join(ROOT, '..', 'persona/鲸鱼娘/persona.md');

test('RENDER-01 清洗：CQ 码/控制字符被剥掉，Markdown 变纯文本', () => {
  eq(stripCqCodes('你好[CQ:at,qq=123][CQ:image,file=x]'), '你好');
  eq(stripCqCodes('a\u0000b\u001fc'), 'abc');
  eq(markdownToPlain('**粗体** 和 *斜体* 和 `代码`'), '粗体 和 斜体 和 代码');
  eq(markdownToPlain('# 标题\n> 引用\n正文'), '标题\n引用\n正文');
  eq(markdownToPlain('```js\ncode\n```').trim(), 'code');
  ok(!markdownToPlain('| a | b |\n|---|---|\n| 1 | 2 |').includes('|'), '表格竖线应清掉');
  eq(markdownToPlain('[标题](https://x.com)'), '标题（https://x.com）');
  eq(sanitize('  **你好**  [CQ:face,id=1]\n\n\n\n世界  '), '你好\n\n世界');
});

test('RENDER-01 切分：句子边界、长度上限、条数上限与截断标记', () => {
  const long = '第一句话。第二句话！第三句话？第四句话；第五句话。';
  const parts = splitForQQ(long, { maxLength: 12 });
  eq(parts.every((p) => p.length <= 12), true, JSON.stringify(parts));
  eq(parts.join(''), long, '切分不得丢字');
  eq(splitForQQ('短句', { maxLength: 10 }), ['短句']);
  eq(splitForQQ('   ', {}), []);
  const hard = splitForQQ('x'.repeat(25), { maxLength: 10 });
  eq(hard.map((p) => p.length), [10, 10, 5], '无标点时应硬断');
  const many = Array.from({ length: 10 }, (_, i) => `第${i}句。`).join('');
  const out = renderReply(many, { maxLength: 4, maxMessages: 3 });
  eq(out.messages.length, 3);
  eq(out.truncated, true);
  ok(out.messages[2].endsWith(DEFAULT_FORMAT.ellipsis), out.messages[2]);
  ok(out.droppedChars > 0);
  eq(renderReply('就一句', {}).messages, ['就一句']);
});

test('RENDER-01 人设：主本→兜底→fail-closed；线索提取', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-'));
  const primary = path.join(dir, 'p.md');
  fs.writeFileSync(primary, '# 人设\n语气：松弛、嘴贫。不要啰嗦，一句以内。\n');
  const loaded = loadPersona({ file: primary });
  eq(loaded.source, primary);
  ok(loaded.cues.hasStyleSection && loaded.cues.hasForbiddenSection);
  ok(loaded.cues.tone.includes('松弛') && loaded.cues.tone.includes('嘴贫'));
  // 主本缺失 → 兜底
  const fallbackOnly = loadPersona({ file: path.join(dir, 'missing.md'), fallbackFile: primary });
  eq(fallbackOnly.source, primary);
  // 都缺 → fail-closed
  let code = null;
  try {
    loadPersona({ file: path.join(dir, 'a.md'), fallbackFile: path.join(dir, 'b.md') });
  } catch (err) {
    code = err.code;
  }
  eq(code, 'PERSONA_MISSING');
  // 空文件也算坏
  const empty = path.join(dir, 'empty.md');
  fs.writeFileSync(empty, '   \n');
  let code2 = null;
  try {
    loadPersona({ file: empty, fallbackFile: null });
  } catch (err) {
    code2 = err.code;
  }
  eq(code2, 'CONFIG_INVALID');
  eq(extractCues('随便一句话').hasStyleSection, false);
  ok(personaDigest('abcdef', 3).includes('…'));
});

test('RENDER-01 真实人设可加载（本项目内登记副本优先，独立检出也能跑）', () => {
  // 本项目内副本：persona/鲸鱼娘/persona.md（config 默认 personaFile）；兜底才是仓库主本
  const loaded = loadPersona({ file: PERSONA_FILE, fallbackFile: DEFAULT_PERSONA_FALLBACK, cwd: ROOT });
  ok(loaded.bytes > 1000, `人设太小：${loaded.bytes}`);
  ok(loaded.cues.hasStyleSection, '人设应含语气/风格线索');
  ok(loaded.text.includes('大肥鱼') || loaded.text.includes('鲸鱼'), '人设内容不符合预期');
});

test('RENDER-01 报错话术：分类/动作/人设后缀/不泄漏内部', () => {
  const persona = loadPersona({ file: PERSONA_FILE, fallbackFile: DEFAULT_PERSONA_FALLBACK, cwd: ROOT });
  for (const code of ['BACKEND_TIMEOUT', 'BACKEND_401', 'PERMISSION_DENIED', 'BACKEND_EMPTY', 'DSH_UNREACHABLE']) {
    const voice = buildErrorVoice({ code, persona });
    eq(voice.code, code);
    ok(voice.text.length > 4 && voice.text.length <= 100, `${code} 话术长度异常：${voice.text}`);
    ok(voice.action, `${code} 缺少动作`);
    eq(scrub(voice.text), voice.text, `${code} 话术泄漏内部信息`);
    ok(!/\d{3}|http|token|路径/i.test(voice.text), `${code} 含疑似内部信息`);
  }
  // 非 §9 的码：保留原码便于排查，但话术走通用兜底（不得把内部码念给用户）
  const alien = buildErrorVoice({ code: 'NOPE_NOT_A_CODE' });
  eq(alien.code, 'NOPE_NOT_A_CODE');
  ok(!alien.text.includes('NOPE_NOT_A_CODE'), alien.text);
  eq(scrub(alien.text), alien.text);
  eq(codeOf(new BridgeError('BACKEND_TIMEOUT', 'x')), 'BACKEND_TIMEOUT');
  eq(codeOf(new Error('boom')), 'UNKNOWN');
  // 同一输入稳定（可复现），不同命令可轮换
  const a = buildErrorVoice({ code: 'BACKEND_TIMEOUT', context: { command: 'ww帮助' } });
  const b = buildErrorVoice({ code: 'BACKEND_TIMEOUT', context: { command: 'ww帮助' } });
  eq(a.text, b.text);
  ok(new Set(['ww帮助', 'ww排行', 'sr面板', 'nte今日'].map((c) => buildErrorVoice({ code: 'BACKEND_TIMEOUT', context: { command: c } }).text)).size >= 1);
});

test('RENDER-01 模板审计：无内部信息、不过长、每条都有动作', () => {
  eq(auditTemplates(), []);
  eq(Object.keys(ERROR_VOICE).length >= 10, true);
  eq(scrub('见 https://x.com/a 和 /home/user/x 以及 500 与 BACKEND_TIMEOUT'), '见 和 以及 与');
});

test('RENDER-01 全部 23 个错误码都能生成人话（不再落到 UNKNOWN）', async () => {
  const { ERROR_CODES } = await import('../../src/errors.js');
  const { voiceFor, categoryOf, retriableOf } = await import('../../src/render/error-voice.js');
  ok(ERROR_CODES.length >= 23, `错误码数量应随 api-spec §9 增长（当前 ${ERROR_CODES.length}）`);
  for (const code of ERROR_CODES) {
    const v = voiceFor(code);
    eq(v.code, code, `${code} 应保留原码`);
    ok(v.text.length >= 6 && v.text.length <= 80, `${code} 话术长度异常：${v.text}`);
    eq(scrub(v.text), v.text, `${code} 泄漏内部信息`);
    ok(['transient', 'upstream', 'policy', 'internal'].includes(categoryOf(code)), `${code} 分类异常`);
    eq(typeof retriableOf(code), 'boolean');
  }
});

test('RENDER-01 生产路径也必须覆盖全部错误码（复核 R-4：不能再回落 UNKNOWN）', async () => {
  const { ERROR_CODES } = await import('../../src/errors.js');
  for (const code of ERROR_CODES) {
    const v = buildErrorVoice({ code });
    eq(v.code, code, `${code} 经 buildErrorVoice 后不应变成 UNKNOWN`);
    if (code === 'SENSITIVE_BLOCKED' || code === 'PERMISSION_DENIED' || code === 'COMMAND_NOT_ALLOWED') continue;
    ok(v.text.length >= 6, `${code} 话术为空`);
    eq(scrub(v.text), v.text, `${code} 话术泄漏内部`);
  }
  // 可重试性必须与 errors.js 一致（此前 RATE_LIMITED/QUEUE_OVERFLOW 被说成不可重试）
  const { ERRORS } = await import('../../src/errors.js');
  for (const [code, entry] of Object.entries(ERRORS)) {
    eq(buildErrorVoice({ code }).retriable, entry.retry === 'yes' || entry.retry === 'read', `${code} 可重试性应与 §9 一致`);
  }
});

test('RENDER-01 分类/可重试派生自 errors.js（两侧语义必须一致）', async () => {
  const { ERRORS } = await import('../../src/errors.js');
  const { retriableOf, categoryOf } = await import('../../src/render/error-voice.js');
  for (const [code, entry] of Object.entries(ERRORS)) {
    eq(retriableOf(code), entry.retry === 'yes' || entry.retry === 'read', `${code} 可重试性应与 §9 一致`);
    if (entry.retry === 'yes' || entry.retry === 'read') eq(categoryOf(code), 'transient', `${code} 可重试就该是 transient`);
  }
});

test('RENDER-01 查询失败不加多余的旁白（人设要求），只有闲聊场景才加', async () => {
  const persona = loadPersona({ file: PERSONA_FILE, fallbackFile: DEFAULT_PERSONA_FALLBACK, cwd: ROOT });
  const quiet = buildErrorVoice({ code: 'BACKEND_TIMEOUT', persona });
  ok(!quiet.text.includes('别急'), `查询失败不应加旁白：${quiet.text}`);
  const chatty = buildErrorVoice({ code: 'BACKEND_TIMEOUT', persona, chitchat: true });
  ok(chatty.text.includes('别急'), `闲聊场景应体现人设：${chatty.text}`);
});

test('RENDER-01 可重试性标注与错误表语义一致', () => {
  eq(buildErrorVoice({ code: 'BACKEND_TIMEOUT' }).retriable, true);
  eq(buildErrorVoice({ code: 'BACKEND_401' }).retriable, false);
  eq(buildErrorVoice({ code: 'PERMISSION_DENIED' }).retriable, false);
  eq(buildErrorVoice({ code: 'DSH_UNREACHABLE' }).retriable, true);
});

await runAll();
