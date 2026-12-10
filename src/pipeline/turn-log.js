// 每轮"思考记录"（控制台「思考日志」用）：prompt 摘要、思维链、工具调用、token/花费、最终回复。
//
// 有界 + 落盘（state/turns.json，0600，原子写）。思维链可能含大段模型输出，单轮截断保存；
// 只保留最近 maxEntries 轮，避免长跑把磁盘/内存撑爆。
import fs from 'node:fs';
import path from 'node:path';

const MAX_THINKING = 6000;
const MAX_PROMPT = 600;
const MAX_REPLY = 1200;

/**
 * @param {{file:string, maxEntries?:number, log?:object, fsImpl?:object, now?:Function}} opts
 */
export function createTurnLog(opts) {
  const {
    file, maxEntries = 200, log, fsImpl = fs, now = () => Date.now(),
  } = opts;
  /** @type {Array<object>} 旧 → 新 */
  let entries = [];
  let writable = true;

  try {
    const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed?.entries)) entries = parsed.entries.slice(-maxEntries);
  } catch {
    /* 首次启动 */
  }

  function persist() {
    if (!writable) return;
    try {
      fsImpl.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp`;
      fsImpl.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: new Date(now()).toISOString(), entries }), { mode: 0o600 });
      fsImpl.renameSync(tmp, file);
      try {
        fsImpl.chmodSync(file, 0o600);
      } catch {
        /* ignore */
      }
    } catch (err) {
      writable = false;
      log?.warn?.('turn-log.persist-failed', { file, error: String(err?.message ?? err) });
    }
  }

  return {
    record({ key, prompt, thinking, tools, usage, cost, costTier, model, reply, durationMs, action, images, secrets = [] }) {
      const hidden = secrets.filter(secret => typeof secret === 'string' && secret.length > 0);
      const safe = (value) => hidden.reduce((text, secret) => text.split(secret).join('[REDACTED]'), String(value ?? ''));
      entries.push({
        ts: now(),
        key: safe(key),
        prompt: safe(prompt).slice(0, MAX_PROMPT),
        thinking: safe(thinking).slice(0, MAX_THINKING),
        tools: Array.isArray(tools) ? tools.slice(0, 20).map((t) => ({
          name: safe(t?.name).slice(0, 80),
          args: safe(t?.args).slice(0, 300),
        })) : [],
        usage: usage ?? null,
        cost: Number(cost) || 0,
        costTier: safe(costTier),
        model: safe(model),
        reply: safe(reply).slice(0, MAX_REPLY),
        durationMs: Number(durationMs) || 0,
        action: safe(action),
        images: Number(images) || 0,
      });
      while (entries.length > maxEntries) entries.shift();
      persist();
    },
    /** 新 → 旧 */
    list(limit = 50) {
      return entries.slice(-Math.max(1, limit)).reverse();
    },
    stats() {
      const totalTokens = entries.reduce((n, e) => n + (e.usage?.total ?? 0), 0);
      const totalCost = entries.reduce((n, e) => n + (e.cost ?? 0), 0);
      return { count: entries.length, totalTokens, totalCost, writable };
    },
    clear() {
      entries = [];
      persist();
    },
  };
}
