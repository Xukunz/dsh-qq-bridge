// Value-keyed bounded frame-fragment cache for the delivery-journal normalized snapshot.
// encode() always returns a fresh Buffer whose bytes equal Buffer.from(JSON.stringify(snapshot)).
// Field and subtree escaping stays native JSON.stringify: single-property wrappers keep the real
// toJSON property names, array element wrappers keep the real index and undefined/hole -> null
// rules. No proxy, no wrapper around caller objects, no mutation, no revision/generation
// identity: reuse only happens for the exact current normalized frame values and key order.
const FRAME_FIELDS = ['kind', 'state', 'bytes', 'text', 'image', 'ackMessageId'];
const ABSENT_TEXT = '\u0000no-text';
const ABSENT_IMAGE = '\u0000no-image';
const protoOf = v => Object.getPrototypeOf(v);
const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v) && (protoOf(v) === Object.prototype || protoOf(v) === null);
const hasHook = v => ((v !== null && typeof v === 'object') || typeof v === 'function') && typeof v.toJSON === 'function';
// One property wrapped natively: "{key:value}" minus the outer braces is exactly the property
// fragment, and an omitted (undefined/function/symbol) value yields an empty fragment.
const propertyFrag = (key, value) => JSON.stringify({ [key]: value }).slice(1, -1);
function groupFrag(entries) {
  if (!entries.length) return '';
  if (entries.length === 1) return propertyFrag(entries[0][0], entries[0][1]);
  const wrapper = {};
  for (const [key, value] of entries) Object.defineProperty(wrapper, key, { value, enumerable: true, writable: true, configurable: true });
  return JSON.stringify(wrapper).slice(1, -1);
}
// Array elements serialize with their real index as the toJSON key; undefined holes and elements
// are omitted by the wrapper and must become null exactly like native array serialization.
function elementFrag(index, value) {
  const key = String(index), head = JSON.stringify(key) + ':', text = JSON.stringify({ [key]: value });
  if (text === '{}') return 'null';
  return text.slice(1 + head.length, -1);
}
// Shape check for cacheable normalized frames: plain, no hooks, no accessors, known key set.
// Accessors are rejected from descriptors before any value is read, so a rejected value is read
// exactly once by the native path below.
function frameInfo(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || !isPlainObject(value) || hasHook(value)) return null;
  const keys = Object.keys(value), vals = {};
  for (const key of keys) {
    if (!FRAME_FIELDS.includes(key)) return null;
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || d.get || d.set) return null;
    vals[key] = d.value;
  }
  if (typeof vals.kind !== 'string' || typeof vals.state !== 'string' || !Number.isSafeInteger(vals.bytes) || vals.bytes < 0) return null;
  if (vals.text !== undefined && typeof vals.text !== 'string') return null;
  if (vals.ackMessageId !== undefined && typeof vals.ackMessageId !== 'string') return null;
  let image = null;
  if (vals.image !== undefined) {
    const raw = vals.image;
    if (typeof raw === 'string') image = { tag: 's', payload: raw, order: '', imageKind: '' };
    else if (isPlainObject(raw) && !hasHook(raw)) {
      const ikeys = Object.keys(raw);
      if (ikeys.length !== 2 || !ikeys.includes('kind') || !ikeys.includes('data')) return null;
      for (const key of ikeys) {
        const d = Object.getOwnPropertyDescriptor(raw, key);
        if (!d || d.get || d.set || typeof d.value !== 'string') return null;
      }
      image = { tag: 'o', payload: raw.data, order: ikeys.join(','), imageKind: raw.kind };
    } else return null;
  }
  return { keys, vals, image };
}
export function createJournalSnapshotEncoder({ maxEntryBytes = 262144, maxCacheBytes = 8388608, maxEntries = 1024, largeStateBytes = 1048576 } = {}) {
  for (const n of [maxEntryBytes, maxCacheBytes, maxEntries, largeStateBytes]) if (!Number.isSafeInteger(n) || n < 1) throw new TypeError('journal snapshot encoder limits must be positive safe integers');
  // Bounded value-keyed cache. Only detached key strings, encoded Buffers and bounded accounting
  // are retained: never the original frame, scope or object graph. Keys are detached through a
  // UTF-16LE copy so short keys never pin giant source strings and lone surrogates survive
  // exactly (no UTF-8 round trip can turn them into U+FFFD). Shared prefix keys may be charged
  // once per entry; a prefix key still indexed is therefore always still paid for.
  const detach = s => Buffer.from(s, 'utf16le').toString('utf16le');
  const keyed = parts => {
    let out = '';
    for (const part of parts) out += part.length + '\u0000' + part;
    return out;
  };
  const metaKeyOf = info => keyed([
    ...info.keys,
    'kind', info.vals.kind,
    'state', info.vals.state,
    'bytes', String(info.vals.bytes),
    'text-present', info.vals.text !== undefined ? 'y' : 'n',
    'ack-present', info.vals.ackMessageId !== undefined ? 'y' : 'n',
    'ack', info.vals.ackMessageId !== undefined ? info.vals.ackMessageId : '',
    'image-shape', info.image ? info.image.tag : 'n',
    'image-order', info.image ? info.image.order : '',
    'image-kind', info.image ? info.image.imageKind : '',
  ]);
  const table = new Map(); // meta key -> node{key,children}; children: text key -> node{key,children}; leaf: image key -> entry
  const lru = new Map();   // entry -> entry, oldest first
  let charged = 0, round = 0;
  // Canonical interning: each level stores its own detached key object and every entry reuses
  // exactly that object, so an index bucket and all entries below it share ONE detached key
  // string per distinct key value. Per-entry charging below may count shared prefix keys more
  // than once, so every key that is actually retained is always inside the budget, even after
  // the entry that introduced the prefix has been evicted.
  const intern = (level, key) => {
    const got = level.get(key);
    if (got !== undefined) return got;
    const node = { key, children: new Map() };
    level.set(key, node);
    return node;
  };
  function drop(entry) {
    const node1 = table.get(entry.metaKey), node2 = node1?.children.get(entry.textKey);
    node2?.children.delete(entry.imageKey);
    if (node2 && node2.children.size === 0) node1.children.delete(entry.textKey);
    if (node1 && node1.children.size === 0) table.delete(entry.metaKey);
    charged -= entry.cost;
    lru.delete(entry);
  }
  function clear() { table.clear(); lru.clear(); charged = 0; }
  const writeNativeElement = (parts, index, value) => { parts.push(elementFrag(index, value)); };
  function writeFrame(parts, index, value) {
    const info = frameInfo(value);
    if (!info) return writeNativeElement(parts, index, value);
    // Every cache key is an explicit detached UTF-16 copy: exact code units (lone surrogates
    // survive), never a rope or slice that could pin an original frame or its backing string.
    const metaKey = detach(metaKeyOf(info));
    const textKey = info.vals.text !== undefined ? detach(info.vals.text) : ABSENT_TEXT;
    const imageKey = info.image ? detach(info.image.payload) : ABSENT_IMAGE;
    const hit = table.get(metaKey)?.children.get(textKey)?.children.get(imageKey);
    if (hit) {
      hit.stamp = round;
      lru.delete(hit);
      lru.set(hit, hit);
      parts.push(hit.buffer);
      return;
    }
    const buffer = Buffer.from('{' + groupFrag(info.keys.map(k => [k, info.vals[k]])) + '}');
    if (buffer.length > maxEntryBytes) { parts.push(buffer); return; }
    const cost = buffer.length + 2 * (metaKey.length + textKey.length + imageKey.length);
    if (cost <= maxCacheBytes) {
      const stale = table.get(metaKey)?.children.get(textKey)?.children.get(imageKey);
      if (stale) drop(stale);
      while (lru.size >= maxEntries) drop(lru.keys().next().value);
      while (charged + cost > maxCacheBytes && lru.size) drop(lru.keys().next().value);
      if (charged + cost <= maxCacheBytes) {
        const node1 = intern(table, metaKey);
        const node2 = intern(node1.children, textKey);
        // The leaf key is introduced only here, after any stale entry was dropped, so the
        // image-level map key and entry.imageKey are the same detached string object too.
        const entry = { metaKey: node1.key, textKey: node2.key, imageKey, buffer, cost, stamp: round };
        node2.children.set(imageKey, entry);
        lru.set(entry, entry);
        charged += cost;
      }
    }
    parts.push(buffer);
  }
  function writeFrames(parts, array) {
    parts.push('[');
    for (let i = 0; i < array.length; i++) { if (i) parts.push(','); writeFrame(parts, i, array[i]); }
    parts.push(']');
  }
  function writeOperation(parts, index, value) {
    if (isPlainObject(value) && !hasHook(value)) writeObject(parts, value, 'frames', writeFrames);
    else writeNativeElement(parts, index, value);
  }
  function writeOperations(parts, array) {
    parts.push('[');
    for (let i = 0; i < array.length; i++) { if (i) parts.push(','); writeOperation(parts, i, array[i]); }
    parts.push(']');
  }
  function writeAction(parts, index, value) {
    if (isPlainObject(value) && !hasHook(value)) writeObject(parts, value, 'operations', writeOperations);
    else writeNativeElement(parts, index, value);
  }
  function writeActions(parts, array) {
    parts.push('[');
    for (let i = 0; i < array.length; i++) { if (i) parts.push(','); writeAction(parts, i, array[i]); }
    parts.push(']');
  }
  function writeObject(parts, node, arrayKey, writeArray) {
    parts.push('{');
    let run = [], wrote = false;
    const flush = () => {
      const frag = groupFrag(run); run = [];
      if (!frag) return;
      if (wrote) parts.push(',');
      parts.push(frag); wrote = true;
    };
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (key === arrayKey && Array.isArray(value) && !hasHook(value)) {
        flush();
        if (wrote) parts.push(',');
        parts.push(JSON.stringify(key), ':');
        writeArray(parts, value);
        wrote = true;
      } else run.push([key, value]);
    }
    flush();
    parts.push('}');
  }
  function writeRoot(parts, view) {
    if (isPlainObject(view) && !hasHook(view)) writeObject(parts, view, 'actions', writeActions);
    else if (Array.isArray(view) && !hasHook(view)) {
      parts.push('[');
      for (let i = 0; i < view.length; i++) { if (i) parts.push(','); writeNativeElement(parts, i, view[i]); }
      parts.push(']');
    } else parts.push(JSON.stringify(view));
  }
  const assemble = parts => {
    const bufs = parts.map(p => (typeof p === 'string' ? Buffer.from(p) : p));
    return bufs.length === 1 ? Buffer.from(bufs[0]) : Buffer.concat(bufs);
  };
  function encode(view, { retainedBytes = 0 } = {}) {
    // Large retained state keeps the existing whole native JSON -> Buffer path, after clearing
    // the cache first so no older fragment survives a state that no longer fits the cache budget.
    if (retainedBytes > largeStateBytes) { clear(); return Buffer.from(JSON.stringify(view)); }
    round++;
    try {
      const parts = [];
      writeRoot(parts, view);
      const out = assemble(parts);
      // One successful encode drops every entry this round did not use, so deleted or replaced
      // frames cannot linger as stale cache data.
      for (const entry of [...lru.keys()]) if (entry.stamp !== round) drop(entry);
      return out;
    } catch (error) {
      clear();
      throw error;
    }
  }
  return { encode, clear };
}
