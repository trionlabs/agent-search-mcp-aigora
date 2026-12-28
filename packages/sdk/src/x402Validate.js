// Zero-dependency pure Node 7-check Celo USDC x402 endpoint validator (Provisional AD-410 @aigora/mcp@0.4.1).
// NEVER imports viem, @x402/*, or standardX402Buyer.js so bundled dist/cli.js stays lightweight with zero extra deps.
// Pure read-only: never signs, never sends PAYMENT-SIGNATURE / X-PAYMENT, never spends.
// Shared SSRF + x402 v2 requirement + browser CORS rules are parity-tested against services/mcp/src/lib/x402Probe.js
// and packages/agent-sdk/src/cors.js.

import https from 'node:https';
import { lookup as nodeDnsLookup } from 'node:dns';
import { isIP } from 'node:net';
import { performance } from 'node:perf_hooks';
import { V4_BLOCKED, inV4Cidr } from './directAddressPolicy.js';

export const DEFAULT_TIMEOUT_MS = 10_000;
export const MAX_URL_LENGTH = 2048;
export const MAX_HEADER_BYTES = 32 * 1024;
export const MAX_BODY_BYTES = 64 * 1024;
export const DEFAULT_BROWSER_ORIGIN = 'https://aigora.org';
export const CORS_ALLOW_HEADERS = Object.freeze(['content-type', 'x-idempotency-key', 'payment-signature']);
export const CORS_EXPOSE_HEADERS = Object.freeze(['payment-required', 'payment-response']);

export const CELO_X402_NETWORKS = Object.freeze({
  42220: Object.freeze({
    chainId: 42220,
    caip2: 'eip155:42220',
    v1Aliases: Object.freeze(['celo']),
    usdc: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C',
    assets: Object.freeze([
      Object.freeze({ symbol: 'USDC', address: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C', name: 'USDC', version: '2' }),
      Object.freeze({ symbol: 'USDT', address: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e', name: 'Tether USD', version: '1' }),
      Object.freeze({ symbol: 'USAT', address: '0xD2ab3C9A02DBBAB236BfEC45D1d755DF4267F771', name: 'Tether America USD', version: '1' }),
    ]),
  }),
  11142220: Object.freeze({
    chainId: 11142220,
    caip2: 'eip155:11142220',
    v1Aliases: Object.freeze(['celo-sepolia']),
    usdc: '0x01C5C0122039549AD1493B8220cABEdD739BC44E',
    assets: Object.freeze([
      Object.freeze({ symbol: 'USDC', address: '0x01C5C0122039549AD1493B8220cABEdD739BC44E', name: 'USDC', version: '2' }),
    ]),
  }),
});

/** @type {Record<string, { chainId: number, caip2: string, v1Aliases: readonly string[], usdc: string, assets: readonly { symbol: string, address: string, name: string, version: string }[] }>} */
const NETWORK_LOOKUP = Object.freeze({
  'eip155:42220': CELO_X402_NETWORKS[42220],
  'eip155:11142220': CELO_X402_NETWORKS[11142220],
  celo: CELO_X402_NETWORKS[42220],
  'celo-sepolia': CELO_X402_NETWORKS[11142220],
});

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const POSITIVE_ATOMIC_RE = /^[1-9]\d{0,11}$/;
const ALLOWED_METHODS = new Set(['POST', 'GET']);

const bareHostname = (host) => String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');

function v4Int(ip) {
  if (isIP(ip) !== 4) return null;
  const octets = ip.split('.').map(Number);
  return (((octets[0] << 24) >>> 0) + (octets[1] << 16) + (octets[2] << 8) + octets[3]) >>> 0;
}

const v4FromWords = (hi, lo) => `${(hi >>> 8) & 255}.${hi & 255}.${(lo >>> 8) & 255}.${lo & 255}`;

function isBlockedV4(ip) {
  const value = v4Int(ip);
  if (value === null) return true;
  return V4_BLOCKED.some(([base, prefix]) => inV4Cidr(value, base, prefix));
}

function ipv6Words(input) {
  let value = bareHostname(input);
  if (!value || value.includes('%')) return null;
  if (value.includes('.')) {
    const colon = value.lastIndexOf(':');
    if (colon < 0) return null;
    const v4 = v4Int(value.slice(colon + 1));
    if (v4 === null) return null;
    value = `${value.slice(0, colon)}:${((v4 >>> 16) & 0xffff).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parseHalf = (half) => {
    if (!half) return [];
    const out = [];
    for (const part of half.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };
  const left = parseHalf(halves[0]);
  const right = parseHalf(halves[1] ?? '');
  if (!left || !right) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const zeros = 8 - left.length - right.length;
  if (zeros < 1) return null;
  return [...left, ...Array.from({ length: zeros }, () => 0), ...right];
}

function isBlockedV6(ip) {
  const w = ipv6Words(ip);
  if (!w) return true;
  if (w.every((p) => p === 0) || (w.slice(0, 7).every((p) => p === 0) && w[7] === 1)) return true;
  if (w.slice(0, 6).every((p) => p === 0)) return isBlockedV4(v4FromWords(w[6], w[7]));
  if (w.slice(0, 5).every((p) => p === 0) && w[5] === 0xffff) return isBlockedV4(v4FromWords(w[6], w[7]));
  if (w.slice(0, 4).every((p) => p === 0) && w[4] === 0xffff && w[5] === 0) return isBlockedV4(v4FromWords(w[6], w[7]));
  if (w[0] === 0x0064 && w[1] === 0xff9b && w.slice(2, 6).every((p) => p === 0)) return isBlockedV4(v4FromWords(w[6], w[7]));
  if (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0x0001) return true;
  if (w[0] === 0x2002 && isBlockedV4(v4FromWords(w[1], w[2]))) return true;
  const f = w[0];
  if (f === 0x2001 && (w[1] === 0x0000 || w[1] === 0x0db8)) return true;
  if (f === 0x2001 && w[1] === 0x0002 && w[2] === 0) return true;
  if (f === 0x2001 && ((w[1] & 0xfff0) === 0x0010 || (w[1] & 0xfff0) === 0x0020)) return true;
  if (f === 0x0100 && w.slice(1, 4).every((p) => p === 0)) return true;
  if (f === 0x3fff && (w[1] & 0xf000) === 0) return true;
  if ((f & 0xfe00) === 0xfc00 || (f & 0xffc0) === 0xfe80 || (f & 0xffc0) === 0xfec0 || (f & 0xff00) === 0xff00) return true;
  return (f & 0xe000) !== 0x2000;
}

/** True for any non-globally-routable IP address; non-IP input fails closed. */
export function isBlockedIp(input) {
  const ip = bareHostname(input);
  const family = isIP(ip);
  return family === 4 ? isBlockedV4(ip) : family === 6 ? isBlockedV6(ip) : true;
}

/** True for loopback/local/internal/metadata hostnames or blocked IP literals. */
export function isBlockedHostname(hostname) {
  const h = bareHostname(hostname);
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')
    || h === 'metadata.google.internal' || h.endsWith('.internal')) {
    return true;
  }
  return isIP(h) ? isBlockedIp(h) : h.includes(':');
}

/** Normalize and validate an explicit browser CORS origin (matches packages/agent-sdk/src/cors.js). */
export function normalizeBrowserOrigin(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*' || trimmed === 'null' || /[\x00-\x20\x7f]/.test(trimmed)) return null;
  let parsed;
  try { parsed = new URL(trimmed); } catch { return null; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin === 'null') return null;
  if (parsed.hostname.replace(/\.+$/, '').length > 253) return null;
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
  return parsed.origin;
}

/** Check non-zero 20-byte EVM address syntax without viem. */
export function isValidNonZeroAddress(value) {
  return typeof value === 'string' && ADDRESS_RE.test(value) && value.toLowerCase() !== ZERO_ADDRESS;
}

const sameAddress = (a, b) => isValidNonZeroAddress(a) && isValidNonZeroAddress(b)
  && a.toLowerCase() === b.toLowerCase();

function formatUsdcAtomic(atomic) {
  const n = BigInt(atomic);
  return `${n / 1_000_000n}.${String(n % 1_000_000n).padStart(6, '0')}`;
}

function redactUrlForReport(raw) {
  const trimmed = String(raw ?? '').trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
      return parsed.href;
    }
  } catch {
    const stripped = trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/i, '$1');
    if (stripped !== trimmed) return stripped;
  }
  return trimmed;
}

function parseStrictHttpsTarget(rawUrl) {
  if (typeof rawUrl !== 'string') return { ok: false, code: 'invalid_url', detail: 'URL must be a string' };
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || /[\x00-\x20\x7f]/.test(trimmed)) {
    return { ok: false, code: 'invalid_url', detail: 'URL is empty, too long, or contains control/whitespace characters' };
  }
  let parsed;
  try { parsed = new URL(trimmed); } catch {
    return { ok: false, code: 'invalid_url', detail: 'Malformed URL' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, code: 'non_https', detail: `Expected https: scheme, got ${parsed.protocol}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: 'unsafe_url', detail: 'URL must not contain userinfo credentials' };
  }
  if (parsed.hash) {
    return { ok: false, code: 'unsafe_url', detail: 'URL must not contain a #fragment' };
  }
  if (parsed.port && parsed.port !== '443') {
    return { ok: false, code: 'unsafe_url', detail: `Non-standard HTTPS port :${parsed.port} is not allowed` };
  }
  if (isBlockedHostname(parsed.hostname)) {
    return { ok: false, code: 'blocked_host', detail: `Host "${parsed.hostname}" is loopback, local, internal, or non-public` };
  }
  return { ok: true, trimmed, parsed };
}

function invokeDnsLookup(dnsLookup, hostname, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('timeout'), { code: 'timeout' }));
      return;
    }
    let settled = false;
    const finish = (err, list) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(list);
    };
    const onAbort = () => finish(Object.assign(new Error('timeout'), { code: 'timeout' }));
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const maybePromise = dnsLookup(hostname, { all: true, verbatim: true }, (err, list) => finish(err, list));
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then((list) => finish(null, list), (err) => finish(err));
      }
    } catch (err) {
      finish(err);
    }
  });
}

function vetResolvedAddresses(rawList) {
  if (!Array.isArray(rawList) || rawList.length < 1 || rawList.length > 32) return null;
  const unique = new Map();
  for (const entry of rawList) {
    const addr = typeof entry?.address === 'string' ? bareHostname(entry.address) : '';
    const family = isIP(addr);
    if ((family !== 4 && family !== 6) || (entry.family != null && Number(entry.family) !== family) || isBlockedIp(addr)) {
      return null;
    }
    unique.set(`${family}:${addr}`, { address: addr, family });
  }
  return unique.size > 0 ? [...unique.values()] : null;
}

export function makePinnedLookup(expectedHostname, vetted) {
  const expected = bareHostname(expectedHostname);
  return (hostname, options, callback) => {
    if (bareHostname(hostname) !== expected) {
      return callback(Object.assign(new Error('blocked_host'), { code: 'EHOSTUNREACH' }));
    }
    const familyOpt = typeof options === 'number' ? options : options?.family;
    const requestedFamily = familyOpt === 4 || familyOpt === 'IPv4'
      ? 4
      : familyOpt === 6 || familyOpt === 'IPv6'
        ? 6
        : 0;
    const candidates = requestedFamily ? vetted.filter((item) => item.family === requestedFamily) : vetted;
    if (!candidates.length) {
      return callback(Object.assign(new Error('blocked_host'), { code: 'EHOSTUNREACH' }));
    }
    if (typeof options === 'object' && options?.all) return callback(null, candidates);
    return callback(null, candidates[0].address, candidates[0].family);
  };
}

function defaultHttpsRequest(url, { method, headers, body, pinnedLookup, readBody = true }, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let res;
    const agent = new https.Agent(/** @type {any} */ ({
      keepAlive: false,
      maxSockets: 1,
      lookup: pinnedLookup,
      autoSelectFamily: true,
      proxyEnv: {},
    }));
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      try { agent.destroy(); } catch {}
    };
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) {
        try { req?.destroy(); } catch {}
        try { res?.destroy(); } catch {}
        reject(err);
      } else {
        resolve(value);
      }
    };
    const onAbort = () => done(Object.assign(new Error('timeout'), { code: 'timeout' }));
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    const bodyBuf = body === undefined ? undefined : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
    const reqHeaders = {
      'accept-encoding': 'identity',
      ...headers,
      ...(bodyBuf !== undefined ? { 'content-length': String(bodyBuf.length) } : {}),
    };

    try {
      req = https.request(url, /** @type {any} */ ({
        method,
        headers: reqHeaders,
        signal,
        agent,
        lookup: pinnedLookup,
        rejectUnauthorized: true,
        autoSelectFamily: true,
        maxHeaderSize: MAX_HEADER_BYTES,
      }), (incoming) => {
        res = incoming;
        const status = incoming.statusCode ?? 0;
        const respHeaders = incoming.headers ?? {};
        if (!readBody || method === 'OPTIONS') {
          incoming.once('error', () => {});
          incoming.destroy();
          done(null, { status, headers: respHeaders, body: Buffer.alloc(0), truncated: false });
          return;
        }
        const chunks = [];
        let size = 0;
        let truncated = false;
        incoming.on('data', (chunk) => {
          const buf = Buffer.from(chunk);
          if (size + buf.length > MAX_BODY_BYTES) {
            const remaining = MAX_BODY_BYTES - size;
            if (remaining > 0) {
              chunks.push(buf.subarray(0, remaining));
              size += remaining;
            }
            truncated = true;
            incoming.once('error', () => {});
            incoming.destroy();
            done(null, { status, headers: respHeaders, body: Buffer.concat(chunks, size), truncated: true });
            return;
          }
          chunks.push(buf);
          size += buf.length;
        });
        incoming.on('end', () => {
          done(null, { status, headers: respHeaders, body: Buffer.concat(chunks, size), truncated });
        });
        incoming.on('error', (err) => {
          if (!settled) done(err);
        });
      });
      req.on('error', (err) => done(err));
      if (bodyBuf !== undefined) req.end(bodyBuf);
      else req.end();
    } catch (err) {
      done(err);
    }
  });
}

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const target = name.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      if (Array.isArray(val)) return val.join(', ');
      return typeof val === 'string' ? val : (val == null ? null : String(val));
    }
  }
  return null;
}

function headerListHas(headers, name, required) {
  const values = String(headerValue(headers, name) ?? '')
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  return required.every((v) => values.includes(v));
}

function decodeBase64Json(value) {
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > MAX_HEADER_BYTES || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveCeloNetwork(rawNetwork, allowV1Aliases) {
  if (typeof rawNetwork !== 'string') return null;
  if (!allowV1Aliases) {
    // Match services/mcp/src/lib/x402Probe.js:141: x402 v2 requires exact canonical lowercase `eip155:<chainId>`.
    if (rawNetwork !== 'eip155:42220' && rawNetwork !== 'eip155:11142220') return null;
    return NETWORK_LOOKUP[rawNetwork];
  }
  const trimmed = rawNetwork.trim().toLowerCase();
  return Object.hasOwn(NETWORK_LOOKUP, trimmed) ? NETWORK_LOOKUP[trimmed] : null;
}

function matchCeloRequirement(entry, { allowV1, expectedChainId }) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  if (entry.scheme !== 'exact') return null;
  const net = resolveCeloNetwork(entry.network, allowV1);
  if (!net) return null;
  if (expectedChainId !== undefined && net.chainId !== expectedChainId) return null;
  const assetInfo = net.assets.find((a) => sameAddress(entry.asset, a.address));
  if (!assetInfo) return null;
  const rawAmount = allowV1 ? entry.maxAmountRequired : entry.amount;
  if (typeof rawAmount !== 'string' || !POSITIVE_ATOMIC_RE.test(rawAmount) || BigInt(rawAmount) <= 0n) return null;
  if (!Number.isSafeInteger(entry.maxTimeoutSeconds) || entry.maxTimeoutSeconds < 1 || entry.maxTimeoutSeconds > 600) {
    return null;
  }
  const transferMethod = entry.extra?.assetTransferMethod ?? 'eip3009';
  if (transferMethod !== 'eip3009') return null;
  const tokenName = allowV1 ? (entry.extra?.name ?? assetInfo.name) : entry.extra?.name;
  const tokenVersion = allowV1 ? (entry.extra?.version ?? assetInfo.version) : entry.extra?.version;
  if (tokenName !== assetInfo.name || tokenVersion !== assetInfo.version) return null;
  return {
    net,
    assetInfo,
    amount: rawAmount,
    maxTimeoutSeconds: entry.maxTimeoutSeconds,
    payTo: typeof entry.payTo === 'string' ? entry.payTo : null,
    resource: typeof entry.resource === 'string' ? entry.resource : null,
  };
}

const ASSET_ORDER = Object.freeze(['USDC', 'USDT', 'USAT']);

function selectUniqueAssetMatches(matches) {
  if (matches.length === 0) return { ok: false, code: 'unsupported_network' };
  const chainId = matches[0].net.chainId;
  const seen = new Set();
  for (const m of matches) {
    if (m.net.chainId !== chainId) return { ok: false, code: 'ambiguous_payment_requirement' };
    const key = m.assetInfo.address.toLowerCase();
    if (seen.has(key)) return { ok: false, code: 'ambiguous_payment_requirement' };
    seen.add(key);
  }
  const ordered = [...matches].sort(
    (a, b) => ASSET_ORDER.indexOf(a.assetInfo.symbol) - ASSET_ORDER.indexOf(b.assetInfo.symbol),
  );
  return { ok: true, selected: ordered[0], ordered };
}

function validateBrowserChallenge(res, { targetUrl, expectedChainId, expectedPayTo }) {
  const rawHeader = headerValue(res?.headers, 'payment-required');
  if (!rawHeader) {
    return { ok: false, problem: 'Origin-bearing 402 response is missing PAYMENT-REQUIRED header (browser AD-151 requires x402 v2)' };
  }
  const decoded = decodeBase64Json(rawHeader);
  if (!decoded || decoded.x402Version !== 2 || !Array.isArray(decoded.accepts) || decoded.accepts.length === 0) {
    return { ok: false, problem: 'Origin-bearing 402 PAYMENT-REQUIRED header is not a valid x402 v2 challenge' };
  }
  if (decoded.resource?.url !== targetUrl) {
    return { ok: false, problem: 'Origin-bearing 402 PAYMENT-REQUIRED resource.url does not match exact target URL' };
  }
  const matches = [];
  for (const entry of decoded.accepts) {
    const matched = matchCeloRequirement(entry, { allowV1: false, expectedChainId });
    if (matched) matches.push(matched);
  }
  const picked = selectUniqueAssetMatches(matches);
  if (!picked.ok) {
    return { ok: false, problem: 'Origin-bearing 402 PAYMENT-REQUIRED must contain unique canonical Celo stablecoin exact requirement(s)' };
  }
  const hasUsdcOffer = picked.ordered.some((m) => m.assetInfo.symbol === 'USDC');
  if (!hasUsdcOffer) {
    return { ok: false, problem: 'Browser checkout currently requires a canonical Celo USDC exact requirement (USDT/USAT-only endpoints are MCP-only)' };
  }
  const selected = picked.selected;
  for (const m of picked.ordered) {
    if (!isValidNonZeroAddress(m.payTo) || typeof m.payTo !== 'string') {
      return { ok: false, problem: 'Origin-bearing 402 PAYMENT-REQUIRED has an invalid payTo address' };
    }
    if (expectedPayTo !== undefined && !sameAddress(m.payTo, expectedPayTo)) {
      return { ok: false, problem: 'Origin-bearing 402 PAYMENT-REQUIRED payTo does not match expected --pay-to' };
    }
  }
  return {
    ok: true,
    chainId: selected.net.chainId,
    payTo: selected.payTo,
    amount: selected.amount,
  };
}

function createCorsHint(origin) {
  return `createX402Cors({ allowedOrigins: ['${origin}'] })`;
}

/**
 * Validate a Celo USDC x402 endpoint across 7 pure read-only checks (zero keys, zero signing, zero spend):
 * 1. HTTPS & SSRF safety (strict https:, no userinfo/fragment/non-standard port, DNS-pinned public IP check)
 * 2. Reachability & no-redirect (up to 2 unsigned POST `{ request_id }` or GET probes plus 1 OPTIONS preflight within 10s, zero 3xx, <=32 KiB headers, <=64 KiB body)
 * 3. HTTP 402 status (2xx -> payment_not_required; non-402 -> challenge_unavailable)
 * 4. x402 v2 / v1 challenge format (base64 PAYMENT-REQUIRED v2 or v1 JSON body, same-origin resource.url; --require-browser enforces v2 + exact resource.url)
 * 5. Celo USDC exact requirement (exactly 1 exact/eip3009/USDC/v2 requirement on Celo 42220 or 11142220, positive amount, timeout 1..600)
 * 6. Payee (payTo) check (valid non-zero 20-byte EVM address; exact case-insensitive match if expected payTo given)
 * 7. Browser CORS (OPTIONS preflight + Origin-bearing 402 Allow-Origin/Expose-Headers/PAYMENT-REQUIRED; WARN by default, FAIL when requireBrowser=true)
 *
 * @param {{
 *   url: string,
 *   method?: 'POST' | 'GET' | string,
 *   chainId?: number,
 *   payTo?: string,
 *   origin?: string,
 *   requireBrowser?: boolean,
 *   timeoutMs?: number,
 *   dnsLookup?: Function,
 *   request?: (url: string, opts: { method: string, headers: Record<string, string>, body?: string }, signal: AbortSignal) => Promise<{ status: number, headers: Record<string, any>, body?: Buffer | string, truncated?: boolean }>,
 *   signal?: AbortSignal,
 * }} options
 */
export async function validateX402Endpoint(options) {
  const rawUrl = options?.url ?? '';
  const method = String(options?.method ?? 'POST').trim().toUpperCase();
  const expectedChainId = options?.chainId;
  const expectedPayTo = options?.payTo;
  const requireBrowser = options?.requireBrowser === true;
  const rawOrigin = options?.origin === undefined ? DEFAULT_BROWSER_ORIGIN : options.origin;
  const origin = normalizeBrowserOrigin(rawOrigin);
  const timeoutMs = Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0
    ? Math.min(60_000, Math.round(options.timeoutMs))
    : DEFAULT_TIMEOUT_MS;
  const customRequest = typeof options?.request === 'function' ? options.request : null;
  const customDnsLookup = typeof options?.dnsLookup === 'function' ? options.dnsLookup : null;

  /** @type {Array<{ id: string, name: string, status: 'pass' | 'warn' | 'fail' | 'skip', code?: string, detail: string, hint?: string }>} */
  const checks = [
    { id: 'https_ssrf', name: 'HTTPS & SSRF safety', status: 'skip', detail: 'Not run' },
    { id: 'reachability', name: 'Reachability & no-redirect', status: 'skip', detail: 'Not run' },
    { id: 'http_402', name: 'HTTP 402 status', status: 'skip', detail: 'Not run' },
    { id: 'challenge_format', name: 'x402 challenge format', status: 'skip', detail: 'Not run' },
    { id: 'celo_usdc_exact', name: 'Celo USDC exact requirement', status: 'skip', detail: 'Not run' },
    { id: 'payee', name: 'Payee (payTo) check', status: 'skip', detail: 'Not run' },
    { id: 'browser_cors', name: 'Browser CORS (AD-151)', status: 'skip', detail: 'Not run' },
  ];

  const summary = {
    protocolVersion: /** @type {1 | 2 | null} */ (null),
    chainId: /** @type {number | null} */ (null),
    network: /** @type {string | null} */ (null),
    asset: /** @type {string | null} */ (null),
    assetSymbol: /** @type {string | null} */ (null),
    acceptedAssets: /** @type {string[]} */ ([]),
    payTo: /** @type {string | null} */ (null),
    amountAtomic: /** @type {string | null} */ (null),
    amountUsdc: /** @type {string | null} */ (null),
    maxTimeoutSeconds: /** @type {number | null} */ (null),
    resourceUrl: /** @type {string | null} */ (null),
  };

  let explicitResourceUrl = /** @type {string | null} */ (null);
  let browserChallengeValid = false;
  const redactedInputUrl = redactUrlForReport(rawUrl);

  const buildResult = (targetUrl) => {
    const ok = checks.every((c) => c.status !== 'fail');
    const corsPassed = checks[6].status === 'pass';
    const browserCompatible = ok && method === 'POST' && corsPassed && browserChallengeValid;
    return {
      ok,
      browserCompatible,
      url: targetUrl,
      method,
      origin: origin ?? String(rawOrigin),
      requireBrowser,
      summary,
      checks,
    };
  };

  if (!origin) {
    checks[0] = { id: 'https_ssrf', name: 'HTTPS & SSRF safety', status: 'fail', code: 'invalid_origin', detail: `Invalid --origin "${String(rawOrigin)}" (expected explicit http(s) origin without path/query/hash)` };
    return buildResult(redactedInputUrl);
  }
  if (!ALLOWED_METHODS.has(method)) {
    checks[0] = { id: 'https_ssrf', name: 'HTTPS & SSRF safety', status: 'fail', code: 'invalid_method', detail: `Unsupported HTTP method "${method}" (expected POST or GET)` };
    return buildResult(redactedInputUrl);
  }
  if (requireBrowser && method !== 'POST') {
    checks[0] = { id: 'https_ssrf', name: 'HTTPS & SSRF safety', status: 'fail', code: 'method_not_supported', detail: `Browser AD-151 strict mode (--require-browser) requires --method POST, got ${method}` };
    return buildResult(redactedInputUrl);
  }
  if (expectedChainId !== undefined && !Object.hasOwn(CELO_X402_NETWORKS, expectedChainId)) {
    checks[0] = { id: 'https_ssrf', name: 'HTTPS & SSRF safety', status: 'fail', code: 'unsupported_chain', detail: `Unsupported Celo chainId "${expectedChainId}" (expected 42220 or 11142220)` };
    return buildResult(redactedInputUrl);
  }
  if (expectedPayTo !== undefined && !isValidNonZeroAddress(expectedPayTo)) {
    checks[0] = { id: 'https_ssrf', name: 'HTTPS & SSRF safety', status: 'fail', code: 'invalid_payee', detail: 'Invalid --pay-to address (expected non-zero 20-byte 0x EVM address)' };
    return buildResult(redactedInputUrl);
  }

  // Check 1: HTTPS & SSRF safety (URL syntax + DNS-pinned lookup)
  const target = parseStrictHttpsTarget(rawUrl);
  if (!target.ok) {
    checks[0] = { id: 'https_ssrf', name: 'HTTPS & SSRF safety', status: 'fail', code: target.code, detail: target.detail };
    return buildResult(redactedInputUrl);
  }

  const controller = new AbortController();
  const deadline = performance.now() + timeoutMs;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const forwardAbort = () => controller.abort();
  if (options?.signal?.aborted) controller.abort();
  else options?.signal?.addEventListener('abort', forwardAbort, { once: true });

  const activeSignal = controller.signal;

  try {
    let pinnedLookup;
    const host = bareHostname(target.parsed.hostname);
    const literalFamily = isIP(host);
    if (literalFamily) {
      if (isBlockedIp(host)) {
        checks[0] = { id: 'https_ssrf', name: 'HTTPS & SSRF safety', status: 'fail', code: 'blocked_host', detail: `IP literal ${host} is non-public` };
        return buildResult(target.trimmed);
      }
      pinnedLookup = makePinnedLookup(host, [{ address: host, family: literalFamily }]);
      checks[0] = { id: 'https_ssrf', name: 'HTTPS & SSRF safety', status: 'pass', detail: `Public HTTPS IP literal (${host})` };
    } else if (!customRequest || customDnsLookup) {
      const dnsImpl = customDnsLookup ?? nodeDnsLookup;
      let resolved;
      try {
        resolved = await invokeDnsLookup(dnsImpl, host, activeSignal);
      } catch (err) {
        const isTimeout = err?.code === 'timeout' || activeSignal.aborted;
        checks[0] = {
          id: 'https_ssrf',
          name: 'HTTPS & SSRF safety',
          status: 'fail',
          code: isTimeout ? 'timeout' : 'dns_lookup_failed',
          detail: isTimeout ? `DNS lookup for ${host} timed out` : `DNS lookup failed for ${host}`,
        };
        return buildResult(target.trimmed);
      }
      const vetted = vetResolvedAddresses(resolved);
      if (!vetted) {
        checks[0] = {
          id: 'https_ssrf',
          name: 'HTTPS & SSRF safety',
          status: 'fail',
          code: 'blocked_host',
          detail: `DNS for ${host} resolved to a non-public, loopback, or invalid IP address`,
        };
        return buildResult(target.trimmed);
      }
      pinnedLookup = makePinnedLookup(host, vetted);
      checks[0] = {
        id: 'https_ssrf',
        name: 'HTTPS & SSRF safety',
        status: 'pass',
        detail: `HTTPS + DNS-pinned public IP (${vetted[0].address}${vetted.length > 1 ? ` +${vetted.length - 1}` : ''})`,
      };
    } else {
      checks[0] = { id: 'https_ssrf', name: 'HTTPS & SSRF safety', status: 'pass', detail: `HTTPS host ${host} passed syntactic/SSRF checks` };
    }

    const doRequest = (reqUrl, reqOpts, readBody = true) => {
      if (customRequest) return customRequest(reqUrl, reqOpts, activeSignal);
      return defaultHttpsRequest(reqUrl, { ...reqOpts, pinnedLookup, readBody }, activeSignal);
    };

    const makeProbePayload = (withOrigin) => {
      const requestId = `aigora-preflight-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      if (method === 'POST') {
        return {
          headers: {
            ...(withOrigin ? { Origin: origin } : {}),
            'content-type': 'application/json',
            'X-IDEMPOTENCY-KEY': requestId,
          },
          body: JSON.stringify({ request_id: requestId }),
        };
      }
      return {
        headers: withOrigin ? { Origin: origin } : {},
        body: undefined,
      };
    };

    // Check 2: Reachability & no-redirect (unsigned POST `{ request_id }` or GET; default mode sends a second Origin-bearing probe + OPTIONS in Check 7).
    // Default MCP mode omits `Origin` (matching standardX402Buyer.js) so strict CORS allowlists on other origins
    // still pass MCP Tier 2 checks 2-6 and only WARN in Check 7; `--require-browser` sends `Origin` (x402Probe.js parity).
    const initialProbe = makeProbePayload(requireBrowser);

    let probeRes;
    try {
      probeRes = await doRequest(target.trimmed, {
        method,
        headers: initialProbe.headers,
        ...(initialProbe.body !== undefined ? { body: initialProbe.body } : {}),
      });
    } catch (err) {
      const timedOut = err?.code === 'timeout' || activeSignal.aborted || performance.now() >= deadline;
      checks[1] = {
        id: 'reachability',
        name: 'Reachability & no-redirect',
        status: 'fail',
        code: timedOut ? 'timeout' : 'unreachable',
        detail: timedOut ? `Request timed out after ${timeoutMs}ms` : `Request failed: ${err?.message || 'network error'}`,
      };
      return buildResult(target.trimmed);
    }

    const status = Number(probeRes?.status ?? 0);
    if (status >= 300 && status < 400) {
      checks[1] = {
        id: 'reachability',
        name: 'Reachability & no-redirect',
        status: 'fail',
        code: 'unsafe_redirect',
        detail: `Endpoint returned HTTP ${status} redirect (redirects are forbidden for x402 SSRF safety)`,
      };
      return buildResult(target.trimmed);
    }
    if (status <= 0) {
      checks[1] = {
        id: 'reachability',
        name: 'Reachability & no-redirect',
        status: 'fail',
        code: 'unreachable',
        detail: 'Endpoint returned no valid HTTP status',
      };
      return buildResult(target.trimmed);
    }
    checks[1] = {
      id: 'reachability',
      name: 'Reachability & no-redirect',
      status: 'pass',
      detail: `${method} returned HTTP ${status} without redirect`,
    };

    // Check 3: HTTP 402 status
    if (status >= 200 && status < 300) {
      checks[2] = {
        id: 'http_402',
        name: 'HTTP 402 status',
        status: 'fail',
        code: 'payment_not_required',
        detail: `Endpoint returned HTTP ${status} (2xx) instead of HTTP 402 Payment Required`,
      };
      return buildResult(target.trimmed);
    }
    if (status !== 402) {
      checks[2] = {
        id: 'http_402',
        name: 'HTTP 402 status',
        status: 'fail',
        code: 'challenge_unavailable',
        detail: `Expected HTTP 402 Payment Required, got HTTP ${status}`,
      };
      return buildResult(target.trimmed);
    }
    checks[2] = { id: 'http_402', name: 'HTTP 402 status', status: 'pass', detail: 'HTTP 402 Payment Required' };

    // Check 4: x402 v2 / v1 challenge format (check body truncation BEFORE branching v2 vs v1)
    const paymentRequiredHeader = headerValue(probeRes.headers, 'payment-required');
    let challenge = null;
    let protocolVersion = null;
    let challengeOk = false;

    if (probeRes.truncated) {
      checks[3] = {
        id: 'challenge_format',
        name: 'x402 challenge format',
        status: 'fail',
        code: 'response_too_large',
        detail: `HTTP 402 response body exceeded ${MAX_BODY_BYTES} byte limit`,
      };
    } else if (paymentRequiredHeader) {
      const decoded = decodeBase64Json(paymentRequiredHeader);
      if (!decoded || decoded.x402Version !== 2 || !Array.isArray(decoded.accepts) || decoded.accepts.length === 0) {
        checks[3] = {
          id: 'challenge_format',
          name: 'x402 challenge format',
          status: 'fail',
          code: 'challenge_invalid',
          detail: 'PAYMENT-REQUIRED header is not a valid base64 JSON x402 v2 challenge with non-empty accepts[]',
        };
      } else {
        const rawResourceUrl = decoded.resource?.url;
        if (requireBrowser) {
          if (rawResourceUrl !== target.trimmed) {
            checks[3] = {
              id: 'challenge_format',
              name: 'x402 challenge format',
              status: 'fail',
              code: 'challenge_mismatch',
              detail: `Browser strict mode requires resource.url to match exact target URL (${target.trimmed}), got ${JSON.stringify(rawResourceUrl)}`,
            };
          } else {
            challenge = decoded;
            protocolVersion = 2;
            explicitResourceUrl = rawResourceUrl;
            summary.protocolVersion = 2;
            summary.resourceUrl = rawResourceUrl;
            challengeOk = true;
            checks[3] = {
              id: 'challenge_format',
              name: 'x402 challenge format',
              status: 'pass',
              detail: `Valid x402 v2 PAYMENT-REQUIRED header (exact resource.url, ${decoded.accepts.length} accept option${decoded.accepts.length === 1 ? '' : 's'})`,
            };
          }
        } else {
          const candidateResource = rawResourceUrl ?? target.parsed.href;
          const parsedResource = parseStrictHttpsTarget(candidateResource);
          if (!parsedResource.ok || parsedResource.parsed.origin !== target.parsed.origin) {
            checks[3] = {
              id: 'challenge_format',
              name: 'x402 challenge format',
              status: 'fail',
              code: 'challenge_mismatch',
              detail: `x402 v2 resource.url must be a safe https: URL on the same origin (${target.parsed.origin})`,
            };
          } else {
            challenge = decoded;
            protocolVersion = 2;
            if (typeof rawResourceUrl === 'string') explicitResourceUrl = rawResourceUrl;
            summary.protocolVersion = 2;
            summary.resourceUrl = parsedResource.trimmed;
            challengeOk = true;
            checks[3] = {
              id: 'challenge_format',
              name: 'x402 challenge format',
              status: 'pass',
              detail: `Valid x402 v2 PAYMENT-REQUIRED header (${typeof rawResourceUrl === 'string' ? 'same-origin resource.url' : 'resource.url omitted'}, ${decoded.accepts.length} accept option${decoded.accepts.length === 1 ? '' : 's'})`,
            };
          }
        }
      }
    } else if (requireBrowser) {
      checks[3] = {
        id: 'challenge_format',
        name: 'x402 challenge format',
        status: 'fail',
        code: 'x402_v2_required',
        detail: 'Missing PAYMENT-REQUIRED header (browser AD-151 parity requires x402 v2 header)',
      };
    } else {
      const bodyRaw = Buffer.isBuffer(probeRes.body)
        ? probeRes.body.toString('utf8')
        : typeof probeRes.body === 'string'
          ? probeRes.body
          : '';
      if (!bodyRaw.trim()) {
        checks[3] = {
          id: 'challenge_format',
          name: 'x402 challenge format',
          status: 'fail',
          code: 'challenge_missing',
          detail: 'Missing PAYMENT-REQUIRED header and empty 402 response body',
        };
      } else {
        let parsedBody = null;
        try { parsedBody = JSON.parse(bodyRaw); } catch { parsedBody = null; }
        if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)
          || parsedBody.x402Version !== 1 || !Array.isArray(parsedBody.accepts) || parsedBody.accepts.length === 0) {
          checks[3] = {
            id: 'challenge_format',
            name: 'x402 challenge format',
            status: 'fail',
            code: 'challenge_invalid',
            detail: 'Missing PAYMENT-REQUIRED v2 header and 402 body is not a valid x402 v1 challenge',
          };
        } else {
          challenge = parsedBody;
          protocolVersion = 1;
          summary.protocolVersion = 1;
          challengeOk = true;
          checks[3] = {
            id: 'challenge_format',
            name: 'x402 challenge format',
            status: 'pass',
            detail: `Valid x402 v1 JSON body (${parsedBody.accepts.length} accept option${parsedBody.accepts.length === 1 ? '' : 's'})`,
          };
        }
      }
    }

    // Check 5 & Check 6: Celo stablecoin exact requirement + Payee (payTo) check
    if (challengeOk && challenge && (protocolVersion === 1 || protocolVersion === 2)) {
      const allowV1 = protocolVersion === 1;
      const matches = [];
      for (const entry of challenge.accepts) {
        const matched = matchCeloRequirement(entry, { allowV1, expectedChainId });
        if (matched) matches.push(matched);
      }
      const picked = selectUniqueAssetMatches(matches);

      if (!picked.ok && picked.code === 'unsupported_network') {
        const chainHint = expectedChainId !== undefined ? ` on eip155:${expectedChainId}` : ' on Celo (eip155:42220 or eip155:11142220)';
        checks[4] = {
          id: 'celo_usdc_exact',
          name: 'Celo USDC exact requirement',
          status: 'fail',
          code: 'unsupported_network',
          detail: `No valid scheme="exact" canonical Celo eip3009 stablecoin (USDC/USDT/USAT on 42220, USDC on 11142220, timeout 1..600s) requirement found${chainHint}`,
        };
      } else if (!picked.ok) {
        checks[4] = {
          id: 'celo_usdc_exact',
          name: 'Celo USDC exact requirement',
          status: 'fail',
          code: 'ambiguous_payment_requirement',
          detail: `Expected unique Celo stablecoin exact requirement(s) on one chain, found ${matches.length} conflicting entries`,
        };
      } else {
        const selected = picked.selected;
        const acceptedSymbols = picked.ordered.map((m) => m.assetInfo.symbol);
        let v1ResourceOk = true;
        if (allowV1) {
          const candidateResource = selected.resource && selected.resource.trim() ? selected.resource.trim() : target.parsed.href;
          const parsedResource = parseStrictHttpsTarget(candidateResource);
          if (!parsedResource.ok || parsedResource.parsed.origin !== target.parsed.origin) {
            v1ResourceOk = false;
            checks[3] = {
              id: 'challenge_format',
              name: 'x402 challenge format',
              status: 'fail',
              code: 'challenge_mismatch',
              detail: `x402 v1 accepts[].resource must be a safe https: URL on the same origin (${target.parsed.origin})`,
            };
          } else {
            summary.resourceUrl = parsedResource.trimmed;
          }
        }

        if (v1ResourceOk) {
          summary.chainId = selected.net.chainId;
          summary.network = selected.net.caip2;
          summary.asset = selected.assetInfo.address;
          summary.assetSymbol = selected.assetInfo.symbol;
          summary.acceptedAssets = acceptedSymbols;
          summary.amountAtomic = selected.amount;
          summary.amountUsdc = formatUsdcAtomic(selected.amount);
          summary.maxTimeoutSeconds = selected.maxTimeoutSeconds;
          checks[4] = {
            id: 'celo_usdc_exact',
            name: 'Celo USDC exact requirement',
            status: 'pass',
            detail: `${selected.net.caip2} ${acceptedSymbols.join('/')} ${summary.amountUsdc} (${selected.amount} atomic, maxTimeout=${selected.maxTimeoutSeconds}s, eip3009)`,
          };

          // Check 6: Payee (payTo) check across all accepted offers
          const invalidPayeeOffer = picked.ordered.find((m) => !isValidNonZeroAddress(m.payTo));
          const mismatchedPayeeOffer = !invalidPayeeOffer
            ? picked.ordered.find((m) => (expectedPayTo !== undefined && !sameAddress(m.payTo, expectedPayTo))
              || !sameAddress(m.payTo, selected.payTo))
            : null;
          if (invalidPayeeOffer) {
            checks[5] = {
              id: 'payee',
              name: 'Payee (payTo) check',
              status: 'fail',
              code: 'invalid_payee',
              detail: `Invalid or zero payTo address: ${JSON.stringify(invalidPayeeOffer.payTo)}`,
            };
          } else {
            summary.payTo = selected.payTo;
            if (mismatchedPayeeOffer) {
              checks[5] = {
                id: 'payee',
                name: 'Payee (payTo) check',
                status: 'fail',
                code: 'payee_mismatch',
                detail: expectedPayTo !== undefined
                  ? `payTo ${mismatchedPayeeOffer.payTo} does not match expected --pay-to ${expectedPayTo}`
                  : `payTo ${mismatchedPayeeOffer.payTo} for ${mismatchedPayeeOffer.assetInfo.symbol} differs from ${selected.payTo}`,
              };
            } else {
              checks[5] = {
                id: 'payee',
                name: 'Payee (payTo) check',
                status: 'pass',
                detail: expectedPayTo !== undefined
                  ? `${selected.payTo} (matches --pay-to)`
                  : `${selected.payTo} (valid non-zero EVM address)`,
              };
            }
          }
        }
      }
    }

    // Check 7: Browser CORS (OPTIONS preflight + Origin-bearing 402 Allow-Origin/Expose-Headers) — matches packages/agent-sdk/src/cors.js & x402Probe.js
    const corsProblems = [];
    const expectedMethodLower = method.toLowerCase();
    let preflight;
    try {
      preflight = await doRequest(target.trimmed, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': method,
          'Access-Control-Request-Headers': CORS_ALLOW_HEADERS.join(', '),
        },
      }, false);
    } catch (err) {
      corsProblems.push(`OPTIONS preflight failed (${err?.message || 'network error'})`);
    }

    if (preflight) {
      const preStatus = Number(preflight.status ?? 0);
      if (!(preStatus >= 200 && preStatus < 300)) {
        corsProblems.push(`OPTIONS returned HTTP ${preStatus} (expected 2xx)`);
      }
      if (headerValue(preflight.headers, 'access-control-allow-origin') !== origin) {
        corsProblems.push(`OPTIONS Access-Control-Allow-Origin must equal ${origin}`);
      }
      if (!headerListHas(preflight.headers, 'access-control-allow-methods', [expectedMethodLower])) {
        corsProblems.push(`OPTIONS Access-Control-Allow-Methods must include ${method}`);
      }
      if (!headerListHas(preflight.headers, 'access-control-allow-headers', CORS_ALLOW_HEADERS)) {
        corsProblems.push(`OPTIONS Access-Control-Allow-Headers must include ${CORS_ALLOW_HEADERS.join(', ')}`);
      }
    }

    // In default mode, the Check 2 probe omitted Origin, so run an Origin-bearing probe here to check 402 CORS headers.
    let corsProbeRes = probeRes;
    if (!requireBrowser) {
      const browserProbe = makeProbePayload(true);
      try {
        corsProbeRes = await doRequest(target.trimmed, {
          method,
          headers: browserProbe.headers,
          ...(browserProbe.body !== undefined ? { body: browserProbe.body } : {}),
        }, false);
      } catch (err) {
        corsProbeRes = null;
        corsProblems.push(`Origin-bearing ${method} failed (${err?.message || 'network error'})`);
      }
    }

    if (corsProbeRes) {
      const corsStatus = Number(corsProbeRes.status ?? 0);
      if (corsStatus !== 402) {
        corsProblems.push(`Origin-bearing ${method} returned HTTP ${corsStatus} (expected 402)`);
      }
      if (headerValue(corsProbeRes.headers, 'access-control-allow-origin') !== origin) {
        corsProblems.push(`402 Access-Control-Allow-Origin must equal ${origin}`);
      }
      if (!headerListHas(corsProbeRes.headers, 'access-control-expose-headers', CORS_EXPOSE_HEADERS)) {
        corsProblems.push(`402 Access-Control-Expose-Headers must include ${CORS_EXPOSE_HEADERS.join(', ')}`);
      }
      if (requireBrowser) {
        const hasBrowserUsdc = Array.isArray(summary.acceptedAssets)
          ? summary.acceptedAssets.includes('USDC')
          : summary.assetSymbol === 'USDC';
        if (checks[4].status === 'pass' && !hasBrowserUsdc) {
          corsProblems.push('Browser checkout currently requires a canonical Celo USDC exact requirement (USDT/USAT-only endpoints are MCP-only)');
        }
        browserChallengeValid = corsStatus === 402
          && challengeOk
          && protocolVersion === 2
          && explicitResourceUrl === target.trimmed
          && checks[4].status === 'pass'
          && checks[5].status === 'pass'
          && hasBrowserUsdc;
      } else if (corsStatus === 402) {
        const browserChallenge = validateBrowserChallenge(corsProbeRes, {
          targetUrl: target.trimmed,
          expectedChainId,
          expectedPayTo,
        });
        if (!browserChallenge.ok) {
          browserChallengeValid = false;
          corsProblems.push(browserChallenge.problem);
        } else {
          const termMismatches = [];
          if (summary.chainId !== null && browserChallenge.chainId !== summary.chainId) {
            termMismatches.push(`chainId ${browserChallenge.chainId} != ${summary.chainId}`);
          }
          if (summary.payTo !== null && !sameAddress(browserChallenge.payTo, summary.payTo)) {
            termMismatches.push(`payTo ${browserChallenge.payTo} != ${summary.payTo}`);
          }
          if (summary.amountAtomic !== null && browserChallenge.amount !== summary.amountAtomic) {
            termMismatches.push(`amount ${browserChallenge.amount} != ${summary.amountAtomic}`);
          }
          if (termMismatches.length > 0) {
            browserChallengeValid = false;
            corsProblems.push(`Origin-bearing 402 PAYMENT-REQUIRED terms differ from Origin-free challenge (${termMismatches.join(', ')})`);
          } else {
            browserChallengeValid = true;
          }
        }
      }
    }

    if (corsProblems.length === 0) {
      checks[6] = {
        id: 'browser_cors',
        name: 'Browser CORS (AD-151)',
        status: 'pass',
        detail: `OPTIONS preflight + 402 Allow-Origin/Expose-Headers valid for ${origin}`,
      };
    } else if (requireBrowser) {
      checks[6] = {
        id: 'browser_cors',
        name: 'Browser CORS (AD-151)',
        status: 'fail',
        code: 'x402_cors_invalid',
        detail: corsProblems.join('; '),
        hint: createCorsHint(origin),
      };
    } else {
      checks[6] = {
        id: 'browser_cors',
        name: 'Browser CORS (AD-151)',
        status: 'warn',
        code: 'x402_cors_missing',
        detail: `MCP Tier 2 works without CORS, but browser calls from ${origin} will fail: ${corsProblems.join('; ')}`,
        hint: createCorsHint(origin),
      };
    }

    return buildResult(target.trimmed);
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', forwardAbort);
  }
}
