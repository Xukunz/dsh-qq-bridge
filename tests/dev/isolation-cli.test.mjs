import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test, eq, ok, runAll } from '../harness.mjs';
import { fixture } from './fixtures.mjs';
const cli = path.resolve(import.meta.dirname, '../../scripts/check-dev-isolation.mjs');
function prepare() {
  const f = fixture();
  fs.writeFileSync(f.configPath, JSON.stringify(f.config));
  const profile = path.join(f.workspaceRoot, 'profile.json');
  const { config, ...meta } = f;
  fs.writeFileSync(profile, JSON.stringify(meta));
  return { f, profile };
}
function run(profile) { return spawnSync(process.execPath, [cli, profile], { encoding: 'utf8', env: { ...process.env, QQ_BRIDGE_ONEBOT_TOKEN: 'real-env-secret-must-not-load' } }); }
test('ISOCLI-01 safe profile passes without reading default env or process secrets', () => {
  const { f, profile } = prepare();
  fs.writeFileSync(path.join(f.workspaceRoot, '.env'), 'QQ_BRIDGE_ONEBOT_TOKEN=real-file-secret-must-not-load');
  const result = run(profile); eq(result.status, 0, result.stderr); eq(JSON.parse(result.stdout).ok, true);
  ok(!result.stdout.includes('secret'), 'no environment credential leak');
  eq(fs.existsSync(f.config.dsh.sessionCwd), false, 'checker must not create runtime state');
});
test('ISOCLI-02 production endpoint fails with redacted output', () => {
  const { f, profile } = prepare(); f.config.dsh.baseUrl = 'http://127.0.0.1:3081';
  fs.writeFileSync(f.configPath, JSON.stringify(f.config)); const result = run(profile);
  eq(result.status, 1); eq(JSON.parse(result.stdout).ok, false);
});
test('ISOCLI-03 config located outside the workspace is rejected before loading', () => {
  const { f, profile } = prepare(); const p = path.join(f.productionRoot, 'config.json');
  fs.writeFileSync(p, '{ invalid JSON with secrets');
  const meta = JSON.parse(fs.readFileSync(profile)); meta.configPath = p; fs.writeFileSync(profile, JSON.stringify(meta));
  const result = run(profile); eq(result.status, 1); ok(result.stdout.includes('configPath'), 'preflight source rejection');
  ok(!result.stdout.includes('secrets'), 'no config content printed');
});
test('ISOCLI-04 malformed or missing profile fails without echoing input', () => {
  const { profile } = prepare(); fs.writeFileSync(profile, '{secret-value');
  const result = run(profile); eq(result.status, 1); eq(JSON.parse(result.stdout).ok, false);
  ok(!result.stdout.includes('secret-value'), 'no raw parse error');
});
await runAll();
