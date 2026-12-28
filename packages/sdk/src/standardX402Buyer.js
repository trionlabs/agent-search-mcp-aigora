// Provisional AD-410 — Universal Standard Celo x402 v1/v2 Buyer (Tier 2).
// Admits any HTTPS non-private/non-loopback Celo USDC (eip3009 exact) endpoint supporting:
// - x402 v2: HTTP 402 + `PAYMENT-REQUIRED` header, `PAYMENT-SIGNATURE` header, `PAYMENT-RESPONSE` receipt
// - x402 v1: HTTP 402 + JSON body (`x402Version === 1`, `network: 'celo' | 'celo-sepolia'`, `maxAmountRequired`),
//   `X-PAYMENT` header (base64 JSON), `X-PAYMENT-RESPONSE` receipt
// - Async jobs: HTTP 202 Accepted + same-origin HTTPS `Location` + bounded `Retry-After` polling (max 10 polls).
// Enforces SSRF protection (assertHttpsUrl + DNS-pinned HTTPS via pinnedHttpsRequest when using Node transport,
// zero redirects), bounded body reads, and OA-485 <= 8192 UTF-8 byte untrusted_provider_data envelopes.
import { acceptsUpto, uptoPayload } from './upto.js';
import { performance } from 'node:perf_hooks';
import { getAddress } from 'viem';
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
import {
  assertHttpsUrl,
  normalizeResolvedAddresses,
  pinnedHttpsRequest,
} from './directNodeDocuments.js';

const MAX_URL_LENGTH = 2048;
const MAX_REQUEST_BODY_BYTES = 32 * 1024;
const MAX_CHALLENGE_HEADER_BYTES = 32 * 1024;
const MAX_CHALLENGE_BODY_BYTES = 64 * 1024;
const MAX_RESPONSE_BODY_BYTES = 256 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 30_000;
const DEFAULT_PAY_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_POLLS = 10;
const MIN_RETRY_AFTER_S = 1;
const MAX_RETRY_AFTER_S = 15;
const DEFAULT_RETRY_AFTER_S = 2;

const POSITIVE_ATOMIC_RE = /^[1-9]\d{0,11}$/;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const ALLOWED_METHODS = new Set(['GET', 'POST']);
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

/** Drop an incomplete trailing UTF-8 multi-byte sequence when a byte-capped buffer cuts mid-code-point. */
function trimIncompleteTrailingUtf8(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return buf;
  let end = buf.length;
  // Walk back past at most 3 UTF-8 continuation bytes (0b10xxxxxx).
  let cont = 0;
  while (end > 0 && cont < 3 && (buf[end - 1] & 0xc0) === 0x80) {
    end -= 1;
    cont += 1;
  }
  if (end === 0) return buf.subarray(0, 0);
  const lead = buf[end - 1];
  const expected = lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
  const available = buf.length - (end - 1);
  return available < expected ? buf.subarray(0, end - 1) : buf;
}

/** @returns {never} */
function fail(code) {
  throw Object.assign(new Error(code), { code });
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

function serializeBody(method, body) {
  if (method === 'GET') {
    if (body !== undefined) fail('invalid_input');
    return undefined;
  }
  if (body === undefined) return undefined;
  let encoded;
  try { encoded = JSON.stringify(body); } catch { fail('invalid_input'); }
  if (typeof encoded !== 'string') fail('invalid_input');
  if (Buffer.byteLength(encoded, 'utf8') > MAX_REQUEST_BODY_BYTES) fail('input_too_large');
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

async function readBoundedFetchBody(response, maxBytes) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const raw = Buffer.from(await response.text(), 'utf8');
    if (raw.length > maxBytes) return { buffer: raw.subarray(0, maxBytes), truncated: true };
    return { buffer: raw, truncated: false };
  }
  const chunks = [];
  let size = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      if (size + buf.length > maxBytes) {
        const remaining = maxBytes - size;
        if (remaining > 0) chunks.push(buf.subarray(0, remaining));
        size = maxBytes;
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(buf);
      size += buf.length;
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return { buffer: Buffer.concat(chunks, size), truncated };
}

/** Perform one SSRF-safe HTTPS request (DNS-pinned via `pinnedHttpsRequest` by default when no custom `fetchImpl` is injected). */
async function sendSafeHttps({ url, method, headers, body, fetchImpl, dnsLookup, signal, deadline, maxResponseBytes, allowTruncate = false }) {
  if (typeof url !== 'string' || url.length > MAX_URL_LENGTH) fail('unsafe_target');
  const parsed = assertHttpsUrl(url);
  if (!parsed) fail('unsafe_target');
  if (signal?.aborted) fail('request_aborted');

  if (typeof fetchImpl !== 'function') {
    let result;
    try {
      result = await pinnedHttpsRequest({
        url: parsed.href,
        method,
        headers,
        body,
        signal,
        deadline,
        ...(dnsLookup ? { dnsLookup } : {}),
        maxUrlBytes: MAX_URL_LENGTH,
        maxResponseBytes,
        allowTruncate,
        timeoutCode: 'challenge_transport_failed',
        unsafeTargetCode: 'unsafe_target',
        unavailableCode: 'challenge_transport_failed',
        tooLargeCode: 'response_too_large',
      });
    } catch (error) {
      if (signal?.aborted) fail('request_aborted');
      throw error;
    }
    if (result.status >= 300 && result.status < 400) fail('unsafe_redirect');
    return {
      status: result.status,
      headers: result.headers,
      bodyBuffer: result.body,
      truncated: result.truncated,
    };
  }

  // When custom fetchImpl is provided (e.g. unit tests), still enforce assertHttpsUrl, optional dnsLookup vetting, and redirect:'error'.
  if (typeof dnsLookup === 'function') {
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    let resolved;
    try { resolved = await dnsLookup(hostname, { all: true, verbatim: true }); }
    catch { fail('unsafe_target'); }
    if (!normalizeResolvedAddresses(resolved)) fail('unsafe_target');
  }
  const remainingMs = deadline !== undefined ? Math.max(100, Math.round(deadline - performance.now())) : DEFAULT_PROBE_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(remainingMs);
  const combinedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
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
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel?.().catch(() => {});
    fail('unsafe_redirect');
  }
  const { buffer, truncated } = await readBoundedFetchBody(response, allowTruncate ? maxResponseBytes : maxResponseBytes + 1);
  if (!allowTruncate && (truncated || buffer.length > maxResponseBytes)) fail('response_too_large');
  return {
    status: response.status,
    headers: response.headers,
    bodyBuffer: buffer,
    truncated,
  };
}

function parsePaymentReceipt(headers, quote, expectedPayer) {
  const rawHeader = headerValue(headers, 'payment-response') ?? headerValue(headers, 'x-payment-response');
  if (!rawHeader || rawHeader.length > MAX_CHALLENGE_HEADER_BYTES) {
    return { settled: false, txHash: null };
  }
  let decoded;
  try {
    decoded = decodePaymentResponse(rawHeader);
  } catch {
    try {
      decoded = JSON.parse(Buffer.from(rawHeader, 'base64').toString('utf8'));
    } catch {
      return { settled: false, txHash: null };
    }
  }
  if (!decoded || typeof decoded !== 'object') return { settled: false, txHash: null };
  // Normalize x402 v1 network aliases ('celo' / 'celo-sepolia') before validating settlement.
  const mappedNet = resolveCeloNetwork(decoded.network, true);
  const normalizedSettlement = mappedNet ? { ...decoded, network: mappedNet.caip2 } : decoded;
  // A variable settlement header is only a hint to find the on-chain transfer.
  const upto = quote.requirement?.scheme === 'upto';
  if (upto && decoded.amount !== undefined && (!POSITIVE_ATOMIC_RE.test(String(decoded.amount))
    || BigInt(decoded.amount) > BigInt(quote.amount))) return { settled:false, txHash:null };
  const checked = validateSettlement(
    normalizedSettlement,
    { network: quote.network, amount: upto ? String(decoded.amount) : quote.amount },
    expectedPayer,
  );
  for (const field of ['payTo', 'recipient']) {
    if (decoded[field] !== undefined && !sameAddress(decoded[field], quote.payTo)) {
      return { settled: false, txHash: null };
    }
  }
  if (!checked.ok) {
    // Preserve an unverified broadcast hash hint for upto (settlement_pending or successful receipt
    // omitting optional payer per @x402/core) so finalized on-chain lookup can reconcile.
    const hintHash = upto
      && (decoded.success === false || (decoded.success === true && decoded.payer === undefined))
      && normalizedSettlement.network === quote.network
      && (decoded.payer === undefined || sameAddress(decoded.payer, expectedPayer))
      && TX_HASH_RE.test(String(decoded.transaction ?? ''))
      ? String(decoded.transaction).toLowerCase()
      : null;
    return { settled: false, txHash: hintHash };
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
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('request_aborted'), { code: 'request_aborted' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function matchChallengeEntry(entry, { allowV1, expectedChainId }) {
  if (!entry || typeof entry !== 'object') return null;
  const upto = !allowV1 && acceptsUpto(entry);
  if (!upto && entry.scheme !== X402_SCHEME) return null;
  const net = resolveCeloNetwork(entry.network, allowV1);
  if (!net) return null;
  if (expectedChainId !== undefined && net.chainId !== expectedChainId) return null;
  if (!normalizeAddress(entry.asset)) return null;
  const assetInfo = findCeloX402Asset(net.chainId, entry.asset);
  if (!assetInfo) return null;
  if (upto && assetInfo.symbol !== 'USDC') return null;
  const payTo = normalizeAddress(entry.payTo);
  if (!payTo) return null;
  const rawAmount = allowV1 ? entry.maxAmountRequired : entry.amount;
  const amount = String(rawAmount ?? '');
  if (!POSITIVE_ATOMIC_RE.test(amount)) return null;
  const transferMethod = entry.extra?.assetTransferMethod ?? X402_ASSET_TRANSFER_METHOD;
  if (!upto && transferMethod !== X402_ASSET_TRANSFER_METHOD) return null;
  const tokenName = allowV1 ? (entry.extra?.name ?? assetInfo.eip712Name) : entry.extra?.name;
  const tokenVersion = allowV1 ? (entry.extra?.version ?? assetInfo.eip712Version) : entry.extra?.version;
  if (!upto && (tokenName !== assetInfo.eip712Name || tokenVersion !== assetInfo.eip712Version)) return null;
  if (!Number.isSafeInteger(entry.maxTimeoutSeconds) || entry.maxTimeoutSeconds < 1 || entry.maxTimeoutSeconds > 600) {
    return null;
  }
  return { net, assetInfo, payTo, amount };
}

/**
 * Probe any HTTPS non-private/non-loopback Celo USDC x402 v1 or v2 endpoint without spending or signing.
 * Supports x402 v2 (`PAYMENT-REQUIRED` header) and x402 v1 (JSON body `x402Version === 1`, `maxAmountRequired`).
 * @param {{
 *   url: string,
 *   method?: string,
 *   body?: unknown,
 *   headers?: Record<string, string>,
 *   chainId?: number,
 *   preferredAsset?: string,
 *   balancesByAsset?: Record<string, string | bigint>,
 *   allowUpto?: boolean,
 *   fetchImpl?: typeof fetch, // @internal Test-only transport override; production callers MUST omit it to enforce DNS-pinned HTTPS via pinnedHttpsRequest.
 *   dnsLookup?: Function,
 *   signal?: AbortSignal,
 *   now?: () => number,
 *   timeoutMs?: number,
 * }} opts
 */
export async function probeStandardX402({
  url,
  method = 'POST',
  body = undefined,
  headers = undefined,
  chainId = undefined,
  preferredAsset = undefined,
  balancesByAsset = undefined,
  allowUpto = false,
  fetchImpl = undefined,
  dnsLookup = undefined,
  signal = undefined,
  now = Date.now,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
}) {
  const normMethod = String(method ?? 'POST').toUpperCase();
  if (!ALLOWED_METHODS.has(normMethod)) fail('invalid_method');
  const parsedUrl = assertHttpsUrl(url);
  if (!parsedUrl || String(url).length > MAX_URL_LENGTH) fail('unsafe_target');
  const safeHeaders = sanitizeHeaders(headers);
  const serializedBody = serializeBody(normMethod, body);
  if (serializedBody !== undefined) safeHeaders['content-type'] = 'application/json';
  const deadline = performance.now() + Math.max(1_000, Math.min(60_000, Number(timeoutMs) || DEFAULT_PROBE_TIMEOUT_MS));

  const resp = await sendSafeHttps({
    url: parsedUrl.href,
    method: normMethod,
    headers: safeHeaders,
    body: serializedBody,
    fetchImpl,
    dnsLookup,
    signal,
    deadline,
    maxResponseBytes: MAX_CHALLENGE_BODY_BYTES,
  });

  if (resp.status >= 200 && resp.status < 300) fail('payment_not_required');
  if (resp.status !== 402) fail('challenge_unavailable');

  // 1. Try x402 v2 (`PAYMENT-REQUIRED` header).
  const paymentRequiredHeader = headerValue(resp.headers, 'payment-required');
  if (paymentRequiredHeader) {
    if (paymentRequiredHeader.length > MAX_CHALLENGE_HEADER_BYTES) fail('challenge_invalid');
    let decoded;
    try { decoded = decodePaymentRequired(paymentRequiredHeader); } catch { fail('challenge_invalid'); }
    if (!decoded || decoded.x402Version !== 2 || !Array.isArray(decoded.accepts) || decoded.accepts.length === 0) {
      fail('challenge_invalid');
    }
    const resourceUrl = decoded.resource?.url ?? parsedUrl.href;
    const parsedResource = assertHttpsUrl(resourceUrl);
    if (!parsedResource || parsedResource.origin !== parsedUrl.origin) fail('challenge_mismatch');

    const exactMatches = [];
    const uptoMatches = [];
    for (const entry of decoded.accepts) {
      if (!allowUpto && entry?.scheme === 'upto') continue;
      const matched = matchChallengeEntry(entry, { allowV1: false, expectedChainId: chainId });
      if (!matched) continue;
      if (entry?.scheme === 'upto') uptoMatches.push({ entry, ...matched });
      else exactMatches.push({ entry, ...matched });
    }
    if (exactMatches.length === 0 && uptoMatches.length === 0) {
      fail(allowUpto && decoded.accepts.some(e => e?.scheme === 'upto') ? 'upto_unsupported' : 'unsupported_network');
    }
    let chosenOffer;
    let orderedOffers;
    if (exactMatches.length > 0) {
      const picked = selectCeloX402Offer(exactMatches, { preferredAsset, balancesByAsset });
      if ('code' in picked) fail(picked.code);
      chosenOffer = picked.selected;
      orderedOffers = picked.ordered;
    } else {
      if (uptoMatches.length > 1) fail('ambiguous_payment_requirement');
      const pickedUpto = selectCeloX402Offer(uptoMatches, { preferredAsset, balancesByAsset });
      if ('code' in pickedUpto) fail(pickedUpto.code);
      chosenOffer = pickedUpto.selected;
      orderedOffers = pickedUpto.ordered;
    }
    const { entry, net, assetInfo, payTo, amount } = chosenOffer;
    const acceptedAssets = orderedOffers.map((o) => ({
      symbol: o.assetInfo.symbol,
      asset: o.assetInfo.address,
      amount: o.amount,
    }));
    const quotedAtMs = now();
    const description = typeof decoded.resource?.description === 'string' ? decoded.resource.description.slice(0, 512) : '';
    const mimeType = typeof decoded.resource?.mimeType === 'string' ? decoded.resource.mimeType.slice(0, 128) : 'application/json';
    const bazaar = decoded.extensions && typeof decoded.extensions === 'object' && !Array.isArray(decoded.extensions)
      && decoded.extensions.bazaar && typeof decoded.extensions.bazaar === 'object' && !Array.isArray(decoded.extensions.bazaar)
      ? decoded.extensions.bazaar
      : null;
    const validatedOffers = orderedOffers.map((o) => Object.freeze({
      network: o.net.caip2,
      v1Network: undefined,
      chainId: o.net.chainId,
      asset: o.assetInfo.address,
      assetSymbol: o.assetInfo.symbol,
      payTo: o.payTo,
      amount: o.amount,
      maxTimeoutSeconds: o.entry.maxTimeoutSeconds,
      resourceUrl: parsedResource.href,
      description,
      mimeType,
      bazaar,
      requirement: o.entry,
      expiresAt: Math.floor(quotedAtMs / 1000) + Math.min(600, o.entry.maxTimeoutSeconds),
    }));
    return {
      protocolVersion: 2,
      bazaar,
      network: net.caip2,
      v1Network: undefined,
      chainId: net.chainId,
      asset: assetInfo.address,
      assetSymbol: assetInfo.symbol,
      acceptedAssets,
      validatedOffers,
      payTo,
      amount,
      maxTimeoutSeconds: entry.maxTimeoutSeconds,
      requestUrl: parsedUrl.href,
      resourceUrl: parsedResource.href,
      description,
      mimeType,
      rawChallenge: decoded,
      requirement: entry,
      quotedAtMs,
      expiresAt: Math.floor(quotedAtMs / 1000) + Math.min(600, entry.maxTimeoutSeconds),
    };
  }

  // 2. Try x402 v1 (JSON body with `x402Version === 1`).
  let parsedBody;
  try { parsedBody = JSON.parse(resp.bodyBuffer.toString('utf8')); } catch { fail('challenge_invalid'); }
  if (!parsedBody || typeof parsedBody !== 'object' || parsedBody.x402Version !== 1
    || !Array.isArray(parsedBody.accepts) || parsedBody.accepts.length === 0) {
    fail('challenge_invalid');
  }
  const matches = [];
  let hadResourceMismatch = false;
  for (const entry of parsedBody.accepts) {
    const matched = matchChallengeEntry(entry, { allowV1: true, expectedChainId: chainId });
    if (!matched) continue;
    const entryResourceUrl = typeof entry.resource === 'string' && entry.resource.trim() ? entry.resource.trim() : parsedUrl.href;
    const parsedEntryResource = assertHttpsUrl(entryResourceUrl);
    if (!parsedEntryResource || parsedEntryResource.origin !== parsedUrl.origin) {
      hadResourceMismatch = true;
      continue;
    }
    matches.push({ entry, ...matched, parsedResource: parsedEntryResource });
  }
  if (matches.length === 0 && hadResourceMismatch) fail('challenge_mismatch');
  const pickedV1 = selectCeloX402Offer(matches, { preferredAsset, balancesByAsset });
  if ('code' in pickedV1) fail(pickedV1.code);
  const { entry, net, assetInfo, payTo, amount, parsedResource } = pickedV1.selected;
  const acceptedAssets = pickedV1.ordered.map((o) => ({
    symbol: o.assetInfo.symbol,
    asset: o.assetInfo.address,
    amount: o.amount,
  }));
  const quotedAtMs = now();
  const validatedOffers = pickedV1.ordered.map((o) => Object.freeze({
    network: o.net.caip2,
    v1Network: typeof o.entry.network === 'string' ? o.entry.network.trim() : o.net.defaultV1,
    chainId: o.net.chainId,
    asset: o.assetInfo.address,
    assetSymbol: o.assetInfo.symbol,
    payTo: o.payTo,
    amount: o.amount,
    maxTimeoutSeconds: o.entry.maxTimeoutSeconds,
    resourceUrl: o.parsedResource.href,
    description: typeof o.entry.description === 'string' ? o.entry.description.slice(0, 512) : '',
    mimeType: typeof o.entry.mimeType === 'string' ? o.entry.mimeType.slice(0, 128) : 'application/json',
    bazaar: o.entry.outputSchema && typeof o.entry.outputSchema === 'object' && !Array.isArray(o.entry.outputSchema)
      ? o.entry.outputSchema
      : null,
    requirement: o.entry,
    expiresAt: Math.floor(quotedAtMs / 1000) + Math.min(600, o.entry.maxTimeoutSeconds),
  }));
  const bazaar = entry.outputSchema && typeof entry.outputSchema === 'object' && !Array.isArray(entry.outputSchema)
    ? entry.outputSchema
    : null;
  return {
    protocolVersion: 1,
    bazaar,
    network: net.caip2,
    v1Network: typeof entry.network === 'string' ? entry.network.trim() : net.defaultV1,
    chainId: net.chainId,
    asset: assetInfo.address,
    assetSymbol: assetInfo.symbol,
    acceptedAssets,
    validatedOffers,
    payTo,
    amount,
    maxTimeoutSeconds: entry.maxTimeoutSeconds,
    requestUrl: parsedUrl.href,
    resourceUrl: parsedResource.href,
    description: typeof entry.description === 'string' ? entry.description.slice(0, 512) : '',
    mimeType: typeof entry.mimeType === 'string' ? entry.mimeType.slice(0, 128) : 'application/json',
    rawChallenge: parsedBody,
    requirement: entry,
    quotedAtMs,
    expiresAt: Math.floor(quotedAtMs / 1000) + Math.min(600, entry.maxTimeoutSeconds),
  };
}

/**
 * Switch a `probeStandardX402` quote to another SDK-validated offer for `assetOrSymbol`.
 * Re-verifies every challenge invariant (`network`, `scheme`, `assetTransferMethod`, EIP-712 domain,
 * `maxTimeoutSeconds <= 600`, `payTo`, and v1 same-origin HTTPS `resource`) before returning the updated quote.
 * Returns `null` if no valid SDK-validated offer exists for that asset.
 * @param {any} quote
 * @param {string} assetOrSymbol
 */
export function selectStandardX402QuoteAsset(quote, assetOrSymbol) {
  if (!quote || (quote.protocolVersion !== 1 && quote.protocolVersion !== 2)) return null;
  if (!Array.isArray(quote.validatedOffers) || quote.validatedOffers.length === 0) return null;
  const wanted = findCeloX402Asset(quote.chainId, assetOrSymbol);
  if (!wanted) return null;
  const offer = quote.validatedOffers.find(
    (item) => item && typeof item.asset === 'string' && item.asset.toLowerCase() === wanted.address.toLowerCase(),
  );
  if (!offer || !offer.requirement || typeof offer.requirement !== 'object') return null;
  const allowV1 = quote.protocolVersion === 1;
  const checked = matchChallengeEntry(offer.requirement, { allowV1, expectedChainId: quote.chainId });
  if (!checked || checked.assetInfo.address.toLowerCase() !== wanted.address.toLowerCase()) return null;
  const parsedRequest = assertHttpsUrl(quote.requestUrl ?? quote.resourceUrl);
  const rawResourceUrl = allowV1
    ? (typeof offer.requirement.resource === 'string' && offer.requirement.resource.trim()
      ? offer.requirement.resource.trim()
      : (quote.requestUrl ?? quote.resourceUrl))
    : (offer.resourceUrl ?? quote.resourceUrl);
  const parsedResource = assertHttpsUrl(rawResourceUrl);
  if (!parsedRequest || !parsedResource || parsedResource.origin !== parsedRequest.origin) return null;
  const quotedAtMs = Number.isSafeInteger(quote.quotedAtMs) ? quote.quotedAtMs : Date.now();
  return {
    ...quote,
    network: checked.net.caip2,
    v1Network: allowV1
      ? (typeof offer.requirement.network === 'string' ? offer.requirement.network.trim() : checked.net.defaultV1)
      : undefined,
    chainId: checked.net.chainId,
    asset: checked.assetInfo.address,
    assetSymbol: checked.assetInfo.symbol,
    payTo: checked.payTo,
    amount: checked.amount,
    maxTimeoutSeconds: offer.requirement.maxTimeoutSeconds,
    resourceUrl: parsedResource.href,
    description: typeof offer.description === 'string' ? offer.description : quote.description,
    mimeType: typeof offer.mimeType === 'string' ? offer.mimeType : quote.mimeType,
    bazaar: offer.bazaar !== undefined ? offer.bazaar : quote.bazaar,
    requirement: offer.requirement,
    expiresAt: Math.floor(quotedAtMs / 1000) + Math.min(600, offer.requirement.maxTimeoutSeconds),
  };
}

/**
 * Pay a standard Celo x402 v1/v2 exact quote or an explicitly enabled v2 upto quote.
 * The upto caller must enforce its approved maximum, allowance and proxy checks.
 * A seller receipt for a variable price is never proof of the actual charge.
 * @param {{
 *   quote: ReturnType<typeof probeStandardX402> extends Promise<infer Q> ? Q : any,
 *   allowUpto?: boolean,
 *   method?: string,
 *   body?: unknown,
 *   headers?: Record<string, string>,
 *   signer: { address: string, signTypedData: (typedData: any) => Promise<string> },
 *   fetchImpl?: typeof fetch, // @internal Test-only transport override; production callers MUST omit it to enforce DNS-pinned HTTPS via pinnedHttpsRequest.
 *   dnsLookup?: Function,
 *   signal?: AbortSignal,
 *   now?: () => number,
 *   timeoutMs?: number,
 *   maxPolls?: number,
 *   sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>,
 * }} opts
 */
export async function payStandardX402({
  quote,
  allowUpto = false,
  method = 'POST',
  body = undefined,
  headers = undefined,
  signer,
  fetchImpl = undefined,
  dnsLookup = undefined,
  signal = undefined,
  now = Date.now,
  timeoutMs = DEFAULT_PAY_TIMEOUT_MS,
  maxPolls = DEFAULT_MAX_POLLS,
  sleepImpl = abortableSleep,
}) {
  if (!quote || (quote.protocolVersion !== 1 && quote.protocolVersion !== 2)) fail('challenge_invalid');
  if (!signer?.address || typeof signer?.signTypedData !== 'function') fail('signer_unavailable');
  const normMethod = String(method ?? 'POST').toUpperCase();
  if (!ALLOWED_METHODS.has(normMethod)) fail('invalid_method');
  const parsedResource = assertHttpsUrl(quote.resourceUrl);
  if (!parsedResource || quote.resourceUrl.length > MAX_URL_LENGTH) fail('unsafe_target');
  const rawRequestUrl = typeof quote.requestUrl === 'string' && quote.requestUrl ? quote.requestUrl : quote.resourceUrl;
  const parsedRequestUrl = assertHttpsUrl(rawRequestUrl);
  if (!parsedRequestUrl || rawRequestUrl.length > MAX_URL_LENGTH || parsedRequestUrl.origin !== parsedResource.origin) {
    fail('unsafe_target');
  }
  const payerAddress = normalizeAddress(signer.address);
  if (!payerAddress) fail('signer_unavailable');
  if (sameAddress(payerAddress, quote.payTo)) fail('self_purchase');
  const safeHeaders = sanitizeHeaders(headers);
  const serializedBody = serializeBody(normMethod, body);
  if (serializedBody !== undefined) safeHeaders['content-type'] = 'application/json';
  if (signal?.aborted) fail('request_aborted');

  // Never downgrade a variable-price permit into a fixed transfer.
  let signedPayload;
  let paymentHeaderName;
  let paymentHeaderValue;
  const upto = quote.requirement?.scheme === 'upto';
  if (upto && allowUpto !== true) fail('upto_unsupported');
  if (upto && quote.protocolVersion !== 2) fail('challenge_invalid');
  if (quote.protocolVersion === 2) {
    signedPayload = upto ? await uptoPayload(quote, signer) : await createExactEvmPaymentPayload({
      paymentRequired: quote.rawChallenge,
      requirement: quote.requirement,
      signer,
    });
    paymentHeaderName = 'payment-signature';
    paymentHeaderValue = encodePaymentSignature(signedPayload);
  } else {
    const quoteAsset = findCeloX402Asset(quote.chainId, quote.asset);
    if (!quoteAsset) fail('challenge_invalid');
    const syntheticV2Requirement = {
      scheme: X402_SCHEME,
      network: quote.network,
      asset: quoteAsset.address,
      amount: quote.amount,
      payTo: quote.payTo,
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
      network: quote.v1Network ?? (quote.chainId === 42220 ? 'celo' : 'celo-sepolia'),
      payload: signedPayload.payload,
    };
    paymentHeaderName = 'x-payment';
    paymentHeaderValue = Buffer.from(JSON.stringify(v1Wire), 'utf8').toString('base64');
  }

  const payload = /** @type {any} */ (signedPayload?.payload);
  const auth = upto ? { nonce:payload.permit2Authorization.nonce, validBefore:payload.permit2Authorization.deadline }
    : payload?.authorization ?? {};
  const validBeforeSec = Number(auth.validBefore);
  const remainingAuthMs = Number.isFinite(validBeforeSec) && validBeforeSec > 0
    ? (validBeforeSec - Math.floor(now() / 1000)) * 1000
    : Infinity;
  const boundedTimeoutMs = Math.max(5_000, Math.min(Number(timeoutMs) || DEFAULT_PAY_TIMEOUT_MS, quote.maxTimeoutSeconds * 1000, remainingAuthMs));
  const deadline = performance.now() + boundedTimeoutMs;

  let resp = await sendSafeHttps({
    url: parsedRequestUrl.href,
    method: normMethod,
    headers: { ...safeHeaders, [paymentHeaderName]: paymentHeaderValue },
    body: serializedBody,
    fetchImpl,
    dnsLookup,
    signal,
    deadline,
    maxResponseBytes: MAX_RESPONSE_BODY_BYTES,
    allowTruncate: true,
  });

  let receipt = parsePaymentReceipt(resp.headers, quote, payerAddress);
  let polls = 0;
  let currentUrl = parsedRequestUrl.href;
  const pollLimit = Math.max(0, Math.min(DEFAULT_MAX_POLLS, Number.isSafeInteger(maxPolls) ? maxPolls : DEFAULT_MAX_POLLS));

  // Async HTTP 202 Accepted polling: strictly same-origin HTTPS Location (resolved relative to currentUrl) + bounded Retry-After + max 10 polls.
  // Preserves any already-observed settlement receipt metadata on thrown poll errors so callers never lose txHash/settlement state.
  while (resp.status === 202 && polls < pollLimit) {
    const location = headerValue(resp.headers, 'location');
    if (!location) break;
    try {
      let pollUrl;
      try { pollUrl = new URL(location, currentUrl); } catch { fail('unsafe_redirect'); }
      const vettedPollUrl = assertHttpsUrl(pollUrl.href);
      if (!vettedPollUrl || vettedPollUrl.origin !== parsedResource.origin) fail('unsafe_redirect');

      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) break;
      const waitMs = Math.min(parseRetryAfterSeconds(headerValue(resp.headers, 'retry-after')) * 1000, remainingMs);
      await sleepImpl(waitMs, signal);
      if (performance.now() >= deadline) break;

      polls += 1;
      resp = await sendSafeHttps({
        url: vettedPollUrl.href,
        method: 'GET',
        headers: { accept: 'application/json, text/plain;q=0.9, */*;q=0.1' },
        body: undefined,
        fetchImpl,
        dnsLookup,
        signal,
        deadline,
        maxResponseBytes: MAX_RESPONSE_BODY_BYTES,
        allowTruncate: true,
      });
      currentUrl = vettedPollUrl.href;
      if (!receipt.settled || upto) {
        const nextReceipt = parsePaymentReceipt(resp.headers, quote, payerAddress);
        if (nextReceipt.settled) {
          receipt = { settled: true, txHash: nextReceipt.txHash ?? receipt.txHash };
        } else if (nextReceipt.txHash && (!receipt.settled || upto)) {
          receipt = { ...receipt, txHash: nextReceipt.txHash };
        }
      }
    } catch (error) {
      if (error && typeof error === 'object' && (receipt.settled || receipt.txHash)) {
        Object.assign(error, {
          payment: receipt.settled ? (upto ? 'seller_reported' : 'settled') : 'unknown',
          paymentTransactionHash: receipt.txHash,
        });
      }
      throw error;
    }
  }

  const contentType = (headerValue(resp.headers, 'content-type') ?? quote.mimeType ?? 'application/octet-stream').split(';')[0].trim().toLowerCase();
  const bodyBuf = resp.truncated ? trimIncompleteTrailingUtf8(resp.bodyBuffer) : resp.bodyBuffer;
  const bodyText = bodyBuf.toString('utf8');
  const delivered = resp.status >= 200 && resp.status < 300 && resp.status !== 202;
  const pending = resp.status === 202;
  return {
    ok: delivered,
    httpStatus: resp.status,
    state: delivered ? 'delivered' : pending ? 'paid_pending' : 'failed',
    payment: receipt.settled ? (upto ? 'seller_reported' : 'settled') : 'unknown',
    paymentTransactionHash: receipt.txHash,
    authorization: {
      nonce: String(auth.nonce ?? ''),
      validAfter: String(auth.validAfter ?? '0'),
      validBefore: String(auth.validBefore ?? '0'),
    },
    protocolVersion: quote.protocolVersion,
    mimeType: contentType,
    bodyText,
    truncatedBody: resp.truncated,
    polls,
  };
}
