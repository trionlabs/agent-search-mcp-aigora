// Private client continuation, composed over the ONE direct HTTP buyer.
// Constructor capabilities are trusted host code, never MCP/model tool arguments.
import { createDirectBuyer } from './directBuyer.js';
import { encodeDirectOperationInput, projectDirectResult, splitExcerptQualifiers } from './directOperations.js';
import { canonicalDirectData, directData, directDigest, dataBytes } from './directConsumerData.js';

const fail = code => { throw new Error(code); };
const address = value => typeof value === 'string' && /^0x[\da-f]{40}$/i.test(value);
const uint = value => typeof value === 'string' && /^(0|[1-9]\d{0,77})$/.test(value);
const known = new Set(['invalid_input', 'input_too_large', 'unknown_service', 'owner_unavailable', 'owner_changed',
  'owner_network_mismatch', 'selection_unavailable', 'selection_stale', 'challenge_transport_failed', 'challenge_unavailable',
  'challenge_invalid', 'challenge_mismatch', 'delivery_policy_mismatch', 'funding_unavailable', 'rpc_unavailable', 'consent_unavailable',
  'consent_rejected', 'signer_unavailable', 'storage_unavailable', 'locks_unavailable', 'lock_unavailable',
  'reconciliation_required', 'purchase_not_found', 'disclosure_consumed', 'result_unavailable', 'target_unavailable',
  'quote_expired', 'quote_still_valid', 'self_purchase']);
const preSignCodes = new Set(['wallet_frozen', 'wallet_locked', 'policy_changed', 'policy_expired',
  'policy_invalid', 'policy_untrusted', 'reservation_mismatch', 'typed_data_refused', 'network_unsupported',
  'wallet_not_set_up', 'storage_path_unsafe']);
const safeError = error => {
  if (error?.preSignRefused === true) {
    const refusalCode = typeof error.code === 'string' ? error.code : error.message;
    if (preSignCodes.has(refusalCode) || known.has(refusalCode)) return refusalCode;
  }
  return known.has(error?.message) ? error.message : 'continuation_unavailable';
};

function ownerSnapshot(raw) {
  const owner = directData(raw, 2048);
  if (!address(owner.wallet) || ![42220, 11142220].includes(owner.chainId)
    || typeof owner.epoch !== 'string' || !owner.epoch || owner.epoch.length > 256) fail('owner_unavailable');
  const shared = { wallet: owner.wallet.toLowerCase(), chainId: owner.chainId, epoch: owner.epoch };
  if (owner.kind === 'wallet' && owner.uid === undefined) return { kind: 'wallet', ...shared };
  if (owner.kind !== undefined || typeof owner.uid !== 'string' || !owner.uid) fail('owner_unavailable');
  return { uid: owner.uid, ...shared };
}
const ownerKey = owner => JSON.stringify(owner.kind === 'wallet'
  ? ['wallet', null, owner.wallet, owner.chainId] : [owner.uid, owner.wallet, owner.chainId]);
const same = (a, b) => canonicalDirectData(a) === canonicalDirectData(b);
const hasAuthority = (view, intent) => !!(view?.hasAuthorization || intent.retainedOutcome?.hasAuthorization);
async function hostRead(operation, milliseconds, code) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(() => operation(controller.signal)),
      new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error(code)); }, milliseconds); })]);
  } finally { clearTimeout(timer); controller.abort(); }
}
const publicReferences = intent => ({ purchaseId: intent.purchaseId, intentDigest: intent.digest,
  serviceKey: intent.serviceKey });
const unknownSigningStatus = (view, intent) => intent.signingStarted && !hasAuthority(view, intent)
  ? { state: 'recoverable_error', payment: 'unknown', error: 'reconciliation_required' } : {};
const publicStatus = (view, intent) => ({ ...publicReferences(intent),
  state: view?.state ?? intent.retainedOutcome?.state ?? 'allocated',
  payment: view?.payment ?? intent.retainedOutcome?.payment ?? 'unpaid',
  hasAuthorization: view?.hasAuthorization ?? intent.retainedOutcome?.hasAuthorization ?? false,
  ...(view?.terms ? { terms: { ...view.terms, amount: view.amount } } : {}), ...unknownSigningStatus(view, intent) });

// The retained buyer record is a second snapshot, not authority to change what
// the human approves. Corruption must not display one amount and sign another.
function paymentTerms(view, intent, nowMs) {
  const binding = intent.binding, terms = view.terms;
  const fields = ['agentId', 'service', 'version', 'origin', 'chainId', 'asset', 'payTo'];
  const selected = Object.fromEntries(fields.map(field => [field, binding[field]]));
  if (view.id !== intent.purchaseId || view.serviceKey !== intent.serviceKey
    || view.amount !== binding.amount || view.deliveryPolicy !== binding.deliveryPolicy
    || !same(Object.fromEntries(fields.map(field => [field, terms[field]])), selected)
    || !Number.isSafeInteger(terms.maxTimeoutSeconds) || terms.maxTimeoutSeconds < 1
    || terms.maxTimeoutSeconds > binding.maxTimeoutSeconds
    || !Number.isSafeInteger(terms.expiresAt) || terms.expiresAt > Math.floor(nowMs / 1000) + 600
    || (binding.deliveryPolicy === 'canonical_receipt'
      ? !Number.isSafeInteger(terms.resultRetentionSeconds) || terms.resultRetentionSeconds <= 0
      : terms.resultRetentionSeconds !== null)
    || !same(view.body, JSON.parse(encodeDirectOperationInput(binding, intent.input, intent.purchaseId)))) {
    fail('reconciliation_required');
  }
  return { ...selected, amount: binding.amount, maxTimeoutSeconds: terms.maxTimeoutSeconds,
    expiresAt: terms.expiresAt, resultRetentionSeconds: terms.resultRetentionSeconds };
}

const DEFAULT_MAX_ENVELOPE_BYTES = 8192;
const MAX_ALLOWED_ENVELOPE_BYTES = 262_144;

function resultProjection(view, intent, target, maxBytes = DEFAULT_MAX_ENVELOPE_BYTES, allowOversizedFallback = false) {
  const selected = projectDirectResult(intent.binding.service, intent.binding.version, view.result);
  const envelope = { version: 1, trust: 'untrusted_provider_data', target, purchaseId: intent.purchaseId,
    operation: intent.binding.service, serviceVersion: intent.binding.version,
    format: 'json_excerpt', content: '', truncated: false };
  // Bound the WHOLE envelope, including both levels of JSON escaping. A raw
  // prefix can cut off a source warning or freshness/finality qualifier.
  if (dataBytes(envelope) > maxBytes) fail('target_unavailable');
  const complete = { ...envelope, content: JSON.stringify(selected) };
  if (dataBytes(complete) <= maxBytes) return complete;
  const { qualifiers, excerptSource: excerpt } = splitExcerptQualifiers(intent.binding.service, selected);
  const bounded = length => {
    // Never split a UTF-16 surrogate pair while choosing the UTF-8/escaped cap.
    const end = length > 0 && /[\uD800-\uDBFF]/.test(excerpt[length - 1]) && /[\uDC00-\uDFFF]/.test(excerpt[length] ?? '') ? length - 1 : length;
    return { ...envelope, truncated: true, content: JSON.stringify({ qualifiers, excerpt: excerpt.slice(0, end) }) };
  };
  const oversizedFallback = () => {
    if (!allowOversizedFallback) fail('result_unavailable');
    const minimal = { ...envelope, truncated: true, qualifiersOmitted: true, content: JSON.stringify({ qualifiersOmitted: true }) };
    if (dataBytes(minimal) > maxBytes) fail('target_unavailable');
    return minimal;
  };
  if (dataBytes(bounded(0)) > maxBytes) return oversizedFallback();
  let low = 0, high = Math.min(excerpt.length, maxBytes);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (dataBytes(bounded(middle)) <= maxBytes) low = middle; else high = middle - 1;
  }
  if (!low) return oversizedFallback();
  return bounded(low);
}

/** Host supplies its private durable store and real human/wallet adapters. No keys are held here.
 * Missing spend/disclosure capabilities leave get/recover available. Never pass these callbacks
 * or binding configuration through a model-writable argument/configuration file.
 */
export function createDirectContinuation({ bindings, store, getOwner, cryptoImpl, fetchImpl, now = Date.now,
  revalidate = undefined, confirm = undefined, createSigner = undefined, checkFunding = undefined,
  getResultTarget = undefined, readAuthorization = undefined, intentScope = undefined, disclosureRequestId = undefined,
  requireContentVersion = false, checkConsentCurrent = undefined, maxEnvelopeBytes = DEFAULT_MAX_ENVELOPE_BYTES,
  allowOversizedFallback = false, beforeConsumeDisclosure = undefined }) {
  if (!store?.storage || typeof store?.locks?.request !== 'function'
    || typeof store?.readIntent !== 'function' || typeof store?.compareAndSwapIntent !== 'function') fail('storage_unavailable');
  if (!Number.isSafeInteger(maxEnvelopeBytes) || maxEnvelopeBytes < DEFAULT_MAX_ENVELOPE_BYTES
    || maxEnvelopeBytes > MAX_ALLOWED_ENVELOPE_BYTES) fail('invalid_input');
  if (typeof allowOversizedFallback !== 'boolean') fail('invalid_input');
  if (beforeConsumeDisclosure !== undefined && typeof beforeConsumeDisclosure !== 'function') fail('invalid_input');
  const trusted = directData(bindings, 256 * 1024, 24);
  if (intentScope !== undefined && (typeof intentScope !== 'string'
    || !/^[\w.:-]{1,128}$/.test(intentScope))) fail('invalid_input');
  if (disclosureRequestId !== undefined && (typeof disclosureRequestId !== 'string'
    || !/^[\w.:-]{1,128}$/.test(disclosureRequestId))) fail('invalid_input');
  const buyer = createDirectBuyer({ bindings: trusted, storage: store.storage, locks: store.locks,
    getOwner, cryptoImpl, fetchImpl, now, requireContentVersion });
  function capture() {
    const owner = ownerSnapshot(getOwner());
    return { owner, key: ownerKey(owner), current() {
      try { return same(ownerSnapshot(getOwner()), owner); } catch { return false; }
    } };
  }
  const checkOwner = ctx => { if (!ctx.current()) fail('owner_changed'); };
  async function bindingCurrent(binding, ctx) {
    if (typeof revalidate !== 'function') fail('selection_unavailable');
    let value;
    try { value = directData(await hostRead(signal => revalidate(structuredClone(binding), { signal }), 30_000, 'selection_unavailable'), 256 * 1024, 24); }
    catch { fail('selection_unavailable'); }
    checkOwner(ctx);
    if (!value?.binding || !same(value.binding, binding)) fail('selection_stale');
  }
  async function approve(details, ctx) {
    if (typeof confirm !== 'function') fail('consent_unavailable');
    let approved;
    try { approved = await confirm(structuredClone(details)); } catch { fail('consent_rejected'); }
    checkOwner(ctx);
    if (approved !== true) fail('consent_rejected');
  }
  async function readExpiredUnusedProof(intent, ctx) {
    const marker = intent.signingStarted;
    if (!marker || marker.ownerKey !== ctx.key || marker.payer !== ctx.owner.wallet
      || !/^0x[\da-f]{64}$/i.test(marker.nonce) || !uint(marker.validBefore)
      || typeof readAuthorization !== 'function') fail('reconciliation_required');
    let proof;
    try { proof = directData(await hostRead(signal => readAuthorization({ chainId: intent.binding.chainId, asset: intent.binding.asset,
      payer: marker.payer, nonce: marker.nonce, validBefore: marker.validBefore, signal }), 5000, 'reconciliation_required'), 4096); }
    catch { fail('reconciliation_required'); }
    checkOwner(ctx);
    if (proof?.used !== false || proof?.finality !== 'finalized' || !uint(String(proof?.timestamp))
      || BigInt(proof.timestamp) <= BigInt(marker.validBefore) + 30n
      || !/^0x[\da-f]{64}$/i.test(proof.blockHash) || proof.chainId !== intent.binding.chainId
      || proof.asset?.toLowerCase() !== intent.binding.asset.toLowerCase()
      || proof.payer?.toLowerCase() !== marker.payer || proof.nonce !== marker.nonce) fail('reconciliation_required');
    return Object.fromEntries(['used', 'finality', 'timestamp', 'blockHash', 'chainId', 'asset', 'payer', 'nonce'].map(key => [key, proof[key]]));
  }
  async function withIntent(raw, create, work) {
    let identity;
    try {
      const value = directData(raw);
      if (!value || !same(Object.keys(value).sort(), ['input', 'serviceKey'])
        || typeof value.serviceKey !== 'string') fail('invalid_input');
      if (!Object.hasOwn(trusted, value.serviceKey)) fail('unknown_service');
      const binding = trusted[value.serviceKey], ctx = capture();
      if (ctx.owner.chainId !== binding.chainId) fail('owner_network_mismatch');
      // Reviewed encoder validates input; exclude only its root system ID. Keep nested fields.
      const { request_id: unused, ...input } = JSON.parse(encodeDirectOperationInput(binding, value.input, 'intent-validation'));
      const identityParts = [ctx.key, binding.agentId, value.serviceKey, binding.service, binding.version, input];
      // An Org offer is public correlation, not payment authority. The trusted
      // host scopes otherwise identical turns without changing standalone IDs.
      if (intentScope !== undefined) identityParts.push(intentScope);
      const digest = await directDigest(canonicalDirectData(identityParts), cryptoImpl);
      const key = ctx.key;
      return await store.locks.request(`aigora:intent:v1:${key}:${digest}`, { mode: 'exclusive' }, async () => {
        checkOwner(ctx);
        let row = await store.readIntent(key, digest);
        if (!row && create) {
          await bindingCurrent(binding, ctx);
          const intent = { version: 1, digest, serviceKey: value.serviceKey, binding: structuredClone(binding),
            input, generation: 1, purchaseId: `purchase_${cryptoImpl.randomUUID()}`, phase: 'allocated', createdAt: now(),
            ...(intentScope === undefined ? {} : { intentScope }) };
          await store.compareAndSwapIntent(key, digest, null, intent);
          row = await store.readIntent(key, digest);
        }
        if (!row) fail('purchase_not_found');
        identity = row.value;
        const write = async next => {
          checkOwner(ctx);
          await store.compareAndSwapIntent(key, digest, row.version, next);
          row = await store.readIntent(key, digest); identity = row.value;
        };
        const refresh = async () => { row = await store.readIntent(key, digest); identity = row.value; return row.value; };
        return await work({ ctx, row, write, refresh, intent: row.value });
      });
    } catch (error) {
      const code = error?.message === 'purchase_conflict' ? 'reconciliation_required' : safeError(error);
      // An intent index alone cannot establish the live purchase's payment outcome.
      return { ...(identity ? publicReferences(identity) : {}), error: code };
    }
  }
  async function load(context) {
    const view = await buyer.get(context.intent.purchaseId);
    checkOwner(context.ctx);
    let intent = await context.refresh(); // retirement can advance the intent version atomically.
    if (view && intent.phase === 'allocated') {
      // A process can die after the quote commit but before the index phase commit.
      intent = { ...intent, phase: 'prepared' }; await context.write(intent);
    }
    if (!view && intent.phase !== 'allocated' && !intent.retainedOutcome) fail('reconciliation_required');
    return { view, intent };
  }
  /** @param {any} raw @param {{ signal?: AbortSignal }} [options] */
  async function prepare(raw, options = undefined) {
    const signal = options?.signal;
    return withIntent(raw, true, async context => {
      let { view, intent } = await load(context);
      if (intent.signingStarted && !hasAuthority(view, intent)) fail('reconciliation_required');
      if (hasAuthority(view, intent) || view && view.payment !== 'closed_unpaid') {
        return publicStatus(view, intent);
      }
      await bindingCurrent(intent.binding, context.ctx);
      // Preserve the FIRST validated business bytes, including nested schema order.
      view = await buyer.prepare({ purchaseId: intent.purchaseId, serviceKey: intent.serviceKey, input: intent.input, ...(signal ? { signal } : {}) });
      checkOwner(context.ctx);
      await context.write({ ...intent, phase: 'prepared' });
      return publicStatus(view, intent);
    });
  }
  async function get(raw) {
    return withIntent(raw, false, async context => {
      const { view, intent } = await load(context); return publicStatus(view, intent);
    });
  }
  // A trusted browser host renders this view privately. Ordinary MCP/model
  // status stays result-free; the underlying buyer projects no signed authority.
  async function getPrivate(raw) {
    return withIntent(raw, false, async context => {
      const { view, intent } = await load(context);
      let pendingContinuation = null;
      const saved = intent.disclosure;
      if (saved?.projection && saved.status === 'consumed') {
        if (!view?.result || view.state !== 'delivered' || view.conflict
          || !Number.isSafeInteger(saved.resultExpiresAt) || now() >= saved.resultExpiresAt * 1000) {
          const disclosure = { ...saved }; delete disclosure.projection;
          await context.write({ ...intent, disclosure });
        } else if (typeof getResultTarget === 'function' && view.resultExpiresAt === saved.resultExpiresAt) {
          const target = await hostRead(signal => getResultTarget({ signal }), 4000, 'target_unavailable');
          checkOwner(context.ctx);
          let currentProjectionHash = null;
          if (target === saved.target) {
            try { currentProjectionHash = await directDigest(canonicalDirectData(resultProjection(view, intent, target, maxEnvelopeBytes, allowOversizedFallback)), cryptoImpl); }
            catch (error) { if (error?.message !== 'result_unavailable') throw error; }
          }
          // A former truncated projection may no longer qualify for sharing.
          // Its absence must never hide the complete privately retained result.
          if (target === saved.target && currentProjectionHash === saved.projectionHash
            && await directDigest(canonicalDirectData(saved.projection), cryptoImpl) === saved.projectionHash
            && target === await hostRead(signal => getResultTarget({ signal }), 4000, 'target_unavailable')) {
            checkOwner(context.ctx);
            if (now() < saved.resultExpiresAt * 1000) pendingContinuation = {
              target, projectionHash: saved.projectionHash, projection: structuredClone(saved.projection),
              ...(saved.requestId === undefined ? {} : { requestId: saved.requestId }),
            };
          }
        }
      }
      checkOwner(context.ctx);
      return view ? { ...view, ...publicReferences(intent), ...unknownSigningStatus(view, intent), pendingContinuation }
        : { ...publicStatus(null, intent), ...(intent.retainedOutcome ? { retired: true, result: null, resultWasReceived: null } : {}) };
    });
  }
  /** @param {any} raw @param {{ signal?: AbortSignal }} [options] */
  async function recover(raw, options = undefined) {
    const signal = options?.signal;
    return withIntent(raw, false, async context => {
      const { view, intent } = await load(context);
      if (!view?.hasAuthorization) {
        if (intent.signingStarted && !hasAuthority(view, intent)) fail('reconciliation_required');
        return publicStatus(view, intent);
      }
      const recovered = await buyer.recover(intent.purchaseId, signal ? { signal } : undefined); checkOwner(context.ctx);
      return publicStatus(recovered, intent);
    });
  }
  /** @param {any} raw @param {{ signal?: AbortSignal }} [options] */
  async function retryOriginal(raw, options = undefined) {
    const signal = options?.signal;
    return withIntent(raw, false, async context => {
      const { view, intent } = await load(context);
      if (!view?.hasAuthorization) {
        if (intent.signingStarted || hasAuthority(view, intent)) fail('reconciliation_required');
        return publicStatus(view, intent);
      }
      if (signal?.aborted) return publicStatus(view, intent);
      const recovered = await buyer.retry(intent.purchaseId, signal ? { signal } : undefined);
      checkOwner(context.ctx);
      return publicStatus(recovered, intent);
    });
  }
  /** @param {any} raw @param {{ signal?: AbortSignal }} [options] */
  async function pay(raw, options = undefined) {
    const signal = options?.signal;
    return withIntent(raw, false, async context => {
      let { view, intent } = await load(context);
      if (view?.hasAuthorization) {
        view = await buyer.recover(intent.purchaseId, signal ? { signal } : undefined); checkOwner(context.ctx); return publicStatus(view, intent);
      }
      if (hasAuthority(view, intent)) return publicStatus(view, intent);
      if (intent.signingStarted) fail('reconciliation_required');
      if (!view || view.state !== 'prepared' || view.needsQuote || !view.terms) return publicStatus(view, intent);
      const terms = paymentTerms(view, intent, now());
      if (typeof confirm !== 'function') fail('consent_unavailable');
      if (typeof createSigner !== 'function') fail('signer_unavailable');
      if (typeof checkFunding !== 'function') fail('funding_unavailable');
      await bindingCurrent(intent.binding, context.ctx);
      let signer;
      try { signer = await hostRead(signal => createSigner({ owner: context.ctx.owner, signal }), 4000, 'signer_unavailable'); }
      catch { fail('signer_unavailable'); }
      checkOwner(context.ctx);
      if (!address(signer?.address) || signer.address.toLowerCase() !== context.ctx.owner.wallet
        || typeof signer.signTypedData !== 'function') fail('signer_unavailable');
      let invoked = false, requested = false, consentFailure;
      const wrapped = { address: signer.address, signTypedData: async data => {
        try {
          if (requested) fail('reconciliation_required');
          requested = true;
          checkOwner(context.ctx);
          const message = data?.message, domain = data?.domain;
          if (data?.primaryType !== 'TransferWithAuthorization' || Number(domain?.chainId) !== intent.binding.chainId
            || domain?.verifyingContract?.toLowerCase() !== intent.binding.asset.toLowerCase()
            || message?.from?.toLowerCase() !== context.ctx.owner.wallet
            || message?.to?.toLowerCase() !== intent.binding.payTo.toLowerCase()
            || String(message?.value) !== intent.binding.amount || !/^0x[\da-f]{64}$/i.test(message?.nonce)
            || !uint(String(message?.validBefore))) fail('reconciliation_required');
          const stillFresh = () => {
            const seconds = BigInt(Math.floor(now() / 1000));
            if (seconds >= BigInt(message.validBefore) || seconds >= BigInt(view.terms.expiresAt)) fail('quote_expired');
          };
          stillFresh();
          const displayed = { kind: 'payment', purchaseId: intent.purchaseId, owner: context.ctx.owner,
            payeeAssociation: intent.binding.payeeAssociation === 'registered_agent_wallet' ? 'registered_agent_wallet' : 'unverified',
            terms, businessInput: intent.input, nonce: message.nonce, validBefore: String(message.validBefore) };
          const termsHash = await directDigest(canonicalDirectData(displayed), cryptoImpl);
          await approve({ ...displayed, termsHash }, context.ctx);
          let funded;
          try { funded = await hostRead(signal => checkFunding({ owner: context.ctx.owner, binding: intent.binding, signal }), 4000, 'funding_unavailable'); }
          catch (error) {
            if (error?.message === 'self_purchase' && context.ctx.owner.wallet === intent.binding.payTo.toLowerCase()) fail('self_purchase');
            if (error?.message === 'rpc_unavailable') fail('rpc_unavailable');
            fail('funding_unavailable');
          }
          checkOwner(context.ctx); if (funded !== true) fail('funding_unavailable');
          await bindingCurrent(intent.binding, context.ctx);
          stillFresh();
          intent = { ...intent, signingStarted: { ownerKey: context.ctx.key, payer: context.ctx.owner.wallet,
            nonce: message.nonce, validBefore: String(message.validBefore), termsHash, startedAt: now() } };
          await context.write(intent); // commit before ANY external signing call.
          checkOwner(context.ctx); stillFresh();
          if (typeof checkConsentCurrent === 'function') {
            const valid = await hostRead(signal => checkConsentCurrent({ owner: context.ctx.owner, termsHash, signal }), 4000, 'consent_unavailable');
            checkOwner(context.ctx); stillFresh();
            if (valid !== true) fail('consent_rejected');
          }
          invoked = true;
          try {
            return await signer.signTypedData(data);
          } catch (signError) {
            // Trusted signer definitively refused BEFORE signing (e.g. ledger markSigned rejected);
            // no signature was produced, so treat as known-unsent instead of reconciliation_required.
            if (signError && signError.preSignRefused === true) invoked = false;
            throw signError;
          }
        } catch (error) { consentFailure = error; throw error; }
      } };
      try { view = await buyer.pay(intent.purchaseId, { signer: wrapped, ...(signal ? { signal } : {}) }); }
      catch (error) {
        checkOwner(context.ctx);
        if (invoked) fail('reconciliation_required');
        if (intent.signingStarted) {
          // A trusted final consent check can refuse after the durable marker,
          // before this process invokes any signer. This known-unsent attempt
          // must not become an ambiguous-signature recovery requirement.
          const unsent = { ...await context.refresh() }; delete unsent.signingStarted;
          await context.write(unsent);
        }
        if (consentFailure) throw consentFailure;
        throw error;
      }
      checkOwner(context.ctx); return publicStatus(view, intent);
    });
  }
  /** @param {any} raw @param {{ signal?: AbortSignal }} [options] */
  async function refreshTerms(raw, options = undefined) {
    const signal = options?.signal;
    return withIntent(raw, false, async context => {
      const { view, intent } = await load(context), nextBinding = trusted[intent.serviceKey];
      if (intent.signingStarted || view?.hasAuthorization || intent.retainedOutcome?.hasAuthorization) fail('reconciliation_required');
      if (view && view.payment !== 'closed_unpaid') fail('quote_still_valid');
      if (intent.binding.agentId !== nextBinding.agentId || intent.binding.service !== nextBinding.service
        || intent.binding.version !== nextBinding.version || intent.binding.path !== nextBinding.path) fail('selection_stale');
      await bindingCurrent(nextBinding, context.ctx);
      await approve({ kind: 'terms_refresh', purchaseId: intent.purchaseId, owner: context.ctx.owner,
        previousTerms: intent.binding, terms: nextBinding, businessInput: intent.input }, context.ctx);
      const updated = { ...intent, binding: structuredClone(nextBinding) };
      await context.write(updated);
      const prepared = await buyer.prepare({ purchaseId: updated.purchaseId, serviceKey: updated.serviceKey, input: updated.input, ...(signal ? { signal } : {}) });
      checkOwner(context.ctx); await context.write({ ...updated, phase: 'prepared' });
      return publicStatus(prepared, updated);
    });
  }
  async function buyAgain(raw) {
    return withIntent(raw, false, async context => {
      const { view, intent } = await load(context);
      const outcome = view ?? intent.retainedOutcome;
      const unpaid = outcome?.state === 'closed_unpaid' && outcome.payment === 'closed_unpaid' && hasAuthority(view, intent);
      if (!unpaid && (!outcome || outcome.payment !== 'finalized'
        || !['delivered', 'expired'].includes(outcome.state))) fail('reconciliation_required');
      // The live payload must agree with the persist-before-sign marker. After
      // normal retirement the same marker remains on the private intent.
      if (unpaid && view && (!view.authorizationWindow || !intent.signingStarted
        || view.authorizationWindow.nonce !== intent.signingStarted.nonce
        || view.authorizationWindow.validBefore !== intent.signingStarted.validBefore)) fail('reconciliation_required');
      await bindingCurrent(trusted[intent.serviceKey], context.ctx);
      const proof = unpaid ? await readExpiredUnusedProof(intent, context.ctx) : null;
      await approve({ kind: 'buy_again', previousPurchaseId: intent.purchaseId, owner: context.ctx.owner,
        terms: trusted[intent.serviceKey], businessInput: intent.input,
        ...(proof ? { previousPayment: 'closed_unpaid', previousTerms: intent.binding,
          authorization: { nonce: intent.signingStarted.nonce, validBefore: intent.signingStarted.validBefore }, proof } : {}) }, context.ctx);
      if (proof) await bindingCurrent(trusted[intent.serviceKey], context.ctx);
      const previousUnpaid = proof ? { purchaseId: intent.purchaseId, generation: intent.generation,
        binding: intent.binding, outcome: { state: outcome.state, payment: outcome.payment, hasAuthorization: true },
        marker: intent.signingStarted, proof, observedAt: now() } : intent.previousUnpaid;
      const next = { version: 1, digest: intent.digest, serviceKey: intent.serviceKey, binding: trusted[intent.serviceKey],
        input: intent.input, generation: intent.generation + 1, purchaseId: `purchase_${cryptoImpl.randomUUID()}`,
        phase: 'allocated', createdAt: now(), ...(intent.intentScope === undefined ? {} : { intentScope: intent.intentScope }),
        ...(previousUnpaid ? { previousUnpaid } : {}) };
      await context.write(next); return publicStatus(null, next);
    });
  }
  /** @param {any} raw @param {{purchaseId?: string}} [options] */
  async function disclose(raw, options = undefined) {
    const expectedPurchaseId = options?.purchaseId;
    if (expectedPurchaseId !== undefined && (typeof expectedPurchaseId !== 'string' || !expectedPurchaseId)) {
      return { error: 'result_unavailable' };
    }
    return withIntent(raw, false, async context => {
      const { view, intent } = await load(context);
      if (expectedPurchaseId !== undefined && intent.purchaseId !== expectedPurchaseId) fail('result_unavailable');
      if (intent.disclosure) fail('disclosure_consumed');
      if (!view?.result || view.state !== 'delivered') fail('result_unavailable');
      if (typeof getResultTarget !== 'function') fail('target_unavailable');
      const readTarget = () => hostRead(signal => getResultTarget({ signal }), 4000, 'target_unavailable');
      const target = await readTarget(); checkOwner(context.ctx);
      if (typeof target !== 'string' || !target || target.length > 256) fail('target_unavailable');
      const projection = resultProjection(view, intent, target, maxEnvelopeBytes, allowOversizedFallback);
      const projectionHash = await directDigest(canonicalDirectData(projection), cryptoImpl);
      await approve({ kind: 'disclosure', purchaseId: intent.purchaseId, target, projectionHash, projection }, context.ctx);
      if (await readTarget() !== target) fail('target_unavailable');
      checkOwner(context.ctx);
      const fresh = await buyer.get(intent.purchaseId);
      checkOwner(context.ctx);
      if (!fresh?.result || fresh.state !== 'delivered'
        || now() >= fresh.resultExpiresAt * 1000
        || await directDigest(canonicalDirectData(resultProjection(fresh, intent, target, maxEnvelopeBytes, allowOversizedFallback)), cryptoImpl) !== projectionHash) fail('result_unavailable');
      const qualifiersOmitted = 'qualifiersOmitted' in projection && projection.qualifiersOmitted === true;
      if (typeof beforeConsumeDisclosure === 'function') {
        let persisted = false;
        try {
          persisted = await beforeConsumeDisclosure({
            purchaseId: intent.purchaseId,
            binding: structuredClone(intent.binding),
            view: structuredClone(fresh),
            target,
            projection: structuredClone(projection),
          }) === true;
        } catch {
          persisted = false;
        }
        if (await readTarget() !== target) fail('target_unavailable');
        checkOwner(context.ctx);
        if (now() >= fresh.resultExpiresAt * 1000) fail('result_unavailable');
        // Authoritative host pre-consume gate: the host either durably persisted the full result
        // or verified that the complete final wire response fits inline without truncation.
        if (!persisted) fail('result_unavailable');
      } else if (qualifiersOmitted) {
        fail('result_unavailable');
      }
      const current = await context.refresh();
      // Keep exactly the approved bounded projection in the same durable commit
      // as consumption. A host crash cannot require new consent or lose the
      // original task; only its existing idempotent ingress may dispatch it.
      await context.write({ ...current, disclosure: { target, projectionHash, status: 'consumed', consumedAt: now(),
        resultExpiresAt: fresh.resultExpiresAt, projection: structuredClone(projection),
        ...(disclosureRequestId === undefined ? {} : { requestId: disclosureRequestId }) } });
      // Durable consumption can itself wait. A changed target or expired result
      // must not escape after that wait; the consumed permission stays closed.
      if (await readTarget() !== target) fail('target_unavailable');
      checkOwner(context.ctx);
      if (now() >= fresh.resultExpiresAt * 1000) fail('result_unavailable');
      return projection;
    });
  }
  async function reconcileUnsent(raw) {
    return withIntent(raw, false, async context => {
      const { view, intent } = await load(context), marker = intent.signingStarted;
      if (!marker || hasAuthority(view, intent)) fail('reconciliation_required');
      const selectedProof = await readExpiredUnusedProof(intent, context.ctx);
      await approve({ kind: 'reconcile_unsent', purchaseId: intent.purchaseId, marker, proof: selectedProof }, context.ctx);
      const history = [...(intent.reconciledAttempts ?? []), { ...marker, proof: selectedProof }];
      if (history.length > 16) fail('reconciliation_required');
      const next = { ...intent, reconciledAttempts: history }; delete next.signingStarted;
      await context.write(next); return publicStatus(view, next);
    });
  }
  return Object.freeze({ prepare, get, getPrivate, pay, recover, retryOriginal, refreshTerms, buyAgain, disclose, reconcileUnsent });
}
