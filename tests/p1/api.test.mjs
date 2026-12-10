// P1-API-01：OneBot 出站动作的错误映射、超时与"发送类不重试"反例。
import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import { createOneBotApi } from '../../src/onebot/api.js';
import { startMockOneBot } from '../mock/onebot-mock.js';

test('API-01 成功路径：校验 status/retcode 并返回 data', async () => {
  const mock = await startMockOneBot();
  const api = createOneBotApi({ httpUrl: mock.baseUrl, accessToken: mock.token, timeoutMs: 2000 });
  const info = await api.getLoginInfo();
  eq(info.user_id, Number(mock.selfId));
  eq(info.nickname, 'mock-bot');
  const status = await api.getStatus();
  eq(status.good, true);
  await mock.close();
});

test('API-01 token 错误 → ONEBOT_AUTH_FAILED（不重试）', async () => {
  const mock = await startMockOneBot();
  const api = createOneBotApi({ httpUrl: mock.baseUrl, accessToken: 'wrong-token', timeoutMs: 2000 });
  await rejects(() => api.getLoginInfo(), 'ONEBOT_AUTH_FAILED');
  eq(mock.callsTo('get_login_info').length, 1, '鉴权失败不应重试');
  await mock.close();
});

test('API-01 retcode≠0 → ONEBOT_ACTION_FAILED；发送类不重试', async () => {
  const mock = await startMockOneBot({ failMode: 'retcode' });
  const api = createOneBotApi({ httpUrl: mock.baseUrl, accessToken: mock.token, timeoutMs: 2000 });
  const err = await rejects(() => api.sendGroupMsg('20001', [{ type: 'text', data: { text: 'x' } }]), 'ONEBOT_ACTION_FAILED');
  ok(err.message.includes('mock failure'), `应带上 wording: ${err.message}`);
  eq(mock.callsTo('send_group_msg').length, 1, '发送类动作绝不重试');
  await mock.close();
});

test('API-01 读类动作失败重试 1 次（总计 2 次调用）', async () => {
  const mock = await startMockOneBot({ failMode: '500', failAction: 'get_status' });
  const api = createOneBotApi({ httpUrl: mock.baseUrl, accessToken: mock.token, timeoutMs: 2000 });
  await rejects(() => api.getStatus(), 'ONEBOT_ACTION_FAILED');
  eq(mock.callsTo('get_status').length, 2, '读类应重试一次');
  await mock.close();
});

test('API-01 超时 → ONEBOT_NOT_CONNECTED，且发送类不重试', async () => {
  const mock = await startMockOneBot({ failMode: 'hang', failAction: 'send_group_msg' });
  const api = createOneBotApi({ httpUrl: mock.baseUrl, accessToken: mock.token, timeoutMs: 300 });
  const started = Date.now();
  await rejects(() => api.sendGroupMsg('20001', []), 'ONEBOT_NOT_CONNECTED');
  ok(Date.now() - started >= 250, '应等待到超时');
  eq(mock.callsTo('send_group_msg').length, 1);
  await mock.close();
});

test('API-01 连接被拒 → ONEBOT_NOT_CONNECTED', async () => {
  // 端口 1 上没有服务
  const api = createOneBotApi({ httpUrl: 'http://127.0.0.1:1', accessToken: 'x', timeoutMs: 500 });
  await rejects(() => api.getLoginInfo(), 'ONEBOT_NOT_CONNECTED');
});

test('API-01 段构造符合 OneBot v11', async () => {
  const mock = await startMockOneBot();
  const api = createOneBotApi({ httpUrl: mock.baseUrl, accessToken: mock.token, timeoutMs: 2000 });
  await api.sendGroupMsg(20001, [
    api.segment.reply('40001'),
    api.segment.at('30001'),
    api.segment.text('看这个'),
    api.segment.image('base64://AAAA'),
  ]);
  const call = mock.callsTo('send_group_msg')[0];
  eq(call.params.group_id, '20001', '群号应为字符串');
  eq(call.params.message[0], { type: 'reply', data: { id: '40001' } });
  eq(call.params.message[1], { type: 'at', data: { qq: '30001' } });
  eq(call.params.message[3], { type: 'image', data: { file: 'base64://AAAA' } });
  await mock.close();
});

await runAll();
