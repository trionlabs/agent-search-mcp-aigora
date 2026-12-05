// Client-side selected-document reader. Never imported into the public MCP HTTP path.
// The pure URL/IP/pinning policy is a bounded copy from Indexer ipfsFetch.js
// SHA256 5e95ad246cac6e71c179958adce647ee71ed44015bb2fa54c8dc87a302153f41;
// strict rootCID/UnixFS helpers are copied from verifiedIpfs.js
// SHA256 156e6b8c1b1499d99a74091ed73114266ea9e40606587835b948b08c8d0761ce.
// Keep these guards reconciled with their upstream tests; unsupported CID/DAG
// forms fail closed rather than falling back to an unverified gateway response.
import https from 'node:https';
import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { createHash, timingSafeEqual } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { V4_BLOCKED, inV4Cidr } from './directAddressPolicy.js';

function v4Int(ip) {
  if (isIP(ip) !== 4) return null;
  const octets = ip.split('.').map(Number);
  return (((octets[0] << 24) >>> 0) + (octets[1] << 16) + (octets[2] << 8) + octets[3]) >>> 0;
}

function v4FromWords(hi, lo) {
  return `${(hi >>> 8) & 255}.${hi & 255}.${(lo >>> 8) & 255}.${lo & 255}`;
}

/** Parse IPv6 into eight 16-bit words, including a dotted IPv4 suffix. */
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

function isPrivateV4(ip) {
  const value = v4Int(ip);
  if (value === null) return true;
  return V4_BLOCKED.some(([base, prefix]) => inV4Cidr(value, base, prefix));
}

function isPrivateV6(ip) {
  const w = ipv6Words(ip);
  if (!w) return true;
  const allZero = w.every((part) => part === 0);
  if (allZero || (w.slice(0, 7).every((part) => part === 0) && w[7] === 1)) return true;

  // IPv4-compatible, IPv4-mapped, and IPv4-translated forms.
  if (w.slice(0, 6).every((part) => part === 0)) return isPrivateV4(v4FromWords(w[6], w[7]));
  if (w.slice(0, 5).every((part) => part === 0) && w[5] === 0xffff) {
    return isPrivateV4(v4FromWords(w[6], w[7]));
  }
  if (w.slice(0, 4).every((part) => part === 0) && w[4] === 0xffff && w[5] === 0) {
    return isPrivateV4(v4FromWords(w[6], w[7]));
  }

  // RFC 6052 well-known NAT64 embeds IPv4 in the low 32 bits. The local-use /48 is blocked
  // outright because its variable prefix layouts can route private IPv4 inside the target network.
  if (w[0] === 0x0064 && w[1] === 0xff9b && w.slice(2, 6).every((part) => part === 0)) {
    return isPrivateV4(v4FromWords(w[6], w[7]));
  }
  if (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0x0001) return true;

  // 6to4 embeds its relay IPv4 after 2002::/16; Teredo embeds/obfuscates IPv4 and is blocked whole.
  if (w[0] === 0x2002 && isPrivateV4(v4FromWords(w[1], w[2]))) return true;
  if (w[0] === 0x2001 && w[1] === 0x0000) return true;

  const first = w[0];
  if ((first & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0) return true; // link/site-local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  if (first === 0x0100 && w.slice(1, 4).every((part) => part === 0)) return true; // discard-only 100::/64
  if (first === 0x2001 && w[1] === 0x0002 && w[2] === 0) return true; // benchmark 2001:2::/48
  if (first === 0x2001 && ((w[1] & 0xfff0) === 0x0010 || (w[1] & 0xfff0) === 0x0020)) return true; // ORCHID
  if (first === 0x2001 && w[1] === 0x0db8) return true; // documentation
  if (first === 0x3fff && (w[1] & 0xf000) === 0) return true; // documentation 3fff::/20
  return (first & 0xe000) !== 0x2000; // current global-unicast allocation is 2000::/3
}

/** True for a non-globally-routable address. Non-IP input fails closed. */
export function isPrivateIp(ip) {
  const raw = bareHostname(ip);
  const version = isIP(raw);
  if (version === 4) return isPrivateV4(raw);
  if (version === 6) return isPrivateV6(raw);
  return true;
}

const bareHostname = (host) => String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');

/** Parse a permitted https URL and reject known local/internal names plus unsafe IP literals. */
export function assertHttpsUrl(u) {
  let url;
  try {
    url = new URL(String(u));
  } catch {
    return null;
  }
  // HTTPS is restricted to its standard effective port. Allowing attacker-selected public ports would
  // turn metadata resolution/health probing into a public-port scanner from Aigora infrastructure.
  // WHATWG normalizes an explicit :443 to the empty string, so this still permits the standard port.
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return null;
  const host = bareHostname(url.hostname);
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return null;
  if (host === 'metadata.google.internal' || host.endsWith('.internal') || host.endsWith('.local')) return null;
  if (isIP(host) && isPrivateIp(host)) return null;
  return url;
}

/** Syntactic/literal gate retained as the public API; DNS safety is enforced immediately before every fetch. */
export function isSafeGateway(u) {
  return assertHttpsUrl(u) !== null;
}


export function normalizeResolvedAddresses(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 32) return null;
  const unique = new Map();
  for (const entry of raw) {
    const address = typeof entry?.address === 'string' ? bareHostname(entry.address) : '';
    const family = isIP(address);
    if ((family !== 4 && family !== 6) || (entry.family != null && Number(entry.family) !== family) || isPrivateIp(address)) {
      return null;
    }
    unique.set(`${family}:${address}`, { address, family });
  }
  return unique.size ? [...unique.values()] : null;
}


function lookupError(message) {
  return Object.assign(new Error(message), { code: 'EHOSTUNREACH' });
}

/** Socket lookup pinned to the exact address set returned by the single vetted DNS resolution. */
export function makePinnedLookup(expectedHostname, vetted) {
  const expected = bareHostname(expectedHostname);
  const addresses = normalizeResolvedAddresses(vetted) ?? [];
  return (hostname, options, callback) => {
    if (bareHostname(hostname) !== expected) return callback(lookupError('redirected hostname is not pinned'));
    const familyOption = typeof options === 'number' ? options : options?.family;
    const requestedFamily = familyOption === 4 || familyOption === 'IPv4'
      ? 4
      : familyOption === 6 || familyOption === 'IPv6'
        ? 6
        : 0;
    const candidates = requestedFamily ? addresses.filter(({ family }) => family === requestedFamily) : addresses;
    if (!candidates.length) return callback(lookupError('no safe pinned address'));
    if (typeof options === 'object' && options?.all) return callback(null, candidates);
    return callback(null, candidates[0].address, candidates[0].family);
  };
}


const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
export function rootCid(uri) {
  if (typeof uri !== 'string') return null;
  const cid = /^ipfs:\/\/([A-Za-z0-9]+)$/.exec(uri)?.[1];
  if (!cid) return null;
  let bytes;
  if (/^Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(cid)) {
    let n = 0n;
    for (const c of cid) n = n * 58n + BigInt(B58.indexOf(c));
    bytes = Buffer.from(n.toString(16).padStart(68, '0'), 'hex');
  } else if (/^b[a-z2-7]{58}$/.test(cid)) {
    let acc = 0, bits = 0;
    const out = [];
    for (const c of cid.slice(1)) {
      acc = (acc << 5) | B32.indexOf(c); bits += 5;
      if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); }
    }
    if ((acc & ((1 << bits) - 1)) !== 0) return null;
    bytes = Buffer.from(out);
  } else return null;
  const codec = bytes.length === 34 ? 0x70 : bytes[1];
  if (bytes.length === 36 && (bytes[0] !== 1 || ![0x55, 0x70].includes(codec))) return null;
  const mh = bytes.length === 34 ? bytes : bytes.subarray(2);
  if (mh.length !== 34 || mh[0] !== 0x12 || mh[1] !== 32) return null;
  return { cid, codec, digest: mh.subarray(2) };
}
function varint(n) {
  const out = [];
  do { const byte = n & 127; n = Math.floor(n / 128); out.push(byte | (n ? 128 : 0)); } while (n);
  return Buffer.from(out);
}
export function verifyRootFile(root, bytes) {
  if (!root) return false;
  let block = Buffer.from(bytes);
  if (root.codec === 0x70) {
    // Canonical UnixFS single-block File: no links, mode or mtime. Other DAG shapes fail closed.
    const data = Buffer.concat([Buffer.from([8, 2, 18]), varint(block.length), block, Buffer.from([24]), varint(block.length)]);
    block = Buffer.concat([Buffer.from([10]), varint(data.length), data]);
  }
  return timingSafeEqual(createHash('sha256').update(block).digest(), root.digest);
}
// Exact canonical protobuf round-trip avoids accepting partial fields, links or ambiguous encodings.
function unpackSingleFile(block) {
  let i = 0;
  const readVarint = () => {
    let n = 0, scale = 1;
    for (let count = 0; count < 5 && i < block.length; count++) {
      const v = block[i++]; n += (v & 127) * scale;
      if (!(v & 128)) return n;
      scale *= 128;
    }
    return -1;
  };
  if (block[i++] !== 10) return null;
  const outer = readVarint();
  if (outer !== block.length - i || block[i++] !== 8 || block[i++] !== 2 || block[i++] !== 18) return null;
  const length = readVarint();
  if (length < 0 || i + length >= block.length) return null;
  const bytes = block.subarray(i, i + length); i += length;
  if (block[i++] !== 24 || readVarint() !== length || i !== block.length) return null;
  const digest = createHash('sha256').update(block).digest();
  return verifyRootFile({ codec: 0x70, digest }, bytes) ? bytes : null;
}

const DEFAULT_GATEWAYS = ['https://ipfs.io/ipfs/', 'https://dweb.link/ipfs/', 'https://ipfs.filebase.io/ipfs/'];
const TIMEOUT_MS = 8000;
const METADATA_BYTES = 32 * 1024;
const DESCRIPTOR_BYTES = 256 * 1024;
function failure(code) { return Object.assign(new Error(code), { code }); }
function fail(code) { throw failure(code); }
function checkDeadline(signal, deadline) {
  if (signal.aborted || performance.now() >= deadline) fail('document_timeout');
}
function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(failure('document_timeout'));
  return new Promise((resolve, reject) => {
    const abort = () => reject(failure('document_timeout'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', abort); resolve(value); },
      (error) => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}
function utf8(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { fail('document_invalid_data'); }
}
function inlineBytes(uri, cap) {
  if (Buffer.byteLength(uri) > cap * 4 + 1024) fail('document_too_large');
  const parts = /^data:([^,]*),([\s\S]*)$/i.exec(uri);
  if (!parts) fail('document_invalid_data');
  const parameters = parts[1].toLowerCase().split(';');
  if (parameters.shift() !== 'application/json'
    || parameters.some((part) => !['base64', 'charset=utf-8', 'enc=gzip'].includes(part))) fail('document_invalid_data');
  let bytes;
  try {
    const payload = decodeURIComponent(parts[2]);
    if (parameters.includes('base64')) {
      bytes = Buffer.from(payload, 'base64');
      if (bytes.toString('base64') !== payload) fail('document_invalid_data');
    } else bytes = Buffer.from(payload, 'utf8');
    if (parameters.includes('enc=gzip')) bytes = gunzipSync(bytes, { maxOutputLength: cap + 1 });
  } catch (error) {
    if (error.code === 'document_invalid_data') throw error;
    if (error.code === 'ERR_BUFFER_TOO_LARGE') fail('document_too_large');
    fail('document_invalid_data');
  }
  if (bytes.length > cap) fail('document_too_large');
  return bytes;
}
/** Shared DNS-pinned HTTPS request over a fresh single-use `https.Agent` (`keepAlive: false`, `maxSockets: 1`,
 * `proxyEnv: {}`, `rejectUnauthorized: true`, pinned socket `lookup`, zero redirects).
 * Resolves DNS once, rejects any private/loopback IP (and optionally raw IP literals), honors `signal`/`deadline`,
 * and destroys both socket/response and agent in `finally`.
 * @param {{
 *   url: string,
 *   method?: string,
 *   headers?: Record<string, string>,
 *   body?: Buffer | string,
 *   signal?: AbortSignal,
 *   deadline?: number,
 *   dnsLookup?: Function,
 *   httpsRequest?: Function,
 *   rejectIpLiterals?: boolean,
 *   maxUrlBytes?: number,
 *   maxResponseBytes?: number,
 *   allowTruncate?: boolean,
 *   drainBody?: boolean,
 *   validateResponse?: (res: any) => void,
 *   timeoutCode?: string,
 *   unsafeTargetCode?: string,
 *   unavailableCode?: string,
 *   tooLargeCode?: string,
 * }} opts
 * @returns {Promise<{ status: number, headers: Record<string, string | string[] | undefined>, body: Buffer, truncated: boolean }>}
 */
export async function pinnedHttpsRequest({
  url: rawUrl,
  method = 'GET',
  headers = {},
  body = undefined,
  signal = undefined,
  deadline = undefined,
  dnsLookup = dns.lookup,
  httpsRequest = https.request,
  rejectIpLiterals = false,
  maxUrlBytes = 8192,
  maxResponseBytes = 256 * 1024,
  allowTruncate = false,
  drainBody = false,
  validateResponse = undefined,
  timeoutCode = 'document_timeout',
  unsafeTargetCode = 'document_unsafe_target',
  unavailableCode = 'document_unavailable',
  tooLargeCode = 'document_too_large',
}) {
  let internal;
  let forwardAbort;
  let deadlineTimer;
  if (deadline !== undefined) {
    internal = new AbortController();
    forwardAbort = () => internal.abort();
    if (signal?.aborted) internal.abort();
    else signal?.addEventListener('abort', forwardAbort, { once: true });
    const remainingMs = Math.ceil(deadline - performance.now());
    if (remainingMs <= 0) internal.abort();
    else {
      deadlineTimer = setTimeout(() => internal.abort(), remainingMs);
      deadlineTimer.unref?.();
    }
  }
  const activeSignal = internal ? internal.signal : signal;
  const checkExpired = () => {
    if (activeSignal?.aborted || (deadline !== undefined && performance.now() >= deadline)) fail(timeoutCode);
  };
  const raceSignal = (promise) => {
    if (!activeSignal) return promise;
    if (activeSignal.aborted) return Promise.reject(failure(timeoutCode));
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(failure(timeoutCode));
      activeSignal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => { activeSignal.removeEventListener('abort', onAbort); resolve(value); },
        (error) => { activeSignal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  };
  let request;
  let response;
  let agent;
  const cancel = () => { request?.destroy?.(); response?.destroy?.(); };
  activeSignal?.addEventListener('abort', cancel, { once: true });
  try {
    checkExpired();
    if (typeof rawUrl !== 'string' || Buffer.byteLength(rawUrl, 'utf8') > maxUrlBytes) fail(tooLargeCode);
    const parsed = assertHttpsUrl(rawUrl);
    if (!parsed) fail(unsafeTargetCode);
    const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (rejectIpLiterals && (!rawHost || rawHost.endsWith('.') || isIP(rawHost) !== 0 || !rawHost.includes('.'))) {
      fail(unsafeTargetCode);
    }
    const hostname = bareHostname(parsed.hostname);
    const literalFamily = isIP(hostname);
    let addresses;
    try {
      addresses = literalFamily
        ? [{ address: hostname, family: literalFamily }]
        : normalizeResolvedAddresses(await raceSignal(Promise.resolve().then(() => dnsLookup(hostname, { all: true, verbatim: true }))));
    } catch {
      checkExpired();
      fail(unsafeTargetCode);
    }
    checkExpired();
    if (!addresses) fail(unsafeTargetCode);

    const lookup = makePinnedLookup(hostname, addresses);
    agent = new https.Agent(/** @type {any} */ ({
      keepAlive: false,
      maxSockets: 1,
      lookup,
      autoSelectFamily: true,
      proxyEnv: {},
    }));
    const bodyBytes = body === undefined ? undefined : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
    const reqHeaders = {
      'accept-encoding': 'identity',
      ...headers,
      ...(bodyBytes !== undefined ? { 'content-length': String(bodyBytes.length) } : {}),
    };
    response = await raceSignal(new Promise((resolve, reject) => {
      try {
        request = httpsRequest(parsed, /** @type {any} */ ({
          method,
          agent,
          lookup,
          rejectUnauthorized: true,
          autoSelectFamily: true,
          ...(activeSignal ? { signal: activeSignal } : {}),
          headers: reqHeaders,
        }), resolve);
        request.once('error', () => reject(failure(unavailableCode)));
        if (bodyBytes !== undefined) request.end(bodyBytes);
        else request.end();
      } catch {
        reject(failure(unavailableCode));
      }
    }));
    checkExpired();
    const status = Number(response?.statusCode ?? 0);
    const respHeaders = response?.headers ?? {};
    if (drainBody) {
      response?.once?.('error', () => {});
      response?.resume?.();
      response?.destroy?.();
      return { status, headers: respHeaders, body: Buffer.alloc(0), truncated: false };
    }
    if (typeof validateResponse === 'function') validateResponse(response);
    const declared = respHeaders['content-length'];
    if (!allowTruncate && declared !== undefined && (!/^\d+$/.test(String(declared)) || Number(declared) > maxResponseBytes)) {
      fail(tooLargeCode);
    }
    const chunks = [];
    let size = 0;
    let truncated = false;
    for await (const chunk of response) {
      checkExpired();
      const bytes = Buffer.from(chunk);
      if (size + bytes.length > maxResponseBytes) {
        if (!allowTruncate) fail(tooLargeCode);
        const remaining = maxResponseBytes - size;
        if (remaining > 0) {
          chunks.push(bytes.subarray(0, remaining));
          size += remaining;
        }
        truncated = true;
        response?.once?.('error', () => {});
        response?.destroy?.();
        break;
      }
      chunks.push(bytes);
      size += bytes.length;
    }
    checkExpired();
    return { status, headers: respHeaders, body: Buffer.concat(chunks, size), truncated };
  } catch (error) {
    checkExpired();
    if (error?.code && [timeoutCode, unsafeTargetCode, unavailableCode, tooLargeCode, 'document_invalid_data'].includes(error.code)) {
      throw error;
    }
    fail(unavailableCode);
  } finally {
    clearTimeout(deadlineTimer);
    if (forwardAbort) signal?.removeEventListener('abort', forwardAbort);
    activeSignal?.removeEventListener('abort', cancel);
    cancel();
    try { agent?.destroy(); } catch {}
  }
}

async function httpsBytes(uri, cap, rawBlock, signal, deadline) {
  const { body } = await pinnedHttpsRequest({
    url: uri,
    method: 'GET',
    headers: { accept: rawBlock ? 'application/vnd.ipld.raw, application/octet-stream' : 'application/json' },
    signal,
    deadline,
    maxUrlBytes: 8192,
    maxResponseBytes: cap,
    validateResponse: (response) => {
      if (response.statusCode !== 200) fail('document_unavailable');
      const type = String(response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      const allowedTypes = rawBlock ? ['application/vnd.ipld.raw', 'application/octet-stream'] : ['application/json'];
      const encoding = String(response.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
      if (!allowedTypes.includes(type) || encoding !== 'identity') fail('document_invalid_data');
    },
  });
  return body;
}

/** Bounded GET-only documents for a trusted client resolver. This does not prove
 * registration, ownership, freshness, quality or permission to spend. The caller
 * selects the current registered URI and owns its outer (at most30s) deadline.
 * @param {{gateways?:string[]}} [options]
 */
export function createNodeDirectDocumentReader({ gateways = DEFAULT_GATEWAYS } = {}) {
  if (!Array.isArray(gateways) || gateways.length < 1 || gateways.length > 4) fail('document_unsafe_target');
  const approvedGateways = gateways.map((gateway) => {
    const url = assertHttpsUrl(gateway);
    if (!url || url.pathname !== '/ipfs/' || url.search || url.hash) fail('document_unsafe_target');
    return url.href;
  });
  /** @param {{uri:string,kind:'metadata'|'descriptor',expectedOrigin?:string}} selection
   * @param {{signal?:AbortSignal}} [options]
   */
  return async function readPublicDocument(selection, { signal } = {}) {
    const controller = new AbortController();
    const deadline = performance.now() + TIMEOUT_MS;
    const abort = () => controller.abort();
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, TIMEOUT_MS);
    try {
      checkDeadline(controller.signal, deadline);
      const { uri, kind, expectedOrigin } = selection ?? {};
      if (typeof uri !== 'string' || !['metadata', 'descriptor'].includes(kind)) fail('document_invalid_data');
      if (kind === 'descriptor' || expectedOrigin !== undefined) {
        const bound = assertHttpsUrl(expectedOrigin);
        const actual = assertHttpsUrl(uri);
        if (!bound || bound.origin !== expectedOrigin || !actual || actual.origin !== bound.origin) fail('document_origin_mismatch');
      }
      const cap = kind === 'descriptor' ? DESCRIPTOR_BYTES : METADATA_BYTES;
      let bytes;
      let integrity;
      if (uri.startsWith('data:')) {
        bytes = inlineBytes(uri, cap); integrity = 'inline';
      } else if (uri.startsWith('ipfs://')) {
        const root = rootCid(uri);
        if (!root) fail('document_unsupported_ipfs');
        let lastError;
        for (const gateway of approvedGateways) {
          try {
            const block = await httpsBytes(`${gateway}${root.cid}?format=raw`, cap + 64, true, controller.signal, deadline);
            if (!timingSafeEqual(createHash('sha256').update(block).digest(), root.digest)) fail('document_integrity_mismatch');
            bytes = root.codec === 0x55 ? block : unpackSingleFile(block);
            if (!bytes) fail('document_unsupported_ipfs');
            if (bytes.length > cap) fail('document_too_large');
            integrity = 'cid-verified';
            break;
          } catch (error) {
            if (['document_timeout', 'document_too_large', 'document_unsupported_ipfs'].includes(error.code)) throw error;
            lastError = error;
          }
        }
        if (!bytes) throw lastError ?? failure('document_unavailable');
      } else {
        bytes = await httpsBytes(uri, cap, false, controller.signal, deadline); integrity = 'https';
      }
      checkDeadline(controller.signal, deadline);
      return { text: utf8(bytes), fetchedAt: Date.now(), contentHash: createHash('sha256').update(bytes).digest('hex'), integrity };
    } finally {
      clearTimeout(timer); signal?.removeEventListener('abort', abort); controller.abort();
    }
  };
}
