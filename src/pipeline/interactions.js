// 互动选择按会话和可信成员ID保存；正文不能改变全群管理权限。
import fs from 'node:fs';
import path from 'node:path';
import { BridgeError } from '../errors.js';
const KEY = /^(group|private):(?:\d{5,12}|[0-9a-fA-F]{16,64})$/;
const clean = text => String(text ?? '').trim().replace(/[，。！？,.!?；;\s]+$/gu, '');
const idOf = (key, userId) => JSON.stringify([key, userId]);
function validMember(key, userId) { return typeof key === 'string' && KEY.test(key) && typeof userId === 'string' && userId.length > 0 && userId === userId.trim(); }
function singleDirective(event) {
  if (event.mentionedOthers === true && event.mentionedSelf !== true && event.mentioned !== true) return null;
  const text = clean(event.text);
  if (/^(?:你)?(?:以后|今后|往后)(?:都)?(?:别|不要|不用)(?:再)?主动(?:回(?:复)?|联系|找)我(?:了)?$/u.test(text)) return 'restrict-member';
  if (/^(?:你)?(?:现在|以后|今后)?(?:可以|能)(?:继续|再)?主动回(?:复)?我(?:了)?$/u.test(text)) return 'restore-member';
  if (/^(?:(?:这|本)(?:条|句)(?:消息)?(?:你)?(?:就)?(?:不用|不要|别)(?:再)?(?:回(?:复)?(?:我)?|说话)(?:了)?|(?:你)?(?:不用|不要|别)(?:再)?回(?:复)?(?:这|本)(?:条|句)(?:消息)?|(?:你)?(?:闭嘴|别说话|不用回复|不用回))$/u.test(text)) return 'silence-message';
  return null;
}
// 只接受引述之外的直接分句；不把转述示例中的拒绝当作当前指令。
function directive(event) {
  const text = clean(event.text).replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|'[^']*'|`[^`]*`/gu, '[引述]');
  const parts = text.split(/[，,；;。\n]+/u).map(clean).filter(Boolean);
  const controls = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (i > 0 && /(?:他说|她说|有人说|原话(?:是)?|例如|比如|举例)$/u.test(parts[i - 1])) continue;
    const kind = singleDirective({ ...event, text: parts[i] });
    if (kind) controls.push(kind);
  }
  if (controls.includes('silence-message')) return { kind: 'silence-message', silent: true };
  if (!controls.length) return null;
  return { kind: controls.at(-1), silent: controls.length === parts.length };
}
export function createInteractionState({ file, fsImpl = fs, log } = {}) {
  const restricted = new Set();
  const kinds = new WeakMap();
  let writable = true;
  if (file) {
    try {
      const data = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.members) || data.members.some(m => !m || !validMember(m.key, m.userId))) throw new Error('invalid interaction state');
      for (const m of data.members) restricted.add(idOf(m.key, m.userId));
    } catch (err) {
      if (err.code !== 'ENOENT') throw new BridgeError('CONFIG_INVALID', '互动边界状态无法读取，拒绝静默丢失既有设置');
    }
  }
  function persist() {
    if (!file) return false;
    if (!writable) return false;
    const tmp = `${file}.tmp`;
    try {
      const members = [...restricted].map(id => { const [key, userId] = JSON.parse(id); return { key, userId }; });
      fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fsImpl.writeFileSync(tmp, JSON.stringify({ version: 1, members }), { mode: 0o600 });
      fsImpl.renameSync(tmp, file);
      fsImpl.chmodSync(file, 0o600);
      return true;
    } catch {
      writable = false;
      try { fsImpl.unlinkSync(tmp); } catch { /* 最佳努力清理本状态临时文件 */ }
      log?.warn?.('interaction.persist-failed', { file, memoryOnly: true });
      return false;
    }
  }
  function isRestricted(key, userId) { return restricted.has(idOf(key, userId)); }
  function isInvitation(text) {
    return /^(?:(?:这条|这次)(?:你)?(?:可以|请|来)(?:回答|回复|回)(?:我)?(?:一下)?|你来回(?:答|复)?(?:这条|这次))$/u.test(clean(text));
  }
  return {
    isRestricted, isInvitation,
    observe(event) {
      if (!validMember(event.key, event.userId)) return { silent: false, kind: null };
      const control = directive(event);
      if (!control) return { silent: false, kind: null };
      const { kind, silent } = control;
      if (kind === 'silence-message') return { silent: true, kind };
      const id = idOf(event.key, event.userId);
      if (kind === 'restrict-member') restricted.add(id);
      else restricted.delete(id);
      return { silent, kind, persisted: persist() };
    },
    bind(request, { kind }) {
      if (!['query', 'direct', 'proactive'].includes(kind)) throw new BridgeError('CONFIG_INVALID', '互动分类无效');
      kinds.set(request, kind);
    },
    assertAllowed(request) {
      const { key, message } = request;
      if (directive(message)?.silent || (kinds.get(request) === 'proactive' && isRestricted(key, message.userId))) {
        const err = new BridgeError('PERMISSION_DENIED', '当前回复不符合成员的互动选择');
        err.interactionBoundary = true;
        throw err;
      }
    },
    isWritable: () => writable,
  };
}
