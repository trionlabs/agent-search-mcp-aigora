import { webcrypto } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { account, binding as sellerBinding, owner as sellerOwner, challenge as sellerChallenge, paymentRequired } from './helpers/direct.fixtures.js';

// A missing extraction is an assertion RED, not an unrelated loader exception.
const entry = new URL('../src/direct.js', import.meta.url);
const sdk = existsSync(fileURLToPath(entry)) ? await import(/* @vite-ignore */ entry.href) : {};
const constructor = () => {
  expect(sdk.createDirectBuyer, 'The private SDK direct entry must expose the single buyer').toBeTypeOf('function');
  return sdk.createDirectBuyer;
};
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const wallet = '0x1111111111111111111111111111111111111111';
const owner = { uid: 'alice', wallet, chainId: 11142220, epoch: 'owner-1' };
const binding = { agentId: 'eip155:11142220:test-registry:1', service: 'extract', version: '1',
  origin: 'https://seller.example.invalid', path: '/extract', chainId: 11142220,
  asset: '0x01C5C0122039549AD1493B8220cABEdD739BC44E', payTo: '0x2222222222222222222222222222222222222222',
  amount: '10000', maxTimeoutSeconds: 120, deliveryPolicy: 'finalized' };
const input = { url: 'https://source.example.invalid/document' };
const target = { uid: 'alice', convId: 'default', contextGeneration: 0, chainId: 11142220,
  provider: 'test', model: 'offline-model', maxContentBytes: 8192 };
function challenge() {
  return Response.json({}, { status: 402, headers: { 'payment-required': Buffer.from(JSON.stringify({
    x402Version: 2, resource: { url: 'https://seller.example.invalid/extract' },
    accepts: [{ scheme: 'exact', network: 'eip155:11142220', asset: binding.asset, payTo: binding.payTo,
      amount: '10000', maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009' } }],
    extensions: {},
  })).toString('base64') } });
}
function storage() {
  const rows = new Map();
  return { rows,
    get: async (key, id) => structuredClone(rows.get(JSON.stringify([key, id])) ?? null),
    put: async record => { rows.set(JSON.stringify([record.ownerKey, record.id]), structuredClone(record)); },
    remove: async (key, id) => { rows.delete(JSON.stringify([key, id])); },
    listUnresolved: async () => [],
  };
}
function versionedStorage() {
  const rows = new Map(), readVersions = new WeakMap();
  return { rows,
    async get(key, id) { const row = rows.get(JSON.stringify([key, id])); if (!row) return null;
      const value = structuredClone(row.record); readVersions.set(value, row.version); return value; },
    async put(record, options) {
      const key = JSON.stringify([record.ownerKey, record.id]), row = rows.get(key);
      const previous = options && Object.hasOwn(options, 'previous') ? options.previous : record;
      const expected = previous ? readVersions.get(previous) : undefined;
      if (row?.version !== expected) throw new Error('storage_conflict');
      const version = (row?.version ?? 0) + 1;
      rows.set(key, { version, record: structuredClone(record) }); readVersions.set(record, version);
    },
    async remove(ownerKey, id, options) {
      const previous = options?.previous, key = JSON.stringify([ownerKey, id]), row = rows.get(key);
      if (!previous || previous.ownerKey !== ownerKey || previous.id !== id || readVersions.get(previous) !== row?.version) throw new Error('storage_conflict');
      rows.delete(key);
    },
    async listUnresolved() { return []; },
  };
}
const locks = { request: async (_name, _options, work) => work() };
const options = (overrides = {}) => ({ bindings: { selected: binding }, getOwner: () => owner,
  storage: storage(), locks, cryptoImpl: webcrypto, fetchImpl: async () => challenge(),
  now: () => 1_700_000_000_000, ...overrides });
const prepare = buyer => buyer.prepare({ purchaseId: 'purchase-1', serviceKey: 'selected', input });

it('prepares through the SDK with injected capabilities when browser globals are absent', async () => {
  const create = constructor();
  for (const name of ['navigator', 'indexedDB', 'IDBKeyRange', 'crypto', 'fetch']) vi.stubGlobal(name, undefined);
  const buyer = create(options());
  expect(await prepare(buyer)).toMatchObject({ id: 'purchase-1', state: 'prepared', hasAuthorization: false,
    body: { url: 'https://source.example.invalid/document', request_id: 'purchase-1' } });
});

it.each(['storage', 'locks', 'cryptoImpl', 'fetchImpl'])('refuses missing explicit %s instead of taking a global default', capability => {
  const create = constructor(); const supplied = options();
  vi.stubGlobal('navigator', { locks }); vi.stubGlobal('indexedDB', {});
  vi.stubGlobal('crypto', webcrypto); vi.stubGlobal('fetch', supplied.fetchImpl);
  delete supplied[capability];
  expect(() => create(supplied)).toThrow();
});

it('keeps the complete buyer API and the existing Org owner storage namespace', async () => {
  const create = constructor(); const store = storage(); const buyer = create(options({ storage: store }));
  expect(Object.keys(buyer).sort()).toEqual(['approveResultUse', 'begin', 'consumeResultUse', 'get',
    'listUnresolved', 'pay', 'prepare', 'recover', 'remove', 'retry']);
  await buyer.begin({ purchaseId: 'purchase-1', serviceKey: 'selected', ownerUid: 'alice' });
  await prepare(buyer);
  expect([...store.rows.values()][0].ownerKey).toBe('["alice","0x1111111111111111111111111111111111111111",11142220]');
  expect(await buyer.get('purchase-1')).toMatchObject({ id: 'purchase-1', hasAuthorization: false });
});

it('keeps wallet records distinct and refuses Org chat entry and result-use approval', async () => {
  const create = constructor(); const store = storage();
  const buyer = create(options({ storage: store, getOwner: () => ({ kind: 'wallet', wallet, chainId: 11142220, epoch: 'wallet-1' }) }));
  await expect(buyer.begin({ purchaseId: 'purchase-1', serviceKey: 'selected', ownerUid: 'alice' })).rejects.toThrow('owner_unavailable');
  await prepare(buyer);
  expect([...store.rows.values()][0].ownerKey).toBe('["wallet",null,"0x1111111111111111111111111111111111111111",11142220]');
  await expect(buyer.approveResultUse('purchase-1', target)).rejects.toThrow('result_use_not_available');
});

it('preserves the narrow Sepolia named-chat result-use guard', async () => {
  const create = constructor(); const buyer = create(options()); await prepare(buyer);
  await expect(buyer.approveResultUse('purchase-1', { ...target, chainId: 42220 })).rejects.toThrow('invalid_result_use');
  expect(await buyer.approveResultUse('purchase-1', target)).toMatchObject({ resultUse: { status: 'approved', target } });
  expect(await buyer.consumeResultUse('purchase-1', target)).toBeNull(); // Unpaid data is not delivered content.
});

it('refreshes an expired unsigned quote under the same ID with the prior record CAS version', async () => {
  const create = constructor(); const casStore = versionedStorage(); let time = 1_700_000_000_000;
  const buyer = create(options({ storage: casStore, now: () => time }));
  await prepare(buyer); time += 600_000;
  expect(await buyer.get('purchase-1')).toMatchObject({ state: 'expired', payment: 'closed_unpaid' });
  expect(await prepare(buyer)).toMatchObject({ id: 'purchase-1', state: 'prepared', hasAuthorization: false });
  expect(casStore.rows.size).toBe(1);
});

it('replaces a begun draft with a quote using its existing CAS version', async () => {
  const create = constructor(), casStore = versionedStorage();
  const buyer = create(options({ storage: casStore }));
  await buyer.begin({ purchaseId: 'purchase-1', serviceKey: 'selected', ownerUid: 'alice' });
  expect(await prepare(buyer)).toMatchObject({ id: 'purchase-1', state: 'prepared', hasAuthorization: false });
  expect(await buyer.get('purchase-1')).toMatchObject({ state: 'prepared', body: { ...input, request_id: 'purchase-1' } });
  expect(casStore.rows.size).toBe(1);
});

it('removes and expires drafts using the exact record read version without deleting missing records', async () => {
  const create = constructor(); const casStore = versionedStorage(); let time = 1_700_000_000_000;
  const buyer = create(options({ storage: casStore, now: () => time }));
  await buyer.begin({ purchaseId: 'draft-1', serviceKey: 'selected', ownerUid: 'alice' });
  expect(await buyer.remove('draft-1')).toBeNull(); expect(casStore.rows.size).toBe(0);
  expect(await buyer.remove('missing')).toBeNull();
  await buyer.begin({ purchaseId: 'draft-2', serviceKey: 'selected', ownerUid: 'alice' });
  time += 30 * 86400_000;
  expect(await buyer.get('draft-2')).toBeNull(); expect(casStore.rows.size).toBe(0);
});

it('requires explicit validation crypto while keeping input encoders crypto-free', async () => {
  vi.stubGlobal('crypto', webcrypto);
  await expect(sdk.validateDirectOperationResult(binding, '{}', {})).rejects.toThrow('crypto_unavailable');
  await expect(sdk.validateDirectOperationResult(binding, '{}', {}, { cryptoImpl: undefined })).rejects.toThrow('crypto_unavailable');
  vi.stubGlobal('crypto', undefined);
  expect(JSON.parse(sdk.encodeDirectOperationInput(binding, input, 'encode-only'))).toEqual({ ...input, request_id: 'encode-only' });
});

it('validates supplied-text source identity through injected crypto with no global crypto', async () => {
  expect(sdk.validateDirectOperationResult, 'SDK operation validation must be reusable').toBeTypeOf('function');
  vi.stubGlobal('crypto', undefined);
  const textInput = { text: 'The product is Aigora.', schema: { type: 'object', properties: { product: { type: 'string' } }, required: ['product'] } };
  const output = { result: { product: 'Aigora' }, sources: [{ id: 'source', kind: 'text', requested_url: null, observed_url: null,
    sha256: '7a16b28437b852ef301f8a9f63f899b17ecc0f20b06e2528b2dba017d0969cf1', observed_at: '2026-10-17T00:00:00.000Z', authority: 'supplied_text' }],
    evidence: [{ pointer: '/product', source_id: 'source', quote: 'Aigora' }], warnings: ['Semantic accuracy and billing remain unverified.'],
    provider: 'cloudflare', usage: { inference_requests: 1, browser_ms: null, credits: null, model_tokens: null, billing_complete: false } };
  const terms = { service: 'extract_json', version: '1', path: '/extract/json' };
  const body = JSON.stringify({ ...textInput, request_id: 'purchase-1' });
  expect(await sdk.validateDirectOperationResult(terms, body, output, { cryptoImpl: webcrypto })).toBe(output);
  await expect(sdk.validateDirectOperationResult(terms, body, { ...output, sources: [{ ...output.sources[0], sha256: '0'.repeat(64) }] },
    { cryptoImpl: webcrypto })).rejects.toThrow('invalid_response');
});


it.each([
  ['extract', '/extract', 90_000],
  ['extract_json', '/extract/json', 90_000],
])('bounds %s paid waits without replacing uncertain purchases', async (service, path, paidDeadline) => {
  vi.useFakeTimers(); vi.setSystemTime(1_700_000_000_000);
  // Control only the external clock; exercise the real buyer, signing and persistence.
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
  const selected = { ...sellerBinding, service, path }, store = storage();
  const requests = []; let requestStarted;
  const nextRequest = () => new Promise(resolve => { requestStarted = resolve; });
  const buyer = constructor()(options({ bindings: { selected }, storage: store,
    getOwner: () => sellerOwner, now: () => Date.now(), fetchImpl: async (_url, request) => {
      requests.push(request);
      if (request.method === 'POST' && !request.headers['payment-signature']) return paymentRequired(sellerChallenge(selected));
      requestStarted(null);
      return new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
    } }));
  const operationInput = service === 'extract_json' ? { text: 'Aigora', schema: { type: 'string' } } : input;
  await buyer.prepare({ purchaseId: 'purchase-1', serviceKey: 'selected', input: operationInput });
  await vi.advanceTimersByTimeAsync(29_999); expect(requests[0].signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1); expect(requests[0].signal.aborted).toBe(true);

  const signer = { address: account.address, signTypedData: vi.fn(data => account.signTypedData(data)) };
  const started = nextRequest(); let settled = false;
  const payment = buyer.pay('purchase-1', { signer }).then(value => { settled = true; return value; });
  await started;
  const retained = structuredClone([...store.rows.values()][0]);
  await vi.advanceTimersByTimeAsync(29_999); expect(settled).toBe(false);
  if (paidDeadline > 30_000) {
    await vi.advanceTimersByTimeAsync(1); expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(paidDeadline - 30_001); expect(settled).toBe(false);
  }
  await vi.advanceTimersByTimeAsync(1);
  expect(await payment).toMatchObject({ state: 'recoverable_error', payment: 'unknown', hasAuthorization: true, error: 'response_unavailable' });

  const recoveryStarted = nextRequest(); settled = false;
  // A subsequent Pay is recovery-only; timeout is never permission for another POST/signature.
  const recovery = buyer.pay('purchase-1', { signer }).then(value => { settled = true; return value; });
  await recoveryStarted;
  await vi.advanceTimersByTimeAsync(29_999); expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await recovery).toMatchObject({ id: 'purchase-1', payment: 'unknown', hasAuthorization: true, recoveryError: 'response_unavailable' });
  expect(requests.map(r => r.method)).toEqual(['POST', 'POST', 'GET']);
  expect(signer.signTypedData).toHaveBeenCalledTimes(1);
  expect(store.rows.size).toBe(1);
  expect([...store.rows.values()][0]).toMatchObject({ id: retained.id, body: retained.body,
    payload: retained.payload, signature: retained.signature, recoveryKey: retained.recoveryKey });
});

it('caps the paid POST wait by remaining signed validBefore after slow wallet approval', async () => {
  vi.useFakeTimers(); vi.setSystemTime(1_700_000_000_000);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
  const selected = { ...sellerBinding, maxTimeoutSeconds: 120 }, store = storage();
  const buyer = constructor()(options({ bindings: { selected }, storage: store,
    getOwner: () => sellerOwner, now: () => Date.now(), fetchImpl: async (_url, request) => {
      if (request.method === 'POST' && !request.headers['payment-signature']) return paymentRequired(sellerChallenge(selected));
      return new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
    } }));
  await buyer.prepare({ purchaseId: 'slow-sign', serviceKey: 'selected', input });
  const signer = { address: account.address, signTypedData: async data => {
    await vi.advanceTimersByTimeAsync(75_000);
    return account.signTypedData(data);
  } };
  let settled = false;
  const payment = buyer.pay('slow-sign', { signer }).then(v => { settled = true; return v; });
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(44_999); expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await payment).toMatchObject({ state: 'recoverable_error', payment: 'unknown', error: 'response_unavailable' });
});

it('still probes the paid POST with a 5 s bound when wallet approval finishes past validBefore', async () => {
  vi.useFakeTimers(); vi.setSystemTime(1_700_000_000_000);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
  const selected = { ...sellerBinding, maxTimeoutSeconds: 60 }, store = storage();
  const requests = []; let requestStarted;
  const nextRequest = () => new Promise(resolve => { requestStarted = resolve; });
  const buyer = constructor()(options({ bindings: { selected }, storage: store,
    getOwner: () => sellerOwner, now: () => Date.now(), fetchImpl: async (_url, request) => {
      requests.push(request);
      if (request.method === 'POST' && !request.headers['payment-signature']) return paymentRequired(sellerChallenge(selected));
      requestStarted?.(null);
      return new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
    } }));
  await buyer.prepare({ purchaseId: 'expired-sign', serviceKey: 'selected', input });
  const signer = { address: account.address, signTypedData: async data => {
    await vi.advanceTimersByTimeAsync(75_000);
    return account.signTypedData(data);
  } };
  const started = nextRequest();
  let settled = false;
  const payment = buyer.pay('expired-sign', { signer }).then(v => { settled = true; return v; });
  await started;
  expect(requests.length).toBe(2);
  await vi.advanceTimersByTimeAsync(4_999); expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await payment).toMatchObject({ state: 'recoverable_error', payment: 'unknown', error: 'response_unavailable' });
});

it('directBuyer.observe() enforces optional payTo/recipient receipt consistency while accepting receipts that omit them', async () => {
  const { createDirectBuyer } = await import('../src/directBuyer.js');
  const receiptWith = (extra) => Buffer.from(JSON.stringify({
    success: true,
    transaction: `0x${'ab'.repeat(32)}`,
    network: `eip155:${sellerBinding.chainId}`,
    payer: account.address,
    amount: sellerBinding.amount,
    ...extra,
  })).toString('base64');

  /** @type {Array<[string, Record<string, string>, boolean]>} */
  const cases = [
    ['omitted optional recipient', {}, true],
    ['matching payTo', { payTo: sellerBinding.payTo.toUpperCase().replace('0X', '0x') }, true],
    ['matching recipient', { recipient: sellerBinding.payTo }, true],
    ['mismatched payTo', { payTo: '0x9999999999999999999999999999999999999999' }, false],
    ['mismatched recipient', { recipient: '0x9999999999999999999999999999999999999999' }, false],
    ['matching payTo with mismatched recipient', { payTo: sellerBinding.payTo, recipient: '0x9999999999999999999999999999999999999999' }, false],
  ];
  for (const [label, extra, shouldDeliver] of cases) {
    const store = storage();
    const id = `rcpt-${label.replace(/[^a-z0-9]/gi, '-')}`;
    const buyer = createDirectBuyer({
      bindings: { selected: sellerBinding },
      storage: store,
      locks: { request: async (_n, _o, work) => work() },
      getOwner: () => sellerOwner,
      cryptoImpl: /** @type {any} */ (webcrypto),
      now: () => Date.now(),
      fetchImpl: async (_url, init) => {
        if (!init.headers['payment-signature']) return paymentRequired(sellerChallenge(sellerBinding));
        return Response.json(
          {
            url: input.url,
            final_url: input.url,
            title: 'T',
            markdown: 'hello',
            truncated: false,
            status_code: 200,
            engine: 'fetch',
            fetched_at: '2026-10-01T00:00:00.000Z',
          },
          {
            status: 200,
            headers: {
              'payment-response': receiptWith(extra),
              'x-request-id': id,
              'x-aigora-payment-confirmation': 'finalized',
              'x-aigora-result-expires-at': String(Math.floor(Date.now() / 1000) + 3600),
            },
          },
        );
      },
    });
    await buyer.prepare({ purchaseId: id, serviceKey: 'selected', input });
    const out = await buyer.pay(id, { signer: account });
    if (shouldDeliver) {
      expect(out, label).toMatchObject({ state: 'delivered', payment: 'finalized', paymentTransactionHash: `0x${'ab'.repeat(32)}` });
    } else {
      expect(out, label).toMatchObject({ state: 'recoverable_error', payment: 'unknown', error: 'invalid_response', paymentTransactionHash: null });
    }
  }
});

it('cancels unused response bodies on non-402 challenge errors and mismatched x-request-id paid responses', async () => {
  const non402Cancel = vi.fn(async () => {});
  const buyer1 = constructor()(options({
    fetchImpl: async () => /** @type {any} */ ({
      status: 500,
      headers: new Headers(),
      body: { cancel: non402Cancel },
    }),
  }));
  await expect(prepare(buyer1)).rejects.toThrow('challenge_unavailable');
  expect(non402Cancel).toHaveBeenCalledTimes(1);

  const badHeaderCancel = vi.fn(async () => {});
  const buyer2 = constructor()(options({
    fetchImpl: async () => /** @type {any} */ ({
      status: 402,
      headers: new Headers({ 'payment-required': 'not-valid-base64-json' }),
      body: { cancel: badHeaderCancel },
    }),
  }));
  await expect(prepare(buyer2)).rejects.toThrow('challenge_invalid');
  expect(badHeaderCancel).toHaveBeenCalledTimes(1);

  const mismatchCancel = vi.fn(async () => {});
  const store = storage();
  const buyer3 = constructor()(options({
    bindings: { selected: sellerBinding },
    storage: store,
    getOwner: () => sellerOwner,
    fetchImpl: async (_url, init) => {
      if (!init.headers['payment-signature']) return paymentRequired(sellerChallenge(sellerBinding));
      return /** @type {any} */ ({
        status: 200,
        headers: new Headers({ 'x-request-id': 'other-purchase' }),
        body: { cancel: mismatchCancel },
      });
    },
  }));
  await buyer3.prepare({ purchaseId: 'purchase-cancel', serviceKey: 'selected', input });
  const paid = await buyer3.pay('purchase-cancel', { signer: account });
  expect(paid).toMatchObject({ state: 'recoverable_error', payment: 'unknown', error: 'invalid_response' });
  expect(mismatchCancel).toHaveBeenCalledTimes(1);
});
