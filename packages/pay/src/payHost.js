// In-process local payment host (Provisional AD-410): owns the 4 model-facing payment tools
// (`wallet_status`, `quote_service`, `buy_service`, `get_purchase`), Tier 1 curated auto-pay,
// Tier 2 universal standard Celo x402 v1/v2 mandatory-approval flow, OA-485 8192 B boundary,
// lazy retryable unlock across all keystores, and background Layer A feedback.
// Never imports cli.js, signer.js or keychain.js; never holds key material; never writes to stdout; never reads ambient globals.
import { createHash, randomUUID, webcrypto } from 'node:crypto';
import { join } from 'node:path';
import { splitExcerptQualifiers } from '@aigora/sdk/direct';
import {
  createDirectContinuation,
  createNodeDirectStore,
  payStandardX402,
  probeStandardX402,
} from '@aigora/sdk/direct/node';
import { openNodeHumanDecision, openNodeHumanPassphrase } from '@aigora/sdk/direct/node/review';
import { z } from 'zod';
import {
  PAGE_LIFETIME,
  MIN_PAGE_TIME,
  openBrowserFor,
  pageDisplay,
  reasonText,
  tier2PageDisplay,
} from './browser.js';
import {
  LEGACY_ROWS,
  MAINNET,
  ROW,
  ROWS,
  readAuthorizationState,
  usdcBalance,
} from './chain.js';
import { CLIENTS, REFUSED_CLIENTS } from './config.js';
import { openLedgerAsync, payDir } from './ledger.js';
import {
  evaluate,
  evaluateTier2,
  fingerprint,
  inputDigest,
  listedPriceAtomic,
  readPolicy,
  recheck,
  usdc,
  walletView,
  withBalance,
} from './policy.js';
import PROFILES from './profiles.json' with { type: 'json' };
import {
  createFeedbackRunner,
  layerBFeedbackPrompt,
  parseReceiptFeedbackUrl,
} from './receiptFeedbackClient.js';
import { createSelectionSession } from './selection.js';
import { createUnlockController } from './unlockController.js';

export const LOCAL_PAY_TOOLS = Object.freeze(['wallet_status', 'quote_service', 'buy_service', 'get_purchase']);
export const RESPONSE_LIMIT = 8192;

const text = value => ({ content: [{ type: /** @type {'text'} */ ('text'), text: JSON.stringify(value) }] });
const policyHash = bytes => bytes ? createHash('sha256').update(bytes).digest('hex') : null;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const FRESH_SELECTION_TTL_MS = 15_000;
const ALLOWED_HTTP_METHODS = new Set(['GET', 'POST']);

function resolveCatalogHttpMethod(rawMethod) {
  if (rawMethod === undefined || rawMethod === null) return 'POST';
  if (typeof rawMethod !== 'string') return null;
  const trimmed = rawMethod.trim();
  if (!trimmed) return 'POST';
  const upper = trimmed.toUpperCase();
  return ALLOWED_HTTP_METHODS.has(upper) ? upper : null;
}

const canTier1StopFallBackToTier2 = (stopCode, listedPriceAtomicValue) =>
  stopCode === 'self_agent_required'
  || stopCode === 'provider_unqualified'
  || (stopCode === 'price_mismatch' && listedPriceAtomicValue === null);

function normalizeTier2Headers(rawHeaders, method = undefined, body = undefined) {
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) return undefined;
  /** @type {Record<string, string>} */
  const clean = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const name = String(k).trim().toLowerCase();
    if (name) clean[name] = String(v);
  }
  if (String(method ?? '').toUpperCase() === 'POST' && body !== undefined && Object.hasOwn(clean, 'content-type')) {
    clean['content-type'] = 'application/json';
  }
  const keys = Object.keys(clean).sort();
  return keys.length > 0 ? Object.fromEntries(keys.map(k => [k, clean[k]])) : undefined;
}

const verdict = (decision, human = false) => decision.result === 'stop'
  ? { code: decision.code, by: 'policy', codes: [decision.code] }
  : { code: null, by: human ? 'human' : 'policy', codes: decision.codes };

const refusal = (decision, purchaseId) => ({
  ...(purchaseId ? { purchaseId } : {}),
  code: decision.code,
  decision: { by: decision.by, codes: decision.codes },
});
const ABORTED = { code: 'request_aborted', by: 'policy', codes: ['request_aborted'] };
const aborted = context => {
  if (context.signal?.aborted) {
    context.decision = ABORTED;
    throw Object.assign(new Error('request_aborted'), { code: 'request_aborted' });
  }
};
const payable = status => !status.hasAuthorization && ['unpaid', 'closed_unpaid'].includes(status.payment);

function report(status, context = {}) {
  const decision = context.decision && { by: context.decision.by, codes: context.decision.codes };
  const feedback = {
    ...(context.receiptAttestation ? { receiptAttestation: context.receiptAttestation } : {}),
    ...(context.feedbackPrompt ? { feedbackPrompt: context.feedbackPrompt } : {}),
  };
  if (status.error) {
    return {
      ...(status.purchaseId ? { purchaseId: status.purchaseId } : {}),
      code: context.decision?.code ?? status.error,
      ...(decision ? { decision } : {}),
      ...feedback,
    };
  }
  return { ...status, ...(decision ? { decision } : {}), ...feedback };
}

/** Bytes of what the MCP client receives after text() wraps and escapes it. */
const responseBytes = value => Buffer.byteLength(JSON.stringify(text(value)), 'utf8');

/** Clamp an already-disclosed envelope together with status/decision/feedback within OA-485 8192 UTF-8 bytes.
 * Reuses SDK `splitExcerptQualifiers` so `json_excerpt` clamping preserves qualifiers and valid JSON. */
function clampEnvelope(shown, envelope, { fallbackToText = false } = {}) {
  if (envelope.error) return { ...shown, resultCode: envelope.error };
  const whole = (content, forceTruncated = false, formatOverride = undefined) => ({
    ...shown,
    result: {
      ...envelope,
      ...(formatOverride ? { format: formatOverride } : {}),
      content,
      truncated: forceTruncated || envelope.truncated || content !== envelope.content,
    },
  });
  if (responseBytes(whole(envelope.content)) <= RESPONSE_LIMIT) return whole(envelope.content);

  if (envelope.format === 'json_excerpt') {
    let parsed;
    let parseOk = true;
    try { parsed = JSON.parse(envelope.content); } catch { parseOk = false; }
    if (parseOk) {
      let qualifiers;
      let excerptSource;
      if (envelope.truncated === true && parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && typeof parsed.excerpt === 'string' && parsed.qualifiers && typeof parsed.qualifiers === 'object') {
        qualifiers = parsed.qualifiers;
        excerptSource = parsed.excerpt;
      } else {
        ({ qualifiers, excerptSource } = splitExcerptQualifiers(envelope.operation, parsed));
      }
      const chars = [...excerptSource];
      const pack = count => whole(JSON.stringify({ qualifiers, excerpt: chars.slice(0, count).join('') }), true);
      if (responseBytes(pack(0)) <= RESPONSE_LIMIT) {
        let low = 0, high = chars.length;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          if (responseBytes(pack(middle)) <= RESPONSE_LIMIT) low = middle; else high = middle - 1;
        }
        const fitted = pack(low);
        return responseBytes(fitted) <= RESPONSE_LIMIT ? fitted : { ...shown, resultCode: 'result_too_large' };
      }
      if (!fallbackToText) return { ...shown, resultCode: 'result_too_large' };
    } else if (!fallbackToText) {
      return { ...shown, resultCode: 'result_too_large' };
    }
  }

  const formatOverride = envelope.format === 'json_excerpt' && fallbackToText ? 'text_excerpt' : undefined;
  const chars = [...envelope.content];
  let low = 0, high = chars.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (responseBytes(whole(chars.slice(0, middle).join(''), true, formatOverride)) <= RESPONSE_LIMIT) low = middle;
    else high = middle - 1;
  }
  const fitted = whole(chars.slice(0, low).join(''), true, formatOverride);
  return responseBytes(fitted) <= RESPONSE_LIMIT ? fitted : { ...shown, resultCode: 'result_too_large' };
}

async function withResult(continuation, request, status, context, preDisclosed = undefined) {
  const shown = report(status, context);
  if (status.error || status.state !== 'delivered') return shown;
  const envelope = preDisclosed !== undefined ? preDisclosed : await continuation.disclose(request, { purchaseId: status.purchaseId });
  return clampEnvelope(shown, envelope);
}

/** AD-6 funding check shared by Tier 1 and Tier 2: balance must cover `amountAtomic` plus the union of live
 * in-flight rows before and after `balanceOf` so a competing payment settling mid-RPC cannot be under-counted. */
async function checkFundingAtomic(ledger, rpc, wallet, row, amountAtomic, excludeRowId, signal) {
  if (signal?.aborted) throw Object.assign(new Error('request_aborted'), { code: 'request_aborted' });
  const before = ledger.inFlightRows(wallet, { excludeRowId });
  const balance = await usdcBalance(rpc, wallet, row, { signal });
  if (signal?.aborted) throw Object.assign(new Error('request_aborted'), { code: 'request_aborted' });
  if (balance === null) throw Object.assign(new Error('rpc_unavailable'), { code: 'rpc_unavailable' });
  const after = ledger.inFlightRows(wallet, { excludeRowId });
  const union = new Map();
  for (const r of before) union.set(r.id, BigInt(r.amount));
  for (const r of after) union.set(r.id, BigInt(r.amount));
  let inFlight = 0n;
  for (const amt of union.values()) inFlight += amt;
  return BigInt(balance) >= BigInt(amountAtomic) + inFlight;
}

const WALLET_STATUS_SCHEMA = z.strictObject({});
const QUOTE_SERVICE_SCHEMA = z.strictObject({
  url: z.string().min(1).max(2048).optional().describe('HTTPS endpoint URL of a Celo USDC x402 v1/v2 service to quote without spending.'),
  method: z.enum(['GET', 'POST']).optional().describe('HTTP method for direct URL quote (GET or POST, default POST).'),
  body: z.unknown().optional().describe('Optional JSON request body for direct URL POST quote.'),
  headers: z.record(z.string(), z.string()).optional().describe('Optional non-sensitive request headers for direct URL quote.'),
  agentDocId: z.string().min(1).max(160).optional().describe('Catalog agent_doc_id (e.g. 42220_0x8004..._9993) on the wallet network.'),
  serviceDocId: z.string().min(1).max(256).optional().describe('Catalog service_doc_id from get_agent_profile.'),
  input: z.record(z.string(), z.unknown()).optional().describe('Optional service input payload when quoting a catalog service.'),
});
const BUY_SERVICE_SCHEMA = z.strictObject({
  agentDocId: z.string().min(1).max(160).optional().describe('Catalog agent_doc_id (e.g. 42220_0x8004..._9993) on the wallet network.'),
  serviceDocId: z.string().min(1).max(256).optional().describe('Service service_doc_id from get_agent_profile.'),
  input: z.record(z.string(), z.unknown()).optional().describe('Service input object matching the service schema.'),
  repeat: z.literal(true).optional().describe('Set true only to explicitly buy the same service and input again after a prior finalized purchase.'),
  url: z.string().min(1).max(2048).optional().describe('Direct HTTPS URL of a standard Celo USDC x402 v1/v2 endpoint (Tier 2: always requires human approval).'),
  method: z.enum(['GET', 'POST']).optional().describe('HTTP method for direct Tier 2 x402 call (GET or POST, default POST).'),
  body: z.unknown().optional().describe('Optional JSON request body for direct Tier 2 POST call.'),
  headers: z.record(z.string(), z.string()).optional().describe('Optional non-sensitive request headers for direct Tier 2 call.'),
  maxAmountUsdc: z.string().min(1).max(32).optional().describe('Maximum USDC decimal price ceiling (e.g. "0.05") for Tier 2 standard x402 calls; required for direct url calls.'),
});
const GET_PURCHASE_SCHEMA = z.strictObject({
  purchaseId: z.string().min(1).max(128).optional().describe('Ledger purchaseId returned by an earlier buy_service call for read-only status lookup.'),
  agentDocId: z.string().min(1).max(160).optional().describe('Catalog agent_doc_id for curated same-ID recovery.'),
  serviceDocId: z.string().min(1).max(256).optional().describe('Service service_doc_id for curated same-ID recovery.'),
  input: z.record(z.string(), z.unknown()).optional().describe('Original service input object for curated same-ID recovery.'),
});

function toMcpInputSchema(zodSchema) {
  const json = /** @type {Record<string, unknown>} */ (z.toJSONSchema(zodSchema));
  const { $schema: _ignored, ...rest } = json;
  return rest;
}

const TOOL_SPECS = Object.freeze([
  Object.freeze({
    name: 'wallet_status',
    description: 'Status of the local payment wallet. Read-only.',
    schema: WALLET_STATUS_SCHEMA,
    inputSchema: toMcpInputSchema(WALLET_STATUS_SCHEMA),
    annotations: Object.freeze({ readOnlyHint: true }),
  }),
  Object.freeze({
    name: 'quote_service',
    description: 'Probe a Celo USDC x402 v1/v2 endpoint or catalog service to inspect its live price, network, payee, and approval tier without signing or spending. Direct URL quotes and catalog fallback probes send HTTP requests (GET or POST) to the target endpoint without signing or spending.',
    schema: QUOTE_SERVICE_SCHEMA,
    inputSchema: toMcpInputSchema(QUOTE_SERVICE_SCHEMA),
    annotations: Object.freeze({ readOnlyHint: false, idempotentHint: false, openWorldHint: true }),
  }),
  Object.freeze({
    name: 'buy_service',
    description: 'Buy one Celo x402 service with the local wallet under its rules: Tier 1 curated Self-verified services follow auto-pay rules after first approval; Tier 2 standard x402 endpoints always require local human approval. A delivered result comes back once, as untrusted provider data.',
    schema: BUY_SERVICE_SCHEMA,
    inputSchema: toMcpInputSchema(BUY_SERVICE_SCHEMA),
    annotations: Object.freeze({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }),
  }),
  Object.freeze({
    name: 'get_purchase',
    description: 'Inspect or recover an earlier purchase with no new payment: pass purchaseId for ledger status, or agentDocId+serviceDocId+input for curated recovery (an unreleased result comes back once, as untrusted provider data).',
    schema: GET_PURCHASE_SCHEMA,
    inputSchema: toMcpInputSchema(GET_PURCHASE_SCHEMA),
    annotations: Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }),
  }),
]);
const TOOL_SPEC_MAP = new Map(TOOL_SPECS.map(spec => [spec.name, spec]));

/**
 * Create the in-process local payment host consumed directly by both `packages/pay/src/server.js`
 * (standalone stdio MCP) and `packages/mcp/src/payServer.js` (multiplexed bridge without InMemoryTransport).
 * @param {{home?:string, rpc?:any, now?:()=>number, select?:any, mainnet?:{rpc:any, select:any}, fetchImpl?:typeof fetch, dnsLookup?:Function, sleepImpl?:(ms:number, signal?:AbortSignal)=>Promise<void>, signer?:any, profiles?:any[], clients?:readonly string[], refusedClients?:readonly string[], env?:Record<string,string|undefined>, openDecision?:typeof openNodeHumanDecision, openPassphrase?:typeof openNodeHumanPassphrase, showBrowser?:(url:string)=>unknown, receiptFeedbackUrl?:string, submitReceiptFeedback?:(payload:any, opts?:{signal?:AbortSignal})=>Promise<{status:string}|void>, feedbackDnsLookup?:Function, feedbackHttpsRequest?:Function}} [deps]
 */
export function createPayHost({
  home = undefined,
  rpc = undefined,
  now = Date.now,
  select = undefined,
  mainnet = undefined,
  fetchImpl = undefined,
  dnsLookup = undefined,
  sleepImpl = undefined,
  signer = undefined,
  profiles = PROFILES,
  clients = CLIENTS,
  refusedClients = REFUSED_CLIENTS,
  env = undefined,
  openDecision = openNodeHumanDecision,
  openPassphrase = openNodeHumanPassphrase,
  showBrowser = openBrowserFor(process.platform, env ?? {}),
  receiptFeedbackUrl = undefined,
  submitReceiptFeedback = undefined,
  feedbackDnsLookup = undefined,
  feedbackHttpsRequest = undefined,
} = {}) {
  const effectiveFetch = fetchImpl ?? globalThis.fetch;
  const dir = payDir(home);
  const feedbackEndpoint = parseReceiptFeedbackUrl(receiptFeedbackUrl);
  const processUuid = randomUUID();
  const inFlightAborts = new Map();
  const requestSettledListeners = new Set();
  let initializedClientName;

  const unlock = createUnlockController({ signer, openPassphrase, showBrowser });
  const feedback = createFeedbackRunner({ signer, feedbackEndpoint, submitReceiptFeedback, feedbackDnsLookup, feedbackHttpsRequest });

  const notifyRequestSettled = requestId => {
    for (const listener of [...requestSettledListeners]) {
      try { listener(requestId); } catch {}
    }
  };

  function withInFlightAbort(requestId, externalSignal, work) {
    if (requestId === undefined || requestId === null) {
      return externalSignal?.aborted ? Promise.resolve({ code: 'request_aborted' }) : work(externalSignal);
    }
    if (externalSignal?.aborted) {
      notifyRequestSettled(requestId);
      return Promise.resolve({ code: 'request_aborted' });
    }
    const local = new AbortController();
    const prev = inFlightAborts.get(requestId);
    if (prev) prev.abort();
    inFlightAborts.set(requestId, local);
    const combined = externalSignal ? AbortSignal.any([externalSignal, local.signal]) : local.signal;
    return Promise.resolve().then(() => work(combined)).finally(() => {
      if (inFlightAborts.get(requestId) === local) inFlightAborts.delete(requestId);
      notifyRequestSettled(requestId);
    });
  }

  const depsFor = row => row?.name === ROW.name ? { rpc, select }
    : row?.name === MAINNET.name || Object.hasOwn(LEGACY_ROWS, row?.name) ? mainnet : undefined;

  const isAdmittedHost = (clientName = initializedClientName) =>
    typeof clientName === 'string' && clientName.length > 0
    && !refusedClients.includes(clientName) && clients.includes(clientName);

  const hasNetworkMismatch = (agentDocId, chainId) => {
    const m = /^(\d+)_/.exec(agentDocId);
    return Boolean(m && Number(m[1]) !== chainId);
  };

  /** AD-8: the requesting call, `aigora-pay:<client>:<processUuid>:<requestId>`; null when it cannot be named. */
  const targetOf = (requestId, clientName) => {
    const id = String(requestId);
    return /^[\w.-]{1,64}$/.test(clientName ?? '') && /^[\w.-]{1,64}$/.test(id)
      ? `aigora-pay:${clientName}:${processUuid}:${id}`
      : null;
  };

  let store;
  const openStore = () => (store ??= createNodeDirectStore({
    directory: join(dir, 'store'),
    lockTimeoutMs: 30_000,
    ...(home ? { homeDir: home } : {}),
  }).catch(error => { store = undefined; throw error; }));

  /** Read-only wallet status; creates nothing. */
  async function walletStatus(signal) {
    let ledger;
    const readRows = { ...ROWS, ...LEGACY_ROWS };
    try { ledger = await openLedgerAsync(dir, { now, env }); } catch (error) { return { code: error.code ?? 'wallet_unavailable' }; }
    try {
      const view = ledger.check(walletView(readRows));
      if (view.code) return view;
      const row = readRows[view.network];
      return withBalance(view, await usdcBalance(depsFor(row)?.rpc, view.address, row, { signal }));
    } finally { ledger.close(); }
  }

  /** Paying/wallet flows: admitted host first, then open ledger + read policy (distinguishing `policy_invalid` from `wallet_not_set_up`). */
  async function withWallet(clientName, work, { allowLegacy = false, requireSelect = true } = {}) {
    if (!isAdmittedHost(clientName)) return { code: 'host_unsupported' };
    let ledger;
    try { ledger = await openLedgerAsync(dir, { now, env }); } catch (error) { return { code: error.code ?? 'wallet_unavailable' }; }
    try {
      if (!ledger.currentWallet()) return { code: 'wallet_not_set_up' };
      const parsed = readPolicy(ledger.policyBytes());
      const policy = parsed.value;
      if (!policy) return { code: parsed.code ?? 'wallet_not_set_up' };
      const allowedRows = allowLegacy ? { ...ROWS, ...LEGACY_ROWS } : ROWS;
      const row = allowedRows[policy.network], deps = depsFor(row);
      if (!row || (requireSelect && typeof deps?.select !== 'function')) return { code: 'network_unsupported' };
      return await work(ledger, policy, row, deps ?? {});
    } catch (error) { return { code: typeof error?.code === 'string' ? error.code : 'payment_unavailable' }; }
    finally { ledger.close(); }
  }

  /** Check S1-S3, active window, policy-hash match, and live unlocked signer right before signing. */
  function checkConsentSync(ledger, reservedPolicySha256) {
    const checked = ledger.check(recheck(ROWS));
    if (checked.result === 'stop') return checked.code;
    if (!reservedPolicySha256 || checked.policySha256 !== reservedPolicySha256) return 'policy_changed';
    if (!ledger.currentWallet()) return 'wallet_not_set_up';
    const parsed = readPolicy(ledger.policyBytes());
    if (!parsed.value) return parsed.code ?? 'wallet_not_set_up';
    if (!unlock.isReady(parsed.value)) return 'wallet_locked';
    return null;
  }

  /** Open the loopback decision page, then verify human presence via `unlock.verifyPresence`. */
  async function askHumanPage(ledger, display, untilMs, signal) {
    const remaining = Math.min(PAGE_LIFETIME, untilMs - 60_000 - now());
    if (remaining < MIN_PAGE_TIME) return 'quote_window_too_short';
    const outcome = await openDecision({ display, expiresAtMs: Date.now() + remaining, showBrowser, signal });
    if (outcome === 'reject') return 'approval_rejected';
    if (outcome !== 'approve') return 'approval_unavailable';
    if (signal?.aborted) return 'request_aborted';
    const parsed = readPolicy(ledger.policyBytes());
    if (!parsed.value) return parsed.code ?? 'wallet_not_set_up';
    return unlock.verifyPresence(parsed.value, untilMs, signal, now);
  }

  async function askHumanTier1(ledger, context, codes, requestedAtomic, untilMs, signal) {
    const view = ledger.check(walletView(ROWS));
    if (view.code) return view.code;
    const known = ledger.approvals(view.address).some(row => row.seller === context.candidate.agentId && row.service_key === context.alias);
    const display = pageDisplay({ context, view, input: context.input, requestedAtomic, reasons: reasonText(codes, known) });
    return askHumanPage(ledger, display, untilMs, signal);
  }

  async function askHumanTier2(ledger, {
    row,
    quote,
    method,
    body,
    headers = undefined,
    inputSha256,
    sellerName,
    serviceName,
    payeeAssociation = 'unverified_direct_url',
    registration = undefined,
    codes,
    untilMs,
    signal,
  }) {
    const view = ledger.check(walletView(ROWS));
    if (view.code) return view.code;
    const display = tier2PageDisplay({
      row,
      view,
      quote,
      method,
      body,
      headers,
      inputSha256,
      sellerName,
      serviceName,
      payeeAssociation,
      registration,
      reasons: reasonText(codes, false),
    });
    return askHumanPage(ledger, display, untilMs, signal);
  }

  async function continuationFor(ledger, bindings, context, paying = false) {
    const getOwner = () => {
      if (!ledger.currentWallet()) throw new Error('owner_unavailable');
      const p = readPolicy(ledger.policyBytes()).value;
      if (!p) throw new Error('owner_unavailable');
      return { kind: 'wallet', wallet: p.wallet, chainId: p.chainId, epoch: p.walletEpoch };
    };
    return createDirectContinuation({
      bindings,
      store: await openStore(),
      getOwner,
      cryptoImpl: webcrypto,
      fetchImpl: effectiveFetch,
      now,
      async getResultTarget() {
        if (context.signal?.aborted || !context.target) throw new Error('target_unavailable');
        return context.target;
      },
      ...(paying ? {
        revalidate: async (_binding, opts) => {
          aborted(context);
          const combinedSignal = opts?.signal && context.signal
            ? AbortSignal.any([opts.signal, context.signal])
            : (opts?.signal ?? context.signal);
          const fresh = await context.session.revalidate({ signal: combinedSignal });
          // Sync session's updated candidate/listedPrice/seller/selfAgent onto context for decide()/pageDisplay().
          Object.assign(context, context.session.state);
          return fresh;
        },
        readAuthorization: params => {
          aborted(context);
          const readSignal = params?.signal && context.signal
            ? AbortSignal.any([params.signal, context.signal])
            : (params?.signal ?? context.signal);
          return readAuthorizationState(context.rpc, { ...params, signal: readSignal });
        },
        async confirm(details) {
          if (context.signal?.aborted) { context.decision = ABORTED; return false; }
          if (details.kind === 'disclosure') return details.target === context.target;
          if (details.kind !== 'payment') {
            const decision = ledger.check(evaluate({ row: context.row, kind: details.kind, context, profiles }));
            if (decision.result === 'stop') { context.decision = verdict(decision); return false; }
            const refused = await askHumanTier1(ledger, context, decision.codes, context.candidate.amount, Infinity, context.signal);
            context.session.invalidate();
            context.decision = refused ? { code: refused, by: 'human', codes: decision.codes } : verdict(decision, true);
            if (refused) return false;
            if (details.kind === 'terms_refresh') {
              ledger.approve({ wallet: context.wallet, seller: context.candidate.agentId, alias: context.alias, fingerprint: fingerprint(context.candidate) });
            }
            return true;
          }
          context.session.beginPreSign();
          const pre = context.preApproval;
          delete context.preApproval;
          const currentPolicySha256 = policyHash(ledger.policyBytes());
          const human = !!pre && !!currentPolicySha256 && pre.policySha256 === currentPolicySha256
            && pre.purchaseId === details.purchaseId && pre.fingerprint === fingerprint(context.candidate)
            && pre.amount === details.terms.amount && pre.payTo === details.terms.payTo
            && pre.payeeAssociation === details.payeeAssociation && pre.inputSha256 === context.inputSha256;
          const { decision, rowId, policySha256 } = ledger.reserve(evaluate({ row: context.row, kind: 'payment', context, profiles, details }), {
            purchaseId: details.purchaseId,
            intentDigest: context.intentDigest,
            nonce: details.nonce,
            validBefore: details.validBefore,
            serviceDocId: context.reference.serviceDocId,
            inputSha256: context.inputSha256,
            termsHash: details.termsHash,
            human,
          });
          context.decision = verdict(decision, decision.result === 'ask');
          if (rowId === undefined) return false;
          context.reservedPolicySha256 = policySha256;
          context.rowIds.push(rowId);
          context.rowId = rowId;
          return true;
        },
        async checkConsentCurrent() {
          if (context.signal?.aborted) { context.decision = ABORTED; return false; }
          const err = checkConsentSync(ledger, context.reservedPolicySha256);
          if (err) {
            context.decision = { code: err, by: 'policy', codes: [err] };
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
              if (error?.code === 'wallet_locked' || error?.code === 'signer_unavailable') unlock.clearCache();
              throw error;
            }
          },
        }),
        async checkFunding({ owner, binding, signal }) {
          aborted(context);
          const fundingSignal = signal && context.signal
            ? AbortSignal.any([signal, context.signal])
            : (signal ?? context.signal);
          return checkFundingAtomic(ledger, context.rpc, owner.wallet, context.row, binding.amount, context.rowId, fundingSignal);
        },
      } : {
        confirm: async details => details.kind === 'disclosure' && !context.signal?.aborted && details.target === context.target,
      }),
    });
  }

  /** Format a normalized read-only quote_service response. */
  function formatQuote({
    tier,
    quote,
    sellerName = undefined,
    serviceName = undefined,
    payeeAssociation = undefined,
    expectedPayee = undefined,
    registrationBlockNumber = undefined,
    requiresHumanApproval,
    recoveryGuaranteed,
    wouldRefuse = undefined,
  }) {
    return {
      tier,
      protocolVersion: quote.protocolVersion,
      network: quote.network,
      chainId: quote.chainId,
      asset: quote.asset,
      payTo: quote.payTo,
      ...(payeeAssociation ? { payeeAssociation } : {}),
      ...(expectedPayee ? { expectedPayee } : {}),
      ...(registrationBlockNumber ? { registrationBlockNumber } : {}),
      amountAtomic: quote.amount,
      amountUsdc: usdc(quote.amount),
      maxTimeoutSeconds: quote.maxTimeoutSeconds,
      resourceUrl: quote.resourceUrl,
      ...(sellerName ? { sellerName } : {}),
      ...(serviceName ? { serviceName } : {}),
      ...(quote.description ? { description: quote.description } : {}),
      ...(quote.mimeType ? { mimeType: quote.mimeType } : {}),
      requiresHumanApproval,
      recoveryGuaranteed,
      ...(wouldRefuse ? { wouldRefuse } : {}),
    };
  }

  /** quote_service (Provisional AD-410): read-only price/tier/network inspection with zero signing or spending. */
  async function quoteService(args, signal, clientName) {
    if (!isAdmittedHost(clientName)) return { code: 'host_unsupported' };
    const hasUrl = typeof args.url === 'string';
    const hasCatalog = typeof args.agentDocId === 'string' || typeof args.serviceDocId === 'string';
    if ((hasUrl && hasCatalog) || (!hasUrl && !(typeof args.agentDocId === 'string' && typeof args.serviceDocId === 'string'))) {
      return { code: 'invalid_input' };
    }

    // Read wallet network if set up, without requiring a wallet for direct URL quoting.
    let walletPolicy = null;
    let walletRow = null;
    let ledger = null;
    try {
      ledger = await openLedgerAsync(dir, { now, env });
      if (ledger.currentWallet()) {
        const parsed = readPolicy(ledger.policyBytes());
        if (parsed.value) {
          walletPolicy = parsed.value;
          walletRow = ROWS[walletPolicy.network] ?? null;
        }
      }
    } catch { /* wallet_not_set_up or unavailable: direct URL quote still works unpinned */ }
    finally { ledger?.close(); }

    if (hasUrl) {
      try {
        const quote = await probeStandardX402({
          url: args.url,
          method: args.method ?? 'POST',
          body: args.body,
          headers: args.headers,
          ...(walletRow ? { chainId: walletRow.chainId } : {}),
          ...(fetchImpl ? { fetchImpl } : {}),
          ...(dnsLookup ? { dnsLookup } : {}),
          signal,
          now,
        });
        return formatQuote({
          tier: 'standard_x402',
          quote,
          payeeAssociation: 'unverified_direct_url',
          requiresHumanApproval: true,
          recoveryGuaranteed: false,
        });
      } catch (error) {
        return { code: typeof error?.code === 'string' ? error.code : 'challenge_unavailable' };
      }
    }

    // Catalog quote: resolve row from wallet if present, else from agentDocId chain prefix.
    const chainPrefix = /^(\d+)_/.exec(args.agentDocId);
    const targetRow = walletRow ?? (chainPrefix && Number(chainPrefix[1]) === ROW.chainId ? ROW : MAINNET);
    if (walletRow && hasNetworkMismatch(args.agentDocId, walletRow.chainId)) return { code: 'network_mismatch' };
    const deps = depsFor(targetRow);
    if (!deps || typeof deps.select !== 'function') return { code: 'network_unsupported' };
    const reference = { agentDocId: args.agentDocId, serviceDocId: args.serviceDocId };

    const selected = await deps.select(reference, { signal });
    if (signal?.aborted) return { code: 'request_aborted' };

    if (selected.code && ['stale', 'not_found', 'invalid_reference'].includes(selected.code)) {
      return { code: selected.code };
    }
    let fallThroughToTier2 = false;
    if (!selected.code) {
      // Check if Tier 1 curated+Self qualifies (shared fallback eligibility with buy_service):
      // blank catalog price or non-Self/provider_unqualified falls through to Tier 2,
      // while conflicting non-blank catalog price surfaces wouldRefuse: 'price_mismatch'.
      const selfOk = targetRow.chainId !== 42220
        || (selected.selfAgent?.idVerified === true && selected.selfAgent?.registryListed === true);
      const hasBlankPrice = selected.listedPriceAtomic === null;
      const priceMismatch = !hasBlankPrice && selected.listedPriceAtomic !== selected.candidate.amount;
      if (selfOk && !hasBlankPrice) {
        let requiresHumanApproval = true;
        let wouldRefuse = priceMismatch ? 'price_mismatch' : undefined;
        if (walletRow) {
          let checkLedger = null;
          try {
            checkLedger = await openLedgerAsync(dir, { now, env });
            const decision = evaluate({
              row: targetRow,
              kind: 'payment',
              context: { reference, ...selected },
              profiles,
            })({ policyBytes: checkLedger.policyBytes(), snapshot: q => checkLedger.snapshot(q), now: now() });
            if (decision.result === 'stop' && 'code' in decision) {
              if (canTier1StopFallBackToTier2(decision.code, selected.listedPriceAtomic)) {
                fallThroughToTier2 = true;
              } else {
                requiresHumanApproval = true;
                wouldRefuse = decision.code;
              }
            } else {
              requiresHumanApproval = decision.result !== 'auto';
            }
          } catch {
            requiresHumanApproval = true;
          } finally {
            checkLedger?.close();
          }
        }
        if (!fallThroughToTier2) {
          const c = selected.candidate;
          return formatQuote({
            tier: 'aigora_curated',
            quote: {
              protocolVersion: 2,
              network: `eip155:${c.chainId}`,
              chainId: c.chainId,
              asset: c.asset,
              payTo: c.payTo,
              amount: c.amount,
              maxTimeoutSeconds: c.maxTimeoutSeconds,
              resourceUrl: `${c.origin}${c.path}`,
              description: `${c.service} v${c.version}`,
              mimeType: 'application/json',
            },
            sellerName: selected.seller?.name,
            serviceName: c.service,
            payeeAssociation: c.payeeAssociation,
            requiresHumanApproval,
            recoveryGuaranteed: true,
            ...(wouldRefuse ? { wouldRefuse } : {}),
          });
        }
      }
    }

    const fallbackCode = selected.code ?? (fallThroughToTier2 ? 'provider_unqualified' : undefined);
    // Tier 2 catalog fallback: probe live standard x402 endpoint from get_agent_profile.
    if (typeof deps.select.lookupService !== 'function') {
      return { code: fallbackCode ?? 'selection_unavailable' };
    }
    let catalogService;
    try { catalogService = await deps.select.lookupService(reference, { signal }); }
    catch { return { code: signal?.aborted ? 'request_aborted' : (fallbackCode ?? 'selection_unavailable') }; }
    if (!catalogService) return { code: fallbackCode ?? 'unknown_service' };
    if (catalogService.code) return { code: catalogService.code };
    if (typeof catalogService.expectedPayee !== 'string' || !catalogService.expectedPayee) {
      return { code: 'selection_unavailable' };
    }

    const probeMethod = resolveCatalogHttpMethod(catalogService.method);
    if (!probeMethod) return { code: 'invalid_method' };
    try {
      const quote = await probeStandardX402({
        url: catalogService.url,
        method: probeMethod,
        ...(probeMethod === 'POST' && args.input !== undefined ? { body: args.input } : {}),
        ...(args.headers ? { headers: args.headers } : {}),
        chainId: targetRow.chainId,
        ...(fetchImpl ? { fetchImpl } : {}),
        ...(dnsLookup ? { dnsLookup } : {}),
        signal,
        now,
      });
      const expectedPayee = catalogService.expectedPayee.toLowerCase();
      const payToMatches = String(quote.payTo ?? '').toLowerCase() === expectedPayee;
      const payeeAssociation = payToMatches
        ? (catalogService.registration?.agentWallet ? 'registered_agent_wallet' : 'registered_owner')
        : 'mismatch';
      return formatQuote({
        tier: 'standard_x402',
        quote,
        sellerName: catalogService.sellerName,
        serviceName: catalogService.serviceName,
        payeeAssociation,
        ...(payToMatches ? {} : { expectedPayee }),
        ...(catalogService.registration?.blockNumber ? { registrationBlockNumber: catalogService.registration.blockNumber } : {}),
        requiresHumanApproval: true,
        recoveryGuaranteed: false,
        ...(payToMatches ? {} : { wouldRefuse: 'payee_mismatch' }),
      });
    } catch (error) {
      return { code: typeof error?.code === 'string' ? error.code : 'challenge_unavailable' };
    }
  }

  /** Tier 2 Universal Standard Celo x402 v1/v2 purchase: ALWAYS requires loopback human approval, NEVER auto-pays, NEVER writes to approvals. */
  async function buyTier2({
    ledger, policy, row, deps, url, method, body, headers, maxAmountAtomic,
    sellerName, serviceName, reference, expectedPayee = undefined, registration = undefined, target, signal,
  }) {
    // 0. Catalog Tier 2 fail-closed guard: require verified on-chain expectedPayee whenever reference is present.
    if (reference && (typeof expectedPayee !== 'string' || !expectedPayee)) {
      return { code: 'selection_unavailable' };
    }
    const tier2PayeeAssociation = reference
      ? (registration?.agentWallet ? 'registered_agent_wallet' : 'registered_owner')
      : 'unverified_direct_url';

    // 1. Pre-probe wallet/policy health gate (so frozen/expired wallets never make external network calls).
    const preCheck = ledger.check(recheck(ROWS));
    if (preCheck.result === 'stop') return refusal(verdict(preCheck));

    // 2. Probe standard x402 v1/v2 quote (SSRF-safe).
    let quote;
    try {
      quote = await probeStandardX402({
        url,
        method,
        body,
        headers,
        chainId: row.chainId,
        ...(fetchImpl ? { fetchImpl } : {}),
        ...(dnsLookup ? { dnsLookup } : {}),
        signal,
        now,
      });
    } catch (error) {
      return { code: typeof error?.code === 'string' ? error.code : 'challenge_unavailable' };
    }
    if (signal?.aborted) return { code: 'request_aborted' };

    // 3. Pre-unlock Tier 2 policy dry-run (on-chain payTo match for catalog calls, caps, burst, maxAmountUsdc, self-purchase, window, frozen).
    const dry = ledger.check(evaluateTier2({
      row,
      quote,
      maxAmountAtomic,
      sellerLabel: sellerName,
      serviceLabel: serviceName,
      ...(reference ? { expectedPayee, payeeAssociation: tier2PayeeAssociation } : {}),
    }));
    if (dry.result === 'stop') return refusal(verdict(dry));

    // 4. Lazy retryable unlock (only after all pre-unlock policy checks pass).
    const lockErr = await unlock.ensureKeyReady(policy, signal);
    if (lockErr) return { code: lockErr };

    // 5. Mandatory loopback human approval with Tier 2 no-recovery banner (ALWAYS ask, NEVER auto).
    const purchaseId = randomUUID();
    const normalizedHeaders = normalizeTier2Headers(headers, method, body);
    const inputSha256 = inputDigest({
      url,
      method,
      ...(body === undefined ? {} : { body }),
      ...(normalizedHeaders ? { headers: normalizedHeaders } : {}),
    });
    const shownPolicySha256 = policyHash(ledger.policyBytes());
    if (!shownPolicySha256) return { purchaseId, code: 'policy_untrusted' };

    const refused = await askHumanTier2(ledger, {
      row,
      quote,
      method,
      body,
      headers: normalizedHeaders,
      inputSha256,
      sellerName,
      serviceName,
      payeeAssociation: tier2PayeeAssociation,
      registration,
      codes: dry.codes,
      untilMs: Infinity,
      signal,
    });
    if (refused) return { purchaseId, code: refused, decision: { by: 'human', codes: dry.codes } };
    if (policyHash(ledger.policyBytes()) !== shownPolicySha256) {
      return { purchaseId, code: 'policy_changed', decision: { by: 'human', codes: dry.codes } };
    }
    if (signal?.aborted) return { purchaseId, code: 'request_aborted' };

    // 5b. Post-approval on-chain revalidation for catalog Tier 2 (matching Tier 1 session.invalidate()):
    // approval pages can stay open up to 5 min (outliving selection's 30 s freshness window), so re-read
    // on-chain registration + tokenURI before signing and fail closed on outage, URL drift, or wallet rotation.
    if (reference) {
      if (typeof deps?.select?.lookupService !== 'function') {
        return { purchaseId, code: 'selection_unavailable', decision: { by: 'human', codes: dry.codes } };
      }
      let fresh;
      try {
        fresh = await deps.select.lookupService(reference, { signal });
      } catch {
        return { purchaseId, code: signal?.aborted ? 'request_aborted' : 'selection_unavailable', decision: { by: 'human', codes: dry.codes } };
      }
      if (signal?.aborted) return { purchaseId, code: 'request_aborted' };
      if (!fresh || fresh.code) {
        return { purchaseId, code: fresh?.code ?? 'selection_unavailable', decision: { by: 'human', codes: dry.codes } };
      }
      if (fresh.url !== url) {
        return { purchaseId, code: 'stale', decision: { by: 'human', codes: dry.codes } };
      }
      const freshExpected = typeof fresh.expectedPayee === 'string' ? fresh.expectedPayee.toLowerCase() : '';
      const originalExpected = expectedPayee.toLowerCase();
      if (!freshExpected || freshExpected !== originalExpected || String(quote.payTo ?? '').toLowerCase() !== freshExpected) {
        return { purchaseId, code: 'payee_mismatch', decision: { by: 'human', codes: dry.codes } };
      }
    }

    // 6. Pay via standardX402Buyer with ledger reservation, AD-6 funding check, consent recheck, and recordApproval: false.
    const context = { rowIds: [], rowId: undefined, reservedPolicySha256: null, decision: verdict(dry, true), signal };
    let signed = false;
    const tier2Signer = {
      address: policy.wallet,
      signTypedData: async data => {
        aborted(context);
        const msg = data?.message ?? {};
        const nonce = String(msg.nonce ?? '');
        const validBefore = String(msg.validBefore ?? '');
        if (policyHash(ledger.policyBytes()) !== shownPolicySha256) {
          throw Object.assign(new Error('policy_changed'), { code: 'policy_changed' });
        }
        const termsHash = createHash('sha256').update(JSON.stringify({
          url: quote.requestUrl ?? quote.resourceUrl,
          resourceUrl: quote.resourceUrl,
          method,
          payTo: quote.payTo,
          amount: quote.amount,
          chainId: quote.chainId,
          protocolVersion: quote.protocolVersion,
        })).digest('hex');
        const reserved = ledger.reserve(evaluateTier2({
          row,
          quote,
          maxAmountAtomic,
          sellerLabel: sellerName,
          serviceLabel: serviceName,
          ...(reference ? { expectedPayee, payeeAssociation: tier2PayeeAssociation } : {}),
        }), {
          purchaseId,
          intentDigest: inputSha256,
          nonce,
          validBefore,
          serviceDocId: reference?.serviceDocId ?? 'standard_x402',
          inputSha256,
          termsHash,
          human: true,
        });
        if (reserved.rowId === undefined) {
          const code = reserved.decision?.code ?? 'decision_changed';
          context.decision = verdict(reserved.decision);
          throw Object.assign(new Error(code), { code });
        }
        context.rowIds.push(reserved.rowId);
        context.rowId = reserved.rowId;
        context.reservedPolicySha256 = reserved.policySha256;

        const funded = await checkFundingAtomic(ledger, deps.rpc, policy.wallet, row, quote.amount, reserved.rowId, signal);
        if (!funded) throw Object.assign(new Error('funding_unavailable'), { code: 'funding_unavailable' });

        const consentErr = checkConsentSync(ledger, reserved.policySha256);
        if (consentErr) throw Object.assign(new Error(consentErr), { code: consentErr });

        try {
          const sig = await signer.sign(data, reserved.rowId, { recordApproval: false });
          signed = true;
          return sig;
        } catch (error) {
          if (error?.code === 'wallet_locked' || error?.code === 'signer_unavailable') unlock.clearCache();
          throw error;
        }
      },
    };

    let paid;
    try {
      paid = await payStandardX402({
        quote,
        method,
        body,
        headers: normalizedHeaders,
        signer: tier2Signer,
        ...(fetchImpl ? { fetchImpl } : {}),
        ...(dnsLookup ? { dnsLookup } : {}),
        ...(sleepImpl ? { sleepImpl } : {}),
        signal,
        now,
      });
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'payment_unavailable';
      if (signed) {
        const reportedSettled = error?.payment === 'settled';
        const recordedOutcome = reportedSettled ? 'seller_reported' : 'unknown';
        const errTxHash = typeof error?.paymentTransactionHash === 'string' ? error.paymentTransactionHash : undefined;
        ledger.setOutcome(purchaseId, recordedOutcome, errTxHash);
        return {
          purchaseId,
          tier: 'standard_x402',
          code,
          payment: recordedOutcome,
          paymentVerified: false,
          decision: { by: context.decision.by, codes: context.decision.codes },
        };
      }
      return {
        purchaseId,
        code,
        decision: { by: context.decision.by, codes: context.decision.codes },
      };
    } finally {
      ledger.release(context.rowIds);
    }

    // Store unconfirmed Tier 2 PAYMENT-RESPONSE as 'seller_reported' so inFlightRows keeps counting it until validBefore passes.
    const reportedSettled = paid.payment === 'settled';
    const tier2Payment = reportedSettled ? 'seller_reported' : 'unknown';
    ledger.setOutcome(purchaseId, tier2Payment, paid.paymentTransactionHash ?? undefined);
    if (signal?.aborted) return { purchaseId, code: 'request_aborted' };

    const feedbackPrompt = layerBFeedbackPrompt(
      { payment: paid.payment, state: paid.state, error: paid.ok ? undefined : 'provider_error', purchaseId },
      quote.amount,
      { serviceDocId: reference?.serviceDocId ?? 'standard_x402', purchaseId },
    );
    const shown = {
      purchaseId,
      tier: 'standard_x402',
      state: paid.state,
      payment: tier2Payment,
      paymentVerified: false,
      httpStatus: paid.httpStatus,
      protocolVersion: paid.protocolVersion,
      polls: paid.polls,
      decision: { by: 'human', codes: dry.codes },
      ...(feedbackPrompt ? { feedbackPrompt } : {}),
    };
    if (!paid.ok) return shown;

    const envelope = {
      operation: 'standard_x402',
      serviceVersion: `x402-v${quote.protocolVersion}`,
      target,
      trust: 'untrusted_provider_data',
      format: paid.mimeType === 'application/json' ? 'json_excerpt' : 'text_excerpt',
      mimeType: paid.mimeType,
      content: paid.bodyText,
      truncated: paid.truncatedBody,
    };
    return clampEnvelope(shown, envelope, { fallbackToText: true });
  }

  /** buy_service: routes to Tier 1 (curated + Self + reviewed aigora-private-get-v1) or Tier 2 (universal standard x402). */
  async function buy(args, signal, requestId, clientName) {
    const hasUrl = typeof args.url === 'string';
    const hasCatalog = typeof args.agentDocId === 'string' || typeof args.serviceDocId === 'string';
    if ((hasUrl && hasCatalog) || (!hasUrl && !(typeof args.agentDocId === 'string' && typeof args.serviceDocId === 'string'))) {
      return { code: 'invalid_input' };
    }
    if (hasUrl && args.repeat) return { code: 'invalid_input' };

    let parsedMaxAmountAtomic;
    if (args.maxAmountUsdc !== undefined) {
      const atomic = listedPriceAtomic(args.maxAmountUsdc);
      if (atomic === null || BigInt(atomic) <= 0n) return { code: 'invalid_input' };
      parsedMaxAmountAtomic = atomic;
    }
    if (hasUrl && parsedMaxAmountAtomic === undefined) return { code: 'invalid_input' };

    return withWallet(clientName, async (ledger, policy, row, deps) => {
      const target = targetOf(requestId, clientName);
      if (!target) return { code: 'target_unavailable' };

      if (hasUrl) {
        return buyTier2({
          ledger,
          policy,
          row,
          deps,
          url: args.url,
          method: args.method ?? 'POST',
          body: args.body,
          headers: args.headers,
          maxAmountAtomic: parsedMaxAmountAtomic,
          sellerName: undefined,
          serviceName: undefined,
          reference: undefined,
          target,
          signal,
        });
      }

      if (hasNetworkMismatch(args.agentDocId, policy.chainId)) return { code: 'network_mismatch' };
      const reference = { agentDocId: args.agentDocId, serviceDocId: args.serviceDocId };
      const selected = await deps.select(reference, { signal });
      if (signal?.aborted) return { code: 'request_aborted' };

      const fallbackToTier2 = async (reasonCode) => {
        if (args.repeat || typeof deps.select.lookupService !== 'function') return { code: reasonCode };
        let catalogService;
        try { catalogService = await deps.select.lookupService(reference, { signal }); }
        catch { return { code: signal?.aborted ? 'request_aborted' : reasonCode }; }
        if (!catalogService) return { code: reasonCode };
        if (catalogService.code) return { code: catalogService.code };
        const method = resolveCatalogHttpMethod(catalogService.method);
        if (!method) return { code: 'invalid_method' };
        const body = method === 'POST' ? (args.body !== undefined ? args.body : args.input) : undefined;
        const effectiveMax = parsedMaxAmountAtomic ?? (catalogService.listedPriceAtomic && BigInt(catalogService.listedPriceAtomic) > 0n
          ? catalogService.listedPriceAtomic : undefined);
        return buyTier2({
          ledger,
          policy,
          row,
          deps,
          url: catalogService.url,
          method,
          body,
          headers: args.headers,
          maxAmountAtomic: effectiveMax,
          sellerName: catalogService.sellerName,
          serviceName: catalogService.serviceName,
          reference,
          expectedPayee: catalogService.expectedPayee,
          registration: catalogService.registration,
          target,
          signal,
        });
      };

      if (selected.code) {
        if (['unknown_service', 'unsupported', 'invalid_descriptor', 'missing_descriptor', 'descriptor_unavailable'].includes(selected.code)) {
          return fallbackToTier2(selected.code);
        }
        return { code: selected.code };
      }

      if (!args.input || typeof args.input !== 'object' || Array.isArray(args.input)) return { code: 'invalid_input' };
      const session = createSelectionSession({ select: deps.select, row, reference, initial: selected, now, ttlMs: FRESH_SELECTION_TTL_MS });
      /** @type {any} */
      const context = {
        ...session.state,
        session,
        rowIds: [],
        rowId: undefined,
        reservedPolicySha256: null,
        intentDigest: undefined,
        preApproval: undefined,
        receiptAttestation: undefined,
        feedbackPrompt: undefined,
        decision: null,
        input: args.input,
        inputSha256: inputDigest(args.input),
        signal,
        wallet: policy.wallet,
        target,
        rpc: deps.rpc,
      };
      const continuation = await continuationFor(ledger, { [selected.alias]: selected.candidate }, context, true);
      const request = { serviceKey: selected.alias, input: args.input };
      const existing = await continuation.get(request);
      if (args.repeat && existing.error) return report(existing);
      if (!args.repeat && (existing.error ? existing.error !== 'purchase_not_found' : !payable(existing))) {
        return withResult(continuation, request, existing, {});
      }
      if (parsedMaxAmountAtomic !== undefined && BigInt(selected.candidate.amount) > BigInt(parsedMaxAmountAtomic)) {
        return { code: 'price_exceeds_max' };
      }
      if (ledger.purchaseExists({
        wallet: policy.wallet,
        seller: reference.agentDocId,
        serviceDocId: reference.serviceDocId,
        inputSha256: context.inputSha256,
        alias: selected.alias,
        service: selected.candidate.service,
        version: selected.candidate.version,
      })) {
        return { code: 'purchase_exists' };
      }
      const retryPurchaseId = !args.repeat && !existing.error && typeof existing.purchaseId === 'string' ? existing.purchaseId : '';
      const dry = ledger.check(evaluate({ row, kind: 'payment', context, profiles }), retryPurchaseId);
      if (dry.result === 'stop') {
        // Non-Self, unqualified, or blank-price catalog listings route to Tier 2 mandatory human approval;
        // explicit price mismatches (non-blank listed price != seller declared price) and cap/freeze stops stay stopped.
        const canFallBack = canTier1StopFallBackToTier2(dry.code, selected.listedPriceAtomic);
        if (canFallBack && typeof deps.select.lookupService === 'function' && !args.repeat) {
          return fallbackToTier2(dry.code);
        }
        return refusal(verdict(dry));
      }
      // Lazy retryable unlock across all keystores (OS & file) only after all pre-unlock policy checks pass.
      const lockErr = await unlock.ensureKeyReady(policy, signal);
      if (lockErr) return { code: lockErr };
      if (args.repeat) {
        const again = await continuation.buyAgain(request);
        if (again.error) return report(again, context);
        context.decision = null;
      }
      let status = await continuation.prepare(request, { signal });
      if (signal?.aborted) return { ...(status.purchaseId ? { purchaseId: status.purchaseId } : {}), code: 'request_aborted' };
      if (status.error === 'selection_stale') {
        status = await continuation.refreshTerms(request, { signal });
        if (signal?.aborted) return { ...(status.purchaseId ? { purchaseId: status.purchaseId } : {}), code: 'request_aborted' };
      }
      if (status.error || status.state !== 'prepared' || status.payment !== 'unpaid') return report(status, context);
      if (parsedMaxAmountAtomic !== undefined && BigInt(status.terms.amount) > BigInt(parsedMaxAmountAtomic)) {
        return { purchaseId: status.purchaseId, code: 'price_exceeds_max' };
      }
      context.intentDigest = status.intentDigest;
      const quoted = ledger.check(evaluate({ row, kind: 'payment', context, profiles, quote: status.terms }), status.purchaseId);
      if (quoted.result === 'stop') return refusal(verdict(quoted), status.purchaseId);
      if (quoted.result === 'ask') {
        const shownPolicySha256 = policyHash(ledger.policyBytes());
        if (!shownPolicySha256) return { purchaseId: status.purchaseId, code: 'policy_untrusted' };
        const refused = await askHumanTier1(ledger, context, quoted.codes, status.terms.amount, status.terms.expiresAt * 1000, signal);
        context.session.invalidate();
        if (refused) return { purchaseId: status.purchaseId, code: refused, decision: { by: 'human', codes: quoted.codes } };
        if (policyHash(ledger.policyBytes()) !== shownPolicySha256) {
          return { purchaseId: status.purchaseId, code: 'policy_changed', decision: { by: 'human', codes: quoted.codes } };
        }
        context.preApproval = {
          purchaseId: status.purchaseId,
          fingerprint: fingerprint(context.candidate),
          amount: status.terms.amount,
          payTo: context.candidate.payTo,
          payeeAssociation: context.candidate.payeeAssociation,
          inputSha256: context.inputSha256,
          policySha256: shownPolicySha256,
        };
      }
      if (signal?.aborted) return { purchaseId: status.purchaseId, code: 'request_aborted' };
      const payStartedAt = now();
      try { status = await continuation.pay(request, { signal }); } finally { ledger.release(context.rowIds); }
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
      const disclosed = !status.error && status.state === 'delivered'
        ? await continuation.disclose(request, { purchaseId: status.purchaseId })
        : undefined;
      const receiptAttestation = feedback.maybeLaunchLayerA({
        status,
        candidate: context.candidate,
        wallet: context.wallet,
        serviceDocId: context.reference.serviceDocId,
        paymentTxHash,
        latencyMs,
        rowId: context.rowId,
        now,
        signal,
      });
      if (receiptAttestation) context.receiptAttestation = receiptAttestation;
      const feedbackPrompt = layerBFeedbackPrompt(status, context.candidate.amount, {
        serviceDocId: context.reference.serviceDocId,
        purchaseId: status.purchaseId,
      });
      if (feedbackPrompt) context.feedbackPrompt = feedbackPrompt;
      return withResult(continuation, request, status, context, disclosed);
    }, { requireSelect: !hasUrl });
  }

  /** get_purchase: ledger lookup by `purchaseId` OR Tier 1 curated same-ID recovery with no new signature. */
  async function getPurchase(args, signal, requestId, clientName) {
    const hasId = typeof args.purchaseId === 'string';
    const hasCatalog = typeof args.agentDocId === 'string' || typeof args.serviceDocId === 'string' || args.input !== undefined;
    if ((hasId && hasCatalog) || (!hasId && !(typeof args.agentDocId === 'string' && typeof args.serviceDocId === 'string' && args.input !== undefined))) {
      return { code: 'invalid_input' };
    }

    if (hasId) {
      return withWallet(clientName, async (ledger, policy) => {
        const record = ledger.getPurchaseById(policy.wallet, args.purchaseId);
        return record ?? { code: 'purchase_not_found' };
      }, { allowLegacy: true, requireSelect: false });
    }

    return withWallet(clientName, async (ledger, policy, row, deps) => {
      if (hasNetworkMismatch(args.agentDocId, policy.chainId)) return { code: 'network_mismatch' };
      const target = targetOf(requestId, clientName);
      if (!target) return { code: 'target_unavailable' };
      const context = { signal, target, rowIds: [], decision: null, row };
      const recover = async (key, binding) => {
        const continuation = await continuationFor(ledger, { [key]: binding }, context);
        const request = { serviceKey: key, input: args.input };
        let status = await continuation.recover(request, { signal });
        if (status.error === 'purchase_not_found') return null;
        const canRetryOriginal = () => Object.hasOwn(ROWS, policy.network) && ledger.check(recheck(ROWS)).result !== 'stop';
        if (canRetryOriginal() && !signal?.aborted && !status.error && status.hasAuthorization && status.state === 'recoverable_error') {
          const priv = await continuation.getPrivate(request).catch(() => null);
          if (!signal?.aborted && priv && !priv.conflict && !priv.recoveryError
            && ['purchase_unknown', 'original_payment_required'].includes(priv.error)
            && canRetryOriginal()) {
            status = await continuation.retryOriginal(request, { signal });
          }
        }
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
        if (signal?.aborted) return { code: 'request_aborted' };
        const feedbackPrompt = layerBFeedbackPrompt(status, status.terms?.amount ?? binding.amount, {
          serviceDocId: args.serviceDocId,
          purchaseId: status.purchaseId,
        });
        return withResult(continuation, request, status, feedbackPrompt ? { feedbackPrompt } : {});
      };
      for (const { alias: key, binding } of ledger.retainedBindings(policy.wallet, args.agentDocId, args.serviceDocId)) {
        const found = await recover(key, binding);
        if (found) return found;
      }
      const selected = await deps.select({ agentDocId: args.agentDocId, serviceDocId: args.serviceDocId }, { signal });
      if (signal?.aborted) return { code: 'request_aborted' };
      return selected.code ? { code: selected.code } : (await recover(selected.alias, selected.candidate)) ?? { code: 'purchase_not_found' };
    }, { allowLegacy: true });
  }

  async function dispatch(name, parsedArgs, signal, requestId, clientName) {
    if (name === 'wallet_status') {
      return isAdmittedHost(clientName) ? walletStatus(signal) : { code: 'host_unsupported' };
    }
    if (name === 'quote_service') return quoteService(parsedArgs, signal, clientName);
    if (name === 'buy_service') return buy(parsedArgs, signal, requestId, clientName);
    if (name === 'get_purchase') return getPurchase(parsedArgs, signal, requestId, clientName);
    throw Object.assign(new Error(`Unknown local payment tool: ${name}`), { code: 'tool_not_found', rpcCode: -32601 });
  }

  return {
    toolSpecs: TOOL_SPECS,
    listTools: () => TOOL_SPECS.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
    onClientInitialized(clientInfo) {
      if (typeof clientInfo?.name === 'string') initializedClientName = clientInfo.name;
    },
    isAdmittedHost,
    async callTool(name, args = {}, { requestId = undefined, clientName = initializedClientName, signal = undefined } = {}) {
      const spec = TOOL_SPEC_MAP.get(name);
      if (!spec) {
        if (requestId !== undefined && requestId !== null) notifyRequestSettled(requestId);
        throw Object.assign(new Error(`Unknown local payment tool: ${name}`), { code: 'tool_not_found', rpcCode: -32601 });
      }
      const parsed = spec.schema.safeParse(args ?? {});
      if (!parsed.success) {
        if (requestId !== undefined && requestId !== null) notifyRequestSettled(requestId);
        throw Object.assign(
          new Error(`Invalid arguments for ${name}: ${parsed.error.message}`),
          { code: 'invalid_params', rpcCode: -32602 },
        );
      }
      const out = await withInFlightAbort(requestId, signal, activeSignal => dispatch(name, parsed.data, activeSignal, requestId, clientName));
      return text(out);
    },
    cancelRequest(requestId, reason = undefined) {
      if (requestId === undefined || requestId === null) return;
      const inFlight = inFlightAborts.get(requestId);
      inFlight?.abort(reason);
      if (!inFlight) notifyRequestSettled(requestId);
    },
    onRequestSettled(listener) {
      if (typeof listener !== 'function') return () => {};
      requestSettledListeners.add(listener);
      return () => { requestSettledListeners.delete(listener); };
    },
    abortInFlightRequests(reason = 'server closed') {
      for (const controller of [...inFlightAborts.values()]) controller.abort(reason);
    },
    waitForFeedback: () => feedback.waitForFeedback(),
    async close() {
      unlock.close();
      for (const controller of [...inFlightAborts.values()]) controller.abort('server closed');
      inFlightAborts.clear();
      requestSettledListeners.clear();
      await feedback.close();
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
    },
  };
}
