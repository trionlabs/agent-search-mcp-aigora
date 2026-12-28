// Provisional AD-410 / AD-411 — Browser-Safe Universal Celo x402 v1/v2 Core & ERC-8004 Catalog Payee Verification.
// STRICTLY ZERO node:* imports and ZERO Node global binary buffer APIs so browsers can import this via @aigora/sdk/direct.
// Supports:
// - x402 v2: HTTP 402 + `PAYMENT-REQUIRED` header (extracting `extensions['aigora-delivery']` + `extensions.bazaar`),
//   `PAYMENT-SIGNATURE` header, `PAYMENT-RESPONSE` receipt
// - x402 v1: HTTP 402 + JSON body (`x402Version === 1`, `network: 'celo' | 'celo-sepolia'`, `maxAmountRequired`),
//   `X-PAYMENT` header (base64 JSON), `X-PAYMENT-RESPONSE` receipt
// - Async jobs: HTTP 202 Accepted + same-origin HTTPS `Location` + bounded `Retry-After` polling (max 10 polls)
// - Browser transport: `redirect: 'error'`, `credentials: 'omit'`, `cache: 'no-store'`, streaming ReadableStream byte cap,
//   and HARD REJECT on `Access-Control-Allow-Credentials: true`
// - Catalog ERC-8004 payee binding check (`verifyCatalogServicePayee`): single-block rechecked `createDirectRegistrationReader`
//   + `tokenURI` JSON (<= 32 KiB, depth <= 4, `active !== false`, matching URL) -> HARD FAIL `payee_mismatch`.
import { getAddress } from 'viem';
import { isBlockedV4Literal } from './directAddressPolicy.js';
import { directData, directDigest } from './directConsumerData.js';
import { createDirectRegistrationReader } from './directSelection.js';
import { DYNAMIC_SERVICE_CONTRACT_V2, sanitizeLabelText } from './dynamicDescriptor.js';
import { CANONICAL_IDENTITY_REGISTRIES } from './receiptFeedback.js';
import {
  CELO_MAINNET_USDC,
  CELO_SEPOLIA_USDC,
  X402_ASSET_TRANSFER_METHOD,
  X402_SCHEME,
  createExactEvmPaymentPayload,
  decodePaymentRequired,
  decodePaymentResponse,
  encodePaymentSignature,
  findCeloX402Asset,
  selectCeloX402Offer,
  validateSettlement,
} from './x402.js';

export const STANDARD_X402_MAX_URL_LENGTH = DYNAMIC_SERVICE_CONTRACT_V2.MAX_URI_CHARS;
export const STANDARD_X402_MAX_REQUEST_BODY_BYTES = DYNAMIC_SERVICE_CONTRACT_V2.MAX_WIRE_BODY_BYTES;
export const STANDARD_X402_MAX_CHALLENGE_HEADER_BYTES = 32 * 1024;
export const STANDARD_X402_MAX_CHALLENGE_BODY_BYTES = 64 * 1024;
export const STANDARD_X402_TIER1_MAX_RESPONSE_BYTES = DYNAMIC_SERVICE_CONTRACT_V2.TIER1_MAX_RESPONSE_BYTES;
export const STANDARD_X402_TIER2_MAX_RESPONSE_BYTES = DYNAMIC_SERVICE_CONTRACT_V2.TIER2_MAX_RESPONSE_BYTES;

const DEFAULT_PROBE_TIMEOUT_MS = 30_000;
const DEFAULT_PAY_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_POLLS = 10;
const MIN_RETRY_AFTER_S = 1;
const MAX_RETRY_AFTER_S = 15;
const DEFAULT_RETRY_AFTER_S = 2;

const POSITIVE_ATOMIC_RE = /^[1-9]\d{0,11}$/;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const UINT256_DECIMAL_RE = /^(0|[1-9]\d{0,77})$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const BLOCK_HASH_RE = /^0x[\da-f]{64}$/i;
const ZERO_BLOCK_HASH_RE = /^0x0{64}$/i;
const AGENT_DOC_ID_RE = /^(42220|11142220)_(0x[\da-f]{40})_(0|[1-9]\d{0,77})$/;
const ALLOWED_METHODS = new Set(['GET', 'POST']);
const ALLOWED_CATALOG_TRANSPORTS = new Set(['web', 'rest', 'x402', 'http', 'https', '']);
const PROTOTYPE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const FORBIDDEN_HEADER_NAMES = new Set([
  'host', 'authorization', 'cookie', 'set-cookie', 'payment-signature', 'x-payment',
  'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer',
  'proxy-authorization', 'proxy-connection', 'x-forwarded-for', 'x-forwarded-host',
]);

const CELO_NETWORKS = Object.freeze({
  'eip155:42220': Object.freeze({ chainId: 42220, caip2: 'eip155:42220', usdc: CELO_MAINNET_USDC, defaultV1: 'celo' }),
  'eip155:11142220': Object.freeze({ chainId: 11142220, caip2: 'eip155:11142220', usdc: CELO_SEPOLIA_USDC, defaultV1: 'celo-sepolia' }),
  celo: Object.freeze({ chainId: 42220, caip2: 'eip155:42220', usdc: CELO_MAINNET_USDC, defaultV1: 'celo' }),
  'celo-sepolia': Object.freeze({ chainId: 11142220, caip2: 'eip155:11142220', usdc: CELO_SEPOLIA_USDC, defaultV1: 'celo-sepolia' }),
});

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_CHARS.length; i += 1) {
  B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;
}
B64_LOOKUP['-'.charCodeAt(0)] = 62;
B64_LOOKUP['_'.charCodeAt(0)] = 63;

const textEncoder = new TextEncoder();
const textDecoderFatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const textDecoderLossy = new TextDecoder('utf-8', { fatal: false });

/** @returns {never} */
function fail(code, extra = undefined) {
  const err = Object.assign(new Error(code), { code });
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  throw err;
}

function nowMonotonic() {
  return typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();
}

function utf8ByteLength(str) {
  return textEncoder.encode(str).byteLength;
}

/** Pure Uint8Array -> standard RFC 4648 base64 encoder (browser-safe, no call-stack limits). */
export function encodeBase64Bytes(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const len = view.length;
  if (len === 0) return '';
  const parts = [];
  for (let i = 0; i < len; i += 3) {
    const b0 = view[i];
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? view[i + 1] : 0;
    const b2 = has2 ? view[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    parts.push(
      B64_CHARS[(triple >>> 18) & 63],
      B64_CHARS[(triple >>> 12) & 63],
      has1 ? B64_CHARS[(triple >>> 6) & 63] : '=',
      has2 ? B64_CHARS[triple & 63] : '=',
    );
  }
  return parts.join('');
}

/** Pure standard/URL-safe base64 -> Uint8Array decoder (strict alphabet/padding validation). */
export function decodeBase64Bytes(raw) {
  if (typeof raw !== 'string') fail('invalid_base64');
  const trimmed = raw.trim();
  if (!trimmed) return new Uint8Array(0);
  if (trimmed.length % 4 === 1) fail('invalid_base64');
  const padMatch = /=+$/.exec(trimmed);
  const padLen = padMatch ? padMatch[0].length : 0;
  if (padLen > 2) fail('invalid_base64');
  const body = padLen > 0 ? trimmed.slice(0, -padLen) : trimmed;
  if (padLen > 0 && (trimmed.length % 4 !== 0)) fail('invalid_base64');
  const rem = body.length % 4;
  if (rem === 1) fail('invalid_base64');
  const outLen = Math.floor((body.length * 3) / 4);
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  let i = 0;
  const fullLen = body.length - rem;
  while (i < fullLen) {
    const c0 = body.charCodeAt(i);
    const c1 = body.charCodeAt(i + 1);
    const c2 = body.charCodeAt(i + 2);
    const c3 = body.charCodeAt(i + 3);
    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) fail('invalid_base64');
    const v0 = B64_LOOKUP[c0];
    const v1 = B64_LOOKUP[c1];
    const v2 = B64_LOOKUP[c2];
    const v3 = B64_LOOKUP[c3];
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) fail('invalid_base64');
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outIdx++] = (triple >>> 16) & 255;
    out[outIdx++] = (triple >>> 8) & 255;
    out[outIdx++] = triple & 255;
    i += 4;
  }
  if (rem === 2) {
    const c0 = body.charCodeAt(i);
    const c1 = body.charCodeAt(i + 1);
    if (c0 >= 128 || c1 >= 128) fail('invalid_base64');
    const v0 = B64_LOOKUP[c0];
    const v1 = B64_LOOKUP[c1];
    if (v0 < 0 || v1 < 0) fail('invalid_base64');
    out[outIdx++] = ((v0 << 2) | (v1 >>> 4)) & 255;
  } else if (rem === 3) {
    const c0 = body.charCodeAt(i);
    const c1 = body.charCodeAt(i + 1);
    const c2 = body.charCodeAt(i + 2);
    if (c0 >= 128 || c1 >= 128 || c2 >= 128) fail('invalid_base64');
    const v0 = B64_LOOKUP[c0];
    const v1 = B64_LOOKUP[c1];
    const v2 = B64_LOOKUP[c2];
    if (v0 < 0 || v1 < 0 || v2 < 0) fail('invalid_base64');
    out[outIdx++] = ((v0 << 2) | (v1 >>> 4)) & 255;
    out[outIdx++] = (((v1 & 15) << 4) | (v2 >>> 2)) & 255;
  }
  return out;
}

function encodeBase64Json(value) {
  return encodeBase64Bytes(textEncoder.encode(JSON.stringify(value)));
}

function decodeBase64Json(raw) {
  const bytes = decodeBase64Bytes(raw);
  const text = textDecoderFatal.decode(bytes);
  return JSON.parse(text, (key, val) => (PROTOTYPE_KEYS.has(key) ? undefined : val));
}

function concatUint8Arrays(chunks, totalLength) {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Pure browser-safe HTTPS URL validator reusing `isBlockedV4Literal` (`directAddressPolicy.js`).
 * Requires `https:`, no credentials, port `''` or `'443'`, length <= 2048, no control chars,
 * and rejects `localhost`, `.localhost`, `.local`, `.internal`, single-label hosts, IPv6 bracket literals,
 * and all non-public IPv4 literals.
 * @param {unknown} u
 * @returns {URL | null}
 */
export function assertPublicHttpsUrl(u) {
  if (typeof u !== 'string') return null;
  if (!u || u.length > STANDARD_X402_MAX_URL_LENGTH || u !== u.trim() || /[\x00-\x1f\x7f]/.test(u)) return null;
  let url;
  try {
    url = new URL(u);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (url.port && url.port !== '443') return null;
  if (url.hostname.startsWith('[') || url.hostname.includes(':')) return null;
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || !host.includes('.') || host === 'localhost' || host.endsWith('.localhost')
    || host.endsWith('.local') || host.endsWith('.internal')) {
    return null;
  }
  if (isBlockedV4Literal(host)) return null;
  return url;
}

function normalizeAddress(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const addr = getAddress(raw);
    return addr.toLowerCase() === ZERO_ADDRESS ? null : addr.toLowerCase();
  } catch {
    return null;
  }
}

function sameAddress(a, b) {
  const left = normalizeAddress(a);
  return left !== null && left === normalizeAddress(b);
}

function resolveCeloNetwork(rawNetwork, allowV1Aliases) {
  if (typeof rawNetwork !== 'string') return null;
  const trimmed = rawNetwork.trim().toLowerCase();
  if (!allowV1Aliases && !trimmed.startsWith('eip155:')) return null;
  return Object.hasOwn(CELO_NETWORKS, trimmed) ? CELO_NETWORKS[trimmed] : null;
}

function sanitizeHeaders(rawHeaders) {
  const clean = {};
  if (rawHeaders === undefined || rawHeaders === null) return clean;
  if (typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) fail('invalid_input');
  for (const [rawName, rawValue] of Object.entries(rawHeaders)) {
    const name = String(rawName).trim().toLowerCase();
    if (!name || !/^[a-z0-9-]+$/.test(name) || FORBIDDEN_HEADER_NAMES.has(name) || name.startsWith('proxy-')) {
      fail('invalid_input');
    }
    if (typeof rawValue !== 'string' || rawValue.length > 1024 || /[\0\r\n]/.test(rawValue)) {
      fail('invalid_input');
    }
    clean[name] = rawValue;
  }
  return clean;
}

function measureBodyContainerDepth(value, maxDepth) {
  const active = new Set();
  const visit = (item, depth) => {
    if (depth > maxDepth) return depth;
    if (!item || typeof item !== 'object') return depth;
    if (active.has(item)) return maxDepth + 1;
    active.add(item);
    let best = depth;
    const children = Array.isArray(item) ? item : Object.values(item);
    for (const child of children) {
      if (child && typeof child === 'object') {
        const next = visit(child, depth + 1);
        if (next > best) best = next;
        if (best > maxDepth) break;
      }
    }
    active.delete(item);
    return best;
  };
  return value && typeof value === 'object' ? visit(value, 1) : 0;
}

function serializeBody(method, body) {
  if (method === 'GET') {
    if (body !== undefined) fail('invalid_input');
    return undefined;
  }
  if (body === undefined) return undefined;
  if (measureBodyContainerDepth(body, DYNAMIC_SERVICE_CONTRACT_V2.MAX_WIRE_BODY_DEPTH + 1) > DYNAMIC_SERVICE_CONTRACT_V2.MAX_WIRE_BODY_DEPTH) {
    fail('invalid_input');
  }
  let encoded;
  try { encoded = JSON.stringify(body); } catch { fail('invalid_input'); }
  if (typeof encoded !== 'string') fail('invalid_input');
  if (utf8ByteLength(encoded) > STANDARD_X402_MAX_REQUEST_BODY_BYTES) fail('input_too_large');
  return encoded;
}

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? v.join(', ') : (v === undefined ? null : String(v));
    }
  }
  return null;
}

function hasUnsafeCorsCredentials(headers) {
  const raw = headerValue(headers, 'access-control-allow-credentials');
  if (typeof raw !== 'string') return false;
  return raw.split(',').some(part => part.trim().toLowerCase() === 'true');
}

/**
 * Read a Fetch Response body strictly bounded to `maxBytes` via `ReadableStream` with early cancellation.
 * When `userSignal` is explicitly supplied (`AbortSignal | null`), distinguishes outer user abort (`request_aborted`)
 * from transport/deadline timeout (`challenge_transport_failed`).
 */
export async function readBoundedStreamBody(response, maxBytes, signal = undefined, userSignal = undefined) {
  const abortCode = () => {
    if (userSignal !== undefined) {
      return userSignal?.aborted ? 'request_aborted' : 'challenge_transport_failed';
    }
    return signal?.aborted ? 'request_aborted' : 'challenge_transport_failed';
  };
  const raceSignal = (promise) => {
    if (!signal) return promise;
    if (signal.aborted) {
      const code = abortCode();
      return Promise.reject(Object.assign(new Error(code), { code }));
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const code = abortCode();
        reject(Object.assign(new Error(code), { code }));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (res) => { signal.removeEventListener('abort', onAbort); resolve(res); },
        (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
      );
    });
  };
  const reader = response.body?.getReader?.();
  if (!reader) {
    let rawBytes;
    try {
      if (typeof response.arrayBuffer === 'function') {
        rawBytes = new Uint8Array(await raceSignal(response.arrayBuffer()));
      } else if (typeof response.text === 'function') {
        rawBytes = textEncoder.encode(await raceSignal(response.text()));
      } else {
        rawBytes = new Uint8Array(0);
      }
    } catch {
      fail(abortCode());
    }
    if (rawBytes.byteLength > maxBytes) {
      return { bytes: rawBytes.subarray(0, maxBytes), truncated: true };
    }
    return { bytes: rawBytes, truncated: false };
  }
  const chunks = [];
  let size = 0;
  let truncated = false;
  try {
    while (true) {
      if (signal?.aborted) {
        void reader.cancel().catch(() => {});
        fail(abortCode());
      }
      const { done, value } = await raceSignal(reader.read());
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      if (size + chunk.byteLength > maxBytes) {
        const remaining = maxBytes - size;
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        size = maxBytes;
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(chunk);
      size += chunk.byteLength;
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    if (error?.code === 'request_aborted' || error?.code === 'challenge_transport_failed') throw error;
    fail(abortCode());
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return { bytes: concatUint8Arrays(chunks, size), truncated };
}

function buildTimeoutSignal(deadline, outerSignal) {
  const remainingMs = deadline !== undefined
    ? Math.round(deadline - nowMonotonic())
    : DEFAULT_PROBE_TIMEOUT_MS;
  if (remainingMs <= 0) fail('challenge_transport_failed');
  const timeoutSignal = AbortSignal.timeout(Math.max(100, remainingMs));
  if (!outerSignal) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([timeoutSignal, outerSignal]);
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (outerSignal.aborted || timeoutSignal.aborted) controller.abort();
  else {
    outerSignal.addEventListener('abort', abort, { once: true });
    timeoutSignal.addEventListener('abort', abort, { once: true });
  }
  return controller.signal;
}

/**
 * Browser-safe x402 HTTPS transport enforcing:
 * - `assertPublicHttpsUrl`
 * - `redirect: 'error'`, `credentials: 'omit'`, `cache: 'no-store'`
 * - streaming `ReadableStream` response byte cap (256 KiB Tier 2 / 1 MiB Tier 1)
 * - HARD REJECT (`unsafe_cors_credentials`) if `Access-Control-Allow-Credentials: true` (case-insensitive)
 * @param {{ fetchImpl?: typeof fetch, tier?: 1 | 2, maxResponseBytes?: number }} [opts]
 */
export function createBrowserX402Transport({
  fetchImpl = globalThis.fetch,
  tier = 2,
  maxResponseBytes = undefined,
} = {}) {
  if (typeof fetchImpl !== 'function') fail('fetch_unavailable');
  const tierCeiling = tier === 1
    ? STANDARD_X402_TIER1_MAX_RESPONSE_BYTES
    : STANDARD_X402_TIER2_MAX_RESPONSE_BYTES;
  const defaultCap = Number.isSafeInteger(maxResponseBytes) && maxResponseBytes > 0
    ? Math.min(maxResponseBytes, tierCeiling)
    : tierCeiling;

  /**
   * @param {{
   *   url: string,
   *   method: string,
   *   headers?: Record<string, string>,
   *   body?: string,
   *   signal?: AbortSignal,
   *   deadline?: number,
   *   maxResponseBytes?: number,
   *   allowTruncate?: boolean,
   *   rejectCorsCredentials?: boolean,
   * }} req
   */
  async function sendHttps({
    url,
    method,
    headers = {},
    body = undefined,
    signal = undefined,
    deadline = undefined,
    maxResponseBytes: requestCap = undefined,
    allowTruncate = false,
    rejectCorsCredentials = true,
  }) {
    const parsed = assertPublicHttpsUrl(url);
    if (!parsed) fail('unsafe_target');
    if (signal?.aborted) fail('request_aborted');

    const cap = Number.isSafeInteger(requestCap) && requestCap > 0
      ? Math.min(requestCap, defaultCap)
      : defaultCap;
    const combinedSignal = buildTimeoutSignal(deadline, signal);

    let response;
    try {
      response = await fetchImpl(parsed.href, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal: combinedSignal,
      });
    } catch {
      if (signal?.aborted) fail('request_aborted');
      fail('challenge_transport_failed');
    }

    if (!response || typeof response.status !== 'number') fail('challenge_transport_failed');
    if (response.redirected || response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      void response.body?.cancel?.().catch(() => {});
      fail('unsafe_redirect');
    }
    if (typeof response.url === 'string' && response.url) {
      const respParsed = assertPublicHttpsUrl(response.url);
      if (!respParsed || respParsed.origin !== parsed.origin) {
        void response.body?.cancel?.().catch(() => {});
        fail('unsafe_redirect');
      }
    }
    if (rejectCorsCredentials !== false && hasUnsafeCorsCredentials(response.headers)) {
      void response.body?.cancel?.().catch(() => {});
      fail('unsafe_cors_credentials');
    }

    const declaredLength = headerValue(response.headers, 'content-length');
    if (!allowTruncate && declaredLength !== null) {
      const trimmedLen = declaredLength.trim();
      if (!/^\d+$/.test(trimmedLen) || Number(trimmedLen) > cap) {
        void response.body?.cancel?.().catch(() => {});
        fail('response_too_large');
      }
    }

    const { bytes, truncated } = await readBoundedStreamBody(
      response,
      allowTruncate ? cap : cap + 1,
      combinedSignal,
      signal ?? null,
    );
    if (!allowTruncate && (truncated || bytes.byteLength > cap)) fail('response_too_large');
    return {
      status: response.status,
      headers: response.headers,
      bodyBytes: bytes,
      truncated,
    };
  }

  return Object.freeze({ sendHttps, defaultMaxResponseBytes: defaultCap });
}

/** @param {any} transport @param {typeof fetch | undefined} fetchImpl @param {1 | 2} [tier] */
function resolveTransport(transport, fetchImpl, tier = 2) {
  if (typeof transport === 'function') return transport;
  if (transport && typeof transport.sendHttps === 'function') return transport.sendHttps;
  return createBrowserX402Transport({ fetchImpl: fetchImpl ?? globalThis.fetch, tier }).sendHttps;
}

function parsePaymentReceipt(headers, quote, expectedPayer) {
  const rawHeader = headerValue(headers, 'payment-response') ?? headerValue(headers, 'x-payment-response');
  if (!rawHeader || rawHeader.length > STANDARD_X402_MAX_CHALLENGE_HEADER_BYTES) {
    return { settled: false, txHash: null };
  }
  let decoded;
  try {
    decoded = decodePaymentResponse(rawHeader);
  } catch {
    try {
      decoded = decodeBase64Json(rawHeader);
    } catch {
      return { settled: false, txHash: null };
    }
  }
  if (!decoded || typeof decoded !== 'object') return { settled: false, txHash: null };
  const mappedNet = resolveCeloNetwork(decoded.network, true);
  const normalizedSettlement = mappedNet ? { ...decoded, network: mappedNet.caip2 } : decoded;
  const checked = validateSettlement(
    normalizedSettlement,
    { network: quote.network, amount: quote.amount },
    expectedPayer,
  );
  if (!checked.ok) return { settled: false, txHash: null };
  for (const field of ['payTo', 'recipient']) {
    if (decoded[field] !== undefined && !sameAddress(decoded[field], quote.payTo)) {
      return { settled: false, txHash: null };
    }
  }
  const txHash = TX_HASH_RE.test(String(decoded.transaction ?? '')) ? String(decoded.transaction).toLowerCase() : null;
  return { settled: txHash !== null, txHash };
}

function parseRetryAfterSeconds(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return DEFAULT_RETRY_AFTER_S;
  if (/^\d+$/.test(raw.trim())) {
    const secs = Number(raw.trim());
    return Math.max(MIN_RETRY_AFTER_S, Math.min(MAX_RETRY_AFTER_S, secs));
  }
  return DEFAULT_RETRY_AFTER_S;
}

function abortableSleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('request_aborted'), { code: 'request_aborted' }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(undefined);
    }, ms);
    if (typeof timer === 'object' && timer !== null && typeof timer.unref === 'function') {
      timer.unref();
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('request_aborted'), { code: 'request_aborted' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function matchChallengeEntry(entry, { allowV1, expectedChainId }) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.scheme !== X402_SCHEME) return null;
  const net = resolveCeloNetwork(entry.network, allowV1);
  if (!net) return null;
  if (expectedChainId !== undefined && net.chainId !== expectedChainId) return null;
  if (!normalizeAddress(entry.asset)) return null;
  const assetInfo = findCeloX402Asset(net.chainId, entry.asset);
  if (!assetInfo) return null;
  const payTo = normalizeAddress(entry.payTo);
  if (!payTo) return null;
  const rawAmount = allowV1 ? entry.maxAmountRequired : entry.amount;
  const amount = String(rawAmount ?? '');
  if (!POSITIVE_ATOMIC_RE.test(amount)) return null;
  const transferMethod = entry.extra?.assetTransferMethod ?? X402_ASSET_TRANSFER_METHOD;
  if (transferMethod !== X402_ASSET_TRANSFER_METHOD) return null;
  const tokenName = allowV1 ? (entry.extra?.name ?? assetInfo.eip712Name) : entry.extra?.name;
  const tokenVersion = allowV1 ? (entry.extra?.version ?? assetInfo.eip712Version) : entry.extra?.version;
  if (tokenName !== assetInfo.eip712Name || tokenVersion !== assetInfo.eip712Version) return null;
  if (!Number.isSafeInteger(entry.maxTimeoutSeconds) || entry.maxTimeoutSeconds < 1 || entry.maxTimeoutSeconds > 600) {
    return null;
  }
  return { net, assetInfo, payTo, amount };
}

function extractAigoraDelivery(rawExtensions) {
  if (!rawExtensions || typeof rawExtensions !== 'object' || Array.isArray(rawExtensions)) return null;
  const ext = rawExtensions['aigora-delivery'];
  const info = ext && typeof ext === 'object' && !Array.isArray(ext) ? ext.info : null;
  if (!info || typeof info !== 'object' || Array.isArray(info)) return null;
  if (info.confirmation !== 'canonical_receipt' || info.finality !== 'pending') return null;
  if (!Number.isSafeInteger(info.resultRetentionSeconds) || info.resultRetentionSeconds <= 0) return null;
  return {
    confirmation: 'canonical_receipt',
    finality: 'pending',
    resultRetentionSeconds: info.resultRetentionSeconds,
  };
}

function extractBazaarExtension(rawExtensions) {
  if (!rawExtensions || typeof rawExtensions !== 'object' || Array.isArray(rawExtensions)) return null;
  const bazaar = rawExtensions.bazaar;
  if (!bazaar || typeof bazaar !== 'object' || Array.isArray(bazaar)) return null;
  try {
    return directData(bazaar, STANDARD_X402_MAX_CHALLENGE_HEADER_BYTES, 12);
  } catch {
    return null;
  }
}

function extractV1OutputSchema(entry) {
  if (!entry || typeof entry !== 'object' || !entry.outputSchema || typeof entry.outputSchema !== 'object' || Array.isArray(entry.outputSchema)) {
    return null;
  }
  try {
    return directData(entry.outputSchema, STANDARD_X402_MAX_CHALLENGE_HEADER_BYTES, 10);
  } catch {
    return null;
  }
}

/**
 * Browser-safe x402 v1/v2 probe over an injectable HTTPS transport.
 * Extracts `extensions['aigora-delivery']` (Tier 1 detection) + `extensions.bazaar` alongside x402 v1/v2 quote in one 402 probe.
 * @param {{
 *   url: string,
 *   method?: string,
 *   body?: unknown,
 *   headers?: Record<string, string>,
 *   chainId?: number,
 *   preferredAsset?: string,
 *   balancesByAsset?: Record<string, string | bigint>,
 *   transport?: { sendHttps: Function } | Function,
 *   fetchImpl?: typeof fetch,
 *   validateUrl?: (u: string) => URL | null,
 *   signal?: AbortSignal,
 *   now?: () => number,
 *   timeoutMs?: number,
 * }} opts
 */
export async function probeStandardX402Core({
  url,
  method = 'POST',
  body = undefined,
  headers = undefined,
  chainId = undefined,
  preferredAsset = undefined,
  balancesByAsset = undefined,
  transport = undefined,
  fetchImpl = undefined,
  validateUrl = assertPublicHttpsUrl,
  signal = undefined,
  now = Date.now,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
}) {
  const normMethod = String(method ?? 'POST').toUpperCase();
  if (!ALLOWED_METHODS.has(normMethod)) fail('invalid_method');
  if (typeof url !== 'string' || url.length > STANDARD_X402_MAX_URL_LENGTH) fail('unsafe_target');
  const parsedUrl = validateUrl(url);
  if (!parsedUrl) fail('unsafe_target');
  const safeHeaders = sanitizeHeaders(headers);
  const serializedBody = serializeBody(normMethod, body);
  if (serializedBody !== undefined) safeHeaders['content-type'] = 'application/json';
  const deadline = nowMonotonic() + Math.max(1_000, Math.min(60_000, Number(timeoutMs) || DEFAULT_PROBE_TIMEOUT_MS));
  const sendHttps = resolveTransport(transport, fetchImpl, 2);

  const resp = await sendHttps({
    url: parsedUrl.href,
    method: normMethod,
    headers: safeHeaders,
    body: serializedBody,
    signal,
    deadline,
    maxResponseBytes: STANDARD_X402_MAX_CHALLENGE_BODY_BYTES,
    allowTruncate: false,
    rejectCorsCredentials: true,
  });

  if (resp.status >= 200 && resp.status < 300) fail('payment_not_required');
  if (resp.status !== 402) fail('challenge_unavailable');

  // 1. Try x402 v2 (`PAYMENT-REQUIRED` header).
  const paymentRequiredHeader = headerValue(resp.headers, 'payment-required');
  if (paymentRequiredHeader) {
    if (paymentRequiredHeader.length > STANDARD_X402_MAX_CHALLENGE_HEADER_BYTES) fail('challenge_invalid');
    let decoded;
    try { decoded = decodePaymentRequired(paymentRequiredHeader); } catch { fail('challenge_invalid'); }
    if (!decoded || decoded.x402Version !== 2 || !Array.isArray(decoded.accepts) || decoded.accepts.length === 0) {
      fail('challenge_invalid');
    }
    const resourceUrl = decoded.resource?.url ?? parsedUrl.href;
    const parsedResource = validateUrl(resourceUrl);
    if (!parsedResource || parsedResource.origin !== parsedUrl.origin) fail('challenge_mismatch');

    const matches = [];
    for (const entry of decoded.accepts) {
      const matched = matchChallengeEntry(entry, { allowV1: false, expectedChainId: chainId });
      if (matched) matches.push({ entry, ...matched });
    }
    const chosen = selectCeloX402Offer(matches, { preferredAsset, balancesByAsset });
    if ('code' in chosen) fail(chosen.code);
    const { entry, net, assetInfo, payTo, amount } = chosen.selected;
    const acceptedAssets = chosen.ordered.map((o) => ({
      symbol: o.assetInfo.symbol,
      asset: o.assetInfo.address,
      amount: o.amount,
    }));
    const quotedAtMs = now();
    const aigoraDelivery = extractAigoraDelivery(decoded.extensions);
    const bazaar = extractBazaarExtension(decoded.extensions);
    const tier = aigoraDelivery ? 1 : 2;
    return {
      protocolVersion: 2,
      tier,
      supportsAigoraDelivery: aigoraDelivery !== null,
      deliveryPolicy: aigoraDelivery ? 'canonical_receipt' : 'standard_x402',
      aigoraDelivery,
      bazaar,
      extensions: { aigoraDelivery, bazaar },
      network: net.caip2,
      v1Network: undefined,
      chainId: net.chainId,
      asset: assetInfo.address,
      assetSymbol: assetInfo.symbol,
      acceptedAssets,
      payTo,
      amount,
      maxTimeoutSeconds: entry.maxTimeoutSeconds,
      requestUrl: parsedUrl.href,
      resourceUrl: parsedResource.href,
      description: typeof decoded.resource?.description === 'string' ? sanitizeLabelText(decoded.resource.description, 512) : '',
      mimeType: typeof decoded.resource?.mimeType === 'string' ? decoded.resource.mimeType.slice(0, 128) : 'application/json',
      rawChallenge: decoded,
      requirement: entry,
      quotedAtMs,
      expiresAt: Math.floor(quotedAtMs / 1000) + Math.min(600, entry.maxTimeoutSeconds),
    };
  }

  // 2. Try x402 v1 (JSON body with `x402Version === 1`).
  const bodyBytes = resp.bodyBytes ?? resp.bodyBuffer;
  let parsedBody;
  try {
    const rawText = typeof bodyBytes === 'string'
      ? bodyBytes
      : textDecoderFatal.decode(bodyBytes instanceof Uint8Array ? bodyBytes : new Uint8Array(bodyBytes ?? 0));
    parsedBody = JSON.parse(rawText, (key, val) => (PROTOTYPE_KEYS.has(key) ? undefined : val));
  } catch {
    fail('challenge_invalid');
  }
  if (!parsedBody || typeof parsedBody !== 'object' || parsedBody.x402Version !== 1
    || !Array.isArray(parsedBody.accepts) || parsedBody.accepts.length === 0) {
    fail('challenge_invalid');
  }
  const matches = [];
  for (const entry of parsedBody.accepts) {
    const matched = matchChallengeEntry(entry, { allowV1: true, expectedChainId: chainId });
    if (matched) matches.push({ entry, ...matched });
  }
  const chosenV1 = selectCeloX402Offer(matches, { preferredAsset, balancesByAsset });
  if ('code' in chosenV1) fail(chosenV1.code);
  const { entry, net, assetInfo, payTo, amount } = chosenV1.selected;
  const acceptedAssets = chosenV1.ordered.map((o) => ({
    symbol: o.assetInfo.symbol,
    asset: o.assetInfo.address,
    amount: o.amount,
  }));
  const resourceUrl = typeof entry.resource === 'string' && entry.resource.trim() ? entry.resource.trim() : parsedUrl.href;
  const parsedResource = validateUrl(resourceUrl);
  if (!parsedResource || parsedResource.origin !== parsedUrl.origin) fail('challenge_mismatch');
  const quotedAtMs = now();
  const v1Schema = extractV1OutputSchema(entry);
  return {
    protocolVersion: 1,
    tier: 2,
    supportsAigoraDelivery: false,
    deliveryPolicy: 'standard_x402',
    aigoraDelivery: null,
    bazaar: v1Schema,
    extensions: { aigoraDelivery: null, bazaar: v1Schema },
    network: net.caip2,
    v1Network: typeof entry.network === 'string' ? entry.network.trim() : net.defaultV1,
    chainId: net.chainId,
    asset: assetInfo.address,
    assetSymbol: assetInfo.symbol,
    acceptedAssets,
    payTo,
    amount,
    maxTimeoutSeconds: entry.maxTimeoutSeconds,
    requestUrl: parsedUrl.href,
    resourceUrl: parsedResource.href,
    description: typeof entry.description === 'string' ? sanitizeLabelText(entry.description, 512) : '',
    mimeType: typeof entry.mimeType === 'string' ? entry.mimeType.slice(0, 128) : 'application/json',
    rawChallenge: parsedBody,
    requirement: entry,
    quotedAtMs,
    expiresAt: Math.floor(quotedAtMs / 1000) + Math.min(600, entry.maxTimeoutSeconds),
  };
}

/**
 * Browser-safe x402 v1/v2 payment over an injectable HTTPS transport.
 * Signs EIP-3009 TransferWithAuthorization, verifies settlement receipts, and polls HTTP 202 same-origin HTTPS Locations.
 * @param {{
 *   quote: any,
 *   method?: string,
 *   body?: unknown,
 *   headers?: Record<string, string>,
 *   signer: { address: string, signTypedData: (typedData: any) => Promise<string> },
 *   tier?: 1 | 2,
 *   transport?: { sendHttps: Function } | Function,
 *   fetchImpl?: typeof fetch,
 *   validateUrl?: (u: string) => URL | null,
 *   signal?: AbortSignal,
 *   now?: () => number,
 *   timeoutMs?: number,
 *   maxPolls?: number,
 *   maxResponseBytes?: number,
 *   sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>,
 * }} opts
 */
export async function payStandardX402Core({
  quote,
  method = 'POST',
  body = undefined,
  headers = undefined,
  signer,
  tier = 2,
  transport = undefined,
  fetchImpl = undefined,
  validateUrl = assertPublicHttpsUrl,
  signal = undefined,
  now = Date.now,
  timeoutMs = DEFAULT_PAY_TIMEOUT_MS,
  maxPolls = DEFAULT_MAX_POLLS,
  maxResponseBytes = undefined,
  sleepImpl = abortableSleep,
}) {
  if (!quote || (quote.protocolVersion !== 1 && quote.protocolVersion !== 2)) fail('challenge_invalid');
  if (!Number.isSafeInteger(quote.maxTimeoutSeconds) || quote.maxTimeoutSeconds < 1 || quote.maxTimeoutSeconds > 600) {
    fail('challenge_invalid');
  }
  const quoteNet = resolveCeloNetwork(quote.network, false);
  const quoteAsset = quoteNet ? findCeloX402Asset(quoteNet.chainId, quote.asset) : null;
  const quotePayTo = normalizeAddress(quote.payTo);
  const quoteAmount = String(quote.amount ?? '');
  if (!quoteNet || quote.chainId !== quoteNet.chainId || !quoteAsset
    || !quotePayTo || !POSITIVE_ATOMIC_RE.test(quoteAmount)) {
    fail('challenge_invalid');
  }
  if (quote.protocolVersion === 2) {
    const rechecked = matchChallengeEntry(quote.requirement, { allowV1: false, expectedChainId: quoteNet.chainId });
    if (!rechecked || rechecked.net.caip2 !== quoteNet.caip2
      || !sameAddress(rechecked.assetInfo.address, quoteAsset.address)
      || rechecked.payTo !== quotePayTo
      || rechecked.amount !== quoteAmount || quote.requirement.maxTimeoutSeconds !== quote.maxTimeoutSeconds) {
      fail('challenge_invalid');
    }
  } else if (quote.requirement !== undefined) {
    const rechecked = matchChallengeEntry(quote.requirement, { allowV1: true, expectedChainId: quoteNet.chainId });
    if (!rechecked || rechecked.net.caip2 !== quoteNet.caip2
      || !sameAddress(rechecked.assetInfo.address, quoteAsset.address)
      || rechecked.payTo !== quotePayTo
      || rechecked.amount !== quoteAmount || quote.requirement.maxTimeoutSeconds !== quote.maxTimeoutSeconds) {
      fail('challenge_invalid');
    }
  }
  if (!signer?.address || typeof signer?.signTypedData !== 'function') fail('signer_unavailable');
  const normMethod = String(method ?? 'POST').toUpperCase();
  if (!ALLOWED_METHODS.has(normMethod)) fail('invalid_method');
  if (typeof quote.resourceUrl !== 'string' || quote.resourceUrl.length > STANDARD_X402_MAX_URL_LENGTH) fail('unsafe_target');
  const parsedResource = validateUrl(quote.resourceUrl);
  if (!parsedResource) fail('unsafe_target');
  const rawRequestUrl = typeof quote.requestUrl === 'string' && quote.requestUrl ? quote.requestUrl : quote.resourceUrl;
  if (rawRequestUrl.length > STANDARD_X402_MAX_URL_LENGTH) fail('unsafe_target');
  const parsedRequestUrl = validateUrl(rawRequestUrl);
  if (!parsedRequestUrl || parsedRequestUrl.origin !== parsedResource.origin) {
    fail('unsafe_target');
  }
  const payerAddress = normalizeAddress(signer.address);
  if (!payerAddress) fail('signer_unavailable');
  if (sameAddress(payerAddress, quotePayTo)) fail('self_purchase');
  const safeHeaders = sanitizeHeaders(headers);
  const serializedBody = serializeBody(normMethod, body);
  if (serializedBody !== undefined) safeHeaders['content-type'] = 'application/json';
  if (signal?.aborted) fail('request_aborted');

  // Never allow untrusted seller extensions alone to raise payStandardX402Core's response cap above Tier 2 (256 KiB);
  // only an explicit trusted caller `tier: 1` opts into the 1 MiB ceiling.
  const effectiveTier = tier === 1 ? 1 : 2;
  const tierCeiling = effectiveTier === 1
    ? STANDARD_X402_TIER1_MAX_RESPONSE_BYTES
    : STANDARD_X402_TIER2_MAX_RESPONSE_BYTES;
  const responseCap = Number.isSafeInteger(maxResponseBytes) && maxResponseBytes > 0
    ? Math.min(maxResponseBytes, tierCeiling)
    : tierCeiling;
  const sendHttps = resolveTransport(transport, fetchImpl, effectiveTier);

  let signedPayload;
  let paymentHeaderName;
  let paymentHeaderValue;
  if (quote.protocolVersion === 2) {
    signedPayload = await createExactEvmPaymentPayload({
      paymentRequired: quote.rawChallenge,
      requirement: quote.requirement,
      signer,
    });
    paymentHeaderName = 'payment-signature';
    paymentHeaderValue = encodePaymentSignature(signedPayload);
  } else {
    const syntheticV2Requirement = {
      scheme: X402_SCHEME,
      network: quoteNet.caip2,
      asset: quoteAsset.address,
      amount: quoteAmount,
      payTo: quotePayTo,
      maxTimeoutSeconds: quote.maxTimeoutSeconds,
      extra: {
        name: quote.requirement?.extra?.name ?? quoteAsset.eip712Name,
        version: quote.requirement?.extra?.version ?? quoteAsset.eip712Version,
        assetTransferMethod: X402_ASSET_TRANSFER_METHOD,
      },
    };
    const syntheticV2Challenge = {
      x402Version: 2,
      resource: { url: parsedResource.href, description: quote.description, mimeType: quote.mimeType },
      accepts: [syntheticV2Requirement],
    };
    signedPayload = await createExactEvmPaymentPayload({
      paymentRequired: syntheticV2Challenge,
      requirement: syntheticV2Requirement,
      signer,
    });
    const v1Wire = {
      x402Version: 1,
      scheme: X402_SCHEME,
      network: quote.v1Network ?? (quoteNet.chainId === 42220 ? 'celo' : 'celo-sepolia'),
      payload: signedPayload.payload,
    };
    paymentHeaderName = 'x-payment';
    paymentHeaderValue = encodeBase64Json(v1Wire);
  }

  const auth = /** @type {Record<string, unknown>} */ (signedPayload?.payload?.authorization ?? {});
  const authorization = {
    nonce: String(auth.nonce ?? ''),
    validAfter: String(auth.validAfter ?? '0'),
    validBefore: String(auth.validBefore ?? '0'),
  };
  const validBeforeSec = Number(auth.validBefore);
  const remainingAuthMs = Number.isFinite(validBeforeSec) && validBeforeSec > 0
    ? (validBeforeSec - Math.floor(now() / 1000)) * 1000
    : Infinity;
  if (remainingAuthMs <= 0) fail('authorization_expired');
  const boundedTimeoutMs = Math.max(5_000, Math.min(Number(timeoutMs) || DEFAULT_PAY_TIMEOUT_MS, quote.maxTimeoutSeconds * 1000, remainingAuthMs));
  const deadline = nowMonotonic() + boundedTimeoutMs;

  // Post-signature dispatch: never discard a paid response/receipt due to ACAC headers,
  // and always attach paymentAttempted + authorization metadata if the transport throws.
  let resp;
  try {
    resp = await sendHttps({
      url: parsedRequestUrl.href,
      method: normMethod,
      headers: { ...safeHeaders, [paymentHeaderName]: paymentHeaderValue },
      body: serializedBody,
      signal,
      deadline,
      maxResponseBytes: responseCap,
      allowTruncate: true,
      rejectCorsCredentials: false,
    });
  } catch (error) {
    if (error && typeof error === 'object') {
      Object.assign(error, {
        paymentAttempted: true,
        payment: 'unknown',
        paymentTransactionHash: null,
        authorization,
      });
    }
    throw error;
  }

  let receipt = parsePaymentReceipt(resp.headers, quote, payerAddress);
  let polls = 0;
  let currentUrl = parsedRequestUrl.href;
  const pollLimit = Math.max(0, Math.min(DEFAULT_MAX_POLLS, Number.isSafeInteger(maxPolls) ? maxPolls : DEFAULT_MAX_POLLS));

  while (resp.status === 202 && polls < pollLimit) {
    const location = headerValue(resp.headers, 'location');
    if (!location) break;
    try {
      let pollUrl;
      try { pollUrl = new URL(location, currentUrl); } catch { fail('unsafe_redirect'); }
      const vettedPollUrl = validateUrl(pollUrl.href);
      if (!vettedPollUrl || vettedPollUrl.origin !== parsedResource.origin) fail('unsafe_redirect');

      const remainingMs = deadline - nowMonotonic();
      if (remainingMs <= 0) break;
      const waitMs = Math.min(parseRetryAfterSeconds(headerValue(resp.headers, 'retry-after')) * 1000, remainingMs);
      await sleepImpl(waitMs, signal);
      if (nowMonotonic() >= deadline) break;

      polls += 1;
      resp = await sendHttps({
        url: vettedPollUrl.href,
        method: 'GET',
        headers: { accept: 'application/json, text/plain;q=0.9, */*;q=0.1' },
        body: undefined,
        signal,
        deadline,
        maxResponseBytes: responseCap,
        allowTruncate: true,
        rejectCorsCredentials: false,
      });
      currentUrl = vettedPollUrl.href;
      if (!receipt.settled) {
        const nextReceipt = parsePaymentReceipt(resp.headers, quote, payerAddress);
        if (nextReceipt.settled) receipt = nextReceipt;
      }
    } catch (error) {
      if (error && typeof error === 'object') {
        Object.assign(error, {
          paymentAttempted: true,
          payment: receipt.settled ? 'settled' : 'unknown',
          paymentTransactionHash: receipt.txHash,
          authorization,
        });
      }
      throw error;
    }
  }

  const contentType = (headerValue(resp.headers, 'content-type') ?? quote.mimeType ?? 'application/octet-stream').split(';')[0].trim().toLowerCase();
  const rawBytes = resp.bodyBytes ?? resp.bodyBuffer ?? new Uint8Array(0);
  const bodyText = typeof rawBytes === 'string'
    ? rawBytes
    : textDecoderLossy.decode(rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes));
  const delivered = resp.status >= 200 && resp.status < 300 && resp.status !== 202;
  const pending = resp.status === 202;
  let pendingPollUrl = null;
  let retryAfterSeconds = null;
  if (pending) {
    pendingPollUrl = currentUrl;
    const rawPendingLocation = headerValue(resp.headers, 'location');
    if (rawPendingLocation) {
      try {
        const resolvedPending = new URL(rawPendingLocation, currentUrl);
        const vettedPending = validateUrl(resolvedPending.href);
        if (vettedPending && vettedPending.origin === parsedResource.origin) {
          pendingPollUrl = vettedPending.href;
        }
      } catch { /* keep currentUrl */ }
    }
    retryAfterSeconds = parseRetryAfterSeconds(headerValue(resp.headers, 'retry-after'));
  }
  return {
    ok: delivered,
    httpStatus: resp.status,
    state: delivered ? 'delivered' : pending ? 'paid_pending' : 'failed',
    payment: receipt.settled ? 'settled' : 'unknown',
    paymentTransactionHash: receipt.txHash,
    authorization,
    protocolVersion: quote.protocolVersion,
    mimeType: contentType,
    bodyText,
    truncatedBody: Boolean(resp.truncated),
    polls,
    pollUrl: pendingPollUrl,
    retryAfterSeconds,
  };
}

function parseBoundedTokenMetadata(text) {
  const maxBytes = DYNAMIC_SERVICE_CONTRACT_V2.TOKEN_URI_MAX_BYTES;
  const maxDepth = DYNAMIC_SERVICE_CONTRACT_V2.TOKEN_URI_MAX_DEPTH;
  if (typeof text !== 'string' || !text || text.length > maxBytes || utf8ByteLength(text) > maxBytes) {
    return null;
  }
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === '{' || ch === '[') {
      depth += 1;
      if (depth > maxDepth) return null;
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth < 0) return null;
    }
  }
  try {
    const parsed = JSON.parse(text, (key, val) => (PROTOTYPE_KEYS.has(key) ? undefined : val));
    // Container depth is already bounded <= maxDepth (4) by the pre-scan above; pass maxDepth + 1 so primitive leaves inside depth-4 containers (e.g. OASF services[].skills[]) pass directData.
    const bounded = directData(parsed, maxBytes, maxDepth + 1);
    return bounded && typeof bounded === 'object' && !Array.isArray(bounded) ? bounded : null;
  } catch {
    return null;
  }
}

/**
 * Pure shared catalog ERC-8004 on-chain payee verification helper (browser & Node).
 * Runs single-block rechecked `createDirectRegistrationReader`, verifies `tokenURI` JSON
 * (`<= 32 KiB`, `depth <= 4`, `active !== false`, matching service URL + HTTP/x402 transport),
 * computes `expectedPayee = reg.agentWallet ?? reg.owner`, and HARD FAILS (`payee_mismatch`)
 * when a live 402 `payTo` does not equal `expectedPayee`.
 * @param {{
 *   agentDocId: string,
 *   serviceUrl: string,
 *   payTo?: string,
 *   quote?: { payTo?: string },
 *   chain?: { chainId: number, identityRegistry: string },
 *   client?: any,
 *   readRegistration?: Function,
 *   readPublicDocument: Function,
 *   expectedOwner?: string,
 *   expectedAgentWallet?: string | null,
 *   validateUrl?: (u: string) => URL | null,
 *   cryptoImpl?: Crypto,
 *   now?: () => number,
 *   signal?: AbortSignal,
 *   requireX402Support?: boolean,
 * }} opts
 */
export async function verifyCatalogServicePayee({
  agentDocId,
  serviceUrl,
  payTo = undefined,
  quote = undefined,
  chain = undefined,
  client = undefined,
  readRegistration = undefined,
  readPublicDocument,
  expectedOwner = undefined,
  expectedAgentWallet = undefined,
  validateUrl = assertPublicHttpsUrl,
  cryptoImpl = globalThis.crypto,
  now = Date.now,
  signal = undefined,
  requireX402Support = false,
}) {
  if (typeof agentDocId !== 'string' || agentDocId.length > 160) fail('invalid_reference');
  const match = AGENT_DOC_ID_RE.exec(agentDocId);
  if (!match) fail('invalid_reference');
  const parsedChainId = Number(match[1]);
  const parsedRegistry = match[2];
  const parsedAgentId = match[3];
  if (!UINT256_DECIMAL_RE.test(parsedAgentId) || BigInt(parsedAgentId) >= 2n ** 256n) fail('invalid_reference');

  let resolvedChain;
  if (chain !== undefined) {
    const regAddr = normalizeAddress(chain?.identityRegistry);
    if (![42220, 11142220].includes(chain?.chainId) || !regAddr) fail('invalid_reference');
    if (chain.chainId !== parsedChainId || regAddr !== parsedRegistry) fail('invalid_reference');
    resolvedChain = { chainId: chain.chainId, identityRegistry: regAddr };
  } else {
    const canonicalRegistry = CANONICAL_IDENTITY_REGISTRIES[parsedChainId]?.toLowerCase();
    if (!canonicalRegistry || parsedRegistry !== canonicalRegistry) fail('invalid_reference');
    resolvedChain = { chainId: parsedChainId, identityRegistry: canonicalRegistry };
  }

  if (typeof serviceUrl !== 'string' || serviceUrl.length === 0 || serviceUrl.length > STANDARD_X402_MAX_URL_LENGTH
    || serviceUrl !== serviceUrl.trim() || /[\x00-\x20\x7f]/.test(serviceUrl)) {
    fail('unsupported');
  }
  const parsedServiceUrl = validateUrl(serviceUrl);
  if (!parsedServiceUrl || parsedServiceUrl.hash) fail('unsupported');

  if (typeof readPublicDocument !== 'function') fail('selection_unavailable');
  if (typeof cryptoImpl?.subtle?.digest !== 'function') fail('crypto_unavailable');

  let registrationReader = readRegistration;
  if (typeof registrationReader !== 'function') {
    if (!client) fail('selection_unavailable');
    registrationReader = createDirectRegistrationReader({ client, chain: resolvedChain, now });
  }

  const canonical = { ...resolvedChain, agentId: parsedAgentId };
  let reg;
  try {
    reg = await registrationReader(canonical, signal ? { signal } : undefined);
  } catch {
    if (signal?.aborted) fail('request_aborted');
    fail('selection_unavailable');
  }

  const regOwner = normalizeAddress(reg?.owner);
  const regAgentWallet = reg?.agentWallet === null ? null : normalizeAddress(reg?.agentWallet);
  if (!reg || reg.chainId !== resolvedChain.chainId || !sameAddress(reg.identityRegistry, resolvedChain.identityRegistry)
    || reg.agentId !== canonical.agentId || !regOwner
    || (reg.agentWallet !== null && !regAgentWallet)
    || typeof reg.blockNumber !== 'string' || !UINT256_DECIMAL_RE.test(reg.blockNumber) || BigInt(reg.blockNumber) >= 2n ** 256n
    || typeof reg.blockHash !== 'string' || !BLOCK_HASH_RE.test(reg.blockHash) || ZERO_BLOCK_HASH_RE.test(reg.blockHash)
    || !Number.isFinite(reg.observedAt) || now() - reg.observedAt < 0 || now() - reg.observedAt > 30_000
    || typeof reg.tokenURI !== 'string' || !reg.tokenURI || reg.tokenURI.length > 65536) {
    fail('selection_unavailable');
  }

  if (expectedOwner !== undefined && !sameAddress(regOwner, expectedOwner)) fail('stale');
  if (expectedAgentWallet !== undefined && expectedAgentWallet !== null && !sameAddress(regAgentWallet, expectedAgentWallet)) {
    fail('stale');
  }

  let doc;
  try {
    doc = await readPublicDocument({ uri: reg.tokenURI, kind: 'metadata' }, signal ? { signal } : undefined);
  } catch {
    if (signal?.aborted) fail('request_aborted');
    fail('selection_unavailable');
  }

  if (!doc || !['https', 'inline', 'cid-verified'].includes(doc.integrity)) fail('unsupported');
  if (!Number.isFinite(doc.fetchedAt) || now() - doc.fetchedAt < 0 || now() - doc.fetchedAt > 30_000
    || typeof doc.text !== 'string' || typeof doc.contentHash !== 'string' || !SHA256_HEX_RE.test(doc.contentHash)) {
    fail('selection_unavailable');
  }
  const computedHash = await directDigest(doc.text, cryptoImpl);
  if (doc.contentHash !== computedHash) fail('selection_unavailable');

  const metadata = parseBoundedTokenMetadata(doc.text);
  if (!metadata) fail('unsupported');
  if (metadata.active === false) fail('stale');
  if (metadata.x402Support === false || (requireX402Support && metadata.x402Support !== true)) fail('stale');

  // AD-077 dual read: canonical services[].endpoint vs legacy endpoints[].url.
  const canonicalServices = Array.isArray(metadata.services) && metadata.services.length > 0;
  const rawEntries = canonicalServices ? metadata.services : metadata.endpoints;
  if (!Array.isArray(rawEntries)) fail('unsupported');
  const entries = rawEntries.slice(0, 64);

  let matchedUrl = false;
  let matchedAllowedTransport = false;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rawEndpoint = canonicalServices ? entry.endpoint : entry.url;
    if (typeof rawEndpoint !== 'string') continue;
    const endpointStr = rawEndpoint.trim();
    if (!endpointStr) continue;
    let urlMatches = endpointStr === serviceUrl;
    if (!urlMatches) {
      const parsedEndpoint = validateUrl(endpointStr);
      if (parsedEndpoint && !parsedEndpoint.hash && parsedEndpoint.href === parsedServiceUrl.href) {
        urlMatches = true;
      }
    }
    if (!urlMatches) continue;
    matchedUrl = true;
    const proto = String((canonicalServices ? entry.name : (entry.type ?? entry.transport)) ?? '').trim().toLowerCase();
    if (ALLOWED_CATALOG_TRANSPORTS.has(proto)) {
      matchedAllowedTransport = true;
      break;
    }
  }

  if (matchedUrl && !matchedAllowedTransport) fail('unsupported');
  if (!matchedAllowedTransport) fail('stale');
  if (now() - reg.observedAt > 30_000) fail('selection_unavailable');

  const expectedPayee = regAgentWallet ?? regOwner;
  const payeeAssociation = regAgentWallet ? 'registered_agent_wallet' : 'registered_owner';
  const normalizedRegistration = {
    chainId: resolvedChain.chainId,
    identityRegistry: resolvedChain.identityRegistry,
    agentId: canonical.agentId,
    owner: regOwner,
    agentWallet: regAgentWallet,
    tokenURI: reg.tokenURI,
    blockNumber: reg.blockNumber,
    blockHash: reg.blockHash,
    observedAt: reg.observedAt,
  };

  const hasLivePayTo = payTo !== undefined || quote !== undefined;
  let verifiedPayTo = null;
  if (hasLivePayTo) {
    const rawLivePayTo = payTo !== undefined ? payTo : quote?.payTo;
    const actualPayTo = normalizeAddress(rawLivePayTo);
    if (!actualPayTo || actualPayTo !== expectedPayee) {
      fail('payee_mismatch', {
        expectedPayee,
        actualPayTo,
        payeeAssociation: 'mismatch',
        registration: normalizedRegistration,
      });
    }
    verifiedPayTo = actualPayTo;
  }

  return {
    ok: true,
    agentDocId,
    chainId: resolvedChain.chainId,
    identityRegistry: resolvedChain.identityRegistry,
    agentId: canonical.agentId,
    serviceUrl: parsedServiceUrl.href,
    expectedPayee,
    payToVerified: hasLivePayTo,
    payTo: hasLivePayTo ? verifiedPayTo : null,
    payeeAssociation,
    registration: normalizedRegistration,
    metadata: {
      active: metadata.active !== false,
      x402Support: metadata.x402Support === true,
      contentHash: doc.contentHash,
      fetchedAt: doc.fetchedAt,
      integrity: doc.integrity,
    },
  };
}
