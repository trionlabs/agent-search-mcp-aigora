import { expect, it } from 'vitest';
import { directData } from '../src/directConsumerData.js';
import { encodeDirectOperationInput, validateDirectOperationResult } from '../src/directOperations.js';

const binding = { service: 'extract', version: '1', path: '/extract' };
const input = { url: 'https://source.example.invalid/' };
const body = JSON.stringify({ ...input, request_id: 'boundary-1' });
const result = boundary => ({ url: input.url, final_url: input.url, title: null, markdown: 'ok',
  truncated: false, status_code: 200, engine: 'fetch', fetched_at: '2026-10-18T00:00:00.000Z', boundary });
const validate = value => validateDirectOperationResult(binding, body, value, { cryptoImpl: globalThis.crypto });
const nested = depth => { let value = null; while (--depth > 0) value = [value]; return value; };

it('copies plain and null-prototype data without retaining shared object references', async () => {
  const shared = Object.assign(Object.create(null), { value: [null, true, false, 1.5, -Number.MAX_SAFE_INTEGER, -0] });
  const value = { left: shared, right: shared };
  const copy = directData(value);
  expect(copy).toEqual({ left: { value: [null, true, false, 1.5, -9007199254740991, -0] },
    right: { value: [null, true, false, 1.5, -9007199254740991, -0] } });
  expect(Object.getPrototypeOf(copy.left)).toBe(Object.prototype);
  expect(copy.left).not.toBe(shared); expect(copy.left).not.toBe(copy.right);
  const output = result(value);
  expect(await validate(output)).toBe(output);
});

it.each([
  { name: 'undefined', make: () => undefined }, { name: 'bigint', make: () => 1n },
  { name: 'symbol', make: () => Symbol('value') }, { name: 'function', make: () => () => 1 },
  { name: 'NaN', make: () => NaN }, { name: 'infinity', make: () => Infinity },
  { name: 'unsafe number', make: () => Number.MAX_SAFE_INTEGER + 1 },
  { name: 'custom prototype', make: () => Object.create({ inherited: true }) },
  { name: 'boxed primitive', make: () => new Number(1) }, { name: 'sparse array', make: () => new Array(1) },
  { name: 'array property', make: () => Object.assign([], { extra: 1 }) },
  { name: 'array subclass', make: () => new (class extends Array {})() },
  { name: 'symbol key', make: () => ({ [Symbol('key')]: 1 }) },
  { name: 'hidden property', make: () => Object.defineProperty({}, 'hidden', { value: 1 }) },
  ...['__proto__', 'prototype', 'constructor'].map(key => ({ name: `reserved ${key}`, make: () => Object.fromEntries([[key, 1]]) })),
  { name: 'cycle', make: () => { const value = {}; value.self = value; return value; } },
])('rejects $name with the existing consumer and response errors', async ({ make }) => {
  const value = make();
  expect(() => directData(value)).toThrow(/^invalid_input$/);
  await expect(validate(result(value))).rejects.toThrow(/^invalid_response$/);
});

it('rejects accessors and toJSON without executing them at either boundary', async () => {
  let calls = 0;
  const run = () => { calls++; return input.url; };
  for (const value of [
    Object.defineProperty({}, 'url', { enumerable: true, get: run }),
    Object.defineProperty([null], '0', { enumerable: true, get: run }),
    { toJSON: run }, Object.create({ toJSON: run }),
  ]) {
    expect(() => directData(value)).toThrow(/^invalid_input$/);
    await expect(validate(result(value))).rejects.toThrow(/^invalid_response$/);
    expect(() => encodeDirectOperationInput(binding, value, 'boundary-1')).toThrow(/^invalid_input$/);
  }
  expect(calls).toBe(0);
});

it('preserves depth 16 for consumer data and depth 12 for operation responses', async () => {
  expect(directData(nested(16))).toEqual(nested(16));
  expect(() => directData(nested(17))).toThrow(/^invalid_input$/);
  expect(directData(nested(6), 32768, 6)).toEqual(nested(6));
  expect(() => directData(nested(7), 32768, 6)).toThrow(/^invalid_input$/);
  const allowed = result(nested(11)); // The response object adds one level.
  expect(await validate(allowed)).toBe(allowed);
  await expect(validate(result(nested(12)))).rejects.toThrow(/^invalid_response$/);
});

it.each([
  ['UTF-8 strings', 'é', 4], ['escaped strings', '"', 4], ['UTF-8 keys', { é: 0 }, 8],
])('counts serialized %s bytes, including quotes and keys', (_name, value, maximum) => {
  expect(directData(value, maximum)).toEqual(value);
  expect(() => directData(value, maximum - 1)).toThrow(/^input_too_large$/);
});

it('keeps the default consumer byte limit and maps operation size failures to invalid_response', async () => {
  expect(directData('a'.repeat(32766))).toHaveLength(32766);
  expect(() => directData('a'.repeat(32767))).toThrow(/^input_too_large$/);
  const output = result('');
  output.boundary = 'a'.repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(output)));
  expect(await validate(output)).toBe(output);
  output.boundary += 'a';
  await expect(validate(output)).rejects.toThrow(/^invalid_response$/);
});

it('counts container nodes toward the 10000-node limit', async () => {
  expect(directData(Array(9999).fill(0))).toHaveLength(9999);
  expect(() => directData(Array(10000).fill(0))).toThrow(/^invalid_input$/);
  const output = result(Array(9990).fill(0)); // Root, eight fields and the boundary array add ten nodes.
  expect(await validate(output)).toBe(output);
  output.boundary.push(0);
  await expect(validate(output)).rejects.toThrow(/^invalid_response$/);
});
