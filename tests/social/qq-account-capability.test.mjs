// QQ-ACCOUNT Task1 — platform capability resolver RED/GREEN tests (tests/social/qq-account*).
// Scope: explicit onebot.platform enum, fail-closed qq-account selfId requirement, config/doc
// schema consistency, and truthful runtime platform diagnostics. No network/model/platform calls.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, ok, eq, includes, runAll } from '../harness.mjs';
import { resolvePlatformCapabilities, DEFAULT_ONEBOT_PLATFORM, ONEBOT_PLATFORMS } from '../../src/onebot/capabilities.js';
import { createSocialRuntime } from '../../src/social/runtime.js';
import { DEFAULTS, validateConfig, validateStructure } from '../../src/config.js';

const BOT = '1000000001';

function throwsCode(fn, code) {
  try {
    fn();
  } catch (err) {
    eq(err.code, code, 'unexpected error code');
    return err;
  }
  throw new Error(`expected throw with code ${code}`);
}

function baseConfig(patch = {}) {
  const config = {
    ...DEFAULTS,
    onebot: { ...DEFAULTS.onebot, accessToken: 'tok-a-000000001', inboundToken: 'tok-b-000000002', selfId: '10001', ...(patch.onebot ?? {}) },
    backend: { ...DEFAULTS.backend, wsToken: 'tok-c-000000003' },
  };
  return config;
}

function silentLog() { return { info() {}, warn() {}, debug() {}, audit() {}, error() {} }; }

function runtimeFor(dir, config) {
  return createSocialRuntime({
    config: { ...config, social: { ...(config.social ?? {}), enabled: true, stateDir: path.join(dir, 'social'), analysis: { enabled: false }, initiative: { enabled: true } }, dsh: { sessionCwd: path.join(dir, 'state') }, allow: config.allow ?? { denyUsers: [] } },
    log: silentLog(),
    botUserId: String(config.onebot?.selfId ?? ''),
  });
}

test('QQCAP-01 缺省平台 = qq-official，出站能力声明与既有官方行为逐字一致', () => {
  eq(DEFAULT_ONEBOT_PLATFORM, 'qq-official');
  eq(ONEBOT_PLATFORMS.slice().sort(), ['qq-account', 'qq-official']);
  for (const config of [{}, { onebot: {} }, { onebot: { selfId: '10001' } }, { onebot: { platform: 'qq-official', selfId: '10001' } }]) {
    const cap = resolvePlatformCapabilities({ config });
    eq(cap.platform, 'qq-official', '缺省必须保持官方通道');
    eq(cap.proactivePush, 'unsupported-qq-official', '官方主动推送能力串必须保持');
    eq(cap.arbitraryColdPush, false);
    eq(cap.passiveWindowFollowup, 'supported-inside-eligible-new-message', '官方被动窗口回访串必须保持');
    eq(cap.sourcedProactive, false, '官方不得获得调度器权限');
    eq(cap.requiresInboundWindow, true);
    eq(cap.dispatcher, false);
  }
});

test('QQCAP-02 显式 qq-account + 数字 selfId 才获得普通账号真实能力', () => {
  const cap = resolvePlatformCapabilities({ config: { onebot: { platform: 'qq-account', selfId: ` ${BOT} ` } } });
  eq(cap.platform, 'qq-account');
  eq(cap.selfId, BOT, '数字 selfId 必须规整');
  eq(cap.numericSelfId, true);
  eq(cap.proactivePush, 'supported-qq-account');
  eq(cap.arbitraryColdPush, false, '不因普通账号获得无来源冷启动推送');
  eq(cap.passiveWindowFollowup, 'supported-sourced-due-followup');
  eq(cap.sourcedProactive, true);
  eq(cap.requiresInboundWindow, false);
  eq(cap.dispatcher, true);
});

test('QQCAP-03 qq-account 必须显式数字 selfId，缺失/平台式/非法长度全部 CONFIG_INVALID', () => {
  for (const selfId of [undefined, '', '   ', 'qq_official', 'abc', '1234', '1234567890123', '1000000001x']) {
    const err = throwsCode(() => resolvePlatformCapabilities({ config: { onebot: { platform: 'qq-account', selfId } } }), 'CONFIG_INVALID');
    includes(String(err.message), 'selfId', '错误信息必须指向 selfId');
  }
});

test('QQCAP-04 未知/非字符串平台枚举 fail-closed（不落回官方或普通账号）', () => {
  for (const platform of ['qq', 'onebot', 'QQ-OFFICIAL', 'qq_account', 1, true, {}]) {
    throwsCode(() => resolvePlatformCapabilities({ config: { onebot: { platform, selfId: BOT } } }), 'CONFIG_INVALID');
  }
});

test('QQCAP-05 调用方/宿主布尔不能授予权限：只认显式配置平台 + 数字 selfId', () => {
  const grantedByBoolean = resolvePlatformCapabilities({
    config: {
      onebot: { platform: 'qq-official', selfId: '10001' },
      social: { initiative: { enabled: true, platformSupportsProactive: true } },
      platformSupportsProactive: true,
      proactive: true,
    },
  });
  eq(grantedByBoolean.sourcedProactive, false, '宿主布尔不得把官方通道升格为普通账号');
  eq(grantedByBoolean.proactivePush, 'unsupported-qq-official');
  const account = resolvePlatformCapabilities({
    config: {
      onebot: { platform: 'qq-account', selfId: BOT },
      social: { initiative: { enabled: true, platformSupportsProactive: false } },
      platformSupportsProactive: false,
    },
  });
  eq(account.platform, 'qq-account');
  eq(account.sourcedProactive, true, '权限来自显式平台+数字身份，不来自调用方布尔');
});

test('QQCAP-06 配置 schema/校验同步：onebot.platform 枚举、qq-account 数字 selfId、调度器数值边界', () => {
  eq(DEFAULTS.onebot.platform, 'qq-official', '默认值必须显式声明官方平台');
  eq(validateStructure({ ...baseConfig(), onebot: { platform: 'qq-account' } }).length, 0, '结构校验不应误报');
  eq(validateStructure({ ...baseConfig(), onebot: { platform: 7 } }).some((e) => e.includes('onebot.platform')), true, '平台类型错误必须被结构校验拦住');
  ok(validateStructure({ ...baseConfig(), social: { initiative: { dispatchIntervalMs: 'fast' } } }).some((e) => e.includes('social.initiative.dispatchIntervalMs')), '调度间隔类型错误必须被拦住');

  eq(validateConfig(baseConfig()), [], '既有官方配置必须仍然零错误');
  const badEnum = validateConfig(baseConfig({ onebot: { platform: 'udp' } }));
  ok(badEnum.some((e) => e.includes('onebot.platform')), '未知平台必须在配置校验阶段失败');
  const missingSelf = validateConfig(baseConfig({ onebot: { platform: 'qq-account', selfId: '' } }));
  ok(missingSelf.some((e) => e.includes('qq-account') && e.includes('selfId')), 'qq-account 空 selfId 必须失败');
  const platformSelf = validateConfig(baseConfig({ onebot: { platform: 'qq-account', selfId: 'qq_official' } }));
  ok(platformSelf.some((e) => e.includes('qq-account')), 'qq-account 平台式身份必须失败');
  const goodAccount = validateConfig(baseConfig({ onebot: { platform: 'qq-account', selfId: BOT } }));
  eq(goodAccount, [], '合法普通账号配置必须通过校验');
  const badInterval = validateConfig({ ...baseConfig(), social: { ...DEFAULTS.social, initiative: { ...DEFAULTS.social.initiative, dispatchIntervalMs: 1 } } });
  ok(badInterval.some((e) => e.includes('dispatchIntervalMs')), '过小调度间隔必须被拒绝（有界调度器）');
  const badCooldown = validateConfig({ ...baseConfig(), social: { ...DEFAULTS.social, initiative: { ...DEFAULTS.social.initiative, dispatchCooldownMs: -1 } } });
  ok(badCooldown.some((e) => e.includes('dispatchCooldownMs')), '负冷却必须被拒绝');
});

test('QQCAP-07 运行时平台诊断如实：官方串保持，普通账号显式 supported-qq-account', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqcap-'));
  const official = runtimeFor(dir, { onebot: { platform: 'qq-official', selfId: '10001' } });
  const od = official.diagnostics().platform;
  eq(od.proactivePush, 'unsupported-qq-official');
  eq(od.arbitraryColdPush, false);
  eq(od.passiveWindowFollowup, 'supported-inside-eligible-new-message');
  eq(od.platform, 'qq-official');
  eq(od.sourcedProactive, false);

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'qqcap-'));
  const account = runtimeFor(dir2, { onebot: { platform: 'qq-account', selfId: BOT } });
  const ad = account.diagnostics().platform;
  eq(ad.proactivePush, 'supported-qq-account', '普通账号诊断必须如实声明支持');
  eq(ad.arbitraryColdPush, false);
  eq(ad.passiveWindowFollowup, 'supported-sourced-due-followup');
  eq(ad.platform, 'qq-account');
  eq(ad.sourcedProactive, true);
  eq(ad.requiresInboundWindow, false);
  eq(account.diagnostics().enabled, true);
});

test('QQCAP-08 平台权限不因运行时伪造配置对象而放大：非法 qq-account 构造直接失败', () => {
  throwsCode(() => runtimeFor(fs.mkdtempSync(path.join(os.tmpdir(), 'qqcap-')), { onebot: { platform: 'qq-account', selfId: '' } }), 'CONFIG_INVALID');
});

await runAll();
