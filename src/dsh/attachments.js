// DSH 附件上传（多模态图片）：把 QQ 图片字节上传到 DSH，返回可放进 `session/prompt`
// content 的 ImageBlock（`{type:'image', attachment:{attachmentId,mediaType,bytes,width,height}}`）。
//
// DSH 的 `session/prompt` 支持内联图片 part：`{type:'image', mediaType, data:<base64>, name?}`
// （见 PromptContentPart 类型）。所以这里只负责把 QQ 图片引用解析成字节 + 嗅探 mime，
// 由 sessions.deliver 直接内联进 prompt content，无需先上传附件。
import { BridgeError } from '../errors.js';

const MAX_BYTES = 8 * 1024 * 1024;

/** 从字节头嗅探图片类型（只接受模型侧支持的四种）。 */
export function sniffImageMime(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? []);
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** 把 QQ 图片段（base64:// / dataURL / http(s) URL / 本地路径）解析成字节。 */
export async function resolveImageBytes(ref, { fetchImpl = fetch, fsImpl, maxBytes = MAX_BYTES, timeoutMs = 10000 } = {}) {
  const raw = String(ref ?? '').trim();
  if (!raw) throw new BridgeError('IMAGE_UNRESOLVED', '空图片引用');
  let buf;
  if (raw.startsWith('base64://')) {
    buf = Buffer.from(raw.slice('base64://'.length), 'base64');
  } else if (/^data:image\//i.test(raw)) {
    const idx = raw.indexOf(',');
    if (idx < 0) throw new BridgeError('IMAGE_UNRESOLVED', '非法 data URL');
    buf = Buffer.from(raw.slice(idx + 1), 'base64');
  } else if (/^https?:\/\//i.test(raw)) {
    const res = await fetchImpl(raw, { signal: AbortSignal.timeout?.(timeoutMs) });
    if (!res.ok) throw new BridgeError('IMAGE_UNRESOLVED', `图片下载失败 HTTP ${res.status}`);
    const arr = new Uint8Array(await res.arrayBuffer());
    buf = Buffer.from(arr);
  } else if (raw.startsWith('file://')) {
    buf = fsImpl.readFileSync(raw.slice('file://'.length));
  } else {
    throw new BridgeError('IMAGE_UNRESOLVED', '不支持的图片引用形态');
  }
  if (buf.length === 0) throw new BridgeError('IMAGE_UNRESOLVED', '图片为空');
  if (buf.length > maxBytes) throw new BridgeError('IMAGE_TOO_LARGE', `图片过大（${buf.length} > ${maxBytes} 字节）`);
  const mime = sniffImageMime(buf);
  if (!mime) throw new BridgeError('IMAGE_UNSUPPORTED', '图片格式不支持（仅 png/jpeg/gif/webp）');
  return { data: buf, mime };
}
