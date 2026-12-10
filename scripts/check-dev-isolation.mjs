#!/usr/bin/env node
// Read-only preflight. No bridge construction, service probes, env loading, or process launches.
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { checkIsolation } from '../src/dev/isolation.js';

function inside(root, file) {
  const relative = path.relative(root, file);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}
let result;
try {
  if (process.argv.length !== 3) throw new Error('PROFILE_INVALID');
  const profile = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  if (typeof profile.workspaceRoot !== 'string' || typeof profile.configPath !== 'string') throw new Error('PROFILE_INVALID');
  const workspace = fs.realpathSync(profile.workspaceRoot);
  const configPath = fs.realpathSync(profile.configPath);
  if (!inside(workspace, configPath) || fs.statSync(configPath).nlink > 1) {
    result = { ok: false, errors: ['configPath: isolated configuration source required'] };
  } else {
    const envPath = path.join(workspace, '.isolation-must-not-load.env');
    if (fs.existsSync(envPath)) throw new Error('UNEXPECTED_ENV_FILE');
    // Passing env={} is intentional: production env and even a local .env are not test inputs.
    const { config } = loadConfig({ configPath, envPath, env: {} });
    result = checkIsolation({ ...profile, config });
  }
} catch {
  // Parser/validation errors can contain user-provided values or secrets: never echo them.
  result = { ok: false, errors: ['profile/config: invalid or unreadable isolated configuration'] };
}
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
process.exitCode = result.ok ? 0 : 1;
