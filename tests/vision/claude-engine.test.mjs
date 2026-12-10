import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {readClaudeStream, createClaudeCli, createClaudeApi, createClaudeEngine, createClaudeCredentials, isClaudeQuotaError} from '../../integrations/claude-chat/claude.mjs';
import {createBridge} from '../../src/index.js';

const lines = (...events) => events.map(e => JSON.stringify(e)).join('\n');
const ok = text => ({type: 'result', subtype: 'success', is_error: false, result: text, stop_reason: 'end_turn'});

test('CLI stream: success, refusal silence, quota rejection and other failures', () => {
  assert.equal(readClaudeStream({out: lines({type: 'system'}, ok('  好呀 '))}), '好呀');
  assert.equal(readClaudeStream({out: lines({...ok(''), stop_reason: 'refusal', result: 'x'})}), '<SILENCE>');
  const seen = [];
  const limited = {type: 'rate_limit_event', rate_limit_info: {status: 'rejected', rateLimitType: 'five_hour'}};
  assert.throws(() => readClaudeStream({out: lines(limited, {type: 'result', subtype: 'error_during_execution', is_error: true, result: ''})}, i => seen.push(i)), isClaudeQuotaError);
  assert.equal(seen[0].status, 'rejected');
  assert.throws(() => readClaudeStream({out: lines({type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit · resets 3pm"})}), isClaudeQuotaError);
  assert.throws(() => readClaudeStream({out: lines({type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key'})}), e => e.code === 'CLAUDE_UNAVAILABLE');
  assert.throws(() => readClaudeStream({out: '', code: 1}), e => e.code === 'CLAUDE_UNAVAILABLE');
});

test('CLI backend runs isolated: no tools, no MCP, no user settings, persona as system prompt, images in stdin', async () => {
  let call;
  const spawnImpl = (cmd, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    let input = '';
    child.stdin.on('data', d => { input += d; });
    child.stdin.on('finish', () => {
      call = {cmd, args, options, input: JSON.parse(input)};
      child.stdout.end(lines(ok('收到')));
      setImmediate(() => child.emit('close', 0, null));
    });
    child.kill = () => {};
    return child;
  };
  const run = createClaudeCli({cliPath: '/opt/claude', spawnImpl});
  const text = await run({input: 'all', system: '你是大肥鱼', body: '群里说了啥', images: [{mime: 'image/png', data: Buffer.from('png')}], model: 'claude-sonnet-5-5', effort: 'high'});
  assert.equal(text, '收到');
  const flag = name => call.args[call.args.indexOf(name) + 1];
  assert.equal(flag('--model'), 'claude-sonnet-5-5');
  assert.equal(flag('--effort'), 'high');
  assert.equal(flag('--tools'), '');
  assert.equal(flag('--setting-sources'), '');
  assert.equal(flag('--system-prompt'), '你是大肥鱼');
  for (const f of ['--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '-p']) assert.ok(call.args.includes(f), f);
  assert.ok(!call.args.includes('--bare'), 'bare mode would disable the subscription login');
  assert.deepEqual(Object.keys(call.options.env).sort(), ['HOME', 'LANG', 'PATH']);
  const content = call.input.message.content;
  assert.equal(content[0].type, 'image');
  assert.equal(content[0].source.media_type, 'image/png');
  assert.equal(content.at(-1).text, '群里说了啥');
  await assert.rejects(run({input: 'x', model: 'claude-3-opus', effort: 'low'}), /无效模型/);
  await assert.rejects(run({input: 'x', model: 'claude-haiku-5-5', effort: 'ultra'}), /无效思考强度/);
});

test('API backend: raw HTTP request shape, fallbacks on Opus/Sonnet, 429/529 become quota errors', async () => {
  const requests = [];
  let status = 200;
  const fetchImpl = async (url, init) => {
    requests.push({url: String(url), body: JSON.parse(init.body), beta: init.headers instanceof Headers ? init.headers.get('anthropic-beta') : init.headers['anthropic-beta']});
    if (status !== 200) return new Response(JSON.stringify({type: 'error', error: {type: status === 429 ? 'rate_limit_error' : 'overloaded_error', message: 'busy'}}), {status, headers: {'content-type': 'application/json'}});
    return new Response(JSON.stringify({id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{type: 'text', text: '在呢'}], usage: {input_tokens: 1, output_tokens: 1}}), {status: 200, headers: {'content-type': 'application/json'}});
  };
  const run = createClaudeApi({apiKey: () => 'sk-ant-test-key-0000000000000000', fetchImpl});
  assert.equal(await run({input: 'x', system: '人设', body: '你好', model: 'claude-opus-5-5', effort: 'low'}), '在呢');
  const first = requests[0];
  assert.equal(first.body.model, 'claude-opus-5-5');
  assert.deepEqual(first.body.output_config, {effort: 'low'});
  assert.equal(first.body.fallbacks, 'default');
  assert.match(first.beta, /server-side-fallback-2026-07-01/);
  assert.equal(first.body.thinking, undefined, 'Opus 5.5 thinking cannot be disabled; leave it adaptive');
  assert.equal(first.body.system[0].text, '人设');
  await run({input: 'x', model: 'claude-haiku-5-5', effort: 'max'});
  assert.equal(requests[1].body.fallbacks, undefined, 'Haiku 5.5 has no server-side fallback');
  status = 429;
  await assert.rejects(run({input: 'x', model: 'claude-sonnet-5-5', effort: 'medium'}), isClaudeQuotaError);
  status = 529;
  await assert.rejects(run({input: 'x', model: 'claude-sonnet-5-5', effort: 'medium'}), isClaudeQuotaError);
});

test('backend selection and credential masking', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cred-'));
  try {
    const credentials = createClaudeCredentials({file: path.join(dir, 'c.json'), env: {}});
    let backend = 'auto';
    const used = [];
    const engine = createClaudeEngine({settings: () => ({claudeBackend: backend}), credentials, cli: async () => { used.push('cli'); return 'a'; }, api: async () => { used.push('api'); return 'b'; }});
    assert.equal(engine.backend(), 'subscription');
    const status = credentials.save('sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123');
    assert.equal(status.configured, true);
    assert.ok(!JSON.stringify(status).includes('abcdefghijklmnop'), 'status never reveals the key');
    assert.equal(fs.statSync(path.join(dir, 'c.json')).mode & 0o777, 0o600);
    assert.equal(engine.backend(), 'api');
    backend = 'subscription';
    assert.equal(engine.backend(), 'subscription');
    assert.throws(() => credentials.save('not-a-key'), /sk-ant-/);
    credentials.save('');
    assert.equal(credentials.status().configured, false);
    assert.equal(createClaudeCredentials({file: path.join(dir, 'c.json'), env: {ANTHROPIC_API_KEY: 'sk-ant-env'}}).status().source, 'env');
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

async function bridgeFixture(t, claudeGenerate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-claude-'));
  const file = path.join(dir, 'config.json'), personaFile = path.join(dir, 'persona.md');
  fs.writeFileSync(personaFile, '你是大肥鱼。');
  fs.writeFileSync(path.join(dir, 'behavior.json'), JSON.stringify({groupChatEngine: 'claude', imageEngine: 'claude', claudeModel: 'claude-haiku-5-5', claudeEffort: 'low', codexQuotaFallbackToDsh: true}));
  fs.writeFileSync(file, JSON.stringify({voice: {personaFile}, dsh: {sessionCwd: dir, baseUrl: 'http://127.0.0.1:1', authToken: 'fixture-dsh'},
    onebot: {selfId: '10001', httpUrl: 'http://127.0.0.1:1', accessToken: 'fixture-qq', inboundToken: 'fixture-in'},
    allow: {groups: ['20001']}, social: {enabled: false}, socialTopics: {enabled: true}, deliveryRecovery: {enabled: false}, offlineRecovery: {enabled: false},
    backend: {enabled: false}, log: {level: 'error', auditPath: path.join(dir, 'audit.log')}}));
  const calls = {dsh: 0, sent: []};
  const bridge = await createBridge({configPath: file, env: {}, deps: {claudeGenerate, codexGenerate: async () => { throw new Error('codex must not run'); }, searchPublicWeb: async () => ({text: '{"results":[]}'})}});
  t.after(async () => { await bridge.stop(); fs.rmSync(dir, {force: true, recursive: true}); });
  bridge.dshIntentJudge.judge = async () => JSON.stringify({kind: 'chat'});
  bridge.sessions.ensure = async () => 'fake-dsh';
  bridge.stream.awaitTurn = async () => ({text: 'DSH 接住了', usages: []});
  bridge.sessions.deliver = async (key, prompt, {requestId, beforeDispatch}) => { calls.dsh++; beforeDispatch?.({requestId, rpcId: requestId, endpoint: 'session/prompt', sessionId: 'fake-dsh'}); return {ok: true, submission: 'accepted', sessionId: 'fake-dsh'}; };
  bridge.onebotApi.sendGroupMsg = async (group, segments) => { calls.sent.push(segments.filter(s => s.type === 'text').map(s => s.data.text).join('')); return {message_id: 900 + calls.sent.length}; };
  let next = 10;
  const run = text => bridge.onEvent({kind: 'group', key: 'group:20001', groupId: '20001', userId: '30001', messageId: String(++next), text, mentionedSelf: true, mentionedOthers: false, atList: [], imageFiles: []});
  return {calls, run};
}

test('group chat on the Claude engine uses the configured model/effort with persona as system prompt', async t => {
  const seen = [];
  const {calls, run} = await bridgeFixture(t, async input => { seen.push(input); return '鱼在'; });
  assert.equal((await run('在吗')).action, 'replied');
  assert.deepEqual(calls.sent, ['鱼在']);
  assert.equal(calls.dsh, 0);
  assert.equal(seen[0].model, 'claude-haiku-5-5');
  assert.equal(seen[0].effort, 'low');
  assert.match(seen[0].system, /你是大肥鱼/);
  assert.match(seen[0].body, /在吗/);
});

test('Claude quota exhaustion falls back to DSH for the current message', async t => {
  let claude = 0;
  const {calls, run} = await bridgeFixture(t, async () => { claude++; throw Object.assign(new Error('limit'), {code: 'CLAUDE_QUOTA_EXHAUSTED'}); });
  assert.equal((await run('说句话')).action, 'replied');
  assert.equal(claude, 1);
  assert.equal(calls.dsh, 1);
  assert.deepEqual(calls.sent, ['DSH 接住了']);
});
