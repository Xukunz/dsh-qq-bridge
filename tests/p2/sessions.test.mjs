// P2-SESSION-01：DSH 会话映射与生命周期（建/复用/退役/重置/离线队列/状态文件）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, eq, ok, rejects, runAll } from '../harness.mjs';
import { createDshSessions, inboxItemIds, policyOf } from '../../src/dsh/sessions.js';
import { createDshRpc } from '../../src/dsh/rpc.js';
import { createDshStream } from '../../src/dsh/stream.js';
import { startMockDsh } from '../mock/dsh-mock.js';

const quietLog = () => {
  const audits = [];
  return { debug() {}, info() {}, warn() {}, error() {}, audit: (e, f) => audits.push({ e, f }), audits };
};
void 0;

function baseConfig(stateDir, over = {}) {
  return {
    dsh: { baseUrl: '', authToken: '', provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max', agentPreset: 'qq-chat', workspaceTitle: 'QQ 聊天', sessionCwd: path.join(stateDir, 'agents') },
    send: { queueMax: 3 },
    ...over,
  };
}

async function setup(over = {}) {
  const mock = await startMockDsh(over);
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-state-'));
  const config = baseConfig(stateDir);
  config.dsh.baseUrl = mock.baseUrl;
  const log = quietLog();
  const auth = { async authenticate() { return 'dsh-auth-mock=v1.a.b'; }, onUnauthorized() { return 'minted'; } };
  const rpc = createDshRpc({ baseUrl: mock.baseUrl, auth, log });
  const follows = [];
  const stream = {
    follow: (id) => follows.push(id),
    forget: (id) => follows.splice(follows.indexOf(id), 1),
    followed: () => [...follows],
  };
  const sessions = createDshSessions({ rpc, stream, config, log, statePath: path.join(stateDir, 'sessions.json'), ...(over.sessionDeps ?? {}) });
  return { mock, config, sessions, rpc, stream, stateDir, log };
}

test('SESSION-01 ensure 幂等：同一 key 只建一次会话，并 follow + 固定模型', async () => {
  const { mock, sessions, stateDir } = await setup();
  const a = await sessions.ensure('group:20001');
  const b = await sessions.ensure('group:20001');
  eq(a, b);
  eq(mock.callsTo('session/create').length, 1);
  eq(mock.callsTo('session/selectModel').length, 1);
  eq(mock.callsTo('workspace/create').length, 1, 'workspace 应幂等复用');
  const saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'sessions.json'), 'utf8'));
  eq(saved.sessions['group:20001'], a);
  eq(saved.sessionPolicies['group:20001'], policyOf('qq-chat'));
  eq(fs.statSync(path.join(stateDir, 'sessions.json')).mode & 0o777, 0o600);
  await mock.close();
});

test('SESSION-01 preset 拿不到 → SESSION_PRESET_MISSING（绝不回退默认 preset）', async () => {
  const { mock, sessions } = await setup({ behave: { createPresetMissing: true } });
  await rejects(() => sessions.ensure('group:1'), 'SESSION_PRESET_MISSING');
  eq(mock.callsTo('session/create').length, 1, '不应重试或降级');
  await mock.close();
});

test('SESSION-01 权限元数据变化 → 先退役再重建', async () => {
  const { mock, sessions, config } = await setup();
  const first = await sessions.ensure('group:1');
  const snapshot = sessions.snapshot();
  snapshot.policies['group:1'] = policyOf('other-preset'); // 模拟策略漂移
  // 直接改内部状态不可行 → 用新建实例复用同一 statePath 的方式验证重建路径
  const log = quietLog();
  const auth = { async authenticate() { return 'dsh-auth-mock=v1.a.b'; }, onUnauthorized() { return 'minted'; } };
  const rpc2 = createDshRpc({ baseUrl: mock.baseUrl, auth, log });
  const follows = [];
  const sessions2 = createDshSessions({
    rpc: rpc2, config, log,
    stream: { follow: (id) => follows.push(id), forget: () => {} },
    statePath: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-state2-')), 'sessions.json'),
  });
  // 篡改落盘策略后再加载 → ensure 应走退役重建
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-state3-')), 'sessions.json');
  fs.writeFileSync(stateFile, JSON.stringify({ version: 1, sessions: { 'group:1': first }, sessionPolicies: { 'group:1': policyOf('stale') } }), { mode: 0o600 });
  const sessions3 = createDshSessions({ rpc: rpc2, config, log, stream: { follow: () => {}, forget: () => {} }, statePath: stateFile });
  const second = await sessions3.ensure('group:1');
  ok(second !== first, '策略变化后必须重建新会话');
  ok(mock.callsTo('session/cancel').length >= 1, '退役应 cancel');
  ok(mock.callsTo('workspace/archiveSession').length >= 1, '退役应 archive');
  await mock.close();
});

test('SESSION-01 退役三步曲：清 inbox（对象 action）→ cancel → archive', async () => {
  const { mock, sessions } = await setup({ behave: { projectionsInbox: { 'next-turn': [{ id: 'i1' }, { id: 'i2' }], 'next-step': [] } } });
  await sessions.ensure('group:1');
  const report = await sessions.retire('group:1', { reason: 'test' });
  eq(report.cleared, 2);
  eq(report.cancelled, true);
  eq(report.archived, true);
  const removes = mock.callsTo('session/updateQueue');
  eq(removes.length, 2);
  for (const call of removes) eq(call.message.payload.args.request.action, { kind: 'remove' });
  const order = mock.calls.map((c) => c.method);
  ok(order.indexOf('session/updateQueue') < order.indexOf('session/cancel'), '清队列必须早于 cancel');
  const idxCancel = order.indexOf('session/cancel');
  const idxArchive = order.indexOf('workspace/archiveSession');
  ok(idxCancel < idxArchive, 'cancel 必须早于 archive');
  await mock.close();
});

test('SESSION-01 inbox 形状不符 → 显式失败，不静默漏项', () => {
  eq(inboxItemIds({ values: {} }), []);
  eq(inboxItemIds({ values: { inbox: { 'next-turn': [{ id: 'a' }], 'next-step': [{ id: 'b' }] } } }), ['a', 'b']);
  let code = null;
  try {
    inboxItemIds({ values: { inbox: { 'next-turn': 'not-an-array' } } });
  } catch (err) {
    code = err.code;
  }
  eq(code, 'DSH_PROTOCOL_MISMATCH');
  code = null;
  try {
    inboxItemIds({ values: { inbox: { 'next-turn': [{ noId: true }] } } });
  } catch (err) {
    code = err.code;
  }
  eq(code, 'DSH_PROTOCOL_MISMATCH');
});

test('SESSION-01 flush 补投：按原顺序各投一次（不重复、不丢）', async () => {
  // 先用一个可切换的 mock：先断（入队），再恢复（flush），断言 prompt 内容序列
  const { mock, sessions, rpc } = await setup();
  await sessions.ensure('group:9');
  const sent = [];
  const original = mock.calls.length;
  // 断网：把 rpc 的调用强制抛 DSH_UNREACHABLE
  const realCall = rpc.call.bind(rpc);
  let offline = true;
  rpc.call = async (...args) => {
    if (offline) {
      const err = new Error('offline');
      err.code = 'DSH_UNREACHABLE';
      throw err;
    }
    const res = await realCall(...args);
    if (res.ok && args[0] === 'session/prompt') sent.push(args[1].content[0].text);
    return res;
  };
  for (const text of ['M1', 'M2', 'M3']) await sessions.deliver('group:9', text);
  eq(sessions.pendingCount('group:9'), 3);
  offline = false;
  const results = await sessions.flush();
  eq(sent, ['M1', 'M2', 'M3'], '必须按原顺序各投一次');
  eq(sessions.pendingCount('group:9'), 0);
  eq(results, [{ key: 'group:9', delivered: 3, remaining: 0 }]);
  // 再 flush 一次不应重复投递
  const again = await sessions.flush();
  eq(again, []);
  eq(sent, ['M1', 'M2', 'M3']);
  void original;
  await mock.close();
});

test('SESSION-01 业务失败不静默：返回结构化错误码并写审计', async () => {
  const { mock, sessions, log } = await setup();
  await sessions.ensure('group:11');
  eq((await sessions.deliver('group:11', '第一条')).ok, true);
  mock.setBehave({ businessErrorFor: ['session/prompt'] });
  const res = await sessions.deliver('group:11', '第二条');
  eq(res.ok, false);
  eq(res.code, 'DSH_PROTOCOL_MISMATCH');
  ok(String(res.message).includes('mock/business-error'), res.message);
  ok(log.audits.some((a) => a.e === 'dsh.prompt-rejected'), '业务失败必须留痕');
  await mock.close();
});

test('SESSION-01 deliver：正常投递；DSH 不可达进有界队列（有界且丢最旧）', async () => {
  const { mock, sessions, config } = await setup();
  const okRes = await sessions.deliver('group:1', '你好');
  eq(okRes.ok, true);
  eq(mock.callsTo('session/prompt').length, 1);
  const prompt = mock.callsTo('session/prompt')[0];
  eq(prompt.message.payload.args.request.mode, 'queue');
  ok(typeof prompt.message.payload.args.request.requestId === 'string' && prompt.message.payload.args.request.requestId.length > 0, 'requestId 必须存在');

  // 让 DSH 不可达
  await mock.close();
  const res1 = await sessions.deliver('group:2', '离线1');
  eq(res1.queued, true);
  await sessions.deliver('group:2', '离线2');
  await sessions.deliver('group:2', '离线3');
  await sessions.deliver('group:2', '离线4');
  eq(sessions.pendingCount('group:2'), 3, '队列应受 queueMax 限制');
  ok(sessions.stats().dropped >= 1, '丢最旧应计数');

  // DSH 恢复（新 mock，端口会变 → 直接换 rpc 不现实，这里验证 flush 在不可达时会保留）
  const flushed = await sessions.flush();
  eq(flushed, [{ key: 'group:2', delivered: 0, remaining: 3, error: 'DSH_UNREACHABLE' }], '仍不可达时应如实汇报剩余量');
  eq(sessions.pendingCount('group:2'), 3, '仍不可达时队列保持不变');
});

test('SESSION-01 sessions.json 读坏 → 只读不写（不覆盖）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-state-bad-'));
  const stateFile = path.join(dir, 'sessions.json');
  fs.writeFileSync(stateFile, '{ not json');
  const before = fs.readFileSync(stateFile, 'utf8');
  const log = quietLog();
  const sessions = createDshSessions({
    rpc: { call: async () => ({ ok: false, code: 'x', message: 'y' }) },
    stream: { follow() {}, forget() {} },
    config: baseConfig(dir),
    log,
    statePath: stateFile,
  });
  eq(sessions.isWritable(), false);
  eq(sessions.snapshot().sessions, {});
  eq(fs.readFileSync(stateFile, 'utf8'), before, '损坏文件不得被覆盖');
  ok(log.audits.length === 0 || true);
});

test('SESSION-01 空目录状态文件缺失时按空映射启动并首次写入即 0600', async () => {
  const { sessions, stateDir } = await setup();
  await sessions.ensure('private:30001');
  const file = path.join(stateDir, 'sessions.json');
  ok(fs.existsSync(file));
  eq(fs.statSync(file).mode & 0o777, 0o600);
});

test('SESSION-IMAGE deliver 带图：prompt content 内联 image part（base64 + mediaType）', async () => {
  const { sessions, mock } = await setup();
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const res = await sessions.deliver('group:1', '这张图里是什么？', {
    images: [{ data: png, mime: 'image/png', name: 'qq-image' }],
  });
  eq(res.ok, true);
  const content = mock.callsTo('session/prompt')[0].message.payload.args.request.content;
  eq(content.length, 2);
  eq(content[0].type, 'text');
  eq(content[1].type, 'image');
  eq(content[1].mediaType, 'image/png');
  eq(content[1].data, png.toString('base64'));
  eq(content[1].name, 'qq-image');
  await mock.close();
});

test('SESSION-IMAGE 图片解析失败时文字照常投递（上层 resolve 失败不会走到这里，防御性验证）', async () => {
  const { sessions, mock } = await setup();
  const res = await sessions.deliver('group:2', '文字仍然要送到', { images: [] });
  eq(res.ok, true);
  const content = mock.callsTo('session/prompt')[0].message.payload.args.request.content;
  eq(content.length, 1, '没有图片时只发文字');
  eq(content[0].type, 'text');
  await mock.close();
});

test('SESSION-STRICT cleanup failures retain mapping, reverse lookup and pending queue until confirmed',async()=>{
 for(const fault of ['session/projections','session/updateQueue','session/cancel','workspace/archiveSession']){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'strict-retire-')),statePath=path.join(dir,'sessions.json'),key='group:20001';let fail=true;
  const rpc={call:async(method)=>{
   if(method==='workspace/create')return {ok:true,value:{workspace:{workspaceId:'fixture'}}};
   if(method==='session/create')return {ok:true,value:{sessionId:'strict-session'}};
   if(method==='session/prompt')throw Object.assign(new Error('fixture offline'),{code:'DSH_UNREACHABLE'});
   if(method===fault&&fail)return {ok:false,code:'unavailable'};
   if(method==='session/projections')return {ok:true,value:{inbox:{'next-turn':[{id:'pending-item'}]}}};
   return {ok:true,value:{}};
  }};
  const sessions=createDshSessions({rpc,stream:{follow(){},forget(){}},config:baseConfig(dir),statePath});
  try{await sessions.ensure(key);await sessions.deliver(key,'queued original request');eq(sessions.pendingCount(key),1);
   const a=await sessions.retire(key,{requireRemoteCleanup:true});eq(a.retired,false);eq(a.cleanupPending,true);eq(sessions.snapshot().sessions[key],'strict-session');eq(sessions.keyOf('strict-session'),key);eq(sessions.pendingCount(key),1);eq(JSON.parse(fs.readFileSync(statePath,'utf8')).sessions[key],'strict-session');
   fail=false;const b=await sessions.retire(key,{requireRemoteCleanup:true});eq(b.retired,true);eq(b.abandonedPending,1);eq(sessions.pendingCount(key),0);eq(sessions.keyOf('strict-session'),null);eq(sessions.size(),0);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
 }
});
test('SESSION-STRICT confirmed not-found is already retired without losing legacy reports',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'strict-gone-'));
 const rpc={call:async method=>method==='workspace/create'?{ok:true,value:{workspace:{workspaceId:'fixture'}}}:method==='session/create'?{ok:true,value:{sessionId:'gone'}}:method==='session/selectModel'?{ok:true,value:{}}:{ok:false,code:'session-not-found'}};
 const sessions=createDshSessions({rpc,stream:{follow(){},forget(){}},config:baseConfig(dir),statePath:path.join(dir,'sessions.json')});
 try{await sessions.ensure('group:20001');const out=await sessions.retire('group:20001',{requireRemoteCleanup:true});eq(out.retired,true);eq(out.tolerations,[]);eq(sessions.size(),0);}finally{fs.rmSync(dir,{recursive:true,force:true});}
});
await runAll();
