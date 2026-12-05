// The model-facing stdio MCP server (spine AD-2, AD-11, AD-16). It never imports cli.js, signer.js
// or keychain.js, never holds key material, never reads ambient env/CLI globals, and nothing but the MCP transport writes to stdout.
// profiles.json is append-only and lists only reviewed operations with their qualified providers.
import { createHash, randomUUID, webcrypto } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CancelledNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  buildReceiptFeedbackTypedData,
  computeObjectiveReceiptScore,
} from '@aigora/sdk/direct';
import {
  createDirectContinuation,
  createNodeDirectDocumentReader,
  createNodeDirectStore,
} from '@aigora/sdk/direct/node';
import { openNodeHumanDecision, openNodeHumanPassphrase } from '@aigora/sdk/direct/node/review';
import { z } from 'zod';
import {
  LINUX_XDG_OPEN_PATHS,
  MIN_PAGE_TIME,
  PAGE_LIFETIME,
  openBrowserFor,
  pageDisplay,
  passphraseDisplay,
  reasonText,
  sanitizeDisplayText,
} from './browser.js';
import {
  LEGACY_ROWS,
  MAINNET,
  ROW,
  ROWS,
  publicClient,
  readAuthorizationState,
  usdcBalance,
} from './chain.js';
import { CLIENTS, REFUSED_CLIENTS } from './config.js';
import { openLedger, openLedgerAsync, payDir, resolvePayHome } from './ledger.js';
import { evaluate, fingerprint, inputDigest, readPolicy, recheck, walletView, withBalance } from './policy.js';
import PROFILES from './profiles.json' with { type: 'json' };
import {
  applyLayerBFeedbackPrompt,
  createFeedbackRunner,
  parseReceiptFeedbackUrl,
  postPinnedReceiptFeedback,
} from './receiptFeedbackClient.js';
import {
  apiKeyForRow,
  createSelection,
  revalidator,
  rowMcp,
  validApiKey,
} from './selection.js';
import { SIGNER, scrubSignerEnv, signerClient } from './signerClient.js';
import { FILE_UNLOCK_CODES, createUnlockController, isFileKeystore } from './unlockController.js';

export {
  FILE_UNLOCK_CODES,
  LINUX_XDG_OPEN_PATHS,
  apiKeyForRow,
  createSelection,
  openBrowserFor,
  parseReceiptFeedbackUrl,
  passphraseDisplay,
  postPinnedReceiptFeedback,
  reasonText,
  revalidator,
  rowMcp,
  sanitizeDisplayText,
  scrubSignerEnv,
  signerClient,
  validApiKey,
};

const text = value => ({ content: [{ type: /** @type {'text'} */ ('text'), text: JSON.stringify(value) }] });
const policyHash = bytes => bytes ? createHash('sha256').update(bytes).digest('hex') : null;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
/** TTL for reusing initial `select()` during `prepare()` / pre-confirm `pay()`; final pre-sign `revalidate` always runs fresh. */
const FRESH_SELECTION_TTL_MS = 15_000;

/** Address, network, balance, caps, spend, frozen state and window; never a path, URL, key or row. Creates nothing. */
async function walletStatus({ home, depsFor, now, env, signal = undefined }) {
  let ledger;
  const readRows = { ...ROWS, ...LEGACY_ROWS };
  try { ledger = await openLedgerAsync(payDir(home), { now, env }); } catch (error) { return { code: error.code ?? 'wallet_unavailable' }; }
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
/** Bulk fields per operation matching `@aigora/sdk/direct` `resultProjection` so `json_excerpt` clamping preserves qualifiers and valid JSON. */
const EXCERPT_FIELDS = Object.freeze({
  extract: ['markdown'],
  extract_json: ['result'],
  x_search: ['items'],
  x_user_posts: ['items'],
  tube_summary: ['summary', 'key_points'],
  site_brief: ['result'],
  celo: ['explanation'],
});

/** Clamp an already-disclosed envelope together with status/decision/feedback within OA-485 8192 UTF-8 bytes.
 * For `format: 'json_excerpt'`, shrinks `{ qualifiers, excerpt }` structurally so `JSON.parse(result.content)` always succeeds. */
function clampEnvelope(shown, envelope) {
  if (envelope.error) return { ...shown, resultCode: envelope.error };
  // OA-485: the WHOLE returned tool result (status, terms, decision, feedback and result, wrapped) stays within 8192 UTF-8 bytes.
  const whole = (content, forceTruncated = false) => ({
    ...shown,
    result: { ...envelope, content, truncated: forceTruncated || envelope.truncated || content !== envelope.content },
  });
  if (responseBytes(whole(envelope.content)) <= RESPONSE_LIMIT) return whole(envelope.content);

  if (envelope.format === 'json_excerpt') {
    let parsed;
    try { parsed = JSON.parse(envelope.content); } catch { return { ...shown, resultCode: 'result_too_large' }; }
    let qualifiers;
    let excerptSource;
    if (envelope.truncated === true && parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && typeof parsed.excerpt === 'string' && parsed.qualifiers && typeof parsed.qualifiers === 'object') {
      qualifiers = parsed.qualifiers;
      excerptSource = parsed.excerpt;
    } else if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const bulk = EXCERPT_FIELDS[envelope.operation];
      if (Array.isArray(bulk) && bulk.some(field => Object.hasOwn(parsed, field))) {
        qualifiers = Object.fromEntries(Object.entries(parsed).filter(([field]) => !bulk.includes(field)));
        if (['x_search', 'x_user_posts'].includes(envelope.operation) && Array.isArray(parsed.items)) {
          qualifiers.items = parsed.items.map(item => (item && typeof item === 'object'
            ? (({ text: _ignored, ...metadata }) => metadata)(item)
            : item));
        }
        excerptSource = JSON.stringify(Object.fromEntries(bulk.filter(field => Object.hasOwn(parsed, field)).map(field => [field, parsed[field]])));
      } else {
        qualifiers = {};
        excerptSource = JSON.stringify(parsed);
      }
    } else {
      qualifiers = {};
      excerptSource = JSON.stringify(parsed);
    }
    const chars = [...excerptSource];
    const pack = count => whole(JSON.stringify({ qualifiers, excerpt: chars.slice(0, count).join('') }), true);
    if (responseBytes(pack(0)) > RESPONSE_LIMIT) return { ...shown, resultCode: 'result_too_large' };
    let low = 0, high = chars.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (responseBytes(pack(middle)) <= RESPONSE_LIMIT) low = middle; else high = middle - 1;
    }
    const fitted = pack(low);
    return responseBytes(fitted) <= RESPONSE_LIMIT ? fitted : { ...shown, resultCode: 'result_too_large' };
  }

  const chars = [...envelope.content];
  let low = 0, high = chars.length;   // the longest prefix that fits
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (responseBytes(whole(chars.slice(0, middle).join(''), true)) <= RESPONSE_LIMIT) low = middle; else high = middle - 1;
  }
  const fitted = whole(chars.slice(0, low).join(''), true);
  return responseBytes(fitted) <= RESPONSE_LIMIT ? fitted : { ...shown, resultCode: 'result_too_large' };
}

async function withResult(continuation, request, status, context, preDisclosed = undefined) {
  const shown = report(status, context);
  if (status.error || status.state !== 'delivered') return shown;
  const envelope = preDisclosed !== undefined ? preDisclosed : await continuation.disclose(request, { purchaseId: status.purchaseId });
  return clampEnvelope(shown, envelope);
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
  const server = /** @type {McpServer & { startUnlock: () => Promise<boolean> | null, isAdmittedHost: () => boolean, waitForFeedback: () => Promise<Array<{ status: string }>>, onRequestSettled: (listener: (requestId: unknown) => void) => () => void, abortInFlightRequests: (reason?: string) => void }} */ (new McpServer({ name: 'aigora-pay', version: '0.0.0' }));
  const inFlightAborts = new Map();
  const requestSettledListeners = new Set();
  const notifyRequestSettled = requestId => {
    for (const listener of [...requestSettledListeners]) {
      try { listener(requestId); } catch {}
    }
  };
  function withInFlightAbort(requestId, sdkSignal, work) {
    if (requestId === undefined || requestId === null) {
      return sdkSignal?.aborted ? Promise.resolve({ code: 'request_aborted' }) : work(sdkSignal);
    }
    if (sdkSignal?.aborted) {
      notifyRequestSettled(requestId);
      return Promise.resolve({ code: 'request_aborted' });
    }
    const local = new AbortController();
    const prev = inFlightAborts.get(requestId);
    if (prev) prev.abort();
    inFlightAborts.set(requestId, local);
    const combined = sdkSignal ? AbortSignal.any([sdkSignal, local.signal]) : local.signal;
    return Promise.resolve().then(() => work(combined)).finally(() => {
      if (inFlightAborts.get(requestId) === local) inFlightAborts.delete(requestId);
      notifyRequestSettled(requestId);
    });
  }
  // Work around @modelcontextprotocol/sdk Protocol._oncancel treating numeric JSON-RPC id 0 as falsy (`if (!requestId)`),
  // and maintain our own inFlightAborts Map so cancellation never depends solely on private SDK internals.
  server.server.setNotificationHandler(CancelledNotificationSchema, notification => {
    const reqId = notification.params?.requestId;
    if (reqId === undefined || reqId === null) return;
    const inFlight = inFlightAborts.get(reqId);
    inFlight?.abort(notification.params?.reason);
    const sdkControllers = /** @type {any} */ (server.server)._requestHandlerAbortControllers;
    if (sdkControllers instanceof Map) sdkControllers.get(reqId)?.abort(notification.params?.reason);
    // Reclaim callers (e.g. payServer.js activeTargetIds) immediately when McpServer rejected before withInFlightAbort (Zod) or already finished.
    if (!inFlight) notifyRequestSettled(reqId);
  });

  const processUuid = randomUUID();
  const unlock = createUnlockController({ signer, openPassphrase, showBrowser });
  const feedback = createFeedbackRunner({ signer, feedbackEndpoint, submitReceiptFeedback, feedbackDnsLookup, feedbackHttpsRequest });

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

  /** Paying flows: a pinned host (never claude-ai/claude-desktop), then an existing wallet. Every error leaves as a code. */
  async function withWallet(work, { allowLegacy = false } = {}) {
    if (!allowedHost()) return { code: 'host_unsupported' };
    let ledger;
    try { ledger = await openLedgerAsync(dir, { now, env }); } catch (error) { return { code: error.code ?? 'wallet_unavailable' }; }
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
        // Deduplicate intra-call revalidations (5x -> 2x) while guaranteeing a fresh live revalidation right before signing.
        revalidate: async (_binding, opts) => {
          aborted(context);
          if (!context.preSignPhase && context.freshSelection
            && context.freshSelection.at <= now()
            && (now() - context.freshSelection.at) < FRESH_SELECTION_TTL_MS) {
            const listedOk = context.listedPriceAtomic === context.freshSelection.binding.amount;
            const selfOk = !context.row?.selfRegistry
              || (context.selfAgent?.idVerified === true && context.selfAgent.registryListed === true);
            if (listedOk && selfOk) return { binding: context.freshSelection.binding };
          }
          const combinedSignal = opts?.signal && context.signal
            ? AbortSignal.any([opts.signal, context.signal])
            : (opts?.signal ?? context.signal);
          const fresh = await revalidator(context.select, context)({ signal: combinedSignal });
          context.freshSelection = { binding: fresh.binding, at: now() };
          return fresh;
        },
        /** On-chain finalized EIP-3009 authorizationState proof for unblocking expired `closed_unpaid` repeats. */
        readAuthorization: params => {
          aborted(context);
          const readSignal = params?.signal && context.signal
            ? AbortSignal.any([params.signal, context.signal])
            : (params?.signal ?? context.signal);
          return readAuthorizationState(context.rpc, { ...params, signal: readSignal });
        },
        /** AD-1/AD-5: decide() plus the reservation, in one ledger transaction; never a page here. */
        async confirm(details) {
          if (context.signal?.aborted) { context.decision = ABORTED; return false; }
          if (details.kind === 'disclosure') return details.target === context.target;
          if (details.kind !== 'payment') {
            // terms_refresh and buy_again always ask (A1), on the page inside confirm (AD-5).
            const decision = ledger.check(evaluate({ row: context.row, kind: details.kind, context, profiles }));
            if (decision.result === 'stop') { context.decision = verdict(decision); return false; }
            const refused = await askHuman(ledger, context, decision.codes, context.candidate.amount, Infinity, context.signal);
            context.freshSelection = null;
            context.decision = refused ? { code: refused, by: 'human', codes: decision.codes } : verdict(decision, true);
            if (refused) return false;
            // AD-9: an approved terms refresh is an approval of the new terms, so the payment needs no second page.
            if (details.kind === 'terms_refresh') ledger.approve({ wallet: context.wallet, seller: context.candidate.agentId,
              alias: context.alias, fingerprint: fingerprint(context.candidate) });
            return true;
          }
          // Force the upcoming final pre-sign revalidation inside directContinuation.pay() to read live terms.
          context.preSignPhase = true;
          context.freshSelection = null;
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
          if (!unlock.isReady(currentPolicy)) {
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
              if (error?.code === 'wallet_locked' || error?.code === 'signer_unavailable') unlock.clearCache();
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
      const selected = await deps.select(reference, { signal });
      if (signal?.aborted) return { code: 'request_aborted' };
      if (selected.code) return { code: selected.code };
      const context = {
        reference, ...selected, rowIds: [], decision: null, input: args.input, inputSha256: inputDigest(args.input),
        signal, wallet: policy.wallet, target, row, rpc: deps.rpc, select: deps.select,
        freshSelection: { binding: selected.candidate, at: now() }, preSignPhase: false,
      };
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
      const lockErr = await unlock.ensureKeyReady(policy, signal);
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
        context.freshSelection = null;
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
          feedback.launch({ typedData, rowId: context.rowId });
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

  /** get_purchase (Story 4.7): same-ID recovery with no signer; retained bindings first, then the fresh candidate.
   * When GET reports `purchase_unknown` (404) or `original_payment_required` (409) with a saved authorization,
   * replays the exact same signed request via `continuation.retryOriginal(request)` without creating any new signature. */
  async function getPurchase(args, signal, requestId) {
    return withWallet(async (ledger, policy, row, deps) => {
      if (hasNetworkMismatch(args.agentDocId, policy.chainId)) return { code: 'network_mismatch' };
      const target = targetOf(requestId);
      if (!target) return { code: 'target_unavailable' };
      const context = { signal, target, rowIds: [], decision: null, row };
      const recover = async (key, binding) => {
        const continuation = await continuationFor(ledger, { [key]: binding }, context), request = { serviceKey: key, input: args.input };
        let status = await continuation.recover(request);
        if (status.error === 'purchase_not_found') return null;
        // Never replay a live paid POST for retired legacy rows (e.g. celo-mainnet-trial is read-only)
        // or for frozen/expired/untrusted wallets; re-check signal and policy right before retryOriginal.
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
        const reportContext = {};
        applyLayerBFeedbackPrompt(status, status.terms?.amount ?? binding.amount, reportContext);
        return withResult(continuation, request, status, reportContext);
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
    return unlock.startOsUnlock(currentPolicy);
  };
  server.isAdmittedHost = allowedHost;
  /** Non-MCP lifecycle helper: drains all in-flight background Layer A feedback tasks and returns their settled outcomes. */
  server.waitForFeedback = () => feedback.waitForFeedback();
  /** Non-MCP lifecycle helper: invokes `listener(requestId)` once any tracked tool handler settles (including cancelled ones). */
  server.onRequestSettled = listener => {
    if (typeof listener !== 'function') return () => {};
    requestSettledListeners.add(listener);
    return () => { requestSettledListeners.delete(listener); };
  };
  /** Non-MCP lifecycle helper: aborts all tracked in-flight tool calls without touching private SDK fields. */
  server.abortInFlightRequests = (reason = 'server closed') => {
    for (const controller of [...inFlightAborts.values()]) controller.abort(reason);
  };
  const closeServer = server.close.bind(server);
  server.close = async () => {
    unlock.close();
    server.abortInFlightRequests('server closed');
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
    return closeServer();
  };
  return server;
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
