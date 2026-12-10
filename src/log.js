// 日志与审计：分级日志 + 统一脱敏 + JSONL 审计落盘（0600）。
//
// 脱敏是硬要求（api-spec §4.1/§8.2）：令牌、Cookie、DSH 签名密钥、base64 图片载荷
// 都不能进日志。做法是**在写入前一次性过滤**（而不是各调用点自觉）：
//   · 显式 secrets（任意长度，包括很短的）逐字替换
//   · 模式匹配：cookie / base64 载荷 / 32 位十六进制 / 长 token 串
//   · **键名**与 **event 名**同样脱敏（否则 `{ "<token>": 1 }` 或 `log.info(token)` 会漏）
//   · 保留信封键（ts/level/event/kind）不可被 fields 覆盖（否则审计可被伪造/错标）
//   · Error 保留（脱敏后的）stack —— api-spec §9 要求 INTERNAL 带 stack 到日志
import fs from 'node:fs';
import path from 'node:path';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const ENVELOPE_KEYS = new Set(['ts', 'level', 'event', 'kind']);

/** 需要脱敏的模式：命中即整体替换为 [redacted:<kind>:<len>]。 */
const REDACT_RULES = [
  [/dsh-auth-[A-Za-z0-9_-]+=v1\.[A-Za-z0-9_.-]+/g, 'cookie'],
  [/base64:\/\/[A-Za-z0-9+/=]{32,}/g, 'base64'],
  [/\b[A-Fa-f0-9]{32}\b/g, 'hex32'],
  [/\b[A-Za-z0-9_-]{32,}\b/g, 'tokenish'],
];

function redactString(text, extraSecrets) {
  let out = String(text);
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length > 0) out = out.split(secret).join('[redacted:secret]');
  }
  for (const [re, kind] of REDACT_RULES) {
    out = out.replace(re, (m) => `[redacted:${kind}:${m.length}]`);
  }
  return out;
}

function redactValue(value, extraSecrets, depth = 0) {
  if (depth > 6) return '[depth-limit]';
  if (typeof value === 'string') return redactString(value, extraSecrets);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, extraSecrets, depth + 1));
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message, extraSecrets),
      stack: typeof value.stack === 'string' ? redactString(value.stack, extraSecrets) : undefined,
    };
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const safeKey = redactString(k, extraSecrets);
      out[safeKey] = redactValue(v, extraSecrets, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** 供测试与复用：导出脱敏函数。 */
export { redactString, redactValue };

function ensurePrivateFile(filePath) {
  try {
    fs.chmodSync(filePath, 0o600); // 预置成 0644 的也要纠正（api-spec §6）
  } catch {
    /* 文件可能尚未创建 */
  }
}

/**
 * 创建日志器。
 * @param {{level?: string, auditPath?: string|null, secrets?: string[], sink?: (line: object) => void, now?: () => number}} opts
 */
export function createLogger(opts = {}) {
  const level = LEVELS[opts.level] ?? LEVELS.info;
  const secrets = (opts.secrets ?? []).filter((s) => typeof s === 'string' && s.length > 0);
  const sink = opts.sink ?? null;
  const now = opts.now ?? (() => Date.now());
  let auditStream = null;
  // 谁打开谁关闭：审计流由本 logger 打开，必须由本 logger 排空并释放 fd。
  // close() 幂等，重复调用返回同一个 Promise（stop() 可安全重复调用）。
  let closing = null;

  if (opts.auditPath) {
    fs.mkdirSync(path.dirname(opts.auditPath), { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(path.dirname(opts.auditPath), 0o700);
    } catch {
      /* 同上：尽力而为 */
    }
    auditStream = fs.createWriteStream(opts.auditPath, { flags: 'a', mode: 0o600 });
    ensurePrivateFile(opts.auditPath);
  }

  /** 组装记录：信封键优先，fields 不能覆盖。 */
  const build = (lvl, event, fields, kind) => {
    const record = { ts: new Date(now()).toISOString(), level: lvl, event: redactString(String(event), secrets), ...(kind ? { kind } : {}) };
    const safeFields = redactValue(fields ?? {}, secrets);
    for (const [k, v] of Object.entries(safeFields)) {
      if (ENVELOPE_KEYS.has(k)) continue; // 信封不可被覆盖
      record[k] = v;
    }
    return record;
  };

  const emit = (lvl, event, fields) => {
    if (LEVELS[lvl] < level) return;
    const record = build(lvl, event, fields);
    const line = JSON.stringify(record);
    if (sink) sink(record);
    if (lvl === 'error') process.stderr.write(line + '\n');
    else process.stdout.write(line + '\n');
  };

  const logger = {
    level,
    debug: (event, fields) => emit('debug', event, fields),
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
    /** 审计：无论日志级别都会写（拒发、越权、溢出这类必须留痕）；kind 固定为 audit，不可伪造。 */
    audit: (event, fields) => {
      const record = build('info', event, fields, 'audit');
      const line = JSON.stringify(record);
      if (sink) sink(record);
      if (auditStream) auditStream.write(line + '\n');
      return record;
    },
    /** 脱敏工具，供上层在返回给模型/QQ 前使用。 */
    redact: (value) => redactValue(value, secrets),
    auditPath: opts.auditPath ?? null,
    /**
     * 排空缓冲并释放审计 fd 后才 resolve。resolve 绑定在 'close'（fd 真正释放）而不是
     * 'finish'（数据已交给内核），否则调用方在 stop() 返回后仍持有 fd。
     * 幂等：重复调用返回同一个 Promise；无审计流时立即 resolve。
     */
    close: () => {
      if (closing) return closing;
      const stream = auditStream;
      auditStream = null; // 关闭开始后不再接收新的审计写入
      if (!stream) return (closing = Promise.resolve());
      closing = new Promise((resolve, reject) => {
        let settled = false, failure = stream.errored;
        const onError = (error) => { failure ??= error; };
        const done = () => {
          if (settled) return;
          settled = true;
          stream.removeListener('close', done);
          stream.removeListener('error', onError);
          const error = failure ?? stream.errored;
          if (error) reject(error);
          else if (!stream.writableFinished) reject(Object.assign(
            new Error('审计流在写入完成前关闭'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
          else resolve();
        };
        if (stream.closed) return done();
        // destroyed/error/finish 都不能证明 fd 已释放；仅实际 close 才结束等待。
        stream.once('close', done);
        stream.on('error', onError);
        try {
          if (!stream.destroyed && !stream.writableEnded) stream.end();
        } catch (error) {
          onError(error);
          stream.destroy(error);
        }
        if (stream.closed) done();
      });
      return closing;
    },
  };
  return logger;
}
