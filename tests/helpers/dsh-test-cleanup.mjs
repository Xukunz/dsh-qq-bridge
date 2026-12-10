#!/usr/bin/env node
// 清理隔离回放测试在真实 DSH 里留下的「state」工作区。
//
//   node tests/helpers/dsh-test-cleanup.mjs <bridge config.json> [--apply] [--only <工作区路径>] [--dirs-only]
//
// · 只认 /tmp/fish-e2e-XXXXXX/state（隔离测试的固定形态）；正式的 state 和其它路径永远不匹配。
// · 登记走官方 workspace/delete（只移除登记，不碰目录和会话），DSH 运行中即可执行。
// · 会话目录 DSH 没有删除接口：仍被任何进程占用就跳过，等 DSH 停止/重启后再用 --dirs-only 清。
// · 默认只预览；--apply 才动手。
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createDshAuth} from '../../src/dsh/auth.js';
import {createDshRpc} from '../../src/dsh/rpc.js';

export const TEST_WORKSPACE = /^\/tmp\/fish-e2e-[A-Za-z0-9]{6}\/state$/;
const TEST_SESSION_DIR = /^--tmp-fish-e2e-[A-Za-z0-9]{6}-state--$/;
const quiet = {debug() {}, info() {}, warn() {}, error() {}, audit() {}};

export function registeredTestWorkspaces(registry, only = null) {
  const found = [];
  (function walk(node, id) {
    if (!node || typeof node !== 'object') return;
    if (typeof node.path === 'string' && Array.isArray(node.sessionIds)) {
      if (id && TEST_WORKSPACE.test(node.path) && (!only || node.path === only)) found.push({id, path: node.path, sessions: node.sessionIds.length});
      return;
    }
    for (const [key, value] of Object.entries(node)) walk(value, key);
  })(registry, null);
  return found;
}

/** 当前用户的进程正打开着的路径（含已删除但仍被占用的）。 */
function openPaths() {
  const open = new Set();
  for (const pid of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    let fds;
    try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) { try { open.add(fs.readlinkSync(`/proc/${pid}/fd/${fd}`)); } catch { /* 已关闭 */ } }
  }
  return [...open];
}

export async function cleanupTestWorkspaces({config, only = null, apply = false, dirsOnly = false}) {
  const home = config.dsh.home;
  if (!home || !path.isAbsolute(home)) throw new Error('config.dsh.home 必须是 DSH 数据目录的绝对路径');
  const report = {apply, registrations: [], failed: [], dirsRemoved: [], dirsInUse: []};
  if (!dirsOnly) {
    const registry = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'));
    const auth = createDshAuth({baseUrl: config.dsh.baseUrl, launchToken: config.dsh.authToken, dshHome: home, log: quiet});
    const rpc = createDshRpc({baseUrl: config.dsh.baseUrl, auth, log: quiet});
    for (const workspace of registeredTestWorkspaces(registry, only)) {
      report.registrations.push(workspace.path);
      if (!apply) continue;
      const result = await rpc.call('workspace/delete', {workspaceId: workspace.id});
      if (!result.ok) report.failed.push({path: workspace.path, code: result.code ?? null});
    }
  }
  const sessions = path.join(home, 'sessions');
  const wanted = only ? `-${only.replaceAll('/', '-')}--` : null;
  const open = openPaths();
  for (const name of fs.readdirSync(sessions).filter(n => TEST_SESSION_DIR.test(n) && (!wanted || n === wanted))) {
    const dir = path.join(sessions, name);
    if (open.some(file => file.startsWith(dir + path.sep))) { report.dirsInUse.push(name); continue; }
    report.dirsRemoved.push(name);
    if (apply) fs.rmSync(dir, {recursive: true, force: true});
  }
  return report;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [configFile, ...flags] = process.argv.slice(2);
  if (!configFile) { console.error('用法: dsh-test-cleanup.mjs <bridge config.json> [--apply] [--only <路径>] [--dirs-only]'); process.exit(2); }
  const only = flags.includes('--only') ? flags[flags.indexOf('--only') + 1] : null;
  if (flags.includes('--only') && !TEST_WORKSPACE.test(only ?? '')) { console.error('--only 只接受 /tmp/fish-e2e-XXXXXX/state'); process.exit(2); }
  const report = await cleanupTestWorkspaces({config: JSON.parse(fs.readFileSync(configFile, 'utf8')), only, apply: flags.includes('--apply'), dirsOnly: flags.includes('--dirs-only')});
  console.log(JSON.stringify({...report, registrations: report.registrations.length, dirsRemoved: report.dirsRemoved.length, dirsInUse: report.dirsInUse.length}));
  process.exit(report.failed.length ? 1 : 0);
}
