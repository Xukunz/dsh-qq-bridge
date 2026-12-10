// 后台返回图片的路径解析（api-spec §7.4）：**fail-closed**。
//
// 后台的 `MessageSend` 里图片有三种形态：
//   · `base64://<b64>`  → 原样透传（最常见）
//   · `link://<url>`    → 去掉前缀交给 QQ 网关（桥接**不下载**，无 SSRF 面）
//   · `file://<容器内路径>` → 按 `backend.pathMap` 映射到宿主路径后读取
//
// `file://` 是最危险的一条：映射表必须命中、realpath 必须在映射目录内、扩展名必须在白名单、
// 大小必须在上限内。任一不满足 → 拒绝（`BACKEND_IMAGE_UNRESOLVED`），**绝不"原样当宿主路径读"**。
import fs from 'node:fs';
import path from 'node:path';
import { BridgeError } from '../errors.js';

export const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];

/** 解析图片段为可发送形态。 */
export function resolveImage(raw, opts = {}) {
  // `pathMap` 可能是 null（配置被写坏）→ 立即拒绝，别在下面 .startsWith 上抛 TypeError
  const { maxBytes = 8 * 1024 * 1024, fsImpl = fs } = opts;
  const pathMap = opts.pathMap && typeof opts.pathMap === 'object' ? opts.pathMap : null;
  const value = String(raw ?? '').trim();
  if (!value) throw new BridgeError('BACKEND_IMAGE_UNRESOLVED', '空图片段');
  if (value.startsWith('base64://')) return { kind: 'base64', data: value };
  if (value.startsWith('link://')) {
    const url = value.slice('link://'.length);
    if (!/^https?:\/\//i.test(url)) {
      throw new BridgeError('BACKEND_IMAGE_UNRESOLVED', `link:// 只接受 http(s) URL，收到 ${url.slice(0, 40)}`);
    }
    return { kind: 'url', data: url };
  }
  if (!value.startsWith('file://')) throw new BridgeError('BACKEND_IMAGE_UNRESOLVED', `未知图片形态：${value.slice(0, 24)}`);
  // 只有 `file://` 需要映射表；缺了就 fail-closed（base64/link 不受影响）
  if (pathMap === null) throw new BridgeError('BACKEND_IMAGE_UNRESOLVED', 'backend.pathMap 缺失或形状不对（fail-closed）');
  return resolveFileImage(value.slice('file://'.length), { pathMap, maxBytes, fsImpl });
}

function resolveFileImage(containerPath, { pathMap, maxBytes, fsImpl }) {
  const raw = String(containerPath);
  // ① 最长前缀匹配；一个都没命中 → 直接拒绝（不做兜底读取）
  let bestPrefix = null;
  for (const prefix of Object.keys(pathMap)) {
    // 必须是**路径边界**匹配：`/data2/x` 不能命中 `/data`（否则两个不同的
    // 容器路径会静默映射到同一个宿主文件，等于绕过了"未映射即拒绝"）。
    const boundary = prefix.endsWith('/') ? prefix : `${prefix}/`;
    const hit = raw === prefix || raw.startsWith(boundary);
    if (hit && (bestPrefix === null || prefix.length > bestPrefix.length)) bestPrefix = prefix;
  }
  if (bestPrefix === null) {
    throw new BridgeError('BACKEND_IMAGE_UNRESOLVED', `路径不在 backend.pathMap 的任何映射前缀内：${raw.slice(0, 60)}`);
  }
  const mappedRoot = pathMap[bestPrefix];
  const mapped = path.join(mappedRoot, raw.slice(bestPrefix.length).replace(/^\/+/, ''));
  // ② realpath 必须在映射目录内（防 .. 逃逸与符号链接逃逸）
  let real;
  let realRoot;
  try {
    real = fsImpl.realpathSync(mapped);
    realRoot = fsImpl.realpathSync(mappedRoot);
  } catch (err) {
    throw new BridgeError('BACKEND_IMAGE_UNRESOLVED', `映射后的路径不可读：${mapped}`, { cause: String(err?.message ?? err) });
  }
  const rel = path.relative(realRoot, real);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new BridgeError('BACKEND_IMAGE_UNRESOLVED', `realpath 逃出映射目录：${real}`);
  }
  // ③ 扩展名白名单
  const ext = path.extname(real).toLowerCase();
  if (!IMAGE_EXTENSIONS.includes(ext)) {
    throw new BridgeError('BACKEND_IMAGE_UNRESOLVED', `扩展名不在白名单内：${ext || '(无)'}（允许 ${IMAGE_EXTENSIONS.join('/')}）`);
  }
  // ④ 必须是**普通文件**（目录名以 .png 结尾、FIFO、设备文件都不行）
  const stat = fsImpl.statSync(real);
  if (typeof stat.isFile === 'function' && !stat.isFile()) {
    throw new BridgeError('BACKEND_IMAGE_UNRESOLVED', `映射到的不是普通文件：${real}`);
  }
  if (stat.size > maxBytes) {
    throw new BridgeError('BACKEND_IMAGE_UNRESOLVED', `图片过大：${stat.size} > ${maxBytes} 字节`);
  }
  return { kind: 'file', data: real, bytes: stat.size };
}

/** 把后台返回的图片段列表批量解析；失败项单独记账（不整体失败）。 */
export function resolveImages(list, opts = {}) {
  const resolved = [];
  const rejected = [];
  for (const raw of list ?? []) {
    try {
      resolved.push(resolveImage(raw, opts));
    } catch (err) {
      rejected.push({ raw: String(raw).slice(0, 60), code: err.code ?? 'BACKEND_IMAGE_UNRESOLVED', message: err.message });
    }
  }
  return { resolved, rejected };
}
