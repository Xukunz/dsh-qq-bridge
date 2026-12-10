import {test, runAll} from '../harness.mjs';
import assert from 'node:assert/strict';
import * as quota from '../../integrations/codex-chat/quota.js';

const exitOne = Object.assign(new Error('command failed'), {code: 1});
const limitMessage = 'You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at 5:13 PM.';
const billingMessage = 'Quota exceeded. Check your plan and billing details.';
const stream = (...events) => events.map(event => JSON.stringify(event)).join('\n') + '\n';
const failure = error => ({type: 'turn.failed', error});
const agent = text => ({type: 'item.completed', item: {id: 'item_1', type: 'agent_message', text}});
const completed = {type: 'turn.completed', usage: {input_tokens: 20, output_tokens: 2}};
const fromQuota = () => quota.readCodexExecResult(exitOne, stream(failure({message: limitMessage})));

test('confirmed CLI quota failures get a distinct safe error', () => {
  for (const error of [
    {message: limitMessage}, {message: billingMessage}, {code: 'insufficient_quota'},
    {type: 'usage_limit_reached'}, {message: 'Your workspace is out of credits. Add credits to continue.'},
    {message: 'You hit your spend cap set by the owner of your workspace. Ask an owner to increase your spend cap to continue.'},
    {message: 'You’ve hit your usage limit for GPT-6.2. Switch to another model now, or try again later.'},
  ]) {
    assert.throws(() => quota.readCodexExecResult(exitOne, stream(failure(error))), err =>
      quota.isCodexQuotaError(err) && !err.message.includes('http'));
  }
});

test('throttling, rejected credentials, cancellations, partial streams and user content never become a quota failure', () => {
  const transient = {message: 'exceeded retry limit, last status: 429 Too Many Requests'};
  const auth = {message: 'unexpected status 401 Unauthorized'};
  for (const [processError, output] of [
    [exitOne, stream({type: 'error', message: limitMessage}, failure(transient))],
    [exitOne, stream(agent(limitMessage), failure(auth))],
    [exitOne, stream(agent(JSON.stringify(failure({message: limitMessage}))))],
    [exitOne, stream({type: 'error', message: limitMessage})],
    [exitOne, stream(failure({message: 'invalid input: ' + limitMessage}))],
    [Object.assign(new Error('timed out'), {killed: true, signal: 'SIGKILL'}), stream(failure({message: limitMessage}))],
    [Object.assign(new Error('aborted'), {code: 'ABORT_ERR'}), stream(failure({message: limitMessage}))],
    [null, stream(agent('premature reply'))],
    [null, stream(completed)],
    [null, stream(agent('  '), completed)],
  ]) {
    assert.throws(() => quota.readCodexExecResult(processError, output), err =>
      err.message === 'Codex chat unavailable' && !quota.isCodexQuotaError(err));
  }
  assert.equal(quota.isCodexQuotaError(new Error(limitMessage)), false);
});

test('successful final agent text is returned unchanged apart from outer whitespace', () => {
  const reply = JSON.stringify(failure({message: limitMessage})) + '\n' + billingMessage;
  const output = stream(agent('checking'), {type: 'error', message: limitMessage}, agent('  ' + reply + '  '), completed);
  assert.equal(quota.readCodexExecResult(null, output), reply);
});

test('ordinary errors leave routing alone and simultaneous cooldown expirations allow one real probe', async () => {
  let time = 100;
  const circuit = quota.createCodexQuotaCircuit({now: () => time, initialDelayMs: 10, maxDelayMs: 20});
  const ordinary = new Error('401');
  await assert.rejects(circuit.run(() => { throw ordinary; }), err => err === ordinary);
  assert.equal(circuit.status().retryAt, null);
  await assert.rejects(circuit.run(fromQuota), quota.isCodexQuotaError);
  assert.equal(circuit.status().retryAt, 110);
  assert.equal(circuit.isActive(), true);
  const unexpected = () => { throw new Error('extra process started'); };
  await assert.rejects(circuit.run(unexpected), quota.isCodexQuotaError);
  time = 110;
  assert.equal(circuit.isActive(), false);
  let release;
  const probe = circuit.run(() => new Promise(resolve => { release = resolve; }));
  assert.equal(circuit.status().active, true);
  await assert.rejects(circuit.run(unexpected), quota.isCodexQuotaError);
  release('restored');
  assert.equal(await probe, 'restored');
  assert.equal(circuit.status().active, false);
  assert.equal(circuit.status().retryAt, null);
  assert.equal(await circuit.run(() => 'next'), 'next');
});

test('repeat quota probes have bounded backoff, a non-quota probe failure expires the old diagnosis', async () => {
  let time = 0;
  const circuit = quota.createCodexQuotaCircuit({now: () => time, initialDelayMs: 10, maxDelayMs: 20});
  for (const deadline of [10, 30, 50, 70]) {
    await assert.rejects(circuit.run(fromQuota), quota.isCodexQuotaError);
    assert.equal(circuit.status().retryAt, deadline);
    time = deadline;
  }
  const offline = new Error('timeout');
  await assert.rejects(circuit.run(() => { throw offline; }), err => err === offline);
  assert.equal(circuit.isActive(), false);
  await assert.rejects(circuit.run(fromQuota), quota.isCodexQuotaError);
  assert.equal(circuit.status().retryAt, 80);
});

test('late results from work started before cooldown cannot undo current recovery state', async () => {
  let time = 0;
  const circuit = quota.createCodexQuotaCircuit({now: () => time, initialDelayMs: 10, maxDelayMs: 20});
  let finishOld, rejectOld;
  const oldSuccess = circuit.run(() => new Promise(resolve => { finishOld = resolve; }));
  const oldQuota = circuit.run(() => new Promise((_, reject) => { rejectOld = reject; }));
  await assert.rejects(circuit.run(fromQuota), quota.isCodexQuotaError);
  finishOld('valid reply');
  assert.equal(await oldSuccess, 'valid reply');
  assert.equal(circuit.isActive(), true);
  time = 10;
  assert.equal(await circuit.run(() => 'recovered'), 'recovered');
  rejectOld(Object.assign(new Error('late quota result'), {code: 'CODEX_QUOTA_EXHAUSTED'}));
  await assert.rejects(oldQuota, quota.isCodexQuotaError);
  assert.equal(circuit.status().retryAt, null);
});

await runAll();
