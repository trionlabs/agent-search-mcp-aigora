// Trusted, rejection-only host reference. Keep this object outside the model process.
// Native host isolation and the human-control transport must be qualified separately.
import { createDirectContinuation } from './directContinuation.js';
import { canonicalDirectData, directData } from './directConsumerData.js';

const fail = code => { throw new Error(code); };
const same = (a, b) => canonicalDirectData(a) === canonicalDirectData(b);
const opaque = value => typeof value === 'string' && value.length > 0 && value.length <= 256
  && !/[\u0000-\u001f\u007f]/.test(value);
const keysAre = (value, keys) => value && !Array.isArray(value)
  && same(Object.keys(value).sort(), [...keys].sort());
const REVIEW_LIMIT = 8, CONNECTION_LIMIT = 8, INVOCATION_LIMIT = 128;
const REVIEW_TTL = 5 * 60_000;

function ownerSnapshot(getOwner) {
  const owner = directData(getOwner(), 2048);
  if (owner?.kind !== 'wallet' || !/^0x[\da-f]{40}$/i.test(owner.wallet)
    || ![42220, 11142220].includes(owner.chainId) || !opaque(owner.epoch)) fail('owner_unavailable');
  return { kind: 'wallet', wallet: owner.wallet.toLowerCase(), chainId: owner.chainId, epoch: owner.epoch };
}
const ownerKey = owner => JSON.stringify(['wallet', null, owner.wallet, owner.chainId]);

/** Private host API, not a public MCP tool or a wallet adapter.
 * bindings/references/resolveSelection/store/getOwner are trusted host capabilities.
 * connect() metadata must come from the actual host transport, never model arguments.
 * getOwner must advance epoch on every account/chain/disconnect transition, including A->B->A.
 * Use a dedicated synthetic store for first native rejection acceptance, never retained D3 data.
 */
export function createRejectedPurchaseReference({ bindings, references, store, getOwner,
  resolveSelection, fetchImpl, cryptoImpl, now = Date.now }) {
  const trusted = directData(bindings, 256 * 1024, 24);
  const refs = directData(references, 32768);
  if (typeof resolveSelection !== 'function' || typeof getOwner !== 'function'
    || typeof fetchImpl !== 'function' || typeof cryptoImpl?.randomUUID !== 'function') fail('reference_unavailable');
  if (!same(Object.keys(trusted).sort(), Object.keys(refs).sort())) fail('invalid_reference');
  for (const [key, ref] of Object.entries(refs)) {
    if (!keysAre(ref, ['agentDocId', 'serviceDocId']) || !opaque(ref.agentDocId)
      || !opaque(ref.serviceDocId) || ref.agentDocId !== trusted[key].agentId) fail('invalid_reference');
  }
  const connections = new Set();
  const reviews = new Map();
  // No signer, consent, funding, authorization-reader or disclosure capability is supplied.
  // This transport additionally admits ONLY the unsigned quote request of the existing buyer.
  function continuationFor(connection, signal) { return createDirectContinuation({ bindings: trusted, store,
    getOwner: () => { current(connection, signal); return getOwner(); }, cryptoImpl, now,
    async revalidate(binding, options) {
      current(connection, signal);
      const key = Object.keys(trusted).find(key => same(trusted[key], binding));
      if (!key) fail('selection_unavailable');
      const selected = directData(await resolveSelection(structuredClone(refs[key]),
        { signal: AbortSignal.any([options.signal, connection.abort.signal, ...(signal ? [signal] : [])]) }), 256 * 1024, 24);
      current(connection, signal);
      if (selected?.status !== 'candidate' || selected.serviceKey !== key
        || !same(selected.binding, binding)) fail('selection_unavailable');
      return { binding: selected.binding };
    },
    async fetchImpl(url, init) {
      current(connection, signal);
      const headers = new Headers(init.headers);
      const entries = [...headers];
      if (!Object.values(trusted).some(binding => url === binding.origin + binding.path)
        || init.method !== 'POST' || entries.length !== 1
        || headers.get('content-type') !== 'application/json'
        || typeof init.body !== 'string' || new TextEncoder().encode(init.body).length > 32768) {
        fail('forbidden_action');
      }
      return fetchImpl(url, { ...init, signal: AbortSignal.any([init.signal, connection.abort.signal, ...(signal ? [signal] : [])]) });
    },
  }); }
  function revoke(connection) {
    connection.active = false; connection.abort.abort(); connections.delete(connection);
  }
  function current(connection, signal) {
    if (signal?.aborted) fail('connection_unavailable');
    if (!connection.active) fail('connection_unavailable');
    try {
      if (same(ownerSnapshot(getOwner), connection.owner)) return;
    } catch { /* Missing identity also invalidates this connection permanently. */ }
    revoke(connection);
    fail('owner_changed');
  }
  function prune() {
    for (const connection of connections) {
      try { current(connection); } catch { /* Reclaim stale owner epochs before admission. */ }
    }
    for (const [id, review] of reviews) {
      // Keep in-flight reservations until their bounded work settles, including after revocation.
      if (review.state !== 'preparing' && (now() >= review.deadline || !review.connection.active || review.signal?.aborted)) reviews.delete(id);
    }
  }
  function decode(raw) {
    const value = directData(raw);
    if (!keysAre(value, ['agentDocId', 'serviceDocId', 'input'])
      || !opaque(value.agentDocId) || !opaque(value.serviceDocId)) fail('invalid_input');
    const key = Object.keys(refs).find(key => refs[key].agentDocId === value.agentDocId
      && refs[key].serviceDocId === value.serviceDocId);
    if (!key) fail('selection_unavailable');
    return { serviceKey: key, input: value.input };
  }
  async function unsigned(status, connection, signal) {
    current(connection, signal);
    if (status.error) fail(status.error);
    if (status.hasAuthorization || !['unpaid', 'closed_unpaid'].includes(status.payment)) fail('review_unavailable');
    const row = await store.readIntent(ownerKey(connection.owner), status.intentDigest);
    current(connection, signal);
    const intent = row?.value;
    if (!intent || intent.purchaseId !== status.purchaseId || intent.signingStarted
      || !same(intent.binding, trusted[intent.serviceKey])) fail('review_unavailable');
    const record = await store.storage.get(ownerKey(connection.owner), status.purchaseId);
    current(connection, signal);
    if (!record || record.payload || record.signature || record.recoveryKey || record.conflict
      || record.result || record.confirmation) fail('review_unavailable');
    return intent;
  }
  async function inspect(reviewRef) {
    const review = reviews.get(reviewRef);
    function available() {
      if (!review || reviews.get(reviewRef) !== review || review.state !== 'pending'
        || now() >= review.deadline || review.signal?.aborted) fail('review_unavailable');
      try { current(review.connection); } catch { fail('review_unavailable'); }
    }
    available();
    const intent = await unsigned(directData(await review.continuation.get(review.args)), review.connection, review.signal);
    available();
    if (intent.purchaseId !== review.status.purchaseId) fail('review_unavailable');
    return Object.freeze({ expiresAtMs: review.deadline, display: structuredClone({ input: intent.input,
      terms: review.status.terms, payeeAssociation: intent.binding.payeeAssociation ?? 'unverified',
      source: review.source }),
      async reject() {
        available();
        // Consume before yielding: duplicate delivery never gains another control action.
        review.state = 'rejecting';
        try {
          const status = directData(await review.continuation.get(review.args));
          await unsigned(status, review.connection, review.signal);
          if (now() >= review.deadline || review.signal?.aborted || reviews.get(reviewRef) !== review) fail('review_unavailable');
          review.state = 'rejected';
          return { purchaseId: status.purchaseId, review: 'rejected', payment: 'unpaid', hasAuthorization: false };
        } catch { review.state = 'unavailable'; fail('review_unavailable'); }
      } });
  }
  function connect(connectionId) {
    prune();
    if (!opaque(connectionId) || [...connections].some(c => c.id === connectionId)) fail('connection_unavailable');
    if (connections.size >= CONNECTION_LIMIT) fail('review_capacity');
    const connection = { id: connectionId, owner: ownerSnapshot(getOwner), active: true,
      abort: new AbortController(), invocations: new Set() };
    connections.add(connection);
    return Object.freeze({
      /** @param {{ signal?: AbortSignal }} [options] */
      async call(invocation, tool, raw, options = {}) {
        const { signal } = options;
        if (signal !== undefined && !(signal instanceof AbortSignal)) fail('connection_unavailable');
        current(connection, signal);
        let source;
        try { source = directData(invocation, 2048); } catch { fail('connection_unavailable'); }
        if (!keysAre(source, ['threadId', 'turnId', 'callId']) || !Object.values(source).every(opaque)) fail('connection_unavailable');
        if (!['request_service_review', 'get_service_review'].includes(tool)) fail('forbidden_action');
        const args = decode(raw), callKey = canonicalDirectData(source);
        if (connection.invocations.has(callKey)) fail('invocation_conflict');
        if (connection.invocations.size >= INVOCATION_LIMIT) fail('review_capacity');
        connection.invocations.add(callKey);
        prune();
        const continuation = continuationFor(connection, signal);
        if (tool === 'get_service_review') {
          const status = directData(await continuation.get(args));
          await unsigned(status, connection, signal);
          const review = [...reviews.values()].reverse().find(review => review.connection === connection
            && !review.signal?.aborted && review.source.threadId === source.threadId && review.status?.purchaseId === status.purchaseId);
          return { ...status, review: review?.state ?? 'not_pending',
            ...(review?.state === 'pending' ? { reviewRef: review.id } : {}) };
        }
        // Reserve a slot before resolver, quote fetch or durable purchase allocation.
        if (reviews.size >= REVIEW_LIMIT) fail('review_capacity');
        const id = cryptoImpl.randomUUID();
        const review = { id, connection, continuation, signal, source: { connectionId, ...source }, args,
          state: 'preparing', status: null, deadline: now() + REVIEW_TTL };
        reviews.set(id, review);
        try {
          const status = directData(await continuation.prepare(args));
          await unsigned(status, connection, signal);
          if (status.state !== 'prepared' || status.payment !== 'unpaid' || !status.terms
            || !Number.isSafeInteger(status.terms.expiresAt)) fail('review_unavailable');
          review.deadline = Math.min(review.deadline, status.terms.expiresAt * 1000);
          if (now() >= review.deadline || signal?.aborted || reviews.get(id) !== review) fail('review_unavailable');
          review.status = status; review.state = 'pending';
          return { ...status, review: 'pending', reviewRef: id };
        } catch (error) { reviews.delete(id); throw error; }
      },
      disconnect() { revoke(connection); prune(); },
    });
  }
  return Object.freeze({ connect, inspect });
}
