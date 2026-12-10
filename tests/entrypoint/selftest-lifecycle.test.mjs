// FUNCTIONAL-ENTRYPOINT-28: REAL spawned `node src/main.js --selftest` lifecycle regression.
//
// Defect (RED before repair): --selftest prints PASS and returns without releasing the
// successfully constructed bridge, so durable delivery/offline/social workers (and the
// audit stream) keep the Node event loop alive. The process never exits (Main: 30s/8s
// timeouts), which breaks the deployment selftest gate even though the wiring check PASSed.
//
// This test spawns the actual CLI (no mocks) with a synthetic private config and ALL
// intended layers ON: social + analysis + initiative + styleFeedback + stickerConsent +
// socialTopics + deliveryRecovery + offlineRecovery, with the backend disabled (offline health).
// onebot.selfId is a
// synthetic nonempty value (no live get_login_info probe), persona is the provided package
// persona, and state/knowledge/audit are private empty dirs. No real config/.env/state/
// auth-home/service/network is touched; only this child's own process group is killed on timeout.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test, ok, eq, includes, notIncludes, waitFor, runAll } from '../harness.mjs';
import { DEFAULTS } from '../../src/config.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const CHILD_TIMEOUT_MS = 8000;
const PERSONA = path.join(ROOT, 'persona', '鲸鱼娘', 'persona.md');

function privateDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

/** Synthetic config: every intended feature layer ON, all storage private+empty, no live I/O. */
function synthConfig(root) {
  const cfg = structuredClone(DEFAULTS);
  cfg.catalogFile = '';
  cfg.socialTopics = { enabled: true };
  cfg.deliveryRecovery = { enabled: true };
  cfg.offlineRecovery = { enabled: true };
  cfg.social = {
    enabled: true,
    stateDir: path.join(root, 'state', 'social'),
    analysis: { enabled: true, preset: 'qq-social', timeoutMs: 15000, maxRounds: 20 },
    initiative: { enabled: true, followupDelayMs: 900000, followupTtlMs: 3600000, maxPending: 8 },
    styleFeedback: { enabled: true },
    stickerConsent: { enabled: true },
    personaInterests: [],
  };
  cfg.dsh = {
    ...cfg.dsh,
    baseUrl: 'http://127.0.0.1:3081',
    authToken: 'FAKE-DSH-AUTH-TOKEN-28-NOT-REAL',
    sessionCwd: path.join(root, 'state', 'agents'),
  };
  cfg.onebot = {
    ...cfg.onebot,
    accessToken: 'FAKE-ONEBOT-ACCESS-TOKEN-28-NOT-REAL',
    inboundToken: 'FAKE-ONEBOT-INBOUND-TOKEN-28-NOT-REAL',
    selfId: '10001', // synthetic id: avoids the constructor's live get_login_info probe
    httpUrl: 'http://127.0.0.1:3000',
    listenHost: '127.0.0.1',
    listenPort: 43140,
    actionMode: 'http',
  };
  cfg.backend = {
      ...cfg.backend,
      enabled: false, // offline health path; MUST NOT hit a real backend
    };
  cfg.console = { enabled: false, host: '127.0.0.1', port: 3100, token: '' };
  cfg.log = { level: 'info', auditPath: path.join(root, 'state', 'audit.log') };
  cfg.voice = { ...cfg.voice, personaFile: PERSONA, personaFallbackFile: PERSONA };
  cfg.stickers = { ...cfg.stickers, enabled: false, dir: path.join(root, 'stickers') };
  cfg.knowledge = { ...cfg.knowledge, enabled: true, file: path.join(root, 'state', 'knowledge.json') };
  cfg.agentApi = { host: '127.0.0.1', port: 43141 };
  return cfg;
}

function writeConfig(root, opts = {}) {
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(synthConfig(root, opts), null, 2) + '\n',
                   { mode: 0o600 });
  return configPath;
}

function spawnCli({ configPath, root, args }) {
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const env = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    TMPDIR: tmp,
    LANG: process.env.LANG ?? 'C.UTF-8',
    QQ_BRIDGE_CONFIG: configPath,
  };
  const child = spawn(process.execPath, ['--max-old-space-size=384', 'src/main.js', ...args], {
    cwd: ROOT,
    env,
    detached: true, // own process group: timeout cleanup kills ONLY this owned child group
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', (chunk) => stdout.push(Buffer.from(chunk)));
  child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)));
  return { child, stdout, stderr };
}

function killOwnedGroup(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

function runBounded(child) {
  return new Promise((resolve) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killOwnedGroup(child);
    }, CHILD_TIMEOUT_MS);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut });
    });
  });
}

function textOf(chunks) {
  return Buffer.concat(chunks).toString('utf8');
}

function dumpOnFailure(stdout, stderr) {
  process.stdout.write(`--- child stdout ---\n${stdout}\n--- child stderr ---\n${stderr}\n`);
}

test('ENTRYPOINT-28 --selftest exits 0 within 8s with all layers ON and no live I/O', async () => {
  const root = privateDir('dsh-entrypoint28-selftest-');
  try {
    const configPath = writeConfig(root);
    const { child, stdout, stderr } = spawnCli({ configPath, root, args: ['--selftest'] });
    const result = await runBounded(child);
    const out = textOf(stdout);
    const err = textOf(stderr);
    if (result.timedOut) dumpOnFailure(out, err);
    // Emit the bounded CLI lifecycle evidence so the guard log itself proves PASS + stop order
    // (never the child's full stream; only matching safe synthetic lines).
    const evidenceLines = out.split('\n')
      .filter((line) => line.includes('PASS 接线自检：') || line.includes('bridge.stopped')
                     || line.includes('桥接已启动') || line.includes('bridge.started'))
      .map((line) => line.slice(0, 300));
    process.stdout.write(`[cli-lifecycle-evidence] ${JSON.stringify(evidenceLines)}\n`);
    ok(!result.timedOut,
      `--selftest did not exit within ${CHILD_TIMEOUT_MS}ms: durable resources were not released `
      + `(stdout tail=${JSON.stringify(out.slice(-500))} stderr tail=${JSON.stringify(err.slice(-500))})`);
    eq(result.code, 0, `--selftest exit code (signal=${result.signal})`);
    includes(out, 'PASS 接线自检：', 'selftest PASS line');
    // The successfully constructed bridge MUST be released on the selftest path: an awaited
    // bridge.stop() is the only proof (it emits bridge.stopped and closes the durable
    // delivery/offline/social workers + audit stream). Returning without stop() is the defect.
    includes(out, 'bridge.stopped', 'selftest must await bridge.stop() before returning');
    ok(out.indexOf('bridge.stopped') > out.indexOf('PASS 接线自检：'),
      'bridge.stop() evidence must come AFTER the PASS line');
    // The selftest must never start/listen/connect: no startup or bridge.started line.
    notIncludes(out, '桥接已启动', 'selftest must not print the normal start line');
    notIncludes(out, 'bridge.started', 'selftest must not emit a start event');
    notIncludes(out, 'bridge.self-id-probed', 'synthetic selfId must avoid the live self-id probe');
    // Owned private audit/state exists and is inside the synthetic root only.
    ok(fs.existsSync(path.join(root, 'state', 'audit.log')), 'private audit log is created by the run');
    ok(fs.existsSync(path.join(root, 'state', 'agents')), 'private session state dir is created by the run');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ENTRYPOINT-28 startup/config failure stays visible, nonzero and exits within 8s', async () => {
  const root = privateDir('dsh-entrypoint28-fail-');
  try {
    // Explicitly missing config path: createBridge must fail closed (exit 2, FAIL line),
    // proving the selftest repair did not swallow startup failures or their exit code.
    const configPath = path.join(root, 'does-not-exist.json');
    const { child, stdout, stderr } = spawnCli({ configPath, root, args: ['--selftest'] });
    const result = await runBounded(child);
    const out = textOf(stdout);
    const err = textOf(stderr);
    if (result.timedOut) dumpOnFailure(out, err);
    // Emit the bounded CLI lifecycle evidence so the guard log itself proves PASS + stop order
    // (never the child's full stream; only matching safe synthetic lines).
    const evidenceLines = out.split('\n')
      .filter((line) => line.includes('PASS 接线自检：') || line.includes('bridge.stopped')
                     || line.includes('桥接已启动') || line.includes('bridge.started'))
      .map((line) => line.slice(0, 300));
    process.stdout.write(`[cli-lifecycle-evidence] ${JSON.stringify(evidenceLines)}\n`);
    ok(!result.timedOut, 'failing startup must exit within 8s (no background resource leak)');
    eq(result.code, 2, `startup failure exit code (signal=${result.signal})`);
    includes(err, 'FAIL 启动失败', 'startup failure must stay visible');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await runAll();
