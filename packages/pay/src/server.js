// The model-facing stdio MCP server (spine AD-2, AD-11, AD-16). It never imports cli.js, signer.js
// or keychain.js, never holds key bytes, and nothing but the MCP transport writes to stdout.
// profiles.json is append-only and lists only reviewed operations with their qualified providers;
// it stays empty until the trial seller (T2) is reviewed.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID, webcrypto } from 'node:crypto';
import dns from 'node:dns/promises';
import { accessSync, constants as fsConstants, existsSync, statSync } from 'node:fs';
import https from 'node:https';
import { isIP } from 'node:net';
import { createInterface } from 'node:readline';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CancelledNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  buildReceiptFeedbackTypedData,
  computeObjectiveReceiptScore,
  createDirectSelectionResolver,
  evaluateLayerBFeedbackPrompt,
  serializeReceiptFeedbackPayload,
} from '@aigora/sdk/direct';
import {
  assertHttpsUrl,
  createDirectContinuation,
  createNodeDirectDocumentReader,
  createNodeDirectStore,
  isPrivateIp,
  makePinnedLookup,
} from '@aigora/sdk/direct/node';
import { openNodeHumanDecision, openNodeHumanPassphrase } from '@aigora/sdk/direct/node/review';
import { promisify } from 'node:util';
import { z } from 'zod';
import { LEGACY_ROWS, MAINNET, ROW, ROWS, publicClient, registrationReader, usdcBalance } from './chain.js';
import { CLIENTS, REFUSED_CLIENTS } from './config.js';
import { openLedger, payDir, resolvePayHome } from './ledger.js';
import { alias, evaluate, fingerprint, inputDigest, listedPriceAtomic, readPolicy, recheck, usdc, walletView, withBalance } from './policy.js';
import PROFILES from './profiles.json' with { type: 'json' };

const text = value => ({ content: [{ type: /** @type {'text'} */ ('text'), text: JSON.stringify(value) }] });
const pathOf = url => { try { return new URL(url).pathname; } catch { return null; } };
const policyHash = bytes => bytes ? createHash('sha256').update(bytes).digest('hex') : null;

/** Address, network, balance, caps, spend, frozen state and window; never a path, URL, key or row. Creates nothing. */
async function walletStatus({ home, depsFor, now, env, signal = undefined }) {
  let ledger;
  const readRows = { ...ROWS, ...LEGACY_ROWS };
  try { ledger = openLedger(payDir(home), { now, env }); } catch (error) { return { code: error.code ?? 'wallet_unavailable' }; }
  try {
    const view = ledger.check(walletView(readRows));
    if (view.code) return view;
    const row = readRows[view.network];
    return withBalance(view, await usdcBalance(depsFor(row)?.rpc, view.address, row, { signal }));
  } finally { ledger.close(); }
}

const PURCHASE = {
  agentDocId: z.string().min(1).max(160).describe('Catalog agent_doc_id (e.g. 42220_0x8004..._9993) on the wallet network.'),
  serviceDocId: z.string().min(1).max(256).describe('Service service_doc_id from get_agent_profile.'),
  input: z.record(z.string(), z.unknown()).describe('Service input object matching the reviewed operation schema.'),
};
/** A ledger decision as reported to the model: a stop names its code; a human-approved ask is `by: 'human'`. */
const verdict = (decision, human = false) => decision.result === 'stop' ? { code: decision.code, by: 'policy', codes: [decision.code] }
  : { code: null, by: human ? 'human' : 'policy', codes: decision.codes };
const PAGE_LIFETIME = 5 * 60_000, MIN_PAGE_TIME = 20_000;
const atomicOf = sixDecimals => BigInt(sixDecimals.replace('.', ''));
const UNSAFE_DISPLAY_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
/** Strip control characters, line/paragraph separators, and Unicode bidi/format controls before slicing. */
export function sanitizeDisplayText(value, maxLen = 120) {
  if (typeof value !== 'string') return '';
  return value.replace(UNSAFE_DISPLAY_CHARS, '').trim().slice(0, maxLen);
}
const REASONS = {
  payee_unverified: 'unverified payee address',
  over_per_call_cap: 'exceeds per-call cap',
  buy_again: 'repeat purchase of same request',
  terms_refresh: 'terms or identity changed',
};
/** The page's "Why asked" row in English (Provisional AD-408 P1, amending Q3). A3 reads as a first payment unless
 * this seller and alias were approved before, then as a terms or identity change. Unknown codes show as themselves. */
export const reasonText = (codes, knownSeller) => codes.map(code => code === 'new_seller_or_terms'
  ? (knownSeller ? 'terms or identity changed' : 'first payment to this seller')
  : (REASONS[code] ?? code)).join(', ');
/** Local payment approval page display (Provisional AD-408 P1): English labels/buttons/status, standard `.` decimals. */
function pageDisplay({ context, view, input, requestedAtomic, reasons }) {
  const row = context.row, self = context.selfAgent?.idVerified === true && context.selfAgent?.registryListed === true;
  const c = context.candidate, remaining = (cap, spent) => {
    const left = atomicOf(cap) - atomicOf(spent);
    return usdc(String(left > 0n ? left : 0n));
  };
  const sellerName = sanitizeDisplayText(context.seller?.name, 120) || sanitizeDisplayText(c.agentId, 160);
  const agentIdStr = sanitizeDisplayText(String(c.registryAgentId), 80);
  const serviceStr = sanitizeDisplayText(c.service, 120);
  const rawSummary = sanitizeDisplayText(JSON.stringify(input), 200);
  const summary = rawSummary.length > 80 ? `${rawSummary.slice(0, 79)}…` : rawSummary;
  const listed = context.listedPriceAtomic;
  return {
    lang: 'en',
    title: 'Aigora — payment approval (local)',
    reject: 'Reject',
    approve: 'Approve',
    approved: 'Decision recorded — you can close this tab.',
    rejected: 'Rejected — you can close this tab.',
    unavailable: 'Approval unavailable — you can close this tab.',
    rows: [
      ['Seller', `${sellerName} (#${agentIdStr})`],
      ['Service', serviceStr],
      ['Listed / requested', `${listed ? usdc(listed) : '—'} / ${usdc(requestedAtomic)} USDC`],
      ['Network', `${sanitizeDisplayText(row.label, 80)} (${row.chainId}) · Self: ${self ? 'verified' : 'unverified'}`],
      ['Input', `${summary} · SHA-256: ${context.inputSha256}`],
      ['Payee address', `${sanitizeDisplayText(c.payTo, 80)} · ${c.payeeAssociation === 'registered_agent_wallet' ? 'matches registered address' : 'unverified'}`],
      ['Last 24h', `${view.spentLast24h} / ${view.caps.daily} USDC`],
      ['Period', `${view.spentSinceStart} / ${view.caps.total} USDC`],
      ['Remaining', `24h ${remaining(view.caps.daily, view.spentLast24h)} USDC · period ${remaining(view.caps.total, view.spentSinceStart)} USDC`],
      ['Why asked', sanitizeDisplayText(reasons, 240)],
    ],
  };
}
const refusal = (decision, purchaseId) => ({ ...(purchaseId ? { purchaseId } : {}), code: decision.code, decision: { by: decision.by, codes: decision.codes } });
const ABORTED = { code: 'request_aborted', by: 'policy', codes: ['request_aborted'] };
const aborted = context => { if (context.signal?.aborted) { context.decision = ABORTED; throw Object.assign(new Error('request_aborted'), { code: 'request_aborted' }); } };
const payable = status => !status.hasAuthorization && ['unpaid', 'closed_unpaid'].includes(status.payment);
/** What the model sees: the SDK's content-free public status and this call's decision. A delivered result is
 * added only as the bounded envelope (see `withResult`). Never a payload, signature, key, capability URL or path. */
function report(status, context = {}) {
  const decision = context.decision && { by: context.decision.by, codes: context.decision.codes };
  const feedback = {
    ...(context.receiptAttestation ? { receiptAttestation: context.receiptAttestation } : {}),
    ...(context.feedbackPrompt ? { feedbackPrompt: context.feedbackPrompt } : {}),
  };
  if (status.error) return { ...(status.purchaseId ? { purchaseId: status.purchaseId } : {}),
    code: context.decision?.code ?? status.error, ...(decision ? { decision } : {}), ...feedback };
  return { ...status, ...(decision ? { decision } : {}), ...feedback };
}
/** Owner Q2 (2026-10-29): a delivered result goes straight back to the call that asked, as the SDK's envelope
 * (at most 8192 UTF-8 bytes, provider content marked untrusted), released once. Any other target is refused. */
const RESPONSE_LIMIT = 8192;
/** Bytes of what the client really receives: the tool object after text() wraps and escapes it. */
const responseBytes = value => Buffer.byteLength(JSON.stringify(text(value)), 'utf8');
/** Clamp an already-disclosed envelope together with status/decision/feedback within OA-485 8192 UTF-8 bytes. */
function clampEnvelope(shown, envelope) {
  if (envelope.error) return { ...shown, resultCode: envelope.error };
  // OA-485: the WHOLE returned tool result (status, terms, decision, feedback and result, wrapped) stays within 8192 UTF-8 bytes.
  const whole = content => ({ ...shown, result: { ...envelope, content, truncated: envelope.truncated || content !== envelope.content } });
  if (responseBytes(whole(envelope.content)) <= RESPONSE_LIMIT) return whole(envelope.content);
  const chars = [...envelope.content];
  let low = 0, high = chars.length;   // the longest prefix that fits
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (responseBytes(whole(chars.slice(0, middle).join(''))) <= RESPONSE_LIMIT) low = middle; else high = middle - 1;
  }
  const fitted = whole(chars.slice(0, low).join(''));
  return responseBytes(fitted) <= RESPONSE_LIMIT ? fitted : { ...shown, resultCode: 'result_too_large' };
}
async function withResult(continuation, request, status, context, preDisclosed = undefined) {
  const shown = report(status, context);
  if (status.error || status.state !== 'delivered') return shown;
  const envelope = preDisclosed !== undefined ? preDisclosed : await continuation.disclose(request, { purchaseId: status.purchaseId });
  return clampEnvelope(shown, envelope);
}

const REVIEW_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}\/#[a-f0-9]{64}$/;
export const LINUX_XDG_OPEN_PATHS = Object.freeze(['/usr/bin/xdg-open', '/bin/xdg-open']);
const LINUX_BROWSER_PROBE_MS = 250;

function defaultHasExecutable(bin) {
  if (typeof bin !== 'string' || !isAbsolute(bin) || /[\0\r\n]/.test(bin)) return false;
  try {
    if (!statSync(bin).isFile()) return false;
    accessSync(bin, fsConstants.X_OK);
    return true;
  } catch { return false; }
}

function resolveLinuxXdgOpen(hasExecutable = defaultHasExecutable, candidates = LINUX_XDG_OPEN_PATHS) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && isAbsolute(candidate) && !/[\0\r\n]/.test(candidate) && hasExecutable(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** Cross-OS loopback review page launcher; validates loopback URL shape before spawning without a shell. */
export function openBrowserFor(platform = process.platform, env = {}, runExec = promisify(execFile), spawnProc = spawn, linuxOpts = undefined) {
  const hasExecutable = typeof linuxOpts === 'function' ? linuxOpts : (linuxOpts?.hasExecutable ?? defaultHasExecutable);
  const linuxXdgOpenPaths = typeof linuxOpts === 'object' && Array.isArray(linuxOpts?.linuxXdgOpenPaths)
    ? linuxOpts.linuxXdgOpenPaths : LINUX_XDG_OPEN_PATHS;
  const linuxProbeMs = typeof linuxOpts === 'number' && Number.isFinite(linuxOpts) && linuxOpts >= 0
    ? linuxOpts
    : (typeof linuxOpts === 'object' && Number.isFinite(linuxOpts?.probeMs) && linuxOpts.probeMs >= 0
      ? linuxOpts.probeMs : LINUX_BROWSER_PROBE_MS);
  return async url => {
    if (typeof url !== 'string' || !REVIEW_URL.test(url)) throw Object.assign(new Error('approval_unavailable'), { code: 'approval_unavailable' });
    if (platform === 'darwin') return runExec('/usr/bin/open', [url], { timeout: 5000 });
    if (platform === 'linux') {
      if (!env.DISPLAY && !env.WAYLAND_DISPLAY) throw Object.assign(new Error('approval_unavailable'), { code: 'approval_unavailable' });
      const xdgOpen = resolveLinuxXdgOpen(hasExecutable, linuxXdgOpenPaths);
      if (!xdgOpen) throw Object.assign(new Error('approval_unavailable'), { code: 'approval_unavailable' });
      let child;
      try { child = spawnProc(xdgOpen, [url], { detached: true, stdio: 'ignore' }); }
      catch { throw Object.assign(new Error('approval_unavailable'), { code: 'approval_unavailable' }); }
      return new Promise((resolveLaunch, rejectLaunch) => {
        let settled = false;
        let timer;
        const cleanup = () => {
          child?.off?.('error', onError);
          child?.off?.('exit', onExit);
          if (typeof child?.on === 'function') child.on('error', () => {});
        };
        const failLaunch = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanup();
          rejectLaunch(Object.assign(new Error('approval_unavailable'), { code: 'approval_unavailable' }));
        };
        const succeedLaunch = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          cleanup();
          child?.unref?.();
          resolveLaunch(undefined);
        };
        const onError = () => failLaunch();
        const onExit = (code, signal) => {
          if (code === 0 && !signal) succeedLaunch();
          else failLaunch();
        };
        if (typeof child?.on === 'function' && typeof child?.emit === 'function') {
          timer = setTimeout(succeedLaunch, linuxProbeMs);
          timer.unref?.();
          child.on('error', onError);
          child.on('exit', onExit);
        } else {
          succeedLaunch();
        }
      });
    }
    if (platform === 'win32') {
      const root = env?.SystemRoot ?? env?.SYSTEMROOT;
      if (typeof root !== 'string' || !/^[A-Za-z]:\\/.test(root) || /[\0\r\n]/.test(root) || root.split(/[\\/]+/).includes('..')) {
        throw Object.assign(new Error('approval_unavailable'), { code: 'approval_unavailable' });
      }
      const rundll = `${root.replace(/\\+$/, '')}\\System32\\rundll32.exe`;
      return runExec(rundll, ['url.dll,FileProtocolHandler', url], { timeout: 5000, windowsHide: true });
    }
    throw Object.assign(new Error('platform_unsupported'), { code: 'platform_unsupported' });
  };
}

const isFileKeystore = service => typeof service === 'string' && service.startsWith('org.aigora.pay.file.');
const FEEDBACK_TIMEOUT_MS = 5_000;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

const SIGNER_ENV_ALLOWLIST = new Set([
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'USER', 'USERNAME', 'USERDOMAIN', 'LOGNAME',
  'PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'COMSPEC',
  'TMPDIR', 'TMP', 'TEMP',
  'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'WAYLAND_DISPLAY',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'COLORTERM',
]);
const SIGNER_ENV_ALLOWLIST_LOWER = new Set([...SIGNER_ENV_ALLOWLIST].map(k => k.toLowerCase()));

/** Allowlist only minimal OS/home/display/DBus/SystemRoot/PATH/temp/locale vars for the isolated signer subprocess. */
export function scrubSignerEnv(env = {}) {
  const clean = {};
  if (!env || typeof env !== 'object') return clean;
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && SIGNER_ENV_ALLOWLIST_LOWER.has(k.toLowerCase())) {
      clean[k] = v;
    }
  }
  return clean;
}

/** Fail-closed HTTPS validator for the optional AD-406 off-chain attestation receiver URL.
 * Enforces HTTPS on standard port 443, rejects credentials, `.internal`, `.local`, `localhost`,
 * trailing dots, IP literals, and single-label hosts. */
export function parseReceiptFeedbackUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048) return null;
  const parsed = assertHttpsUrl(raw.trim());
  if (!parsed) return null;
  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!rawHost || rawHost.endsWith('.') || isIP(rawHost) !== 0 || !rawHost.includes('.')) return null;
  return parsed.toString();
}

/** DNS-pinned HTTPS POST for AD-406 Layer A receipt feedback: resolves DNS once, rejects any private IP,
 * pins the socket lookup, disables proxy env / redirects, enforces signal timeout, and drains/destroys body.
 * @param {string} endpointUrl
 * @param {unknown} payload
 * @param {{ signal?: AbortSignal, dnsLookup?: any, httpsRequest?: any }} [opts] */
export async function postPinnedReceiptFeedback(endpointUrl, payload, { signal = undefined, dnsLookup = dns.lookup, httpsRequest = https.request } = {}) {
  const safeUrl = parseReceiptFeedbackUrl(endpointUrl);
  if (!safeUrl) throw new Error('feedback_unsafe_target');
  const parsed = new URL(safeUrl);
  const hostname = parsed.hostname.toLowerCase();
  if (signal?.aborted) throw new Error('feedback_aborted');

  const resolved = await raceWithSignal(() => dnsLookup(hostname, { all: true, verbatim: true }), signal);
  if (!Array.isArray(resolved) || resolved.length < 1 || resolved.length > 32) {
    throw new Error('feedback_unsafe_target');
  }
  const vetted = [];
  for (const entry of resolved) {
    const address = typeof entry?.address === 'string' ? entry.address.trim() : '';
    const family = isIP(address);
    if ((family !== 4 && family !== 6) || (entry.family != null && Number(entry.family) !== family) || isPrivateIp(address)) {
      throw new Error('feedback_unsafe_target');
    }
    vetted.push({ address, family });
  }
  if (signal?.aborted) throw new Error('feedback_aborted');

  const lookup = makePinnedLookup(hostname, vetted);
  const bodyBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    const finish = (err, status) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve({ status });
    };
    const onAbort = () => {
      req?.destroy();
      finish(new Error('feedback_aborted'));
    };
    if (signal?.aborted) { finish(new Error('feedback_aborted')); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      req = httpsRequest(parsed, /** @type {any} */ ({
        method: 'POST',
        agent: false,
        proxyEnv: {},
        lookup,
        rejectUnauthorized: true,
        autoSelectFamily: true,
        signal,
        headers: {
          'content-type': 'application/json',
          'content-length': String(bodyBytes.length),
          'accept-encoding': 'identity',
        },
      }), (res) => {
        const statusCode = Number(res?.statusCode ?? 0);
        res?.once?.('error', () => {});
        res?.resume?.();
        res?.destroy?.();
        finish(null, statusCode);
      });
      req.once('error', (err) => finish(err));
      req.end(bodyBytes);
    } catch (err) {
      finish(err);
    }
  });
}

function raceWithSignal(work, feedbackSignal) {
  if (!feedbackSignal) return Promise.resolve().then(work);
  return new Promise((resolve, reject) => {
    if (feedbackSignal.aborted) { reject(new Error('feedback_aborted')); return; }
    const onAbort = () => reject(new Error('feedback_aborted'));
    feedbackSignal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(work).then(
      value => { feedbackSignal.removeEventListener('abort', onAbort); resolve(value); },
      error => { feedbackSignal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function passphraseDisplay({ wallet, reason }) {
  return {
    lang: 'en',
    title: 'Aigora — unlock local wallet',
    rows: [['Wallet', sanitizeDisplayText(wallet, 80)], ['Action', sanitizeDisplayText(reason, 160)]],
    prompt: 'Keystore passphrase',
    submit: 'Unlock',
    cancel: 'Cancel',
    submitted: 'Passphrase submitted — you can close this tab.',
    cancelled: 'Cancelled — you can close this tab.',
    unavailable: 'Unlock unavailable — you can close this tab.',
  };
}

function applyLayerBFeedbackPrompt(status, amountAtomic, context) {
  if (!['canonical', 'finalized', 'settled'].includes(status.payment) || status.state === 'paid_pending') return;
  const layerB = evaluateLayerBFeedbackPrompt({
    amountAtomic,
    delivered: !status.error && status.state === 'delivered',
    failed: Boolean(status.error) || status.state === 'recoverable_error',
  });
  if (layerB.prompt) {
    context.feedbackPrompt = {
      reason: layerB.reason,
      anchorFunding: layerB.anchorFunding,
      optionalTool: layerB.optionalTool,
    };
  }
}

export function validApiKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= 512 && /^[A-Za-z0-9_-]+$/.test(trimmed) ? trimmed : null;
}

/** `rpc` and `select` serve the Sepolia row; `mainnet` ({rpc, select}) serves the Celo Mainnet row.
 * @param {{home?:string, rpc?:any, now?:()=>number, select?:Function, mainnet?:{rpc:any, select:Function}, fetchImpl?:typeof fetch, signer?:any, profiles?:any[], clients?:readonly string[], refusedClients?:readonly string[], env?:Record<string,string|undefined>, openDecision?:typeof openNodeHumanDecision, openPassphrase?:typeof openNodeHumanPassphrase, showBrowser?:(url:string)=>unknown, receiptFeedbackUrl?:string, submitReceiptFeedback?:(payload:any, opts?:{signal?:AbortSignal})=>Promise<{status:string}|void>, feedbackDnsLookup?:Function, feedbackHttpsRequest?:Function}} [deps] */
export function createServer({ home = undefined, rpc = undefined, now = Date.now, select = undefined, mainnet = undefined, fetchImpl = undefined,
  signer = undefined, profiles = PROFILES, clients = CLIENTS, refusedClients = REFUSED_CLIENTS, env = undefined, openDecision = openNodeHumanDecision,
  openPassphrase = openNodeHumanPassphrase, showBrowser = openBrowserFor(process.platform, env ?? {}),
  receiptFeedbackUrl = undefined, submitReceiptFeedback = undefined, feedbackDnsLookup = undefined, feedbackHttpsRequest = undefined } = {}) {
  const effectiveFetch = fetchImpl ?? globalThis.fetch;
  const dir = payDir(home);
  const feedbackEndpoint = parseReceiptFeedbackUrl(receiptFeedbackUrl);
  const server = /** @type {McpServer & { startUnlock: () => Promise<boolean> | null, isAdmittedHost: () => boolean, waitForFeedback: () => Promise<Array<{ status: string }>> }} */ (new McpServer({ name: 'aigora-pay', version: '0.0.0' }));
  const inFlightAborts = new Map();
  function withInFlightAbort(requestId, sdkSignal, work) {
    if (requestId === undefined || requestId === null) return work(sdkSignal);
    const local = new AbortController();
    const prev = inFlightAborts.get(requestId);
    if (prev) prev.abort();
    inFlightAborts.set(requestId, local);
    const combined = sdkSignal ? AbortSignal.any([sdkSignal, local.signal]) : local.signal;
    return Promise.resolve().then(() => work(combined)).finally(() => {
      if (inFlightAborts.get(requestId) === local) inFlightAborts.delete(requestId);
    });
  }
  // Work around @modelcontextprotocol/sdk Protocol._oncancel treating numeric JSON-RPC id 0 as falsy (`if (!requestId)`),
  // and maintain our own inFlightAborts Map so cancellation never depends solely on private SDK internals.
  server.server.setNotificationHandler(CancelledNotificationSchema, notification => {
    const reqId = notification.params?.requestId;
    if (reqId === undefined || reqId === null) return;
    inFlightAborts.get(reqId)?.abort(notification.params?.reason);
    const sdkControllers = /** @type {any} */ (server.server)._requestHandlerAbortControllers;
    if (sdkControllers instanceof Map) sdkControllers.get(reqId)?.abort(notification.params?.reason);
  });
  const processUuid = randomUUID();
  const pendingFeedback = new Set();
  const completedFeedback = [];
  const MAX_COMPLETED_FEEDBACK = 32;
  const feedbackAbort = new AbortController();
  function recordFeedbackOutcome(outcome) {
    completedFeedback.push(outcome);
    if (completedFeedback.length > MAX_COMPLETED_FEEDBACK) completedFeedback.shift();
  }
  const depsFor = row => row?.name === ROW.name ? { rpc, select }
    : row?.name === MAINNET.name || Object.hasOwn(LEGACY_ROWS, row?.name) ? mainnet : undefined;
  const allowedHost = () => {
    const clientName = server.server.getClientVersion()?.name;
    return Boolean(clientName) && !refusedClients.includes(clientName) && clients.includes(clientName);
  };
  const hasNetworkMismatch = (agentDocId, chainId) => {
    const m = /^(\d+)_/.exec(agentDocId);
    return Boolean(m && Number(m[1]) !== chainId);
  };
  /** AD-8: the requesting call, `aigora-pay:<client>:<processUuid>:<requestId>`; null when it cannot be named. */
  const targetOf = requestId => {
    const client = server.server.getClientVersion()?.name, id = String(requestId);
    return /^[\w.-]{1,64}$/.test(client ?? '') && /^[\w.-]{1,64}$/.test(id) ? `aigora-pay:${client}:${processUuid}:${id}` : null;
  };
  let store;
  const openStore = () => (store ??= createNodeDirectStore({ directory: join(dir, 'store'), lockTimeoutMs: 30_000 })
    .catch(error => { store = undefined; throw error; }));

  /** Launch optional Layer A receipt attestation strictly off the buy_service response critical path.
   * Always routes live HTTP submission through DNS-pinned postPinnedReceiptFeedback (never fetchImpl). */
  function launchReceiptFeedback({ typedData, rowId }) {
    let task;
    task = (async () => {
      const timeoutController = new AbortController();
      const timer = setTimeout(() => timeoutController.abort(), FEEDBACK_TIMEOUT_MS);
      timer.unref?.();
      const feedbackSignal = AbortSignal.any([feedbackAbort.signal, timeoutController.signal]);
      let outcome = { status: 'failed' };
      try {
        const signature = await raceWithSignal(() => signer.attestReceipt(typedData, rowId), feedbackSignal);
        const payload = serializeReceiptFeedbackPayload({ typedData, signature });
        if (typeof submitReceiptFeedback === 'function') {
          const out = await raceWithSignal(() => submitReceiptFeedback(payload, { signal: feedbackSignal }), feedbackSignal);
          outcome = { status: out?.status === 'duplicate' ? 'duplicate' : out?.status === 'failed' ? 'failed' : 'submitted' };
        } else if (feedbackEndpoint !== null) {
          const resp = await raceWithSignal(() => postPinnedReceiptFeedback(feedbackEndpoint, payload, {
            signal: feedbackSignal,
            ...(feedbackDnsLookup ? { dnsLookup: feedbackDnsLookup } : {}),
            ...(feedbackHttpsRequest ? { httpsRequest: feedbackHttpsRequest } : {}),
          }), feedbackSignal);
          const statusCode = resp.status;
          outcome = {
            status: statusCode === 201 || statusCode === 200 ? 'submitted'
              : statusCode === 409 ? 'duplicate' : 'failed',
          };
        }
      } catch {
        outcome = { status: 'failed' };
      } finally {
        clearTimeout(timer);
        recordFeedbackOutcome(outcome);
        pendingFeedback.delete(task);
      }
      return outcome;
    })();
    pendingFeedback.add(task);
    return task;
  }

  /** Paying flows: a pinned host (never claude-ai/claude-desktop), then an existing wallet. Every error leaves as a code. */
  async function withWallet(work, { allowLegacy = false } = {}) {
    if (!allowedHost()) return { code: 'host_unsupported' };
    let ledger;
    try { ledger = openLedger(dir, { now, env }); } catch (error) { return { code: error.code ?? 'wallet_unavailable' }; }
    try {
      const policy = readPolicy(ledger.policyBytes()).value;
      if (!policy || !ledger.currentWallet()) return { code: 'wallet_not_set_up' };
      // The row comes from the trusted policy; decide() re-checks that the policy still names it.
      const allowedRows = allowLegacy ? { ...ROWS, ...LEGACY_ROWS } : ROWS;
      const row = allowedRows[policy.network], deps = depsFor(row);
      if (!row || typeof deps?.select !== 'function') return { code: 'network_unsupported' };
      return await work(ledger, policy, row, deps);
    } catch (error) { return { code: typeof error?.code === 'string' ? error.code : 'payment_unavailable' }; }
    finally { ledger.close(); }
  }
  /** Open the decision page for these ask codes, then the OS password (a fresh keychain read by the signer).
   * Null means approved; otherwise the refusal code. The page never outlives `untilMs` (in this clock) − 60 s. */
  async function askHuman(ledger, context, codes, requestedAtomic, untilMs, signal) {
    const remaining = Math.min(PAGE_LIFETIME, untilMs - 60_000 - now());
    if (remaining < MIN_PAGE_TIME) return 'quote_window_too_short';
    const view = ledger.check(walletView(ROWS));
    if (view.code) return view.code;
    const known = ledger.approvals(view.address).some(row => row.seller === context.candidate.agentId && row.service_key === context.alias);
    const outcome = await openDecision({ display: pageDisplay({ context, view, input: context.input, requestedAtomic, reasons: reasonText(codes, known) }),
      expiresAtMs: Date.now() + remaining, showBrowser, signal });
    if (outcome === 'reject') return 'approval_rejected';
    if (outcome !== 'approve') return 'approval_unavailable';
    if (signal?.aborted) return 'request_aborted';
    const currentPolicy = readPolicy(ledger.policyBytes()).value;
    if (isFileKeystore(currentPolicy?.keychain?.service)) {
      const presenceRemaining = Math.min(PAGE_LIFETIME, untilMs - 60_000 - now());
      if (presenceRemaining < MIN_PAGE_TIME) return 'quote_window_too_short';
      let entered = await openPassphrase({
        display: passphraseDisplay({ wallet: currentPolicy.wallet, reason: 'required payment approval' }),
        expiresAtMs: Date.now() + presenceRemaining,
        showBrowser,
        signal,
      });
      if (!entered?.ok || typeof entered.passphrase !== 'string') {
        const isUnavailable = entered?.ok === false && entered.code === 'unavailable';
        return signal?.aborted ? 'request_aborted' : isUnavailable ? 'approval_unavailable' : 'presence_denied';
      }
      try {
        if (await signer.presence(entered.passphrase).catch(() => false) !== true) return 'presence_denied';
      } finally { entered = null; }
    } else if (await signer.presence().catch(() => false) !== true) {
      return 'presence_denied';
    }
    // AD-14: a request cancelled while the human answered gets no approval, durable or one-shot.
    return signal?.aborted ? 'request_aborted' : null;
  }
  /** One continuation per call over this call's bindings. With a context it may pay; without, it only recovers. */
  async function continuationFor(ledger, bindings, context, paying = false) {
    const getOwner = () => {
      const p = readPolicy(ledger.policyBytes()).value;
      if (!p) throw new Error('owner_unavailable');
      return { kind: 'wallet', wallet: p.wallet, chainId: p.chainId, epoch: p.walletEpoch };
    };
    return createDirectContinuation({ bindings, store: await openStore(), getOwner, cryptoImpl: webcrypto, fetchImpl: effectiveFetch, now,
      // AD-8: names this call; after a cancellation it throws, so nothing is consumed into a dead request.
      async getResultTarget() {
        if (context.signal?.aborted || !context.target) throw new Error('target_unavailable');
        return context.target;
      },
      ...(paying ? {
        // AD-14: a cancelled request stops here, the last hook before the SDK's signing marker.
        revalidate: async () => { aborted(context); return revalidator(context.select, context)(); },
        /** AD-1/AD-5: decide() plus the reservation, in one ledger transaction; never a page here. */
        async confirm(details) {
          if (context.signal?.aborted) { context.decision = ABORTED; return false; }
          if (details.kind === 'disclosure') return details.target === context.target;
          if (details.kind !== 'payment') {
            // terms_refresh and buy_again always ask (A1), on the page inside confirm (AD-5).
            const decision = ledger.check(evaluate({ row: context.row, kind: details.kind, context, profiles }));
            if (decision.result === 'stop') { context.decision = verdict(decision); return false; }
            const refused = await askHuman(ledger, context, decision.codes, context.candidate.amount, Infinity, context.signal);
            context.decision = refused ? { code: refused, by: 'human', codes: decision.codes } : verdict(decision, true);
            if (refused) return false;
            // AD-9: an approved terms refresh is an approval of the new terms, so the payment needs no second page.
            if (details.kind === 'terms_refresh') ledger.approve({ wallet: context.wallet, seller: context.candidate.agentId,
              alias: context.alias, fingerprint: fingerprint(context.candidate) });
            return true;
          }
          // A one-shot pre-approval from the page counts only for exactly what was shown, including the exact policy bytes.
          const pre = context.preApproval;
          delete context.preApproval;
          const currentPolicySha256 = policyHash(ledger.policyBytes());
          const human = !!pre && !!currentPolicySha256 && pre.policySha256 === currentPolicySha256
            && pre.purchaseId === details.purchaseId && pre.fingerprint === fingerprint(context.candidate)
            && pre.amount === details.terms.amount && pre.payTo === details.terms.payTo
            && pre.payeeAssociation === details.payeeAssociation && pre.inputSha256 === context.inputSha256;
          const { decision, rowId, policySha256 } = ledger.reserve(evaluate({ row: context.row, kind: 'payment', context, profiles, details }), {
            purchaseId: details.purchaseId, intentDigest: context.intentDigest, nonce: details.nonce, validBefore: details.validBefore,
            serviceDocId: context.reference.serviceDocId, inputSha256: context.inputSha256, termsHash: details.termsHash, human });
          context.decision = verdict(decision, decision.result === 'ask');
          if (rowId === undefined) return false;
          context.reservedPolicySha256 = policySha256;
          context.rowIds.push(rowId);
          context.rowId = rowId;
          return true;
        },
        /** Final pre-signature check before directContinuation sets invoked=true:
         * re-verifies S1-S3 (not frozen), active window, reserved policy_sha256, and live unlocked signer generation
         * so a mid-flow policy edit/freeze/expiry/signer-exit fails cleanly without stranding in reconciliation_required. */
        async checkConsentCurrent() {
          if (context.signal?.aborted) { context.decision = ABORTED; return false; }
          const checked = ledger.check(recheck(ROWS));
          if (checked.result === 'stop') {
            context.decision = { code: checked.code, by: 'policy', codes: [checked.code] };
            return false;
          }
          if (!context.reservedPolicySha256 || checked.policySha256 !== context.reservedPolicySha256) {
            context.decision = { code: 'policy_changed', by: 'policy', codes: ['policy_changed'] };
            return false;
          }
          const currentPolicy = readPolicy(ledger.policyBytes()).value;
          if (!currentPolicy) {
            context.decision = { code: 'wallet_not_set_up', by: 'policy', codes: ['wallet_not_set_up'] };
            return false;
          }
          const ready = isFileKeystore(currentPolicy.keychain?.service)
            ? isFileUnlocked(currentPolicy) : isOsUnlocked(currentPolicy);
          if (!ready) {
            context.decision = { code: 'wallet_locked', by: 'policy', codes: ['wallet_locked'] };
            return false;
          }
          return true;
        },
        createSigner: async ({ owner }) => ({
          address: owner.wallet,
          signTypedData: async data => {
            aborted(context);
            try { return await signer.sign(data, context.rowId); }
            catch (error) {
              if (error?.code === 'wallet_locked' || error?.code === 'signer_unavailable') {
                fileUnlocked = null;
                osUnlocked = null;
              }
              throw error;
            }
          },
        }),
        /** AD-6: the balance must cover this amount plus the union of live in-flight rows before and after balanceOf
         * so a competing payment settling mid-RPC cannot disappear from in-flight while balanceOf reflects pre-settlement state.
         * Distinguishes RPC read failures/timeouts (`rpc_unavailable`) from insufficient balance (`funding_unavailable`). */
        async checkFunding({ owner, binding, signal }) {
          aborted(context);
          const fundingSignal = signal && context.signal
            ? AbortSignal.any([signal, context.signal])
            : (signal ?? context.signal);
          const before = ledger.inFlightRows(owner.wallet, { excludeRowId: context.rowId });
          const balance = await usdcBalance(context.rpc, owner.wallet, context.row, { signal: fundingSignal });
          aborted(context);
          if (balance === null) throw new Error('rpc_unavailable');
          const after = ledger.inFlightRows(owner.wallet, { excludeRowId: context.rowId });
          const union = new Map();
          for (const row of before) union.set(row.id, BigInt(row.amount));
          for (const row of after) union.set(row.id, BigInt(row.amount));
          let inFlight = 0n;
          for (const amt of union.values()) inFlight += amt;
          return BigInt(balance) >= BigInt(binding.amount) + inFlight;
        },
      } : { confirm: async details => details.kind === 'disclosure' && !context.signal?.aborted && details.target === context.target }) });
  }

  /** buy_service (Story 4.4): select, guard, dry-run stops, prepare, decide on the quote (an ask opens the page),
   * then pay under the table. A repeat asks buy_again first (Story 4.8). */
  async function buy(args, signal, requestId) {
    return withWallet(async (ledger, policy, row, deps) => {
      if (hasNetworkMismatch(args.agentDocId, policy.chainId)) return { code: 'network_mismatch' };
      const target = targetOf(requestId);
      if (!target) return { code: 'target_unavailable' };
      const reference = { agentDocId: args.agentDocId, serviceDocId: args.serviceDocId };
      const selected = await deps.select(reference);
      if (selected.code) return { code: selected.code };
      const context = { reference, ...selected, rowIds: [], decision: null, input: args.input, inputSha256: inputDigest(args.input),
        signal, wallet: policy.wallet, target, row, rpc: deps.rpc, select: deps.select };
      const continuation = await continuationFor(ledger, { [selected.alias]: selected.candidate }, context, true);
      const request = { serviceKey: selected.alias, input: args.input };
      const existing = await continuation.get(request);
      if (args.repeat && existing.error) return report(existing);
      if (!args.repeat && (existing.error ? existing.error !== 'purchase_not_found' : !payable(existing))) {
        return withResult(continuation, request, existing, {});
      }
      // Pre-unlock policy checks run before lazy file-keystore unlock so rejected calls never spam passphrase prompts.
      if (ledger.purchaseExists({ wallet: policy.wallet, seller: reference.agentDocId, serviceDocId: reference.serviceDocId,
        inputSha256: context.inputSha256, alias: selected.alias, service: selected.candidate.service, version: selected.candidate.version })) {
        return { code: 'purchase_exists' };
      }
      const retryPurchaseId = !args.repeat && !existing.error && typeof existing.purchaseId === 'string' ? existing.purchaseId : '';
      const dry = ledger.check(evaluate({ row, kind: 'payment', context, profiles }), retryPurchaseId);
      if (dry.result === 'stop') return refusal(verdict(dry));
      // From here this call may pay. OS keystores retry unlock on demand after startup refusal/restart; file keystores unlock lazily & retryably (P3).
      const lockErr = await ensureKeyReady(policy, signal);
      if (lockErr) return { code: lockErr };
      if (args.repeat) {
        const again = await continuation.buyAgain(request);
        if (again.error) return report(again, context);
        context.decision = null;
      }
      let status = await continuation.prepare(request);
      // An unsigned quote closed unpaid under changed terms asks again (Story 4.6).
      if (status.error === 'selection_stale') status = await continuation.refreshTerms(request);
      if (status.error || status.state !== 'prepared' || status.payment !== 'unpaid') return report(status, context);
      context.intentDigest = status.intentDigest;
      const quoted = ledger.check(evaluate({ row, kind: 'payment', context, profiles, quote: status.terms }), status.purchaseId);
      if (quoted.result === 'stop') return refusal(verdict(quoted), status.purchaseId);
      if (quoted.result === 'ask') {
        const shownPolicySha256 = policyHash(ledger.policyBytes());
        if (!shownPolicySha256) return { purchaseId: status.purchaseId, code: 'policy_untrusted' };
        const refused = await askHuman(ledger, context, quoted.codes, status.terms.amount, status.terms.expiresAt * 1000, signal);
        if (refused) return { purchaseId: status.purchaseId, code: refused, decision: { by: 'human', codes: quoted.codes } };
        if (policyHash(ledger.policyBytes()) !== shownPolicySha256) {
          return { purchaseId: status.purchaseId, code: 'policy_changed', decision: { by: 'human', codes: quoted.codes } };
        }
        context.preApproval = { purchaseId: status.purchaseId, fingerprint: fingerprint(context.candidate), amount: status.terms.amount,
          payTo: context.candidate.payTo, payeeAssociation: context.candidate.payeeAssociation, inputSha256: context.inputSha256,
          policySha256: shownPolicySha256 };
      }
      if (signal?.aborted) return { purchaseId: status.purchaseId, code: 'request_aborted' };
      const payStartedAt = now();
      try { status = await continuation.pay(request); } finally { ledger.release(context.rowIds); }
      const latencyMs = Math.max(0, Math.min(3_600_000, Math.round(now() - payStartedAt)));
      let priv = null;
      let paymentTxHash = null;
      if (status.purchaseId && status.payment) {
        if (['canonical', 'finalized', 'settled'].includes(status.payment)) {
          const candidatePriv = await continuation.getPrivate(request).catch(() => null);
          if (candidatePriv?.purchaseId === status.purchaseId) priv = candidatePriv;
        }
        paymentTxHash = typeof priv?.paymentTransactionHash === 'string' && TX_HASH.test(priv.paymentTransactionHash)
          ? priv.paymentTransactionHash.toLowerCase() : null;
        ledger.setOutcome(status.purchaseId, status.payment, paymentTxHash ?? undefined);
      }
      if (signal?.aborted) return { purchaseId: status.purchaseId, code: 'request_aborted' };
      // Disclose the paid result IMMEDIATELY bound to status.purchaseId; optional Layer A feedback runs off the critical path.
      const disclosed = !status.error && status.state === 'delivered'
        ? await continuation.disclose(request, { purchaseId: status.purchaseId })
        : undefined;
      // Provisional AD-406 Layer A + Provisional AD-408: best-effort 0-CELO-gas EIP-712 receipt attestation
      // launched in the background after paid delivery so a slow/stalled signer or 5 s feedback POST can
      // never delay, consume, or lose a one-shot paid result.
      if (
        !status.error && status.state === 'delivered' && ['canonical', 'finalized'].includes(status.payment)
        && (typeof submitReceiptFeedback === 'function' || feedbackEndpoint !== null)
        && typeof signer?.attestReceipt === 'function' && context.rowId !== undefined && !signal?.aborted
        && paymentTxHash !== null && context.wallet.toLowerCase() !== context.candidate.payTo.toLowerCase()
      ) {
        try {
          const score = computeObjectiveReceiptScore({ httpStatus: 200, schemaValid: true, latencyMs });
          const typedData = buildReceiptFeedbackTypedData({
            chainId: context.candidate.chainId,
            identityRegistry: context.candidate.identityRegistry,
            agentId: context.candidate.registryAgentId,
            serviceDocId: context.reference.serviceDocId,
            paymentTxHash,
            payer: context.wallet,
            payTo: context.candidate.payTo,
            amountAtomic: context.candidate.amount,
            httpStatus: 200,
            schemaValid: true,
            latencyMs,
            ...score,
            issuedAt: Math.floor(now() / 1000),
          });
          // Keep paymentTxHash out of model-visible output (matching directContinuation publicStatus boundary).
          context.receiptAttestation = {
            status: 'queued',
            value: score.value,
            valueDecimals: score.valueDecimals,
            tag1: score.tag1,
            tag2: score.tag2,
          };
          launchReceiptFeedback({ typedData, rowId: context.rowId });
        } catch {
          context.receiptAttestation = { status: 'failed' };
        }
      }
      // Provisional AD-406 Layer B: exception-only quality prompt (> $0.50 USDC or settled post-payment failure).
      // Unpaid/unknown/transient paid_pending outcomes and routine <= $0.50 ($0.01) delivered calls stay silent.
      applyLayerBFeedbackPrompt(status, context.candidate.amount, context);
      return withResult(continuation, request, status, context, disclosed);
    });
  }
  /** get_purchase (Story 4.7): same-ID recovery with no signer; retained bindings first, then the fresh candidate. */
  async function getPurchase(args, signal, requestId) {
    return withWallet(async (ledger, policy, row, deps) => {
      if (hasNetworkMismatch(args.agentDocId, policy.chainId)) return { code: 'network_mismatch' };
      const target = targetOf(requestId);
      if (!target) return { code: 'target_unavailable' };
      const context = { signal, target, rowIds: [], decision: null, row };
      const recover = async (key, binding) => {
        const continuation = await continuationFor(ledger, { [key]: binding }, context), request = { serviceKey: key, input: args.input };
        const status = await continuation.recover(request);
        if (status.error === 'purchase_not_found') return null;
        if (status.purchaseId && status.payment) {
          let settledTxHash;
          if (['canonical', 'finalized', 'settled'].includes(status.payment)) {
            const priv = await continuation.getPrivate(request).catch(() => null);
            if (priv?.purchaseId === status.purchaseId
              && typeof priv.paymentTransactionHash === 'string' && TX_HASH.test(priv.paymentTransactionHash)) {
              settledTxHash = priv.paymentTransactionHash.toLowerCase();
            }
          }
          ledger.setOutcome(status.purchaseId, status.payment, settledTxHash);
        }
        const reportContext = {};
        applyLayerBFeedbackPrompt(status, status.terms?.amount ?? binding.amount, reportContext);
        return withResult(continuation, request, status, reportContext);
      };
      for (const { alias: key, binding } of ledger.retainedBindings(policy.wallet, args.agentDocId, args.serviceDocId)) {
        const found = await recover(key, binding);
        if (found) return found;
      }
      const selected = await deps.select({ agentDocId: args.agentDocId, serviceDocId: args.serviceDocId });
      return selected.code ? { code: selected.code } : (await recover(selected.alias, selected.candidate)) ?? { code: 'purchase_not_found' };
    }, { allowLegacy: true });
  }

  server.registerTool('wallet_status', {
    description: 'Status of the local payment wallet. Read-only.',
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: true },
  }, async (_args, extra) => text(allowedHost()
    ? await withInFlightAbort(extra?.requestId, extra?.signal, signal => walletStatus({ home, depsFor, now, env, signal }))
    : { code: 'host_unsupported' }));
  server.registerTool('buy_service', {
    description: "Buy one reviewed service from a registered seller on the wallet's network with the local wallet, under its rules. A delivered result comes back once, as untrusted provider data.",
    inputSchema: z.strictObject({
      ...PURCHASE,
      repeat: z.literal(true).optional().describe('Set true only to explicitly buy the same service and input again after a prior finalized purchase.'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (args, extra) => text(await withInFlightAbort(extra?.requestId, extra?.signal, signal => buy(args, signal, extra?.requestId))));
  server.registerTool('get_purchase', {
    description: 'Status of an earlier purchase of the same service and input. Recovers it with no new payment; an unreleased result comes back once, as untrusted provider data.',
    inputSchema: z.strictObject(PURCHASE),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args, extra) => text(await withInFlightAbort(extra?.requestId, extra?.signal, signal => getPurchase(args, signal, extra?.requestId))));
  /** OS keystores unlock at program open AND retry lazily on payable buy_service after a startup denial or signer
   * restart (Owner Q4 amendment, deduped across concurrent calls, 0 popups on wallet_status/stopped calls).
   * File keystores (--keystore file) stay lazy on startup (Provisional AD-408 P3) and unlock on the first payable
   * buy_service call with concurrency deduplication and full retry after cancel, timeout, abort, or wrong passphrase. */
  let osUnlocked = null;
  let osUnlockInFlight = null;
  let fileUnlocked = null;
  let fileUnlockInFlight = null;
  const unlockAbort = new AbortController();
  const signerGen = () => (typeof signer?.generation === 'function' ? signer.generation() : 0);
  const isOsUnlocked = policy => Boolean(
    osUnlocked && osUnlocked.wallet === policy.wallet && osUnlocked.epoch === policy.walletEpoch
    && osUnlocked.generation === signerGen(),
  );
  const isFileUnlocked = policy => Boolean(
    fileUnlocked && fileUnlocked.wallet === policy.wallet && fileUnlocked.epoch === policy.walletEpoch
    && fileUnlocked.generation === signerGen(),
  );
  const unsubscribeSignerDisconnect = signer?.onDisconnect?.(() => {
    osUnlocked = null;
    fileUnlocked = null;
  });

  function startOsUnlock(policy) {
    if (!policy || isFileKeystore(policy?.keychain?.service)) return null;
    if (unlockAbort.signal.aborted) return Promise.resolve(false);
    if (isOsUnlocked(policy)) return Promise.resolve(true);
    const startGen = signerGen();
    if (osUnlockInFlight && osUnlockInFlight.wallet === policy.wallet
      && osUnlockInFlight.epoch === policy.walletEpoch && osUnlockInFlight.generation === startGen) {
      return osUnlockInFlight.promise;
    }
    const entry = { wallet: policy.wallet, epoch: policy.walletEpoch, generation: startGen, promise: null };
    entry.promise = Promise.resolve()
      .then(() => signer.unlock())
      .then(() => {
        const stillSameGen = signerGen() === startGen;
        if (!unlockAbort.signal.aborted && stillSameGen) {
          osUnlocked = { wallet: policy.wallet, epoch: policy.walletEpoch, generation: startGen };
        }
        return !unlockAbort.signal.aborted && stillSameGen;
      }, () => {
        if (osUnlocked && osUnlocked.wallet === policy.wallet && osUnlocked.epoch === policy.walletEpoch) {
          osUnlocked = null;
        }
        return false;
      })
      .finally(() => {
        if (osUnlockInFlight === entry) osUnlockInFlight = null;
      });
    osUnlockInFlight = entry;
    return entry.promise;
  }

  async function ensureKeyReady(policy, signal) {
    if (!isFileKeystore(policy?.keychain?.service)) {
      if (signal?.aborted) return 'request_aborted';
      if (unlockAbort.signal.aborted) return 'wallet_locked';
      if (isOsUnlocked(policy)) return null;
      const attempt = startOsUnlock(policy);
      if (!attempt) return 'wallet_locked';
      const outcome = await new Promise(resolve => {
        let done = false;
        const finish = value => {
          if (done) return;
          done = true;
          signal?.removeEventListener('abort', onAbort);
          resolve(value);
        };
        const onAbort = () => finish('aborted');
        if (signal?.aborted) { onAbort(); return; }
        signal?.addEventListener('abort', onAbort, { once: true });
        attempt.then(v => finish(Boolean(v)), () => finish(false));
      });
      if (outcome === 'aborted') return 'request_aborted';
      return outcome ? null : 'wallet_locked';
    }
    if (signal?.aborted) return 'request_aborted';
    if (unlockAbort.signal.aborted) return 'wallet_locked';
    if (isFileUnlocked(policy)) return null;
    while (fileUnlockInFlight && (
      fileUnlockInFlight.abort.signal.aborted
      || fileUnlockInFlight.wallet !== policy.wallet
      || fileUnlockInFlight.epoch !== policy.walletEpoch
      || fileUnlockInFlight.generation !== signerGen()
    )) {
      if (!fileUnlockInFlight.abort.signal.aborted) fileUnlockInFlight.abort.abort();
      await fileUnlockInFlight.promise.catch(() => {});
      if (signal?.aborted) return 'request_aborted';
      if (unlockAbort.signal.aborted) return 'wallet_locked';
      if (isFileUnlocked(policy)) return null;
    }
    if (!fileUnlockInFlight) {
      const attemptAbort = new AbortController();
      const combinedSignal = AbortSignal.any([unlockAbort.signal, attemptAbort.signal]);
      const startGen = signerGen();
      const entry = { wallet: policy.wallet, epoch: policy.walletEpoch, generation: startGen, waiters: new Set(), abort: attemptAbort, promise: null };
      entry.promise = (async () => {
        let entered = null;
        try {
          entered = await openPassphrase({
            display: passphraseDisplay({ wallet: policy.wallet, reason: 'unlock wallet for payment' }),
            expiresAtMs: Date.now() + PAGE_LIFETIME,
            showBrowser,
            signal: combinedSignal,
          });
          if (combinedSignal.aborted || !entered?.ok || typeof entered.passphrase !== 'string') return false;
          const unlockGen = signerGen();
          await signer.unlock(entered.passphrase);
          const stillSameGen = signerGen() === unlockGen;
          if (!unlockAbort.signal.aborted && stillSameGen) {
            fileUnlocked = { wallet: policy.wallet, epoch: policy.walletEpoch, generation: unlockGen };
          }
          return !combinedSignal.aborted && stillSameGen;
        } catch {
          return false;
        } finally {
          entered = null;
          if (fileUnlockInFlight === entry) fileUnlockInFlight = null;
        }
      })();
      fileUnlockInFlight = entry;
    }
    const current = fileUnlockInFlight;
    const token = {};
    current.waiters.add(token);
    try {
      return await new Promise(resolve => {
        let done = false;
        const finish = code => {
          if (done) return;
          done = true;
          signal?.removeEventListener('abort', onAbort);
          resolve(code);
        };
        const onAbort = () => {
          current.waiters.delete(token);
          if (current.waiters.size === 0) current.abort.abort();
          finish('request_aborted');
        };
        if (signal?.aborted) { onAbort(); return; }
        signal?.addEventListener('abort', onAbort, { once: true });
        current.promise.then(
          unlocked => finish(unlocked ? null : 'wallet_locked'),
          () => finish('wallet_locked'),
        );
      });
    } finally {
      current.waiters.delete(token);
    }
  }

  server.startUnlock = () => {
    // Preflight: only a set-up, non-frozen, active-window wallet with a trusted, readable policy on a known row
    // starts the signer. Any refusal or error (an unsafe or unreadable file included) is contained here: nothing
    // starts, and purchases keep returning their usual code. serve() must never fail before initialize and tools/list.
    let ledger, currentPolicy;
    try {
      ledger = openLedger(dir, { now, env });
      const view = ledger.check(walletView(ROWS));
      if (view.code || view.frozen) return null;
      currentPolicy = readPolicy(ledger.policyBytes()).value;
      const at = now();
      if (!currentPolicy || at < currentPolicy.validFromMs || at >= currentPolicy.validUntilMs) return null;
    } catch { return null; } finally { ledger?.close(); }
    if (isFileKeystore(currentPolicy?.keychain?.service)) {
      // Provisional AD-408 P3: never open a surprise browser passphrase page at MCP client startup.
      return null;
    }
    return startOsUnlock(currentPolicy);
  };
  server.isAdmittedHost = allowedHost;
  /** Non-MCP lifecycle helper: drains all in-flight background Layer A feedback tasks and returns their settled outcomes. */
  server.waitForFeedback = async () => {
    while (pendingFeedback.size > 0) await Promise.all([...pendingFeedback]);
    return completedFeedback.splice(0);
  };
  const closeServer = server.close.bind(server);
  server.close = async () => {
    try { unsubscribeSignerDisconnect?.(); } catch {}
    unlockAbort.abort();
    fileUnlocked = null;
    osUnlocked = null;
    for (const controller of inFlightAborts.values()) controller.abort();
    inFlightAborts.clear();
    feedbackAbort.abort();
    while (pendingFeedback.size > 0) await Promise.allSettled([...pendingFeedback]);
    completedFeedback.length = 0;
    const activeStore = store;
    store = undefined;
    if (activeStore) {
      try {
        const opened = await activeStore;
        await opened?.close?.();
      } catch { /* ignore store open/close errors during shutdown */ }
    }
    await Promise.allSettled([
      Promise.resolve().then(() => /** @type {any} */ (select)?.close?.()),
      Promise.resolve().then(() => /** @type {any} */ (mainnet?.select)?.close?.()),
    ]);
    return closeServer();
  };
  return server;
}

/** The row's discovery MCP, connected on first use (get_agent_profile only).
 * When a valid AIGORA_API_KEY is provided, sends it as a Bearer header ONLY to `row.mcpUrl`.
 * @param {import('./chain.js').NetworkRow} [row]
 * @param {string | null} [apiKey]
 * @param {(url: URL, options?: any) => any} [createTransport] */
export function rowMcp(row = ROW, apiKey = null, createTransport = (url, options) => new StreamableHTTPClientTransport(url, options)) {
  let connected;
  let closed = false;
  let closePromise = null;
  const key = validApiKey(apiKey);
  const requestInit = key ? { headers: { authorization: `Bearer ${key}` } } : undefined;
  return {
    async callTool(params, schema, options) {
      if (closed) throw new Error('mcp_closed');
      connected ??= (async () => {
        const client = new Client({ name: 'aigora-pay', version: '0.0.0' });
        await client.connect(createTransport(new URL(row.mcpUrl), requestInit ? { requestInit } : undefined));
        if (closed) {
          await client.close?.().catch(() => {});
          throw new Error('mcp_closed');
        }
        return client;
      })().catch(error => { connected = undefined; throw error; });
      return (await connected).callTool(params, schema, options);
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      const pending = connected;
      connected = undefined;
      closePromise = (async () => {
        if (!pending) return;
        try {
          const client = await pending;
          await client?.close?.();
        } catch { /* ignore failed connect / close errors during shutdown */ }
      })();
      return closePromise;
    },
  };
}

/** Scope an AIGORA_API_KEY strictly to the matching deployment origin:
 * when AIGORA_MCP_URL is unset, only MAINNET receives it; when set, only the origin-matching row receives it. */
export function apiKeyForRow(row, rawApiKey, rawMcpUrl = undefined) {
  const key = validApiKey(rawApiKey);
  if (!key || !row?.mcpUrl) return null;
  if (typeof rawMcpUrl === 'string' && rawMcpUrl.trim()) {
    let targetOrigin;
    try { targetOrigin = new URL(rawMcpUrl.trim()).origin; } catch { return null; }
    return new URL(row.mcpUrl).origin === targetOrigin ? key : null;
  }
  return row.name === MAINNET.name ? key : null;
}

/** @param {{ env?: Record<string, string | undefined> }} [opts] */
export function serve({ env = {} } = {}) {
  const home = resolvePayHome(env);
  const dir = payDir(home);
  const readPublicDocument = createNodeDirectDocumentReader();
  const rpc = publicClient(), select = createSelection({ mcp: rowMcp(ROW, apiKeyForRow(ROW, env.AIGORA_API_KEY, env.AIGORA_MCP_URL)), rpc, readPublicDocument, liveCatalog: true });
  const mainnetRpc = publicClient(MAINNET);
  const mainnet = { rpc: mainnetRpc, select: createSelection({ row: MAINNET, mcp: rowMcp(MAINNET, apiKeyForRow(MAINNET, env.AIGORA_API_KEY, env.AIGORA_MCP_URL)), rpc: mainnetRpc, readPublicDocument, liveCatalog: true }) };
  const signerCwd = existsSync(dir) ? dir : (existsSync(home) ? home : undefined);
  const signer = signerClient(SIGNER, { env: scrubSignerEnv(env), ...(signerCwd ? { cwd: signerCwd } : {}) });
  const server = createServer({ home, rpc, select, mainnet, signer, env, receiptFeedbackUrl: env.AIGORA_RECEIPT_FEEDBACK_URL });
  server.server.oninitialized = () => { if (server.isAdmittedHost()) server.startUnlock(); };
  process.stdin.once('end', () => { signer.close(); server.close().catch(() => {}); });
  return server.connect(new StdioServerTransport());
}

const SIGNER = [process.execPath, '--disable-sigusr1', fileURLToPath(new URL('../bin/aigora-pay.js', import.meta.url)), 'signer'];
/** The pipe to the `aigora-pay signer` child (AD-15): line-JSON, started on first use. The key never
 * enters this process; replies carry a signature or a code. */
export function signerClient(command = SIGNER, options = {}) {
  let child = null, rl = null, sequence = 0, generation = 0, closed = false;
  const pending = new Map();
  const disconnectListeners = new Set();
  const notifyDisconnect = () => {
    for (const listener of [...disconnectListeners]) {
      try { listener(generation); } catch {}
    }
  };
  const failAll = (proc = child) => {
    if (!proc || proc !== child) return;
    child = null;
    generation += 1;
    const activeRl = rl;
    rl = null;
    try { activeRl?.close(); } catch {}
    try { proc.stdin?.end?.(); } catch {}
    for (const { reject } of pending.values()) {
      reject(Object.assign(new Error('signer_unavailable'), { code: 'signer_unavailable' }));
    }
    pending.clear();
    notifyDisconnect();
  };
  function start() {
    const { env: rawEnv, spawnProc = spawn, ...restOptions } = options;
    const proc = spawnProc(command[0], command.slice(1), {
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
      ...restOptions,
      env: scrubSignerEnv(rawEnv),
    });
    child = proc;
    const reader = createInterface({ input: proc.stdout });
    rl = reader;
    reader.on('line', line => {
      if (proc !== child) return;
      let reply; try { reply = JSON.parse(line); } catch { return; }
      const waiting = pending.get(reply?.id);
      if (!waiting) return;
      pending.delete(reply.id);
      if (reply.ok === true) waiting.resolve(reply);
      else waiting.reject(Object.assign(new Error(String(reply.code)), { code: String(reply.code) }));
    });
    proc.stdin?.on?.('error', () => failAll(proc));
    proc.stdout?.on?.('error', () => failAll(proc));
    proc.on('exit', () => failAll(proc)).on('error', () => failAll(proc));
    return proc;
  }
  const request = (op, body = {}) => new Promise((resolve, reject) => {
    if (closed) {
      reject(Object.assign(new Error('signer_unavailable'), { code: 'signer_unavailable' }));
      return;
    }
    let proc;
    try { proc = child ?? start(); }
    catch { reject(Object.assign(new Error('signer_unavailable'), { code: 'signer_unavailable' })); return; }
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    const line = `${JSON.stringify({ id, op, ...body }, (key, value) => typeof value === 'bigint' ? value.toString() : value)}\n`;
    try {
      if (!proc?.stdin || proc.stdin.destroyed || proc.stdin.writableEnded) {
        failAll(proc);
        return;
      }
      proc.stdin.write(line, err => { if (err) failAll(proc); });
    } catch {
      failAll(proc);
    }
  });
  return {
    unlock: (passphrase = undefined) => request('unlock', passphrase !== undefined ? { passphrase } : {}).then(() => undefined),
    presence: (passphrase = undefined) => request('presence', passphrase !== undefined ? { passphrase } : {}).then(reply => reply.present === true),
    sign: (typedData, rowId) => request('sign', { typedData, rowId }).then(reply => reply.signature),
    attestReceipt: (typedData, rowId) => request('attestReceipt', { typedData, rowId }).then(reply => reply.signature),
    generation: () => generation,
    onDisconnect(listener) {
      if (typeof listener !== 'function') return () => {};
      disconnectListeners.add(listener);
      return () => { disconnectListeners.delete(listener); };
    },
    close() {
      closed = true;
      const proc = child;
      if (proc) {
        failAll(proc);
      } else {
        generation += 1;
        notifyDisconnect();
      }
    },
  };
}

/** The row MCP's get_agent_profile, by agent_doc_id only. A delisted agent is null. */
async function getAgentProfile(mcp, agentDocId, signal) {
  const result = await mcp.callTool({ name: 'get_agent_profile', arguments: { agent_doc_id: agentDocId } }, undefined, { signal });
  const body = result?.content?.[0]?.type === 'text' ? JSON.parse(result.content[0].text) : null;
  if (result?.isError) {
    if (body?.error === 'NOT_FOUND') return null;
    throw new Error('unavailable');
  }
  return body;
}

/** Trusted selection (Story 4.2) over host adapters: the row MCP client, a read-only row RPC client
 * and the SDK document reader. Resolves `{agentDocId, serviceDocId}` into the per-call
 * `{alias, candidate, listedPriceAtomic}`, or `{code}`. Provider qualification is decide()'s S9.
 * @param {{ row?: import('./chain.js').NetworkRow, mcp: any, rpc: any, readPublicDocument: any, profiles?: any[], liveCatalog?: boolean, now?: () => number }} opts */
export function createSelection({ row = ROW, mcp, rpc, readPublicDocument, profiles = PROFILES, liveCatalog = false, now = Date.now }) {
  const readRegistration = registrationReader(rpc, now, row);
  async function select(reference) {
    /** @type {any} */
    let service;
    let unknown = false, seller, selfAgent;
    const readProfile = async (agentDocId, { signal }) => {
      const profile = await getAgentProfile(mcp, agentDocId, signal);
      if (!profile || profile.registration_pending === true || profile.listed === false) return null;
      // S5 (OA-314 / OA-453 Rule 3 on Mainnet): the profile's Self Agent ID, verified, in this row's Self registry.
      const identity = profile.self_agent_identity;
      seller = { name: sanitizeDisplayText(profile.name, 120) };
      selfAgent = { id: typeof identity?.self_agent_id === 'string' ? identity.self_agent_id : null,
        idVerified: identity?.verified === true && typeof identity?.self_agent_id === 'string',
        registryListed: !!row.selfRegistry && String(identity?.registry ?? '').toLowerCase() === row.selfRegistry.toLowerCase() };
      service = (Array.isArray(profile.services) ? profile.services : []).find(entry => entry?.service_doc_id === reference.serviceDocId);
      // Refuse an unknown or unreviewed service here, before any registration, metadata or seller read.
      unknown = !service || !profiles.some(p => p.serviceVersion === service.version && p.path === pathOf(service.url));
      return unknown ? null : profile;
    };
    const resolved = await createDirectSelectionResolver({ chain: row, profiles, readProfile, readRegistration,
      readPublicDocument, now, cryptoImpl: webcrypto })(reference);
    if (unknown) return { code: 'unknown_service' };
    if (resolved.status !== 'candidate') return { code: resolved.status === 'unavailable' ? 'selection_unavailable' : resolved.status };
    const reg = resolved.registration;
    return {
      alias: alias(resolved.serviceKey, reference.agentDocId),
      candidate: resolved.binding,
      listedPriceAtomic: listedPriceAtomic(service?.price_usdc),
      seller,
      selfAgent,
      ...(liveCatalog ? {
        catalogAdmitted: true,
        catalogPin: {
          chainId: reg.chainId,
          identityRegistry: reg.identityRegistry,
          registryAgentId: reg.agentId,
          origin: resolved.binding.origin,
          registrationOwner: reg.owner,
        },
      } : {}),
    };
  }
  select.close = () => mcp?.close?.();
  return select;
}

/** The continuation's `revalidate`: re-resolve this call's reference, keep the context current, compare by alias,
 * and require the listed price to still match. On a row that requires Self (Mainnet, OA-314), every revalidation, including the last one before signing, also
 * requires the seller's Self Agent ID to stay verified, in the row's registry, and unchanged. */
export const revalidator = (select, context) => async () => {
  const fresh = await select(context.reference);
  if (!fresh.candidate || fresh.alias !== context.alias) throw new Error('selection_unavailable');
  // S6 again, on every revalidation: the listed price must still equal the amount being paid (both canonical
  // atomic decimals; the amount is never 0). A blank, missing or changed listing stops before signing.
  if (fresh.listedPriceAtomic !== fresh.candidate.amount) throw new Error('selection_unavailable');
  if (context.row?.selfRegistry && !(fresh.selfAgent?.idVerified === true && fresh.selfAgent.registryListed === true
    && fresh.selfAgent.id === context.selfAgent?.id)) throw new Error('selection_unavailable');
  Object.assign(context, {
    candidate: fresh.candidate,
    listedPriceAtomic: fresh.listedPriceAtomic,
    seller: fresh.seller,
    selfAgent: fresh.selfAgent,
    ...(fresh.catalogAdmitted !== undefined ? { catalogAdmitted: fresh.catalogAdmitted, catalogPin: fresh.catalogPin } : {}),
  });
  return { binding: fresh.candidate };
};
