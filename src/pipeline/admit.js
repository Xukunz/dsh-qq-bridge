// 准入判定（api-spec §2.4）：黑名单优先 → 白名单 → fail-closed。
// 纯函数，表驱动测试（tests/p1/admit.test.mjs）。

/**
 * @param {{kind:'group'|'private', groupId?:string|null, userId?:string|null}} event
 * @param {{groups:string[], private:string[], denyGroups:string[], denyPrivate:string[], denyUsers:string[], allowAllWhenEmpty:boolean}} allow
 * @returns {{accept:boolean, reason:string}}
 */
export function admit(event, allow) {
  const list = (v) => (Array.isArray(v) ? v.map(String) : []);
  const denyGroups = list(allow?.denyGroups);
  const denyPrivate = list(allow?.denyPrivate);
  const groups = list(allow?.groups);
  const privates = list(allow?.private);
  const denyUsers = list(allow?.denyUsers);
  const uid = String(event.userId ?? '');
  // 用户级黑名单（跨群/私聊生效）：名单里的人在群里发的任何消息都不投递
  if (uid && denyUsers.includes(uid)) return { accept: false, reason: 'deny-user' };

  if (event.kind === 'group') {
    const gid = String(event.groupId ?? '');
    if (!gid) return { accept: false, reason: 'missing-group-id' };
    if (denyGroups.includes(gid)) return { accept: false, reason: 'deny-group' };
    if (groups.includes(gid)) return { accept: true, reason: 'allow-group' };
    if (allow?.allowAllWhenEmpty && groups.length === 0) return { accept: true, reason: 'allow-all-empty' };
    return { accept: false, reason: 'not-whitelisted' };
  }

  if (event.kind === 'private') {
    const uid = String(event.userId ?? '');
    if (!uid) return { accept: false, reason: 'missing-user-id' };
    if (denyPrivate.includes(uid)) return { accept: false, reason: 'deny-private' };
    if (privates.includes(uid)) return { accept: true, reason: 'allow-private' };
    if (allow?.allowAllWhenEmpty && privates.length === 0) return { accept: true, reason: 'allow-all-empty' };
    return { accept: false, reason: 'not-whitelisted' };
  }

  return { accept: false, reason: `unsupported-kind:${event.kind}` };
}
