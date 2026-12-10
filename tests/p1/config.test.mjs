// P1-CFG-01/02/03：配置加载、必填校验、.env 覆盖、相对路径与脱敏。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, ok, eq, rejects, runAll } from '../harness.mjs';
import { loadConfig, parseEnv, validateConfig, validateStructure, warningsOf, summarizeConfig, DEFAULTS, ENV_SECRET_MAP } from '../../src/config.js';
import { createLogger } from '../../src/log.js';

const ROOT = path.resolve(import.meta.dirname, '../..');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-cfg-'));
}

test('CFG-01 解析 .env（注释/引号/空值）', () => {
  const env = parseEnv('# c\nA=1\nB=""\nC="x y"\nD=\n');
  eq(env, { A: '1', B: '', C: 'x y', D: '' });
});

test('CFG-01 config.example.json 因缺密钥被拒（fail-closed）', async () => {
  // 显式指定一个不存在的 env 文件：机器上可能已有生产 `.env`（项目根），不能让测试被它喂饱
  const err = await rejects(() => loadConfig({
    configPath: path.join(ROOT, 'config.example.json'),
    envPath: path.join(ROOT, 'state', '.test-must-not-exist.env'),
  }), 'CONFIG_INVALID');
  const missing = err.detail.errors.join(' | ');
  for (const key of ['onebot.accessToken', 'onebot.inboundToken']) {
    ok(missing.includes(key), `缺项未列出: ${key}`);
  }
  // selfId **允许留空**（启动时探测；探测失败才启动失败），因此不应出现在缺项里
  ok(!missing.includes('onebot.selfId'), 'selfId 留空不应算缺项（api-spec §8.2）');
});

test('CFG-01 完整配置可加载，且 .env 非空值覆盖 config.json', () => {
  const dir = tmpDir();
  const cfg = {
    ...DEFAULTS,
    onebot: { ...DEFAULTS.onebot, accessToken: 'from-config-token-0001', inboundToken: 'from-config-token-0002', selfId: '10001' },
    backend: { ...DEFAULTS.backend, wsToken: 'from-config-token-0003' },
  };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  fs.writeFileSync(path.join(dir, '.env'), 'QQ_BRIDGE_ONEBOT_TOKEN=from-env-token-9999\nQQ_BRIDGE_BACKEND_WS_TOKEN=\n');
  const { config, meta } = loadConfig({ configPath: path.join(dir, 'config.json') });
  eq(config.onebot.accessToken, 'from-env-token-9999', '非空 .env 应覆盖');
  eq(config.backend.wsToken, 'from-config-token-0003', '空 .env 不应覆盖');
  eq(meta.envApplied, ['QQ_BRIDGE_ONEBOT_TOKEN']);
  eq(DEFAULTS.onebot.accessToken, '', '默认值不应被就地修改');
});

test('CFG-02 相对路径按 config.json 所在目录解析', () => {
  const dir = tmpDir();
  const cfg = {
    ...DEFAULTS,
    onebot: { ...DEFAULTS.onebot, accessToken: 't1', inboundToken: 't2', selfId: '10001' },
    backend: { ...DEFAULTS.backend, wsToken: 't3' },
    voice: { ...DEFAULTS.voice, personaFile: 'persona/x.md' },
  };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  const { config } = loadConfig({ configPath: path.join(dir, 'config.json') });
  eq(config.voice.personaFile, path.join(dir, 'persona/x.md'));
  eq(config.dsh.sessionCwd, path.join(dir, 'state/agents'));
});

test('CFG-02 缺失/非法 JSON 报 CONFIG_INVALID（不静默）', async () => {
  const dir = tmpDir();
  await rejects(() => loadConfig({ configPath: path.join(dir, 'nope.json') }), 'CONFIG_INVALID');
  fs.writeFileSync(path.join(dir, 'bad.json'), '{ not json');
  await rejects(() => loadConfig({ configPath: path.join(dir, 'bad.json') }), 'CONFIG_INVALID');
});

test('CFG-02 非法值被校验拦住', () => {
  const bad = (patch) => validateConfig({ ...DEFAULTS, ...patch });
  ok(bad({ onebot: { ...DEFAULTS.onebot, mode: 'udp' } }).some((e) => e.includes('onebot.mode')), 'mode 非法未报错');
  ok(bad({ router: { ...DEFAULTS.router, mid: 0.9, high: 0.5 } }).some((e) => e.includes('router.mid')), 'mid>high 未报错');
  ok(bad({ backend: { ...DEFAULTS.backend, deny: [] } }).some((e) => e.includes('backend.deny')), '空 deny 未报错');
  ok(bad({ send: { ...DEFAULTS.send, queueMax: 0 } }).some((e) => e.includes('send.queueMax')), 'queueMax=0 未报错');
});

test('CFG-02 空白名单是警告而不是启动失败（api-spec §8.2）', () => {
  const config = { ...DEFAULTS, onebot: { ...DEFAULTS.onebot, accessToken: 'a', inboundToken: 'b', selfId: '10001' }, backend: { ...DEFAULTS.backend, wsToken: 'c' } };
  eq(validateConfig(config), []);
  ok(warningsOf(config).some((w) => w.includes('不会响应任何消息')), '应给出 fail-closed 警告');
});

test('CFG-03 脱敏摘要不含密钥原文', () => {
  const config = {
    ...DEFAULTS,
    onebot: { ...DEFAULTS.onebot, accessToken: 'secret-token-aaaaaaaa', inboundToken: 'secret-token-bbbbbbbb', selfId: '10001' },
    backend: { ...DEFAULTS.backend, wsToken: 'secret-token-cccccccc' },
  };
  const text = JSON.stringify(summarizeConfig(config));
  ok(!text.includes('secret-token'), '摘要泄露了密钥');
  ok(text.includes('"len"'), '摘要应给出长度');
});

test('CFG-03 日志脱敏：令牌/base64/32 位十六进制都不进日志', () => {
  const lines = [];
  const log = createLogger({ level: 'debug', secrets: ['secret-token-aaaaaaaa'], sink: (r) => lines.push(JSON.stringify(r)) });
  log.info('probe', {
    token: 'secret-token-aaaaaaaa',
    cookie: 'dsh-auth-abc=v1.eyJ4IjoxfQ.sig',
    img: `base64://${'A'.repeat(64)}`,
    hex: '0123456789abcdef0123456789abcdef',
    ok: 'visible-value',
  });
  const text = lines.join('\n');
  ok(!text.includes('secret-token-aaaaaaaa'), 'secrets 未脱敏');
  ok(!text.includes('dsh-auth-abc=v1.'), 'cookie 未脱敏');
  ok(!text.includes('A'.repeat(64)), 'base64 未脱敏');
  ok(!text.includes('0123456789abcdef0123456789abcdef'), 'hex32 未脱敏');
  ok(text.includes('visible-value'), '普通值不应被误伤');
});

test('CFG-03 ENV_SECRET_MAP 与 .env.example 一致', () => {
  // 映射表与 .env.example 一致：公开版共 4 个密钥键（无后台查询令牌）。
  eq(Object.keys(ENV_SECRET_MAP).length, 4, 'ENV_SECRET_MAP 应保持 4 个密钥映射');
  const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  for (const envKey of Object.values(ENV_SECRET_MAP)) {
    ok(/^QQ_BRIDGE_|^DSH_/.test(envKey), `env 键命名异常: ${envKey}`);
    ok(example.includes(`${envKey}=`), `.env.example 缺少 ${envKey}`);
  }
});


test('CONFIG-XX wake.botNames 类型/长度校验（非法值要报错）', async () => {
  const base = () => ({
    ...DEFAULTS,
    onebot: { ...DEFAULTS.onebot, accessToken: 'tok', inboundToken: 'inb' },
    backend: { ...DEFAULTS.backend, wsToken: 'ws' },
  });
  const badType = validateStructure({ ...base(), wake: { botNames: '大肥鱼' } });
  ok(badType.some((m) => m.includes('wake.botNames')), '非数组应报错');
  const tooLong = validateStructure({ ...base(), wake: { botNames: ['x'.repeat(20)] } });
  ok(tooLong.some((m) => m.includes('16')), '超长名字应报错');
});

test('CFG-SOCIAL topic boundary candidate defaults off and rejects nonboolean flags',()=>{eq(DEFAULTS.socialTopics?.enabled,false);for(const socialTopics of [null,[],true,{enabled:'true'},{enabled:1}])ok(validateStructure({socialTopics}).some(e=>e.includes('socialTopics')));eq(validateStructure({socialTopics:{enabled:true}}),[]);});
test('CFG-RECOVERY default off and flag type checked',()=>{eq(DEFAULTS.deliveryRecovery?.enabled,false);for(const deliveryRecovery of [null,[],true,{enabled:'true'},{enabled:1}])ok(validateStructure({deliveryRecovery}).some(e=>e.includes('deliveryRecovery')));eq(validateStructure({deliveryRecovery:{enabled:true}}),[]);});
test('CFG-OFFLINE flag defaults off, rejects malformed values and requires delivery recovery',()=>{eq(DEFAULTS.offlineRecovery?.enabled,false);for(const offlineRecovery of [null,[],true,{enabled:'true'}])ok(validateStructure({offlineRecovery}).some(e=>e.includes('offlineRecovery')));const config={...DEFAULTS,offlineRecovery:{enabled:true},deliveryRecovery:{enabled:false}};ok(validateConfig(config).some(e=>e.includes('offlineRecovery')));config.deliveryRecovery.enabled=true;ok(!validateConfig(config).some(e=>e.includes('offlineRecovery')));});
test('CFG-SOCIALRUNTIME 默认关闭（旧调用方零行为变化），类型错误被拦',()=>{
  eq(DEFAULTS.social?.enabled,false,'social 默认必须关闭');
  eq(DEFAULTS.social?.analysis?.enabled,false,'分析默认关闭');
  eq(DEFAULTS.social?.initiative?.enabled,false,'主动行为默认关闭');
  eq(DEFAULTS.social?.analysis?.preset,'qq-social','新 qq-social 预设独立于 qq-intent');
  for(const social of [null,[],true,{enabled:'true'},{analysis:'x'},{analysis:{enabled:1}},{initiative:{enabled:'yes'}},{stateDir:5},{analysis:{timeoutMs:'fast'}},{personaInterests:'x'}]){
    ok(validateStructure({social}).some(e=>e.includes('social')),`应拒绝: ${JSON.stringify(social)}`);
  }
  eq(validateStructure({social:{enabled:true,analysis:{enabled:true,preset:'qq-social',timeoutMs:20,maxRounds:3},initiative:{enabled:true,followupDelayMs:1,followupTtlMs:2,maxPending:1},styleFeedback:{enabled:true},stickerConsent:{enabled:true},personaInterests:[{topic:'战舰世界',weight:0.5}]}}),[]);
  // 配置模板（无密钥）也要能通过结构解析（fail-closed 只因缺密钥）
  const example=JSON.parse(fs.readFileSync(path.join(ROOT,'config.example.json'),'utf8'));
  eq(validateStructure(example).length,0,'config.example.json 结构必须合法');
  eq(example.social.enabled,false,'示例默认关闭');
});
await runAll();
