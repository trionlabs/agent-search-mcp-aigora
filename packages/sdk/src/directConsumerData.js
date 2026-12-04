// Bounded plain data at the client/model boundary. Never execute getters or toJSON.
const encoder = new TextEncoder();
export const dataBytes = value => encoder.encode(JSON.stringify(value)).byteLength;
export function directData(value, maximum = 32768, maximumDepth = 16) {
  let nodes = 0, units = 0;
  const active = new Set();
  const visit = (item, depth) => {
    if (++nodes > 10000 || depth > maximumDepth) throw new Error('invalid_input');
    if (typeof item === 'string') {
      if ((units += item.length) > maximum) throw new Error('input_too_large');
      return item;
    }
    if (item === null || typeof item === 'boolean') return item;
    if (typeof item === 'number' && Number.isFinite(item) && Math.abs(item) <= Number.MAX_SAFE_INTEGER) return item;
    if (!item || typeof item !== 'object' || active.has(item)) throw new Error('invalid_input');
    const array = Array.isArray(item), prototype = Object.getPrototypeOf(item), keys = Reflect.ownKeys(item);
    if (array ? prototype !== Array.prototype || keys.length !== item.length + 1 || item.length > 10000
      : prototype !== Object.prototype && prototype !== null) throw new Error('invalid_input');
    active.add(item);
    const read = key => {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Error('invalid_input');
      return visit(descriptor.value, depth + 1);
    };
    const out = array ? Array.from({ length: item.length }, (_, i) => read(String(i)))
      : Object.fromEntries(keys.map(key => {
        if (typeof key !== 'string' || ['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('invalid_input');
        if ((units += key.length) > maximum) throw new Error('input_too_large');
        return [key, read(key)];
      }));
    active.delete(item); return out;
  };
  const out = visit(value, 1);
  if (dataBytes(out) > maximum) throw new Error('input_too_large');
  return out;
}
export function canonicalDirectData(value) {
  const sort = item => Array.isArray(item) ? item.map(sort)
    : item && typeof item === 'object' ? Object.fromEntries(Object.keys(item).sort().map(key => [key, sort(item[key])])) : item;
  return JSON.stringify(sort(value));
}
export async function directDigest(value, cryptoImpl) {
  if (typeof cryptoImpl?.subtle?.digest !== 'function') throw new Error('crypto_unavailable');
  const bytes = await cryptoImpl.subtle.digest('SHA-256', encoder.encode(value));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}
