import fs from 'node:fs';
import path from 'node:path';
import { test, ok, eq, runAll } from '../harness.mjs';
import { fixture } from './fixtures.mjs';
import { checkIsolation } from '../../src/dev/isolation.js';

function denied(input, hint) {
  const result = checkIsolation(input);
  eq(result.ok, false, hint);
  ok(result.errors.length > 0, 'rejection must explain its reason');
}

test('ISO-01 explicit D1 configuration is safe and check is read-only', () => {
  const f = fixture(); const before = fs.readdirSync(f.workspaceRoot);
  eq(checkIsolation(f), { ok: true, errors: [] });
  eq(fs.readdirSync(f.workspaceRoot), before);
});
test('ISO-02 workspace cannot equal or be under production', () => {
  const f = fixture(); denied({ ...f, workspaceRoot: f.productionRoot }, 'same root');
  denied({ ...f, workspaceRoot: path.join(f.productionRoot, 'child') }, 'nested root');
});
test('ISO-03 every persistent path and config source stays inside dev', () => {
  const variants = [
    f => { f.configPath = path.join(f.productionRoot, 'config.json'); },
    f => { f.dshHome = f.productionRoot; },
    f => { f.config.dsh.sessionCwd = f.productionRoot; },
    f => { f.config.dsh.sessionStateFile = path.join(f.productionRoot, 'sessions.json'); },
    f => { f.config.voice.personaFallbackFile = path.join(f.productionRoot, 'persona.md'); },
    f => { f.config.backend.pathMap['/data'] = f.productionRoot; },
    f => { f.config.knowledge.file = path.join(f.productionRoot, 'knowledge.json'); },
    f => { f.config.stickers.dir = f.productionRoot; },
    f => { f.config.log.auditPath = path.join(f.productionRoot, 'audit.log'); },
    f => { f.config.console.behaviorFile = path.join(f.productionRoot, 'behavior.json'); },
    f => { f.config.console.runtimeFile = path.join(f.productionRoot, 'runtime.json'); },
    f => { f.config.console.recentFile = path.join(f.productionRoot, 'recent.json'); },
    f => { f.config.console.turnLogFile = path.join(f.productionRoot, 'turns.json'); },
  ];
  for (const mutate of variants) { const f = fixture(); mutate(f); denied(f, 'escaped path'); }
});
test('ISO-04 non-existing child behind symlink cannot escape', () => {
  const f = fixture(); fs.symlinkSync(f.productionRoot, path.join(f.workspaceRoot, 'escape'));
  f.config.knowledge.file = path.join(f.workspaceRoot, 'escape/future/knowledge.json'); denied(f, 'symlink ancestor');
});
test('ISO-05 hard-linked persona cannot share production inode', () => {
  const f = fixture(); const source = path.join(f.productionRoot, 'persona.md'); fs.writeFileSync(source, 'production');
  fs.unlinkSync(f.config.voice.personaFile); fs.linkSync(source, f.config.voice.personaFile); denied(f, 'hard link');
});
test('ISO-06 public URLs, credentials in URLs and non-loopback listeners rejected', () => {
  for (const url of ['http://example.com:32480', 'http://user:secret@127.0.0.1:32480', 'http://127.0.0.1:32480/private', 'https://127.0.0.1:32480']) {
    const f = fixture(); f.config.dsh.baseUrl = url; denied(f, 'unsafe DSH URL');
  }
  for (const key of ['onebot', 'agentApi', 'console']) {
    const f = fixture(); f.config[key][key === 'onebot' ? 'listenHost' : 'host'] = '0.0.0.0'; denied(f, 'public listener');
  }
});
test('ISO-07 production ports, duplicate ports and MCP mismatch rejected', () => {
  const f = fixture(); f.config.backend.baseUrl = 'http://127.0.0.1:8765'; denied(f, 'backend transport');
  const g = fixture(); g.config.onebot.httpUrl = g.config.dsh.baseUrl; denied(g, 'duplicate service port');
  const h = fixture(); h.agentApiUrl = 'http://127.0.0.1:31401'; denied(h, 'wrong MCP target');
});
test('ISO-08 production credentials, WS backend and non-D1 layer rejected', () => {
  const f = fixture(); f.config.onebot.accessToken = 'actual-secret-do-not-print'; denied(f, 'real token');
  ok(!JSON.stringify(checkIsolation(f)).includes('actual-secret-do-not-print'), 'no secret in error');
  const g = fixture(); g.config.backend.mode = 'remote-ws'; denied(g, 'backend transport');
  denied({ ...fixture(), layer: 'D2' }, 'D2 needs separate budget and checks');
});
test('ISO-10 unresolved relative paths and parent workspace rejected', () => {
  const f = fixture(); f.config.knowledge.file = 'state/knowledge.json'; denied(f, 'relative runtime path');
  const g = fixture(); g.workspaceRoot = path.dirname(g.productionRoot); denied(g, 'workspace encloses production');
});

test('ISO-09 missing inputs fail closed without throwing', () => {
  eq(checkIsolation({}).ok, false);
  const f = fixture(); delete f.config.knowledge.file; denied(f, 'explicit knowledge path required');
});
await runAll();
