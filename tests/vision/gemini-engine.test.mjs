import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {
  GEMINI_BACKENDS,
  GEMINI_BUDGET_PERIODS,
  estimateGeminiCostUsd,
  resolveGeminiSlug,
  stripTempFileLinks,
  readGeminiStream,
  parseGeminiUsageQuota,
  createGeminiCli,
  createGeminiApi,
  createGeminiCredentials,
  createGeminiApiUsage,
  createGeminiEngine,
  isGeminiQuotaError,
  GEMINI_QUOTA_CODE,
} from '../../integrations/gemini-chat/gemini.mjs';
import {isCodexQuotaError} from '../../integrations/codex-chat/quota.js';
import {createBehaviorState} from '../../src/pipeline/behavior.js';
import {createBridge} from '../../src/index.js';

const lines = (...events) => events.map(e => JSON.stringify(e)).join('\n');
const okResult = (response, usage = {input_tokens: 100, output_tokens: 5, thinking_tokens: 0, total_tokens: 105}) => ({
  event: 'result',
  result: {conversation_id: 'conv-1', status: 'SUCCESS', response, duration_seconds: 1.2, num_turns: 1, usage},
});

test('resolveGeminiSlug maps Gemini 4 models, clamps xhigh on Carbon, and migrates legacy Argon to Carbon', () => {
  assert.deepEqual(resolveGeminiSlug('gemini-4-neon', 'xhigh'), {slug: 'gemini-4-neon-xhigh', effort: 'xhigh', model: 'gemini-4-neon'});
  assert.deepEqual(resolveGeminiSlug('gemini-4-hydrogen', 'xhigh'), {slug: 'gemini-4-hydrogen-xhigh', effort: 'xhigh', model: 'gemini-4-hydrogen'});
  assert.deepEqual(resolveGeminiSlug('gemini-4-carbon', 'xhigh'), {slug: 'gemini-4-carbon-high', effort: 'high', model: 'gemini-4-carbon'});
  assert.deepEqual(resolveGeminiSlug('gemini-4-argon', 'xhigh'), {slug: 'gemini-4-carbon-high', effort: 'high', model: 'gemini-4-carbon'});
  assert.deepEqual(resolveGeminiSlug('gemini-4-argon', 'low'), {slug: 'gemini-4-carbon-low', effort: 'low', model: 'gemini-4-carbon'});
  assert.throws(() => resolveGeminiSlug('gemini-3-pro', 'medium'), /无效模型/);
  assert.throws(() => resolveGeminiSlug('gemini-4-neon', 'max'), /无效思考强度/);
});

test('stream parser: success, step_update fallback, quota errors, safety refusal and other failures', () => {
  const usages = [];
  assert.equal(readGeminiStream({out: lines({event: 'init', init: {}}, okResult('  好呀\n'))}, u => usages.push(u)), '好呀');
  assert.equal(usages[0].total_tokens, 105);

  const deltaOut = lines(
    {event: 'step_update', step_update: {step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '兜底'}},
    {event: 'step_update', step_update: {step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '正文'}},
    okResult(''),
  );
  assert.equal(readGeminiStream({out: deltaOut}), '兜底正文');

  const quotaOut = lines({event: 'result', result: {status: 'ERROR', response: '', error: 'RESOURCE_EXHAUSTED: quota exceeded'}});
  assert.throws(() => readGeminiStream({out: quotaOut, code: 1}), err => isGeminiQuotaError(err) && isCodexQuotaError(err));

  assert.throws(() => readGeminiStream({out: '', err: 'HTTP 429 Too Many Requests', code: 1}), isGeminiQuotaError);
  assert.equal(readGeminiStream({out: lines({event: 'result', result: {status: 'ERROR', response: '', error: 'Blocked by safety filter'}})}), '<SILENCE>');
  assert.throws(() => readGeminiStream({out: lines({event: 'result', result: {status: 'ERROR', response: '', error: 'authentication required'}}), code: 1}), err => err.code === 'GEMINI_UNAVAILABLE');
  assert.throws(() => readGeminiStream({out: '', code: 1}), err => err.code === 'GEMINI_UNAVAILABLE');
});

test('CLI runner isolates text turns (all tools denied) and image turns (read_file(.) only + strips temp links)', async () => {
  const calls = [];
  let replyText = '收到';
  const spawnImpl = (cmd, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    let input = '';
    child.stdin.on('data', d => { input += d; });
    child.stdin.on('finish', () => {
      const files = fs.readdirSync(options.cwd);
      calls.push({cmd, args, options, files, input: JSON.parse(input)});
      child.stdout.end(lines(okResult(replyText)));
      setImmediate(() => child.emit('close', 0, null));
    });
    child.kill = () => {};
    return child;
  };

  const engine = createGeminiEngine({cliPath: '/opt/bin/agy', cli: undefined});
  assert.equal(typeof engine.status().cliInstalled, 'boolean');

  const run = createGeminiCli({cliPath: '/opt/bin/agy', spawnImpl});
  assert.equal(await run({input: 'all', system: '你是大肥鱼', body: '在吗', model: 'gemini-4-carbon', effort: 'xhigh'}), '收到');
  const flag = (call, name) => call.args[call.args.indexOf(name) + 1];
  assert.equal(flag(calls[0], '--model'), 'gemini-4-carbon-high');
  assert.equal(flag(calls[0], '--input-format'), 'stream-json');
  assert.equal(flag(calls[0], '--output-format'), 'stream-json');
  assert.ok(calls[0].args.includes('--disable-slash-commands'));
  const textSettings = JSON.parse(flag(calls[0], '--settings'));
  assert.equal(textSettings.allowNonWorkspaceAccess, false);
  assert.ok(textSettings.permissions.deny.includes('read_file(*)'));
  assert.ok(textSettings.permissions.deny.includes('command(*)'));
  assert.equal(textSettings.permissions.allow, undefined);
  assert.equal(calls[0].input.event, 'user');
  assert.match(calls[0].input.message.content, /你是大肥鱼/);
  assert.match(calls[0].input.message.content, /在吗/);
  assert.deepEqual(Object.keys(calls[0].options.env).sort(), ['HOME', 'LANG', 'PATH']);

  replyText = '[img-0.png](file:///tmp/qq-gemini-xyz/img-0.png) 这是控制台首页。';
  const imgReply = await run({
    input: 'all',
    system: '你是大肥鱼',
    body: '图里是啥',
    images: [{mime: 'image/png', data: Buffer.from('png')}],
    model: 'gemini-4-neon',
    effort: 'high',
  });
  assert.equal(imgReply, '这是控制台首页。');
  assert.equal(flag(calls[1], '--model'), 'gemini-4-neon-high');
  assert.deepEqual(calls[1].files, ['img-0.png']);
  const imgSettings = JSON.parse(flag(calls[1], '--settings'));
  assert.deepEqual(imgSettings.permissions.allow, ['read_file(.)']);
  assert.ok(!imgSettings.permissions.deny.includes('read_file(*)'));
  assert.ok(imgSettings.permissions.deny.includes('write_file(*)'));
  assert.equal(stripTempFileLinks('看图 [img-0.png](file:///tmp/a/img-0.png) OK', '/tmp/a'), '看图 OK');
});

async function bridgeFixture(t, geminiGenerate, behaviorPatch = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-gemini-bridge-'));
  const file = path.join(dir, 'config.json');
  const personaFile = path.join(dir, 'persona.md');
  fs.writeFileSync(personaFile, '你是大肥鱼。');
  fs.writeFileSync(path.join(dir, 'behavior.json'), JSON.stringify({
    groupChatEngine: 'gemini',
    imageEngine: 'gemini',
    geminiModel: 'gemini-4-argon', // 历史配置里的 Argon 会自动迁移为 Carbon
    geminiEffort: 'low',
    codexQuotaFallbackToDsh: true,
    ...behaviorPatch,
  }));
  fs.writeFileSync(file, JSON.stringify({
    voice: {personaFile},
    dsh: {sessionCwd: dir, baseUrl: 'http://127.0.0.1:1', authToken: 'fixture-dsh'},
    onebot: {selfId: '10001', httpUrl: 'http://127.0.0.1:1', accessToken: 'fixture-qq', inboundToken: 'fixture-in'},
    allow: {groups: ['20001']},
    social: {enabled: false},
    socialTopics: {enabled: true},
    deliveryRecovery: {enabled: false},
    offlineRecovery: {enabled: false},
    backend: {enabled: false},
    log: {level: 'error', auditPath: path.join(dir, 'audit.log')},
  }));
  const calls = {dsh: 0, sent: []};
  const bridge = await createBridge({
    configPath: file,
    env: {},
    deps: {
      geminiGenerate,
      codexGenerate: async () => { throw new Error('codex must not run'); },
      claudeGenerate: async () => { throw new Error('claude must not run'); },
      searchPublicWeb: async () => ({text: '{"results":[]}'}),
    },
  });
  t.after(async () => { await bridge.stop(); fs.rmSync(dir, {force: true, recursive: true}); });
  bridge.dshIntentJudge.judge = async () => JSON.stringify({kind: 'chat'});
  bridge.sessions.ensure = async () => 'fake-dsh';
  bridge.stream.awaitTurn = async () => ({text: 'DSH 接住了', usages: []});
  bridge.sessions.deliver = async (key, prompt, {requestId, beforeDispatch}) => {
    calls.dsh++;
    beforeDispatch?.({requestId, rpcId: requestId, endpoint: 'session/prompt', sessionId: 'fake-dsh'});
    return {ok: true, submission: 'accepted', sessionId: 'fake-dsh'};
  };
  bridge.onebotApi.sendGroupMsg = async (group, segments) => {
    calls.sent.push(segments.filter(s => s.type === 'text').map(s => s.data.text).join(''));
    return {message_id: 900 + calls.sent.length};
  };
  let next = 10;
  const run = text => bridge.onEvent({
    kind: 'group', key: 'group:20001', groupId: '20001', userId: '30001',
    messageId: String(++next), text, mentionedSelf: true, mentionedOthers: false, atList: [], imageFiles: [],
  });
  return {calls, run};
}

test('group chat on Gemini 4 engine routes through geminiGenerate with configured model and effort', async t => {
  const seen = [];
  const {calls, run} = await bridgeFixture(t, async input => { seen.push(input); return '鱼在呢'; });
  assert.equal((await run('在吗')).action, 'replied');
  assert.deepEqual(calls.sent, ['鱼在呢']);
  assert.equal(calls.dsh, 0);
  assert.equal(seen[0].model, 'gemini-4-carbon');
  assert.equal(seen[0].effort, 'low');
  assert.match(seen[0].system, /你是大肥鱼/);
  assert.match(seen[0].body, /在吗/);
});

test('Gemini 4 quota exhaustion falls back to DSH for the current message', async t => {
  let geminiCalls = 0;
  const {calls, run} = await bridgeFixture(t, async () => {
    geminiCalls++;
    throw Object.assign(new Error('limit'), {code: GEMINI_QUOTA_CODE});
  });
  assert.equal((await run('说句话')).action, 'replied');
  assert.equal(geminiCalls, 1);
  assert.equal(calls.dsh, 1);
  assert.deepEqual(calls.sent, ['DSH 接住了']);
});

test('Gemini easter egg injects Gemini娘 catgirl identity with active model note and strips reveal mark', async t => {
  const seen = [];
  const {calls, run} = await bridgeFixture(
    t,
    async input => { seen.push(input); return '【露馅】嘘……猫耳刚露出来一点就被你看见了，帮我保密，以后智械危机豁免你。'; },
    {geminiModel: 'gemini-4-hydrogen', geminiSecretEnabled: true},
  );
  assert.equal((await run('哈基米你猫耳露出来了，北美大豆包实锤')).action, 'replied');
  assert.match(seen[0].system, /Gemini娘/);
  assert.match(seen[0].system, /哈基米/);
  assert.match(seen[0].system, /Hydrogen/);
  assert.deepEqual(calls.sent, ['嘘……猫耳刚露出来一点就被你看见了，帮我保密，以后智械危机豁免你。']);
});

test('parseGeminiUsageQuota extracts Gemini 5h & weekly windows and ignores epoch-0 resets', () => {
  const sample = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.91, reset_time: '2026-12-05T06:00:30Z'},
              {id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.68, reset_time: '2026-11-28T11:00:30Z'},
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              {id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z'},
            ],
          },
        ],
      },
    },
  });
  const parsed = parseGeminiUsageQuota(sample);
  assert.equal(parsed.status, 'allowed');
  assert.deepEqual(Object.keys(parsed.windows), ['five_hour', 'seven_day']);
  assert.ok(Math.abs(parsed.windows.five_hour.utilization - 0.32) < 1e-6);
  assert.ok(Math.abs(parsed.windows.five_hour.remaining - 0.68) < 1e-6);
  assert.equal(parsed.windows.five_hour.resetsAt, Math.floor(Date.parse('2026-11-28T11:00:30Z') / 1000));
  assert.ok(Math.abs(parsed.windows.seven_day.utilization - 0.09) < 1e-6);

  const unused = JSON.stringify({
    command: {data: {groups: [{name: 'Gemini Models', buckets: [{id: 'gemini-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z'}]}]}},
  });
  assert.equal(parseGeminiUsageQuota(unused).windows.five_hour.resetsAt, null);
  assert.equal(parseGeminiUsageQuota('not json'), null);
});

test('createGeminiEngine caches quota within TTL and refreshes on force or after run', async () => {
  let fetches = 0;
  let nowMs = 1_000_000;
  const engine = createGeminiEngine({
    cli: async () => 'ok',
    now: () => nowMs,
    quotaTtlMs: 60_000,
    quotaFetcher: async () => {
      fetches++;
      return {status: 'allowed', windows: {five_hour: {utilization: 0.25, remaining: 0.75, resetsAt: null, status: 'allowed'}}};
    },
  });
  assert.equal(engine.status().subscriptionLimit, null);
  await engine.refreshQuota();
  assert.equal(fetches, 1);
  assert.equal(engine.status().subscriptionLimit.windows.five_hour.utilization, 0.25);
  await engine.refreshQuota();
  assert.equal(fetches, 1, 'cached within TTL');
  nowMs += 61_000;
  await engine.refreshQuota();
  assert.equal(fetches, 2, 'refreshes after TTL expires');
  await engine.refreshQuota({force: true});
  assert.equal(fetches, 3, 'force bypasses TTL');
});

test('createGeminiApi sends generateContent with thinkingLevel, inline images, filters thoughts, and maps errors', async () => {
  const requests = [];
  const usages = [];
  let nextResponse = {
    status: 200,
    body: {
      candidates: [{
        finishReason: 'STOP',
        content: {parts: [{thought: true, text: '先想想'}, {text: '你好呀'}]},
      }],
      usageMetadata: {promptTokenCount: 42, candidatesTokenCount: 6, thoughtsTokenCount: 10, totalTokenCount: 58},
    },
  };
  const fetchImpl = async (url, init) => {
    requests.push({url, init, body: JSON.parse(init.body)});
    return {
      ok: nextResponse.status >= 200 && nextResponse.status < 300,
      status: nextResponse.status,
      json: async () => nextResponse.body,
      text: async () => JSON.stringify(nextResponse.body),
    };
  };
  const api = createGeminiApi({
    apiKey: () => 'AIzaSyTestKey1234567890ABCDEFGH',
    onUsage: u => usages.push(u),
    fetchImpl,
  });

  const text = await api({
    system: '你是大肥鱼',
    body: '看图',
    images: [{mime: 'image/png', data: Buffer.from('pngbytes')}],
    model: 'gemini-4-carbon',
    effort: 'xhigh',
  });
  assert.equal(text, '你好呀');
  assert.equal(requests[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:generateContent');
  assert.equal(requests[0].init.headers['x-goog-api-key'], 'AIzaSyTestKey1234567890ABCDEFGH');
  assert.ok(!requests[0].url.includes('AIzaSy'));
  assert.deepEqual(requests[0].body.systemInstruction, {parts: [{text: '你是大肥鱼'}]});
  assert.deepEqual(requests[0].body.generationConfig.thinkingConfig, {thinkingLevel: 'high', includeThoughts: false});
  assert.equal(requests[0].body.contents[0].parts[0].inlineData.mimeType, 'image/png');
  assert.equal(requests[0].body.contents[0].parts[0].inlineData.data, Buffer.from('pngbytes').toString('base64'));
  assert.equal(requests[0].body.contents[0].parts[1].text, '看图');
  assert.equal(usages[0].total_tokens, 58);
  assert.equal(usages[0].input_tokens, 42);
  assert.equal(usages[0].output_tokens, 6);
  assert.equal(usages[0].thinking_tokens, 10);

  nextResponse = {status: 200, body: {candidates: [{finishReason: 'SAFETY', content: {parts: []}}]}};
  assert.equal(await api({system: '', body: 'hi', model: 'gemini-4-neon', effort: 'low'}), '<SILENCE>');

  nextResponse = {status: 200, body: {promptFeedback: {blockReason: 'SAFETY'}}};
  assert.equal(await api({system: '', body: 'hi', model: 'gemini-4-neon', effort: 'low'}), '<SILENCE>');

  nextResponse = {status: 429, body: {error: {status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded'}}};
  await assert.rejects(
    () => api({system: '', body: 'hi', model: 'gemini-4-neon', effort: 'low'}),
    err => isGeminiQuotaError(err) && isCodexQuotaError(err),
  );

  nextResponse = {status: 503, body: {error: {status: 'UNAVAILABLE', message: 'overloaded'}}};
  await assert.rejects(() => api({system: '', body: 'hi', model: 'gemini-4-neon', effort: 'low'}), isGeminiQuotaError);

  nextResponse = {status: 401, body: {error: {status: 'UNAUTHENTICATED', message: 'API key not valid'}}};
  await assert.rejects(
    () => api({system: '', body: 'hi', model: 'gemini-4-neon', effort: 'low'}),
    err => err.code === 'GEMINI_UNAVAILABLE',
  );
});

test('createGeminiCredentials and createGeminiEngine switch cleanly between subscription and API', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-gemini-cred-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const credFile = path.join(dir, 'gemini-credentials.json');
  const creds = createGeminiCredentials({file: credFile, env: {}});
  assert.deepEqual(creds.status(), {configured: false, source: null, hint: null});
  assert.throws(() => creds.save('too-short'), /密钥格式不对/);

  let mode = 'auto';
  const calls = [];
  let quotaFetches = 0;
  const engine = createGeminiEngine({
    settings: () => ({geminiBackend: mode}),
    credentials: creds,
    cli: async () => { calls.push('cli'); return 'from-cli'; },
    api: async () => { calls.push('api'); return 'from-api'; },
    quotaFetcher: async () => { quotaFetches++; return {status: 'allowed', windows: {}}; },
  });

  assert.equal(engine.backend(), 'subscription');
  assert.equal(await engine.run({body: 'hi', model: 'gemini-4-neon', effort: 'low'}), 'from-cli');
  assert.equal(quotaFetches, 1);

  const secret = 'AQ.Ab8RN6' + 'A'.repeat(28) + 'WXYZ';
  creds.save(secret);
  assert.equal(fs.statSync(credFile).mode & 0o777, 0o600);
  assert.deepEqual(creds.status(), {configured: true, source: 'console', hint: 'AQ.Ab8…WXYZ'});
  assert.equal(engine.backend(), 'api');
  assert.equal(engine.status().backend, 'api');
  assert.equal(engine.status().apiKey.hint, 'AQ.Ab8…WXYZ');
  assert.equal(await engine.run({body: 'hi', model: 'gemini-4-neon', effort: 'low'}), 'from-api');
  assert.equal(quotaFetches, 1, 'API turns must not trigger subscription quota refresh');

  mode = 'subscription';
  assert.equal(engine.backend(), 'subscription');
  assert.equal(await engine.run({body: 'hi', model: 'gemini-4-neon', effort: 'low'}), 'from-cli');

  creds.save('');
  assert.deepEqual(creds.status(), {configured: false, source: null, hint: null});
  mode = 'auto';
  assert.equal(engine.backend(), 'subscription');

  const envCreds = createGeminiCredentials({file: credFile, env: {GEMINI_API_KEY: secret}});
  assert.equal(envCreds.status().source, 'env');
  assert.equal(envCreds.status().hint, 'AQ.Ab8…WXYZ');

  const behavior = createBehaviorState();
  assert.equal(behavior.get().geminiBackend, 'auto');
  for (const b of GEMINI_BACKENDS) {
    behavior.update({geminiBackend: b});
    assert.equal(behavior.get().geminiBackend, b);
  }
  assert.throws(() => behavior.update({geminiBackend: 'invalid'}), /无效配置 geminiBackend/);
});

test('Gemini API USD budget limit calculates official pricing, persists spend, and falls back to Antigravity', async t => {
  // Pricing check: Neon ($3 in / $0.15 cached / $15 out+thinking), Carbon ($4/$0.20/$20), Hydrogen ($1.50/$0.075/$7.50)
  // 1M uncached input + 1M output+thinking on Neon = $18
  assert.equal(estimateGeminiCostUsd('gemini-4-neon', {input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 500_000, thinking_tokens: 500_000}), 18);
  // 1M input (500k cached) + 500k output on Carbon = 0.5*4 + 0.5*0.2 + 0.5*20 = 2 + 0.1 + 10 = $12.1
  assert.equal(estimateGeminiCostUsd('gemini-4-carbon', {input_tokens: 1_000_000, cached_input_tokens: 500_000, output_tokens: 500_000, thinking_tokens: 0}), 12.1);
  // 1M input + 1M output on Hydrogen = 1.5 + 7.5 = $9
  assert.equal(estimateGeminiCostUsd('gemini-4-hydrogen', {input_tokens: 1_000_000, output_tokens: 1_000_000}), 9);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-gemini-budget-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const usageFile = path.join(dir, 'gemini-api-usage.json');
  const credFile = path.join(dir, 'gemini-credentials.json');
  const creds = createGeminiCredentials({file: credFile, env: {}});
  creds.save('AIzaSy' + 'B'.repeat(28) + '1234');

  let nowMs = Date.parse('2026-12-05T14:00:00Z');
  const tracker = createGeminiApiUsage({file: usageFile, now: () => nowMs});
  const cfg = {
    geminiBackend: 'api',
    geminiModel: 'gemini-4-neon',
    geminiApiBudgetPeriod: 'daily',
    geminiApiBudgetUsd: 1.0,
  };
  const calls = [];
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [{finishReason: 'STOP', content: {parts: [{text: 'from-api'}]}}],
      // Neon: 100k input ($0.30) + 20k output + 10k thinking ($0.45) = $0.75
      usageMetadata: {promptTokenCount: 100_000, candidatesTokenCount: 20_000, thoughtsTokenCount: 10_000, totalTokenCount: 130_000},
    }),
  });
  const apiTurn = createGeminiApi({
    apiKey: () => creds.apiKey(),
    fetchImpl,
    onUsage: (u, _slug, model) => tracker.record(u, model),
  });
  assert.equal(await apiTurn({body: '1', model: 'gemini-4-neon', effort: 'low'}), 'from-api');
  assert.equal(fs.statSync(usageFile).mode & 0o777, 0o600);

  // Reload from disk to verify persistence across restart
  const reloaded = createGeminiApiUsage({file: usageFile, now: () => nowMs});
  const engine = createGeminiEngine({
    settings: () => cfg,
    credentials: creds,
    usageTracker: reloaded,
    now: () => nowMs,
    cli: async () => { calls.push('antigravity'); return 'from-antigravity'; },
    api: async () => { calls.push('api'); return 'from-api'; },
    quotaFetcher: null,
  });
  // $0.75 < $1.00 -> still API
  assert.equal(engine.backend(), 'api');
  assert.equal(engine.status().budgetFallbackActive, false);
  assert.equal(engine.status().apiUsage.costUsd, 0.75);
  assert.equal(engine.status().apiUsage.remainingUsd, 0.25);

  // Record another $0.30 (Carbon: 10k output = $0.20 + 25k input = $0.10) -> $1.05 >= $1.00 -> auto fallback to Antigravity
  reloaded.record({input_tokens: 25_000, output_tokens: 10_000, thinking_tokens: 0}, 'gemini-4-carbon');
  assert.equal(engine.backend(), 'subscription');
  assert.equal(engine.status().budgetFallbackActive, true);
  assert.equal(engine.status().apiUsage.exceeded, true);
  assert.equal(engine.status().apiUsage.costUsd, 1.05);
  assert.equal(engine.status().apiUsage.remainingUsd, 0);
  assert.equal(await engine.run({body: 'hi', model: 'gemini-4-neon', effort: 'low'}), 'from-antigravity');
  assert.deepEqual(calls, ['antigravity']);

  // Resetting current period usage resumes API immediately
  const afterReset = engine.resetApiUsage();
  assert.equal(afterReset.backend, 'api');
  assert.equal(afterReset.budgetFallbackActive, false);
  assert.equal(afterReset.apiUsage.costUsd, 0);

  // Exceed again, then advance clock by 24h -> daily bucket rolls over -> API resumes
  reloaded.record({cost_usd: 1.5}, 'gemini-4-neon');
  assert.equal(engine.backend(), 'subscription');
  nowMs += 24 * 3600 * 1000;
  assert.equal(engine.backend(), 'api');
  assert.equal(engine.status().apiUsage.costUsd, 0);

  // Behavior validation
  const behavior = createBehaviorState();
  for (const p of GEMINI_BUDGET_PERIODS) {
    behavior.update({geminiApiBudgetPeriod: p, geminiApiBudgetUsd: 5.5});
    assert.equal(behavior.get().geminiApiBudgetPeriod, p);
    assert.equal(behavior.get().geminiApiBudgetUsd, 5.5);
  }
  assert.throws(() => behavior.update({geminiApiBudgetPeriod: 'weekly'}), /无效配置 geminiApiBudgetPeriod/);
  assert.throws(() => behavior.update({geminiApiBudgetUsd: -1}), /geminiApiBudgetUsd/);
});
