// 测试护栏：node --import 本文件 … —— 拒绝测试进程连接本机真实的 DSH（3080 工作台 / 3081 机器人）。
// 漏写 dsh.baseUrl 的测试会落到默认 3080，每跑一次就往用户的 DSH 里登记一批 state 工作区。
import net from 'node:net';
import fs from 'node:fs';
const PORTS = new Set([3080, 3081]);
const original = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const port = Number(first && typeof first === 'object' ? first.port : first);
  if (PORTS.has(port)) {
    if (process.env.DSH_GUARD_LOG) try { fs.appendFileSync(process.env.DSH_GUARD_LOG, `${port} ${process.argv[1] ?? '?'}\n`); } catch {}
    process.nextTick(() => this.destroy(Object.assign(new Error(`connect ECONNREFUSED 127.0.0.1:${port} (blocked by test guard)`), {code: 'ECONNREFUSED'})));
    return this;
  }
  return original.apply(this, args);
};
