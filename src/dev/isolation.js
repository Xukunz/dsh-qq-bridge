// D1 development preflight only. Never constructs a bridge, writes data, or contacts a service.
import fs from 'node:fs';
import path from 'node:path';

function canonical(value) {
  // Callers require absolute paths. Preserve symlink/.. semantics used by fs reads.
  let cursor = value;
  const tail = [];
  for (;;) {
    try { fs.lstatSync(cursor); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw error;
      tail.unshift(path.basename(cursor)); cursor = parent; continue;
    }
    // A dangling symlink must fail rather than being treated as a missing directory.
    return path.join(fs.realpathSync.native(cursor), ...tail);
  }
}
function within(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
const loopback = (host) => ['127.0.0.1', '::1', '[::1]'].includes(host);

export function checkIsolation(input = {}) {
  const errors = [];
  const fail = (label, reason) => errors.push(`${label}: ${reason}`);
  const c = input.config ?? {};
  let workspace, production;
  try {
    if (!path.isAbsolute(input.workspaceRoot ?? '') || !path.isAbsolute(input.productionRoot ?? '')) throw new Error();
    workspace = canonical(input.workspaceRoot); production = canonical(input.productionRoot);
    if (within(production, workspace) || within(workspace, production)) fail('workspaceRoot', 'must be outside production');
  } catch { fail('roots', 'explicit resolvable absolute workspace and production roots required'); }
  if ((input.layer ?? 'D1') !== 'D1') fail('layer', 'only mock D1 is supported by this checker');

  function checkPath(label, value) {
    if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value)) { fail(label, 'explicit absolute path required'); return; }
    try {
      const target = path.isAbsolute(value) ? value : path.resolve(workspace ?? '.', value);
      const resolved = canonical(target);
      if (!workspace || !production || !within(workspace, resolved) || within(production, resolved)) {
        fail(label, 'path escapes isolated workspace');
      }
      if (fs.existsSync(target)) {
        const stat = fs.statSync(target);
        if (stat.isFile() && stat.nlink > 1) fail(label, 'hard-linked files are not isolated');
      }
    } catch { fail(label, 'path cannot be safely resolved'); }
  }
  checkPath('configPath', input.configPath);
  if (c.catalogFile !== undefined && c.catalogFile !== '') checkPath('catalogFile', c.catalogFile);
  checkPath('dshHome', input.dshHome);
  checkPath('dsh.sessionCwd', c.dsh?.sessionCwd);
  checkPath('voice.personaFile', c.voice?.personaFile);
  checkPath('voice.personaFallbackFile', c.voice?.personaFallbackFile);
  checkPath('knowledge.file', c.knowledge?.file);
  checkPath('stickers.dir', c.stickers?.dir);
  checkPath('log.auditPath', c.log?.auditPath);
  for (const [label, value] of Object.entries(c.backend?.pathMap ?? {})) checkPath(`backend.pathMap.${label}`, value);
  if (c.dsh?.sessionStateFile !== undefined) checkPath('dsh.sessionStateFile', c.dsh.sessionStateFile);
  for (const field of ['behaviorFile', 'runtimeFile', 'recentFile', 'turnLogFile']) {
    if (c.console?.[field] !== undefined) checkPath(`console.${field}`, c.console[field]);
  }

  const ports = new Map();
  const occupied = new Set(input.occupiedPorts ?? []);
  function port(label, value) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) { fail(label, 'invalid port'); return; }
    if (occupied.has(value)) fail(label, 'port is reserved or occupied');
    if (ports.has(value)) fail(label, `port is already assigned to ${ports.get(value)}`);
    ports.set(value, label);
  }
  function url(label, value) {
    try {
      const u = new URL(value);
      if (u.protocol !== 'http:' || !loopback(u.hostname) || u.username || u.password || u.search || u.hash || u.pathname !== '/') {
        fail(label, 'D1 requires a credential-free loopback HTTP root URL');
      }
      port(label, Number(u.port || 80));
      return u;
    } catch { fail(label, 'explicit valid URL required'); return null; }
  }
  url('dsh.baseUrl', c.dsh?.baseUrl);
  url('onebot.httpUrl', c.onebot?.httpUrl);
  if (c.backend?.baseUrl) fail('backend.baseUrl', 'this distribution ships no backend transport; leave it empty');
  for (const [label, host, value] of [
    ['onebot.listen', c.onebot?.listenHost, c.onebot?.listenPort],
    ['agentApi.listen', c.agentApi?.host, c.agentApi?.port],
    ['console.listen', c.console?.host, c.console?.port],
  ]) {
    if (!loopback(host)) fail(label, 'listener must use an explicit loopback address');
    port(label, value);
  }
  try {
    const u = new URL(input.agentApiUrl);
    if (u.protocol !== 'http:' || !loopback(u.hostname) || u.username || u.password || u.search || u.hash || u.pathname !== '/' ||
        Number(u.port || 80) !== c.agentApi?.port || u.hostname.replaceAll('[', '').replaceAll(']', '') !== c.agentApi?.host) {
      fail('agentApiUrl', 'MCP callback must match isolated Agent API');
    }
  } catch { fail('agentApiUrl', 'explicit valid MCP callback required'); }
  if ((c.backend?.mode ?? 'none') !== 'none') fail('backend.mode', 'this distribution only permits backend.mode=none');
  for (const [label, token, required] of [
    ['onebot.accessToken', c.onebot?.accessToken, true], ['onebot.inboundToken', c.onebot?.inboundToken, true],
['dsh.authToken', c.dsh?.authToken, false], ['console.token', c.console?.token, false],
  ]) {
    if ((!token && required) || (token && (typeof token !== 'string' || !/^(dev-|test-)/.test(token)))) fail(label, 'D1 requires explicit fake dev-/test- credentials');
  }
  return { ok: errors.length === 0, errors };
}
