// P5-POLICY-01：只读白名单与高危名单（api-spec §7.3 的判定次序与六条反例）。
import { test, eq, ok, runAll } from '../harness.mjs';
import { checkPolicy, assertAllowed, norm, hasStrippedChars, isPlainCommand } from '../../src/backend/policy.js';

const POLICY = {
  readonlyAllow: ['ww', 'sr', 'nte', 'yh', 'help', '帮助', '面板', '查询', '评分', '排行', 'uid', '我的'],
  deny: ['登录', '登陆', '登入', 'login', 'dl', '添加token', 'addtoken', '邮箱登录', '国际服登录', '云登录',
    '绑定', 'bind', '切换', '删除', '重置', '签到', 'ck', 'cookie', 'token'],
};

test('POLICY-01 norm：全角/空白/大小写归一', () => {
  eq(norm('　ＷＷ 登录 '), 'ww登录');
  eq(norm('WW-AddToken'), 'ww-addtoken');
});

test('POLICY-01 高危名单是归一化子串匹配（前缀绕过必须失败）', () => {
  for (const cmd of ['登录', 'ww登录', 'ww绑定123456', '抽卡登录', '国际服登录', 'WW添加TOKEN', '我的ck', '重置一下', '删除记录']) {
    const v = checkPolicy(cmd, POLICY);
    eq(v.allowed, false, `${cmd} 应被拒`);
    eq(v.code, 'PERMISSION_DENIED', `${cmd} 应是高危拒绝`);
  }
});

test('POLICY-01 不在白名单 / 不构成完整命令 → COMMAND_NOT_ALLOWED', () => {
  eq(checkPolicy('ww', POLICY).code, 'COMMAND_NOT_ALLOWED');
  eq(checkPolicy('随便聊聊', POLICY).code, 'COMMAND_NOT_ALLOWED');
  eq(checkPolicy('', POLICY).code, 'COMMAND_NOT_ALLOWED');
});

test('POLICY-01 白名单命中放行；目录 readonly=false 只能收窄', () => {
  for (const cmd of ['ww帮助', 'ww今汐面板', 'sr排行', 'nte今日', '查询一下']) {
    eq(checkPolicy(cmd, POLICY).allowed, true, `${cmd} 应放行`);
  }
  const narrowed = checkPolicy('ww绑定', POLICY, { readonly: false });
  eq(narrowed.allowed, false);
  eq(narrowed.code, 'PERMISSION_DENIED', '高危判定先于目录只读判定');
  const catalogWrite = checkPolicy('ww帮助', POLICY, { readonly: false });
  eq(catalogWrite.allowed, false);
  eq(catalogWrite.code, 'COMMAND_NOT_ALLOWED');
  eq(checkPolicy('ww帮助', POLICY, { readonly: true }).allowed, true);
});

test('POLICY-01 assertAllowed 抛出带错误码的异常', () => {
  let code = null;
  try {
    assertAllowed('ww登录', POLICY);
  } catch (err) {
    code = err.code;
  }
  eq(code, 'PERMISSION_DENIED');
  ok(assertAllowed('ww帮助', POLICY).allowed);
});

test('POLICY-01 不可见格式字符不得成为绕过手段（G2/P5 复核 P5-1）', () => {
  // 复核实测：旧 norm 只去 \s，`ww登<ZWSP>录` / `wwc<ZWSP>k` / `ww<ZWSP>` 都能溜过高危名单。
  const hostile = [
    'ww登\u200B录', 'ww登\u200D录', 'ww登\u00AD录', 'ww登\u2060录', 'wwc\u200Bk',
    'ww\u200B', 'ww\u200B绑定123', '登\u200B录', 'w\u200Bw登录',
  ];
  for (const raw of hostile) {
    const cmd = raw.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    const v = checkPolicy(cmd, POLICY);
    eq(v.allowed, false, `${JSON.stringify(cmd)} 必须被拒（不可见字符夹字）`);
    ok(['PERMISSION_DENIED', 'COMMAND_NOT_ALLOWED'].includes(v.code), `${JSON.stringify(cmd)} 错误码异常：${v.code}`);
  }
  // 归一化仍要能识别出真实高危词（供审计与原因说明）
  eq(norm('ww登\u200B录'.replace('\\u200B', '\u200B')), 'ww登录');
  eq(hasStrippedChars('ww登\u200B录'), true);
  eq(norm('正常命令'), '正常命令');
});

test('POLICY-01 不可见字符按**类别**剥离 + 命令行白名单字符集（复核 R-1 的 7 个漏网码位）', () => {
  // 复核实测漏网：私用区 U+E0041、格式符 U+1D173、盲文空白 U+2800 等
  const leakedCodepoints = [
    'ww登\u{E0041}录', 'ww登\u{1D173}录', 'ww\u2800登\u2800录', 'ww\u{E0001}登录',
    'ww登\u{FE00}录', 'ww\u{2064}登录', 'ww绑\u{00AD}定',
  ];
  for (const raw of leakedCodepoints) {
    const cmd = raw.replace(/\\u\{([0-9A-Fa-f]+)\}/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
    const v = checkPolicy(cmd, POLICY);
    eq(v.allowed, false, `${JSON.stringify(cmd)} 必须被拒（fail-closed）`);
  }
  // 正常命令不受影响
  for (const ok of ['ww帮助', 'ww今汐面板', 'sr排行', 'nte今日', 'ww{role}面板'.replace('{role}', '长离')]) {
    eq(checkPolicy(ok, POLICY).allowed, true, `${ok} 应放行`);
  }
  eq(isPlainCommand('ww今汐面板'), true);
  eq(isPlainCommand('ww\u2800x'), false);
  eq(hasStrippedChars('ww\u200Bx'), true);
});

test('POLICY-01 全码位扫描：任何**非字母/数字**字符夹在高危词中间都必须被拒', () => {
  // 终审复核用 954k 码位扫描发现 4 个 Hangul Filler 漏网；这里把"不可见/符号类"全扫一遍。
  // 说明：字母/数字插入会改变词本身（后端也匹配不到），不在本断言范围。
  // 注意按 **NFKC 之后** 分类：像 U+20A8「₨」这类兼容字符会被规范成 "Rs"，
  // 属于"插入字母/数字"那条已声明的边界，不算不可见字符绕过。
  const becomesLetterOrNumber = (ch) => /[\p{L}\p{N}]/u.test(ch.normalize('NFKC'));
  let checked = 0;
  const leaks = [];
  for (let cp = 0; cp <= 0x10FFFF; cp += 1) {
    if (cp >= 0xD800 && cp <= 0xDFFF) continue;
    const ch = String.fromCodePoint(cp);
    if (becomesLetterOrNumber(ch)) continue;
    checked += 1;
    if (checkPolicy(`ww登${ch}录`, POLICY).allowed) leaks.push(`U+${cp.toString(16).toUpperCase()}`);
  }
  ok(checked > 900000, `扫描码位太少：${checked}`);
  eq(leaks.slice(0, 8), [], `这些非字母/数字码位仍能绕过：${leaks.slice(0, 8).join(',')}`);
});

test('POLICY-01 用标点拆高危词也要被拒（去标点匹配）', () => {
  for (const cmd of ['ww登.录', 'ww登-录', 'ww登/录', 'ww*登#录', 'ww删_除', 'wwtoke.n']) {
    const v = checkPolicy(cmd, POLICY);
    eq(v.allowed, false, `${cmd} 必须被拒`);
  }
  // 正常带标点的命令不受影响
  eq(checkPolicy('ww今汐面板', POLICY).allowed, true);
});

test('POLICY-01 空名单的极端配置：白名单为空 → 全拒（fail-closed）', () => {
  eq(checkPolicy('ww帮助', { readonlyAllow: [], deny: ['x'] }).code, 'COMMAND_NOT_ALLOWED');
});

await runAll();
