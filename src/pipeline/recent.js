// 最近消息环形缓冲（控制台「会话与最近对话」用）。
//
// 约束：
//   · 有界：每会话最多 maxPerKey 条、全局 maxTotal 条（防止长跑内存/磁盘无限涨）；
//   · 落盘：state/recent.json（0700/0600，原子写 + 1s 防抖），桥接重启后控制台还能看到最近对话；
//   · 只存控制台需要的最小字段（时间/方向/文本片段/用户），**不存 token/密钥**。
import fs from 'node:fs';
import path from 'node:path';

const MAX_TEXT = 500;

/**
 * @param {{file:string, maxPerKey?:number, maxTotal?:number, now?:Function, fsImpl?:object,
 *          debounceMs?:number, log?:object}} opts
 */
export function createRecentStore(opts) {
  const {
    file, maxPerKey = 50, maxTotal = 2000, now = () => Date.now(),
    fsImpl = fs, debounceMs = 1000, log,
  } = opts;
  /** @type {Map<string, Array<object>>} */
  const byKey = new Map();
  let total = 0;
  let timer = null;

  function trimKey(key) {
    const list = byKey.get(key);
    if (!list) return;
    while (list.length > maxPerKey) {
      list.shift();
      total -= 1;
    }
    if (list.length === 0) byKey.delete(key);
  }

  function trimGlobal() {
    while (total > maxTotal) {
      // 从"最久没有新消息"的会话里丢最旧一条
      let oldestKey = null;
      let oldestTs = Infinity;
      for (const [key, list] of byKey) {
        const ts = list[0]?.ts ?? 0;
        if (ts < oldestTs) {
          oldestTs = ts;
          oldestKey = key;
        }
      }
      if (oldestKey === null) break;
      const list = byKey.get(oldestKey);
      list.shift();
      total -= 1;
      if (list.length === 0) byKey.delete(oldestKey);
    }
  }

  function load() {
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      for (const [key, list] of Object.entries(parsed.byKey ?? {})) {
        if (!Array.isArray(list)) continue;
        const clean = list
          .filter((m) => m && typeof m === 'object')
          .map((m) => ({
            ts: Number(m.ts) || 0,
            dir: m.dir === 'out' ? 'out' : 'in',
            text: String(m.text ?? '').slice(0, MAX_TEXT),
            ...(m.userId ? { userId: String(m.userId) } : {}),
            ...(m.nickname ? { nickname: String(m.nickname) } : {}),
            ...(m.accepted === false ? { accepted: false, reason: String(m.reason ?? '') } : {}),
          }))
          .slice(-maxPerKey);
        if (clean.length > 0) byKey.set(key, clean);
      }
      total = [...byKey.values()].reduce((n, l) => n + l.length, 0);
      log?.info?.('recent.loaded', { file, keys: byKey.size, messages: total });
    } catch {
      /* 首次启动没有文件/文件损坏 → 从空开始 */
    }
  }

  function persistNow() {
    timer = null;
    try {
      const payload = { version: 1, savedAt: new Date(now()).toISOString(), byKey: Object.fromEntries(byKey) };
      fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      fsImpl.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
      fsImpl.renameSync(tmp, file);
      try {
        fsImpl.chmodSync(file, 0o600);
      } catch {
        /* ignore */
      }
    } catch (err) {
      log?.warn?.('recent.persist-failed', { file, error: String(err?.message ?? err) });
    }
  }

  function schedulePersist() {
    if (timer) return;
    timer = setTimeout(persistNow, debounceMs);
    timer.unref?.();
  }

  /** 记一条（dir: 'in' 用户→bot，'out' bot→用户）。 */
  function push({ key, dir = 'in', text, userId, nickname, ts = now(), accepted, reason }) {
    const k = String(key ?? '');
    const t = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!k || !t) return false;
    const list = byKey.get(k) ?? [];
    list.push({
      ts: Number(ts) || Date.now(),
      dir: dir === 'out' ? 'out' : 'in',
      text: t.slice(0, MAX_TEXT),
      ...(userId ? { userId: String(userId) } : {}),
      ...(nickname ? { nickname: String(nickname) } : {}),
      ...(accepted === false ? { accepted: false, reason: String(reason ?? '') } : {}),
    });
    byKey.set(k, list);
    total += 1;
    trimKey(k);
    trimGlobal();
    schedulePersist();
    return true;
  }

  load();

  const list = (key, limit = 20) => (byKey.get(String(key ?? '')) ?? []).slice(-Math.max(1, limit));
  const keys = () => [...byKey.keys()];

  return {
    push,
    list,
    keys,
    count: () => total,
    /** 控制台用：keys 里每个会话的最近消息。 */
    snapshot: (limit = 20) => keys().map((key) => ({ key, messages: list(key, limit) })),
    flush: () => persistNow(),
    close: () => {
      if (timer) clearTimeout(timer);
      persistNow();
    },
  };
}
