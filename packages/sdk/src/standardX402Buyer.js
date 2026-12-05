// Provisional AD-410 — Universal Standard Celo x402 v1/v2 Buyer (Tier 2).
// Admits any HTTPS non-private/non-loopback Celo USDC (eip3009 exact) endpoint supporting:
// - x402 v2: HTTP 402 + `PAYMENT-REQUIRED` header, `PAYMENT-SIGNATURE` header, `PAYMENT-RESPONSE` receipt
// - x402 v1: HTTP 402 + JSON body (`x402Version === 1`, `network: 'celo' | 'celo-sepolia'`, `maxAmountRequired`),
//   `X-PAYMENT` header (base64 JSON), `X-PAYMENT-RESPONSE` receipt
// - Async jobs: HTTP 202 Accepted + same-origin HTTPS `Location` + bounded `Retry-After` polling (max 10 polls).
// Enforces SSRF protection (assertHttpsUrl + DNS-pinned HTTPS via pinnedHttpsRequest when using Node transport,
// zero redirects), bounded body reads, and OA-485 <= 8192 UTF-8 byte untrusted_provider_data envelopes.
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
  if (entry.scheme !== X402_SCHEME) return null;
  const net = resolveCeloNetwork(entry.network, allowV1);
  if (!net) return null;
  if (expectedChainId !== undefined && net.chainId !== expectedChainId) return null;
  if (!sameAddress(entry.asset, net.usdc)) return null;
  const payTo = normalizeAddress(entry.payTo);
  if (!payTo) return null;
  const rawAmount = allowV1 ? entry.maxAmountRequired : entry.amount;
  const amount = String(rawAmount ?? '');
  if (!POSITIVE_ATOMIC_RE.test(amount)) return null;
  const transferMethod = entry.extra?.assetTransferMethod ?? X402_ASSET_TRANSFER_METHOD;
  if (transferMethod !== X402_ASSET_TRANSFER_METHOD) return null;
  const tokenName = allowV1 ? (entry.extra?.name ?? 'USDC') : entry.extra?.name;
  const tokenVersion = allowV1 ? (entry.extra?.version ?? '2') : entry.extra?.version;
  if (tokenName !== 'USDC' || tokenVersion !== '2') return null;
  if (!Number.isSafeInteger(entry.maxTimeoutSeconds) || entry.maxTimeoutSeconds < 1 || entry.maxTimeoutSeconds > 600) {
    return null;
  }
  return { net, payTo, amount };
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

    const matches = [];
    for (const entry of decoded.accepts) {
      const matched = matchChallengeEntry(entry, { allowV1: false, expectedChainId: chainId });
      if (matched) matches.push({ entry, ...matched });
    }
    if (matches.length === 0) fail('unsupported_network');
    if (matches.length > 1) fail('ambiguous_payment_requirement');
    const [{ entry, net, payTo, amount }] = matches;
    const quotedAtMs = now();
    return {
      protocolVersion: 2,
      network: net.caip2,
      v1Network: undefined,
      chainId: net.chainId,
      asset: net.usdc,
      payTo,
      amount,
      maxTimeoutSeconds: entry.maxTimeoutSeconds,
      requestUrl: parsedUrl.href,
      resourceUrl: parsedResource.href,
      description: typeof decoded.resource?.description === 'string' ? decoded.resource.description.slice(0, 512) : '',
      mimeType: typeof decoded.resource?.mimeType === 'string' ? decoded.resource.mimeType.slice(0, 128) : 'application/json',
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
  for (const entry of parsedBody.accepts) {
    const matched = matchChallengeEntry(entry, { allowV1: true, expectedChainId: chainId });
    if (matched) matches.push({ entry, ...matched });
  }
  if (matches.length === 0) fail('unsupported_network');
  if (matches.length > 1) fail('ambiguous_payment_requirement');
  const [{ entry, net, payTo, amount }] = matches;
  const resourceUrl = typeof entry.resource === 'string' && entry.resource.trim() ? entry.resource.trim() : parsedUrl.href;
  const parsedResource = assertHttpsUrl(resourceUrl);
  if (!parsedResource || parsedResource.origin !== parsedUrl.origin) fail('challenge_mismatch');
  const quotedAtMs = now();
  return {
    protocolVersion: 1,
    network: net.caip2,
    v1Network: typeof entry.network === 'string' ? entry.network.trim() : net.defaultV1,
    chainId: net.chainId,
    asset: net.usdc,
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
 * Pay a probed standard Celo x402 v1 or v2 quote via EIP-3009 TransferWithAuthorization,
 * verify any returned settlement receipt, and handle HTTP 202 Accepted same-origin HTTPS async polling.
 * @param {{
 *   quote: ReturnType<typeof probeStandardX402> extends Promise<infer Q> ? Q : any,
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

  // Build EIP-3009 authorization via official @x402/evm ExactEvmScheme for both v2 and v1.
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
      network: quote.network,
      asset: quote.asset,
      amount: quote.amount,
      payTo: quote.payTo,
      maxTimeoutSeconds: quote.maxTimeoutSeconds,
      extra: {
        name: quote.requirement?.extra?.name ?? 'USDC',
        version: quote.requirement?.extra?.version ?? '2',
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

  const auth = /** @type {Record<string, unknown>} */ (signedPayload?.payload?.authorization ?? {});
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
      if (!receipt.settled) {
        const nextReceipt = parsePaymentReceipt(resp.headers, quote, payerAddress);
        if (nextReceipt.settled) receipt = nextReceipt;
      }
    } catch (error) {
      if (error && typeof error === 'object' && (receipt.settled || receipt.txHash)) {
        Object.assign(error, {
          payment: receipt.settled ? 'settled' : 'unknown',
          paymentTransactionHash: receipt.txHash,
        });
      }
      throw error;
    }
  }

  const contentType = (headerValue(resp.headers, 'content-type') ?? quote.mimeType ?? 'application/octet-stream').split(';')[0].trim().toLowerCase();
  const bodyText = resp.bodyBuffer.toString('utf8');
  const delivered = resp.status >= 200 && resp.status < 300 && resp.status !== 202;
  const pending = resp.status === 202;
  return {
    ok: delivered,
    httpStatus: resp.status,
    state: delivered ? 'delivered' : pending ? 'paid_pending' : 'failed',
    payment: receipt.settled ? 'settled' : 'unknown',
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
