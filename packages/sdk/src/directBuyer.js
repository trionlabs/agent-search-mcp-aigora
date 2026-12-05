// Direct HTTP purchase ownership. This module does not import the XMTP/DM payer.
import {
  CELO_CHAIN_IDS, CELO_MAINNET_USDC, CELO_SEPOLIA_USDC, decodePaymentRequired, matchPaymentRequired,
  createExactEvmPaymentPayload, encodePaymentSignature, validatePaymentPayload,
  decodePaymentResponse, validateSettlement,
} from './x402.js';
import { isDirectPurchaseResolved } from './directState.js';
import { projectResultUse, resultUseTarget } from './directResultUse.js';
import { assertReviewedDirectOperation, encodeDirectOperationInput, validateDirectOperationResult } from './directOperations.js';

const address = value => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
const identifier = value => typeof value === 'string' && /^[\w.:-]{1,128}$/.test(value);
const fail = code => { throw new Error(code); };
const clone = value => structuredClone(value);
const LOCAL_DRAFT_TTL = 30 * 86400_000;
const QUOTE_TTL_SECONDS = 600;

/** Validate a settlement receipt against expected terms and optional recipient (`payTo`/`recipient`) consistency.
 * Receipts that omit both optional recipient fields stay accepted; any present field must match `expected.payTo`. */
function isValidDirectReceipt(candidate, expected, payerWallet) {
  if (!validateSettlement(candidate, expected, payerWallet).ok) return false;
  for (const field of ['payTo', 'recipient']) {
    if (candidate?.[field] !== undefined) {
      if (!address(candidate[field]) || candidate[field].toLowerCase() !== expected.payTo.toLowerCase()) return false;
    }
  }
  return true;
}

function matchDirectTerms(required, expected, nowSeconds) {
  // Quote freshness and the seller's future signature window are separate.
  // The shared DM matcher reserves authorization time inside a proposal expiry;
  // direct HTTP terms advertise a duration starting when the SDK signs instead.
  const remaining = expected.expiresAt - nowSeconds;
  if (!Number.isSafeInteger(expected.expiresAt) || remaining <= 0 || remaining > QUOTE_TTL_SECONDS) {
    return { ok: false };
  }
  return matchPaymentRequired(required, { ...expected, expiresAt: nowSeconds + QUOTE_TTL_SECONDS }, nowSeconds);
}

function identity(value) {
  if (!value || !address(value.wallet)
    || !CELO_CHAIN_IDS.includes(value.chainId) || typeof value.epoch !== 'string' || !value.epoch) fail('owner_unavailable');
  // Standalone HTTP clients own their wallet; this is not a Firebase user or Org session.
  if (value.kind === 'wallet' && value.uid === undefined) {
    return { kind: 'wallet', uid: null, wallet: value.wallet.toLowerCase(), chainId: value.chainId, epoch: value.epoch };
  }
  if (value.kind !== undefined || typeof value.uid !== 'string' || !value.uid) fail('owner_unavailable');
  return { uid: value.uid, wallet: value.wallet.toLowerCase(), chainId: value.chainId, epoch: value.epoch };
}
function ownerKey(owner) {
  // Preserve all existing Org storage keys. The four-part wallet key cannot alias one.
  return JSON.stringify(owner.kind === 'wallet' ? ['wallet', null, owner.wallet, owner.chainId]
    : [owner.uid, owner.wallet, owner.chainId]);
}
function contentVersionMatches(binding, requirement, requireContentVersion = false) {
  if (requireContentVersion) return requirement?.extra?.aigoraContentVersion === binding.version;
  if (binding.service !== 'extract') return true;
  const version = requirement?.extra?.aigoraContentVersion;
  // The reviewed profile and original accepted terms select the result shape.
  // Neither an engine label nor a later application profile upgrades a purchase.
  return binding.version === '2' ? version === '2'
    : version === undefined || version === '1' || version === 'dummy-v1.1';
}
function reviewedBinding(value) {
  const b = clone(value);
  assertReviewedDirectOperation(b);
  let url;
  try { url = new URL(b?.origin); } catch { fail('invalid_binding'); }
  if (url.protocol !== 'https:' || url.origin !== b.origin || typeof b.agentId !== 'string' || !b.agentId
    || !CELO_CHAIN_IDS.includes(b.chainId)
    || b.asset?.toLowerCase() !== (b.chainId === 42220 ? CELO_MAINNET_USDC : CELO_SEPOLIA_USDC).toLowerCase()
    || !address(b.payTo) || !/^[1-9]\d{0,11}$/.test(b.amount)
    || !Number.isSafeInteger(b.maxTimeoutSeconds) || b.maxTimeoutSeconds < 1 || b.maxTimeoutSeconds > 600
    || !['canonical_receipt', 'finalized'].includes(b.deliveryPolicy)) fail('invalid_binding');
  return b;
}
function publicView(r) {
  if (r.draft) return clone({ id: r.id, state: r.conflict ? 'recoverable_error' : 'prepared',
    payment: 'unpaid', serviceKey: r.serviceKey, conflict: r.conflict ?? null,
    deliveryPolicy: r.binding.deliveryPolicy, body: {}, terms: null, needsQuote: !r.conflict, hasAuthorization: false });
  const authorization = r.payload?.payload?.authorization;
  const authorizationWindow = typeof authorization?.nonce === 'string' && /^0x[0-9a-fA-F]{64}$/.test(authorization.nonce)
    && typeof authorization.validBefore === 'string' && /^\d{1,78}$/.test(authorization.validBefore)
    ? { nonce: authorization.nonce, validBefore: authorization.validBefore } : null;
  const paymentTransactionHash = !r.conflict && ['canonical', 'finalized'].includes(r.payment)
    && ['canonical_receipt', 'finalized'].includes(r.confirmation)
    && r.receipt && isValidDirectReceipt(r.receipt, r.expected, r.owner.wallet)
    ? r.receipt.transaction : null;
  return clone({ id: r.id, state: r.conflict ? 'recoverable_error' : r.state, payment: r.payment, serviceKey: r.serviceKey,
    needsQuote: false,
    deliveryPolicy: r.binding.deliveryPolicy, amount: r.binding.amount, body: JSON.parse(r.body),
    terms: { agentId: r.binding.agentId, service: r.binding.service, version: r.binding.version,
      origin: r.binding.origin, chainId: r.binding.chainId, asset: r.binding.asset,
      payTo: r.binding.payTo, maxTimeoutSeconds: r.requirement.maxTimeoutSeconds, expiresAt: r.expected.expiresAt,
      resultRetentionSeconds: r.required.extensions?.['aigora-delivery']?.info?.resultRetentionSeconds ?? null },
    result: r.result ?? null, confirmation: r.confirmation ?? null, paymentTransactionHash,
    // Absence on retained older records means unknown, never "not delivered".
    resultWasReceived: typeof r.resultWasReceived === 'boolean' ? r.resultWasReceived : null,
    resultExpiresAt: r.resultExpiresAt ?? null, error: r.error ?? null,
    recoveryError: r.recoveryError ?? null,
    conflict: r.conflict ?? null, hasAuthorization: !!r.payload, authorizationWindow,
    ...(r.resultUse ? { resultUse: { target: r.resultUse.target, status: r.resultUse.status } } : {}) });
}

/** @typedef {{ request?: <T>(name: string, options: {mode: 'exclusive'}, work: () => T | Promise<T>) => Promise<T> }} DirectPurchaseLocks */
/** @typedef {{get:(ownerKey:string,id:string)=>Promise<any>,put:(record:any,options?:{previous?:any})=>Promise<unknown>,remove:(ownerKey:string,id:string,options?:{previous:any})=>Promise<unknown>,listUnresolved:(ownerKey:string)=>Promise<Array<{id:string,serviceKey:string}>>,pruneDrafts?:(ownerKey:string,before:number)=>Promise<unknown>,pruneResolved?:(ownerKey:string,before:number)=>Promise<unknown>,close?:()=>Promise<unknown>}} DirectBuyerStorage */

/** Bindings are reviewed application configuration, never model-supplied terms.
 * A purchaseId names ONE user intent and must be shared by retries/tabs.
 * getOwner().epoch changes on every identity transition, including A→B→A.
 */
/** @param {{bindings:Record<string,any>,getOwner:()=>any,storage:DirectBuyerStorage,locks:DirectPurchaseLocks,fetchImpl:typeof fetch,now?:()=>number,cryptoImpl:Crypto,requireContentVersion?:boolean}} options */
export function createDirectBuyer({ bindings, getOwner, storage, locks, fetchImpl, now = Date.now, cryptoImpl, requireContentVersion = false }) {
  if (!storage || !['get', 'put', 'remove', 'listUnresolved'].every(key => typeof storage[key] === 'function')) fail('storage_unavailable');
  if (typeof locks?.request !== 'function') fail('locks_unavailable');
  if (typeof fetchImpl !== 'function') fail('fetch_unavailable');
  if (typeof cryptoImpl?.getRandomValues !== 'function') fail('crypto_unavailable');
  const trusted = Object.fromEntries(Object.entries(bindings).map(([key, b]) => [key, reviewedBinding(b)]));
  function capture() {
    const owner = identity(getOwner());
    const current = () => {
      try { return JSON.stringify(identity(getOwner())) === JSON.stringify(owner); } catch { return false; }
    };
    return { owner, key: ownerKey(owner), current };
  }
  async function locked(id, work) {
    if (!identifier(id)) fail('invalid_purchase_id');
    const ctx = capture();
    if (typeof locks?.request !== 'function') fail('locks_unavailable');
    return locks.request(`aigora:direct:v1:${ctx.key}:${id}`, { mode: 'exclusive' }, async () => {
      if (!ctx.current()) return null;
      return work(ctx);
    });
  }
  async function save(record, options = undefined) {
    if (record.conflict) record.state = 'recoverable_error';
    try { await storage.put(record, options); } catch { fail('storage_unavailable'); }
  }
  async function load(ctx, id) {
    let record;
    try { record = await storage.get(ctx.key, id); } catch { fail('storage_unavailable'); }
    if (record && (record.ownerKey !== ctx.key || record.id !== id)) fail('record_owner_mismatch');
    if (!ctx.current()) return null;
    if (record?.draft && !record.conflict && !record.payload && !record.signature && !record.recoveryKey
      && now() - record.createdAt >= LOCAL_DRAFT_TTL) {
      await storage.remove(ctx.key, id, { previous: record }); return null;
    }
    if (isDirectPurchaseResolved(record) && now() - record.resolvedAt >= 30 * 86400_000) {
      try { await storage.remove(ctx.key, id, { previous: record }); return null; }
      catch (error) {
        // An outer continuation may still own an unknown signing marker even
        // though this unsigned quote expired locally. Keep recovery usable.
        if (error?.code !== 'storage_retention_blocked' && error?.message !== 'storage_retention_blocked') throw error;
      }
    }
    if (record?.result && now() >= record.resultExpiresAt * 1000) {
      record.result = null; record.state = 'expired'; await save(record);
    }
    return record;
  }
  async function request(url, options, timeoutMs = 30_000, signal = undefined) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
    return fetchImpl(url, { ...options, redirect: 'error', credentials: 'omit', cache: 'no-store',
      signal: combinedSignal });
  }
  async function json(response) {
    const reader = response.body?.getReader();
    if (!reader) fail('invalid_response');
    const chunks = []; let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read().catch(() => fail('response_unavailable'));
        if (done) break;
        size += value.byteLength;
        if (size > 1024 * 1024) fail('invalid_response');
        chunks.push(value);
      }
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (!data || typeof data !== 'object' || Array.isArray(data)) fail('invalid_response');
      return data;
    } catch (error) {
      void reader.cancel().catch(() => {});
      fail(error?.message === 'response_unavailable' ? 'response_unavailable' : 'invalid_response');
    }
    finally { reader.releaseLock(); }
  }
  async function prepare({ purchaseId, serviceKey, input }) {
    if (!Object.hasOwn(trusted, serviceKey)) fail('unknown_service');
    const binding = trusted[serviceKey];
    if (!binding) fail('unknown_service');
    let body;
    if (binding.service === 'extract') {
      // Preserve the accepted v1 input policy and exact wire order for old and current Extract.
      let url;
      try { url = new URL(input?.url); } catch { fail('invalid_input'); }
      if (Object.keys(input).length !== 1 || typeof input.url !== 'string' || input.url.length > 2048
        || url.protocol !== 'https:' || url.username || url.password) fail('invalid_input');
      body = JSON.stringify({ url: input.url, request_id: purchaseId });
      if (binding.version === '2' && encodeDirectOperationInput(binding, input, purchaseId) !== body) fail('invalid_input');
    } else body = encodeDirectOperationInput(binding, input, purchaseId);
    if (new TextEncoder().encode(body).length > 32768) fail('input_too_large');
    return locked(purchaseId, async ctx => {
      if (ctx.owner.chainId !== binding.chainId) fail('owner_network_mismatch');
      const old = await load(ctx, purchaseId);
      if (!ctx.current()) return null;
      if (old?.conflict) return publicView(old);
      if (old && !old.draft) {
        if (old.body !== body || old.serviceKey !== serviceKey) fail('purchase_conflict');
        // An expired unsigned quote carries no payment authority. Explicitly
        // preparing it again may refresh terms, under the same purchase lock.
        if (old.payload || old.state !== 'expired' || old.payment !== 'closed_unpaid') return publicView(old);
      }
      const expected = { resourceUrl: binding.origin + binding.path, network: `eip155:${binding.chainId}`,
        asset: binding.asset, payTo: binding.payTo, amount: binding.amount,
        tokenName: 'USDC', tokenVersion: '2', expiresAt: Math.floor(now() / 1000) + QUOTE_TTL_SECONDS };
      let response;
      try {
        response = await request(expected.resourceUrl, { method: 'POST',
          headers: { 'content-type': 'application/json' }, body });
      } catch { fail('challenge_transport_failed'); }
      let required;
      try {
        if (!ctx.current()) return null;
        if (response.status !== 402) fail('challenge_unavailable');
        try {
          const header = response.headers.get('payment-required');
          if (!header || header.length > 32768) fail('challenge_invalid');
          required = decodePaymentRequired(header);
        } catch { fail('challenge_invalid'); }
      } finally {
        void response.body?.cancel?.().catch(() => {});
      }
      const matched = matchDirectTerms(required, expected, Math.floor(now() / 1000));
      if (!matched.ok || matched.requirement.maxTimeoutSeconds > binding.maxTimeoutSeconds
        || !contentVersionMatches(binding, matched.requirement, requireContentVersion)
        || (matched.requirement.extra?.paymentFlow ?? 'authorization') !== 'authorization') fail('challenge_mismatch');
      const extension = required.extensions?.['aigora-delivery'];
      const info = extension && typeof extension === 'object' && 'info' in extension ? extension.info : null;
      if (binding.deliveryPolicy === 'canonical_receipt'
        ? !info || typeof info !== 'object'
          || !('confirmation' in info) || info.confirmation !== 'canonical_receipt'
          || !('finality' in info) || info.finality !== 'pending'
          || !('resultRetentionSeconds' in info) || typeof info.resultRetentionSeconds !== 'number'
          || !Number.isSafeInteger(info.resultRetentionSeconds) || info.resultRetentionSeconds <= 0
        : required.extensions?.['aigora-delivery'] !== undefined) fail('delivery_policy_mismatch');
      const record = { id: purchaseId, ownerKey: ctx.key, owner: ctx.owner, binding: clone(binding),
        serviceKey, body, expected, required, requirement: matched.requirement,
        state: 'prepared', payment: 'unpaid', resultWasReceived: false, createdAt: now(), ...(requireContentVersion ? { requireContentVersion: true } : {}) };
      await save(record, { previous: old });
      return ctx.current() ? publicView(record) : null;
    });
  }
  // Received chat references cannot create local ownership. The browser calls
  // this before its own user turn is sent, using the deterministic response ID.
  async function begin({ purchaseId, serviceKey, ownerUid }) {
    if (!Object.hasOwn(trusted, serviceKey)) fail('unknown_service');
    return locked(purchaseId, async ctx => {
      if (ctx.owner.kind === 'wallet') fail('owner_unavailable');
      if (ctx.owner.uid !== ownerUid) fail('owner_changed');
      if (ctx.owner.chainId !== trusted[serviceKey].chainId) fail('owner_network_mismatch');
      try { await storage.pruneDrafts?.(ctx.key, now() - LOCAL_DRAFT_TTL); }
      catch { /* Housekeeping cannot prevent a fresh durable starting record. */ }
      await pruneResolved(ctx);
      if (!ctx.current()) return null;
      const old = await load(ctx, purchaseId);
      if (!ctx.current()) return null;
      if (old) return publicView(old);
      const record = { id: purchaseId, ownerKey: ctx.key, owner: ctx.owner,
        serviceKey, binding: clone(trusted[serviceKey]), draft: true, createdAt: now() };
      await save(record);
      return ctx.current() ? publicView(record) : null;
    });
  }
  async function pruneResolved(ctx) {
    try { await storage.pruneResolved?.(ctx.key, now() - LOCAL_DRAFT_TTL); }
    catch { /* Best-effort housekeeping does not revoke an existing purchase. */ }
  }
  function retainedAuthority(r, ctx) {
    const checked = validatePaymentPayload(r.payload, r.expected, ctx.owner.wallet);
    if (!checked.ok || r.signature !== encodePaymentSignature(r.payload)
      || !/^[a-f0-9]{64}$/.test(r.recoveryKey ?? '')
      || !contentVersionMatches(r.binding, r.requirement, r.requireContentVersion) || !contentVersionMatches(r.binding, r.payload.accepted, r.requireContentVersion)
      || r.payload.accepted.maxTimeoutSeconds > r.binding.maxTimeoutSeconds
      || BigInt(r.payload.payload.authorization.validAfter) >= BigInt(r.payload.payload.authorization.validBefore)) {
      fail('invalid_saved_authority');
    }
  }
  function paidOptions(r) {
    return { method: 'POST', headers: { 'content-type': 'application/json',
      'payment-signature': r.signature, 'x-pulsar-recovery-key': r.recoveryKey,
      'x-idempotency-key': r.id }, body: r.body };
  }
  async function observe(r, response) {
    const conflict = (code, transaction) => {
      // Retain the first contradiction alongside the original evidence. A later
      // consistent response must not resolve or erase a retained contradiction.
      r.conflict ??= { code, ...(transaction ? { transaction } : {}) };
      fail(code);
    };
    let receipt = null;
    const encoded = response.headers.get('payment-response');
    if (encoded) {
      try {
        if (encoded.length > 32768) fail('invalid_receipt');
        const candidate = decodePaymentResponse(encoded);
        if (isValidDirectReceipt(candidate, r.expected, r.owner.wallet)) receipt = candidate;
      } catch { /* Ambiguous payment remains recoverable; do not expose server text. */ }
    }
    const responseId = response.headers.get('x-request-id');
    if (responseId && responseId !== r.id) {
      void response.body?.cancel?.().catch(() => {});
      fail('invalid_response');
    }
    // A receipt cannot replace an earlier transaction, on any HTTP status.
    if (receipt && r.receipt && r.receipt.transaction.toLowerCase() !== receipt.transaction.toLowerCase()) {
      void response.body?.cancel?.().catch(() => {});
      conflict('payment_conflict', receipt.transaction);
    }
    const serverFailure = response.status >= 500 && response.status <= 599;
    const body = await json(response).catch(error => {
      if (serverFailure) return {}; // Treat gateway HTML or no body as an untyped problem.
      throw error;
    });
    // Typed seller problems carry business meaning, even on 5xx. Unknown typed
    // problems stay unresolved; an untyped outage cannot revoke prior delivery.
    const sellerProblem = typeof body?.code === 'string' && body.code.length > 0;
    if (serverFailure && !sellerProblem && (!receipt || r.state === 'delivered')) fail('response_unavailable');
    if (!body) fail('invalid_response');
    r.error = null;
    r.recoveryError = null;
    if (response.status === 200) {
      // A valid payer-matched receipt is payment evidence even when the delivery checks below fail.
      if (receipt) r.receipt ??= receipt;
      const confirmation = response.headers.get('x-aigora-payment-confirmation');
      const expires = response.headers.get('x-aigora-result-expires-at');
      if (!receipt || responseId !== r.id || !/^\d+$/.test(expires ?? '')
        || !Number.isSafeInteger(Number(expires)) || Number(expires) <= 0
        || !(confirmation === 'finalized' || confirmation === 'canonical_receipt' && r.binding.deliveryPolicy === 'canonical_receipt')) {
        fail('invalid_response');
      }
      if (r.binding.service === 'extract') {
        // Retain v1 delivery semantics and additional provenance/warnings; do not relabel old results.
        let matchingUrl = false;
        try { matchingUrl = typeof body.url === 'string' && new URL(body.url).href === new URL(JSON.parse(r.body).url).href; }
        catch { fail('invalid_response'); }
        const v2 = r.binding.version === '2';
        if (!matchingUrl
          || !(typeof body.final_url === 'string' || v2 && body.final_url === null)
          || !(body.title === null || typeof body.title === 'string')
          || typeof body.markdown !== 'string' || typeof body.truncated !== 'boolean'
          || !Number.isInteger(body.status_code) || typeof body.engine !== 'string'
          || !Number.isFinite(Date.parse(body.fetched_at))) fail('invalid_response');
        if (v2) await validateDirectOperationResult(r.binding, r.body, body, { cryptoImpl });
      } else await validateDirectOperationResult(r.binding, r.body, body, { cryptoImpl });
      if (r.confirmation === 'finalized' && confirmation !== 'finalized') conflict('payment_conflict', receipt.transaction);
      if (r.resultExpiresAt != null && r.resultExpiresAt !== Number(expires)) conflict('result_conflict');
      if (r.result && JSON.stringify(r.result) !== JSON.stringify(body)) conflict('result_conflict');
      r.receipt = receipt; r.confirmation = confirmation;
      r.payment = confirmation === 'finalized' ? 'finalized' : 'canonical';
      r.state = 'delivered'; r.result = body; r.resultExpiresAt = Number(expires); r.resultWasReceived = true;
      if (now() >= r.resultExpiresAt * 1000) { r.state = 'expired'; r.result = null; }
      if (confirmation === 'finalized' && !r.conflict) r.resolvedAt ??= now();
      return;
    }
    if (response.status === 503 && body.code === 'payment_confirmation_conflict') {
      // Keep the prior evidence, but never translate contradictory confirmation
      // into paid/pending simply because this response also carries a receipt.
      r.state = 'recoverable_error'; r.error = 'payment_confirmation_conflict';
      r.conflict ??= { code: 'payment_confirmation_conflict' };
    } else if (response.status === 409 && ['authorization_expired_unused', 'authorization_canceled'].includes(body.code)) {
      if (r.receipt || receipt) conflict('payment_conflict', receipt?.transaction);
      r.payment = 'closed_unpaid'; r.state = 'closed_unpaid'; if (!r.conflict) r.resolvedAt ??= now();
    } else if (response.status === 410 && body.code === 'result_expired') {
      r.state = 'expired'; r.result = null;
      // Only proof-qualified expiry closes payment; content is never restored.
      if (responseId === r.id && receipt
        && response.headers.get('x-aigora-payment-confirmation') === 'finalized' && !r.conflict) {
        r.receipt = receipt; r.confirmation = 'finalized'; r.payment = 'finalized'; r.resolvedAt ??= now();
      }
    } else if (response.status === 503 && body.code === 'paid_result_unavailable' || receipt && !sellerProblem) {
      const knownReceipt = receipt ?? r.receipt;
      const validReceipt = knownReceipt && isValidDirectReceipt(knownReceipt, r.expected, r.owner.wallet);
      const heldDelivery = r.state === 'delivered' && !!r.result;
      if (receipt) r.receipt = receipt;
      if (validReceipt) {
        r.state = heldDelivery ? 'delivered' : 'paid_pending';
        r.payment = ['canonical', 'finalized'].includes(r.payment) ? r.payment : 'settled';
      } else {
        // A seller's problem code alone is not evidence of settlement.
        r.state = 'recoverable_error'; r.payment = 'unknown'; r.error = 'paid_result_unavailable';
      }
    } else {
      if (receipt) r.receipt ??= receipt;
      r.state = 'recoverable_error';
      r.error = response.status === 404 ? 'purchase_unknown'
        : response.status === 409 && body.code === 'original_payment_required' ? 'original_payment_required'
        // Seller work failed before settlement: still "Unresolved" (a status code never proves a signed authorization is unpaid);
        // only the proof-qualified authorization_expired_unused closes it. Never auto-retried: a new request needs a fresh authorization.
        : response.status === 409 && body.code === 'work_failed_unpaid' ? 'work_failed_unpaid'
        : response.status === 503 && body.code === 'settlement_unknown' ? 'settlement_unknown'
        : 'recovery_requires_attention';
    }
  }
  async function send(r, ctx, recovery, signal = undefined) {
    retainedAuthority(r, ctx);
    if (!ctx.current()) return null;
    if (signal?.aborted) return publicView(r);
    let response;
    try {
      if (recovery) {
        const url = new URL(`/v1/results/${encodeURIComponent(r.id)}`, r.binding.origin);
        url.searchParams.set('payer', r.owner.wallet);
        response = await request(url.toString(), { method: 'GET', headers: { 'x-pulsar-recovery-key': r.recoveryKey } }, 30_000, signal);
      } else {
        // A crash after this commit is conservatively an unknown send, never a new purchase.
        r.state = 'sent'; r.payment = 'unknown'; await save(r);
        if (!ctx.current()) return null;
        if (signal?.aborted) return publicView(r);
        // Seller p99 is ~28 s (max ~35 s), up to ~60 s for slow Site Brief / YouTube Summary: wait 90 s, never past the
        // accepted authorization window or remaining signed validBefore lifetime (with a 5 s floor so expired local sign-offs still probe).
        const validBeforeSec = Number(r.payload?.payload?.authorization?.validBefore);
        const remainingMs = Number.isFinite(validBeforeSec) && validBeforeSec > 0
          ? (validBeforeSec - Math.floor(now() / 1000)) * 1000
          : Infinity;
        const paidTimeoutMs = Math.max(5_000, Math.min(90_000, r.requirement.maxTimeoutSeconds * 1000, remainingMs));
        response = await request(r.expected.resourceUrl, paidOptions(r), paidTimeoutMs, signal);
      }
      await observe(r, response);
    } catch (error) {
      if (error?.message === 'storage_unavailable') throw error;
      const code = ['payment_conflict', 'result_conflict', 'invalid_response'].includes(error?.message)
        ? error.message : 'response_unavailable';
      if (recovery && code === 'response_unavailable') {
        r.recoveryError = code;
        const retainedOutcome = r.state === 'delivered' && r.receipt && r.result
          || ['paid_pending', 'expired'].includes(r.state)
          || r.state === 'recoverable_error' && r.error && !['response_unavailable', 'authorization_saved'].includes(r.error);
        if (!retainedOutcome) { r.state = 'recoverable_error'; r.error = code; }
      } else {
        r.state = 'recoverable_error'; r.error = code; r.recoveryError = null;
      }
    }
    // A result may expire while the GET is in flight, including a failed GET.
    if (r.result && now() >= r.resultExpiresAt * 1000) { r.state = 'expired'; r.result = null; }
    await save(r);
    return ctx.current() ? publicView(r) : null;
  }
  async function pay(id, { signer }) {
    return locked(id, async ctx => {
      const r = await load(ctx, id);
      if (!ctx.current()) return null;
      if (!r) fail('purchase_not_found');
      if (r.draft) fail('quote_required');
      if (isDirectPurchaseResolved(r) || r.state === 'delivered' && !r.conflict) return publicView(r);
      if (r.payload) return send(r, ctx, true);
      if (r.conflict) return publicView(r);
      if (!contentVersionMatches(r.binding, r.requirement, r.requireContentVersion)) fail('challenge_mismatch');
      if (!address(signer?.address) || signer.address.toLowerCase() !== ctx.owner.wallet) fail('wrong_signer');
      if (!matchDirectTerms(r.required, r.expected, Math.floor(now() / 1000)).ok) {
        r.state = 'expired'; r.payment = 'closed_unpaid'; r.resolvedAt = now(); await save(r);
        return ctx.current() ? publicView(r) : null;
      }
      if (r.recoveryKey === undefined) {
        const bytes = cryptoImpl.getRandomValues(new Uint8Array(32));
        r.recoveryKey = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      }
      if (!/^[a-f0-9]{64}$/.test(r.recoveryKey)) fail('invalid_saved_authority');
      // Commit the intent and private recovery identity before opening the wallet.
      // A rejected signature can reuse this key; no payment authority exists yet.
      await save(r);
      if (!ctx.current()) return null;
      try {
        r.payload = await createExactEvmPaymentPayload({ paymentRequired: r.required,
          requirement: r.requirement, signer: { address: signer.address, signTypedData: async data => {
            if (!ctx.current()) fail('owner_changed');
            return signer.signTypedData(data);
          } } });
      } catch { fail('wallet_rejected'); }
      r.signature = encodePaymentSignature(r.payload);
      retainedAuthority(r, ctx);
      // Preserve already-issued authority even if identity changes while the wallet is open.
      r.state = 'recoverable_error'; r.payment = 'unknown'; r.error = 'authorization_saved';
      await save(r);
      if (!ctx.current()) return null;
      return send(r, ctx, false);
    });
  }
  async function recover(id) {
    return locked(id, async ctx => {
      const r = await load(ctx, id);
      if (!ctx.current()) return null;
      if (!r) fail('purchase_not_found');
      if (!r.payload || isDirectPurchaseResolved(r)) return publicView(r);
      return send(r, ctx, true);
    });
  }
  async function get(id) {
    return locked(id, async ctx => {
      const r = await load(ctx, id);
      if (ctx.current() && r && !r.draft && !r.conflict && !r.payload && !r.signature && r.state === 'prepared'
        && !matchDirectTerms(r.required, r.expected, Math.floor(now() / 1000)).ok) {
        r.state = 'expired'; r.payment = 'closed_unpaid'; r.resolvedAt = now(); await save(r);
      }
      return ctx.current() && r ? publicView(r) : null;
    });
  }
  async function approveResultUse(id, destination) {
    const target = resultUseTarget(destination);
    return locked(id, async ctx => {
      const r = await load(ctx, id);
      if (!ctx.current()) return null;
      if (ctx.owner.kind === 'wallet' || !r || r.binding.service !== 'extract' || r.binding.version !== '1'
        || r.draft || r.conflict || r.payload || r.state !== 'prepared'
        || target.uid !== ctx.owner.uid || target.chainId !== ctx.owner.chainId) fail('result_use_not_available');
      if (r.resultUse) {
        if (r.resultUse.version !== 1 || r.resultUse.status !== 'approved' || r.resultUse.ownerEpoch !== ctx.owner.epoch
          || JSON.stringify(r.resultUse.target) !== JSON.stringify(target) || r.resultUse.body !== r.body) fail('result_use_not_available');
        return publicView(r);
      }
      r.resultUse = { version: 1, target, ownerEpoch: ctx.owner.epoch, body: r.body, status: 'approved' };
      await save(r);
      return ctx.current() ? publicView(r) : null;
    });
  }
  async function consumeResultUse(id, destination) {
    const target = resultUseTarget(destination);
    return locked(id, async ctx => {
      const r = await load(ctx, id), consent = r?.resultUse;
      if (!ctx.current() || !consent || r.binding.service !== 'extract' || consent.version !== 1 || consent.status !== 'approved' || consent.ownerEpoch !== ctx.owner.epoch
        || consent.body !== r.body || JSON.stringify(consent.target) !== JSON.stringify(target)
        || r.conflict || r.state !== 'delivered' || !r.result) return null;
      const projection = projectResultUse(r.result, r.id, target);
      // Consume durably before HTTP. Ambiguous model delivery never grants a new use/charge.
      consent.status = 'consumed'; await save(r);
      return ctx.current() ? projection : null;
    });
  }
  /** @param {string} id @param {{ signal?: AbortSignal }} [options] */
  async function retry(id, options = undefined) {
    const signal = options?.signal;
    return locked(id, async ctx => {
      const r = await load(ctx, id);
      if (!ctx.current()) return null;
      if (!r?.payload) fail('purchase_not_found');
      if (signal?.aborted) return publicView(r);
      if (isDirectPurchaseResolved(r) || r.result && !r.conflict) return publicView(r);
      // A GET first establishes which continuation the seller currently requests.
      await send(r, ctx, true, signal);
      if (!ctx.current()) return null;
      if (signal?.aborted) return publicView(r);
      if (r.conflict || r.recoveryError || !['purchase_unknown', 'original_payment_required'].includes(r.error)) return publicView(r);
      return send(r, ctx, false, signal);
    });
  }
  async function remove(id) {
    return locked(id, async ctx => {
      const r = await load(ctx, id);
      if (!ctx.current()) return null;
      if (r && (r.conflict || !r.draft || r.payload || r.signature || r.recoveryKey) && !isDirectPurchaseResolved(r)) fail('purchase_unresolved');
      if (r) await storage.remove(ctx.key, id, { previous: r }); return null;
    });
  }
  async function listUnresolved() {
    const ctx = capture();
    await pruneResolved(ctx);
    if (!ctx.current()) return [];
    let refs;
    try { refs = await storage.listUnresolved(ctx.key); } catch { fail('storage_unavailable'); }
    // Enumeration projects references only; each card reloads under its purchase
    // lock. Opening M7 neither acquires a signer nor contacts the seller.
    return ctx.current() ? refs : [];
  }
  return { begin, prepare, pay, recover, retry, get, remove, listUnresolved, approveResultUse, consumeResultUse };
}
