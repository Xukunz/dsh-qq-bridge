// Necessary tool output has its own lossless framing; chat message limits do not apply.
import { sanitize } from './format.js';
export function splitToolText(text, { maxLength = 450 } = {}) {
  if (!Number.isSafeInteger(maxLength) || maxLength < 2) throw new RangeError('maxLength must be an integer >= 2');
  const clean = sanitize(text), frames = [];
  let offset = 0;
  while (offset < clean.length) {
    let end = Math.min(offset + maxLength, clean.length);
    if (end < clean.length && /[\uD800-\uDBFF]/.test(clean[end - 1]) && /[\uDC00-\uDFFF]/.test(clean[end])) end -= 1;
    // Preserve every sanitized character, including separators at frame boundaries.
    frames.push(clean.slice(offset, end));offset = end;
  }
  return frames;
}
