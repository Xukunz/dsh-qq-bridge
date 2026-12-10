// P2-AUTH-01：DSH 鉴权（离线部分）—— YAML 子集解析、密钥读取、Cookie 铸造、401 策略机。
// 全部离线：不连 DSH；真机连通性由 scripts/probes/probe-dsh-auth.mjs 负责。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import {
  parseSimpleYaml, readBrowserSessionSecret, mintBrowserSessionCookie, createDshAuth,
  base64url, isLoopbackBase, BROWSER_SESSION_KEY, SECRET_BYTES,
} from '../../src/dsh/auth.js';

const tmpHome = (content) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-home-'));
  if (content !== undefined) fs.writeFileSync(path.join(dir, '.credentials.yaml'), content);
  return dir;
};
const b64u = (b) => Buffer.from(b).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const SECRET = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8'); // 32 字节
const credentialsYaml = () => [
  'version: 1',
  'records:',
  `  ${BROWSER_SESSION_KEY}:`,
  '    kind: grant',
  '    payload:',
  '      version: 1',
  `      secret: ${b64u(SECRET)}`,
  'refs:',
  '  DEEPSEEK_API_KEY: sk-whatever',
  '',
].join('\n');

test('AUTH-01 YAML 子集解析：嵌套 map + 注释 + 引号', () => {
  const doc = parseSimpleYaml('# c\na:\n  b:\n    c: "x y"\nd: 1\n');
  eq(doc, { a: { b: { c: 'x y' } }, d: '1' });
  eq(parseSimpleYaml('not yaml at all'), null, '无冒号的行应判为不支持');
});

test('AUTH-01 读取签名密钥：正常/缺失/长度不符/文件损坏', () => {
  const home = tmpHome(credentialsYaml());
  const secret = readBrowserSessionSecret(home);
  ok(Buffer.isBuffer(secret), '应返回 Buffer');
  eq(secret.byteLength, SECRET_BYTES);
  eq(secret.toString('utf8'), SECRET.toString('utf8'));

  eq(readBrowserSessionSecret(tmpHome()), null, '文件缺失应返回 null');
  eq(readBrowserSessionSecret(tmpHome('records:\n  other:\n    payload:\n      secret: abc\n')), null, '结构不符返回 null');
  const shortSecret = b64u(Buffer.from('short', 'utf8'));
  eq(readBrowserSessionSecret(tmpHome(`records:\n  ${BROWSER_SESSION_KEY}:\n    payload:\n      secret: ${shortSecret}\n`)), null, '长度不符必须拒绝');
  eq(readBrowserSessionSecret(tmpHome('{{{ not yaml')), null, '畸形文件返回 null');
});

test('AUTH-01 Cookie 铸造：名字/载荷/签名可独立复算', () => {
  const authority = '127.0.0.1:3080';
  const now = 1700000000000;
  const { cookie, name, expiresAt } = mintBrowserSessionCookie(`http://${authority}`, SECRET, { now, lifetimeMs: 3600000 });
  const expectedName = 'dsh-auth-' + b64u(createHash('sha256').update(authority).digest());
  eq(name, expectedName);
  eq(expiresAt, now + 3600000);
  const [cookieName, value] = cookie.split('=');
  eq(cookieName, expectedName);
  const [version, body, signature] = value.split('.');
  eq(version, 'v1');
  const payload = JSON.parse(Buffer.from(body.replaceAll('-', '+').replaceAll('_', '/'), 'base64').toString('utf8'));
  eq(payload, { version: 1, authority, issuedAt: now, expiresAt: now + 3600000 });
  eq(signature, b64u(createHmac('sha256', SECRET).update(body).digest()), '签名必须能用同一密钥复算');
});

test('AUTH-01 authority 绑定：不同 host 得到不同 Cookie 名', () => {
  const a = mintBrowserSessionCookie('http://127.0.0.1:3080', SECRET, {});
  const b = mintBrowserSessionCookie('http://localhost:3080', SECRET, {});
  ok(a.name !== b.name, 'Cookie 名必须绑定 authority');
});

test('AUTH-01 非法密钥长度被拒', async () => {
  await rejects(() => mintBrowserSessionCookie('http://127.0.0.1:3080', Buffer.from('short')), 'CONFIG_INVALID');
  await rejects(() => mintBrowserSessionCookie('http://127.0.0.1:3080', null), 'CONFIG_INVALID');
});

test('AUTH-01 isLoopbackBase 判定', () => {
  eq(isLoopbackBase('http://127.0.0.1:3080'), true);
  eq(isLoopbackBase('http://localhost:3080'), true);
  eq(isLoopbackBase('http://[::1]:3080'), true);
  eq(isLoopbackBase('http://192.168.1.5:3080'), false);
  eq(isLoopbackBase('not a url'), false);
});

test('AUTH-01 策略机：默认铸造优先；显式 authToken 时 token 优先', async () => {
  const home = tmpHome(credentialsYaml());
  const log = { warn: () => {} };

  const mintFirst = createDshAuth({ baseUrl: 'http://127.0.0.1:3080', dshHome: home, log });
  const cookie = await mintFirst.authenticate();
  eq(mintFirst.strategy, 'minted', '未显式配置 authToken → 铸造优先');
  ok(cookie.startsWith(mintFirst.cookieName + '=v1.'), 'Cookie 名应绑定 authority');
  eq(mintFirst.onUnauthorized(), 'none', '没有 launch token 时策略切换为空（下次重铸）');
  eq((await mintFirst.authenticate()).startsWith('dsh-auth-'), true, '切换后仍应能拿到 Cookie');

  const fetchImpl = async () => ({ status: 303, headers: { get: () => 'dsh-auth-aaa=v1.b.c; Path=/' }, body: { cancel() {} } });
  const tokenFirst = createDshAuth({ baseUrl: 'http://127.0.0.1:3080', authToken: 'launch-token-xyz', dshHome: home, log, fetchImpl });
  eq(await tokenFirst.authenticate(), 'dsh-auth-aaa=v1.b.c', '显式 authToken → 先走 token 交换');
  eq(tokenFirst.strategy, 'token');
  eq(tokenFirst.onUnauthorized(), 'minted', 'token 态 401 → 切回铸造');
  ok((await tokenFirst.authenticate()).startsWith('dsh-auth-'), '切回铸造后应能铸造');
});

test('AUTH-01 无密钥可用时抛 CONFIG_INVALID（不静默降级）', async () => {
  const auth = createDshAuth({ baseUrl: 'http://127.0.0.1:3080', dshHome: tmpHome(), log: { warn: () => {} } });
  await rejects(() => auth.authenticate(), 'CONFIG_INVALID');
});

test('AUTH-01 token 交换：回环允许，非回环拒绝（凭据不外发）', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), redirect: init?.redirect });
    return { status: 303, headers: { get: () => 'dsh-auth-zzz=v1.abc.def; Path=/; HttpOnly' }, body: { cancel() {} } };
  };
  const home = tmpHome(); // 无密钥 → 必须走 token 交换
  const okAuth = createDshAuth({ baseUrl: 'http://127.0.0.1:3080', authToken: 'launch-token-xyz', dshHome: home, log: { warn: () => {} }, fetchImpl });
  eq(await okAuth.authenticate(), 'dsh-auth-zzz=v1.abc.def');
  eq(okAuth.strategy, 'token');
  eq(calls.length, 1);
  ok(calls[0].url.includes('token=launch-token-xyz'), 'token 应在查询串里');
  eq(calls[0].redirect, 'manual');

  const remoteAuth = createDshAuth({ baseUrl: 'http://10.0.0.9:3080', authToken: 'launch-token-xyz', dshHome: home, log: { warn: () => {} }, fetchImpl });
  await rejects(() => remoteAuth.authenticate(), 'CONFIG_INVALID');
  eq(calls.length, 1, '非回环不得发起 token 交换请求');
});

test('AUTH-01 token 交换缺 Set-Cookie → DSH_PROTOCOL_MISMATCH', async () => {
  const fetchImpl = async () => ({ status: 200, headers: { get: () => null }, body: { cancel() {} } });
  const auth = createDshAuth({
    baseUrl: 'http://127.0.0.1:3080', authToken: 't', dshHome: tmpHome(), log: { warn: () => {} }, fetchImpl,
  });
  await rejects(() => auth.authenticate(), 'DSH_PROTOCOL_MISMATCH');
});

test('AUTH-01 铸造的 Cookie 到期前会重铸', async () => {
  let t = 1000000;
  const home = tmpHome(credentialsYaml());
  const auth = createDshAuth({
    baseUrl: 'http://127.0.0.1:3080', dshHome: home, log: { warn: () => {} },
    now: () => t, lifetimeMs: 3600000, // 1 小时，远大于 5 分钟重铸余量
  });
  const first = await auth.authenticate();
  t += 1000;
  eq(await auth.authenticate(), first, '未到期应复用同一个 Cookie');
  t += 3600000; // 超过有效期
  const second = await auth.authenticate();
  ok(second !== first, '到期后应重新铸造');
  eq(base64url(Buffer.from('ab')), 'YWI');
});

await runAll();
