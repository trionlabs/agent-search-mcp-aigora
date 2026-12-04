import { expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertReviewedDirectOperation, createDirectBuyer, validateDirectOperationResult } from '../src/direct.js';
import { createDirectContinuation, createNodeDirectStore } from '../src/directNode.js';
import {
  account, binding, challenge, delivered, memoryStorage, owner, paymentRequired, result, serialLocks,
} from './helpers/direct.fixtures.js';

// Synthetic contract responses only: no provider, wallet, chain or retained user store.
const purchaseId = 'extract-v2-compat';
const input = { url: result.url };
const v2Result = { ...result, final_url: null, engine: 'firecrawl', source_authority: 'provider_reported' };
// Node and DOM declarations disagree on generateKey overloads; this injected
// implementation still uses the real Node Web Crypto API in every test.
const cryptoImpl = /** @type {Crypto} */ (/** @type {unknown} */ (webcrypto));
/** @param {{version?:string,marker?:unknown,output?:unknown,losePost?:boolean}} [options] */
function setup(options = {}) {
  const terms = { ...binding, version: options.version ?? '2' };
  const marker = Object.hasOwn(options, 'marker') ? options.marker : terms.version;
  const required = challenge(terms);
  if (marker !== undefined) required.accepts[0].extra.aigoraContentVersion = marker;
  const store = memoryStorage();
  const signer = { address: account.address, signTypedData: vi.fn(account.signTypedData) };
  const fetchImpl = vi.fn(async (_url, init) => {
    if (init.method === 'GET') return delivered(purchaseId, 'canonical_receipt', options.output ?? v2Result);
    if (!init.headers['payment-signature']) return paymentRequired(required);
    if (options.losePost) throw new Error('synthetic lost response');
    return delivered(purchaseId, 'canonical_receipt', options.output ?? v2Result);
  });
  const create = (profile = terms) => createDirectBuyer({ bindings: { selected: profile },
    getOwner: () => owner, storage: store, locks: serialLocks(), cryptoImpl, fetchImpl });
  return { buyer: () => create(), create, terms, store, signer, fetchImpl };
}
const prepare = buyer => buyer.prepare({ purchaseId, serviceKey: 'selected', input });

it.each(['https://source.example:8443/page', `https://source.example/${'é'.repeat(400)}`])
('rejects a v2 input its result codec cannot consume before requesting a quote: %s', async url => {
  const x = setup();
  await expect(x.buyer().prepare({ purchaseId, serviceKey: 'selected', input: { url } })).rejects.toThrow('invalid_input');
  expect(x.fetchImpl).not.toHaveBeenCalled();
  expect(x.signer.signTypedData).not.toHaveBeenCalled();
});

it('keeps the legacy v1-only chat sharing route from admitting a v2 purchase', async () => {
  const x = setup(), buyer = x.buyer(); await prepare(buyer);
  await expect(buyer.approveResultUse(purchaseId, { uid: owner.uid, convId: 'default', contextGeneration: 0,
    chainId: 11142220, provider: 'test', model: 'offline', maxContentBytes: 8192 })).rejects.toThrow('result_use_not_available');
  expect(x.signer.signTypedData).not.toHaveBeenCalled();
});

it('rechecks a legacy unsigned quote content marker before opening the signer', async () => {
  const x = setup({ version: '1' }), buyer = x.buyer(); await prepare(buyer);
  const key = JSON.stringify([owner.uid, owner.wallet.toLowerCase(), owner.chainId]);
  const record = await x.store.get(key, purchaseId);
  record.requirement.extra.aigoraContentVersion = '2';
  await x.store.put(record); x.fetchImpl.mockClear();
  await expect(buyer.pay(purchaseId, { signer: x.signer })).rejects.toThrow('challenge_mismatch');
  expect(x.fetchImpl).not.toHaveBeenCalled();
  expect(x.signer.signTypedData).not.toHaveBeenCalled();
});

it.each([false, true])('discloses v2 provider provenance once through the private continuation (truncated=%s)', async truncated => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'aigora-sdk-v2-')); await chmod(directory, 0o700);
  const store = await createNodeDirectStore({ directory: join(directory, 'store') });
  try {
    const terms = { ...binding, version: '2', agentId: `11142220_0x${'a'.repeat(40)}_1` };
    const required = challenge(terms); required.accepts[0].extra.aigoraContentVersion = '2';
    const output = truncated ? { ...v2Result, markdown: 'Long provider content. '.repeat(2000) } : v2Result;
    const signer = { address: account.address, signTypedData: vi.fn(account.signTypedData) };
    const confirm = vi.fn(async (_details) => true);
    const client = createDirectContinuation({ bindings: { selected: terms }, store, cryptoImpl,
      getOwner: () => ({ kind: 'wallet', wallet: account.address, chainId: 11142220, epoch: 'v2-host' }),
      fetchImpl: async (_url, init) => init.headers['payment-signature']
        ? delivered(JSON.parse(init.body).request_id, 'canonical_receipt', output) : paymentRequired(required),
      confirm, createSigner: async () => signer, checkFunding: async () => true,
      revalidate: async () => ({ binding: terms }), getResultTarget: () => 'current-task:synthetic-host' });
    const request = { serviceKey: 'selected', input };
    const prepared = await client.prepare(request);
    expect(await client.pay(request)).toMatchObject({ purchaseId: prepared.purchaseId, state: 'delivered' });
    const projection = await client.disclose(request);
    expect(projection).toMatchObject({ operation: 'extract', serviceVersion: '2', target: 'current-task:synthetic-host',
      trust: 'untrusted_provider_data', truncated });
    expect(projection.content).toContain('"source_authority":"provider_reported"');
    expect(projection.content).toContain('"engine":"firecrawl"');
    expect(new TextEncoder().encode(JSON.stringify(projection)).length).toBeLessThanOrEqual(8192);
    if (!truncated) expect(JSON.parse(projection.content)).toMatchObject({ final_url: null, engine: 'firecrawl', source_authority: 'provider_reported' });
    expect(confirm.mock.calls.filter(([details]) => details.kind === 'disclosure')).toHaveLength(1);
    expect(await client.disclose(request)).toMatchObject({ error: 'disclosure_consumed' });
    expect(signer.signTypedData).toHaveBeenCalledTimes(1);
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

it('accepts the same v2 shape through the public operation validator', async () => {
  await expect(validateDirectOperationResult({ ...binding, version: '2' },
    JSON.stringify({ ...input, request_id: purchaseId }), v2Result, { cryptoImpl })).resolves.toEqual(v2Result);
});

it('keeps v2 provider provenance mandatory in the public operation validator', async () => {
  await expect(validateDirectOperationResult({ ...binding, version: '2' },
    JSON.stringify({ ...input, request_id: purchaseId }), { ...v2Result, source_authority: 'independently_verified' },
    { cryptoImpl })).rejects.toThrow('invalid_response');
});

it('accepts a reviewed Extract v2 quote and preserves an unknown provider final URL', async () => {
  const x = setup(), buyer = x.buyer();
  expect(await prepare(buyer)).toMatchObject({ state: 'prepared', terms: { version: '2' } });
  expect(await buyer.pay(purchaseId, { signer: x.signer })).toMatchObject({ state: 'delivered',
    result: { final_url: null, source_authority: 'provider_reported', engine: 'firecrawl' } });
  expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
});

it.each([undefined, '1', 'dummy-v1.1', '3', 2])('rejects an unbound v2 content marker %s before signing', async marker => {
  const x = setup({ marker });
  await expect(prepare(x.buyer())).rejects.toThrow('challenge_mismatch');
  expect(x.signer.signTypedData).not.toHaveBeenCalled();
});

it('does not upgrade a v1 profile from the seller content marker', async () => {
  const x = setup({ version: '1', marker: '2' });
  await expect(prepare(x.buyer())).rejects.toThrow('challenge_mismatch');
  expect(x.signer.signTypedData).not.toHaveBeenCalled();
});

it.each([undefined, '1', 'dummy-v1.1'])('preserves v1 delivery for the historical marker %s', async marker => {
  const x = setup({ version: '1', marker, output: result }), buyer = x.buyer();
  await prepare(buyer);
  expect(await buyer.pay(purchaseId, { signer: x.signer })).toMatchObject({ state: 'delivered', result });
});

it('keeps a null final URL invalid for a v1 purchase', async () => {
  const x = setup({ version: '1', output: { ...result, final_url: null } }), buyer = x.buyer();
  await prepare(buyer);
  expect(await buyer.pay(purchaseId, { signer: x.signer })).toMatchObject({ state: 'recoverable_error', error: 'invalid_response', result: null });
});

it.each([
  { engine: 'other' }, { source_authority: 'independently_verified' }, { markdown: '   ' },
  { status_code: 503 }, { final_url: 2 },
])('rejects malformed v2 provenance or content %j', async patch => {
  const x = setup({ output: { ...v2Result, ...patch } }), buyer = x.buyer();
  await prepare(buyer);
  expect(await buyer.pay(purchaseId, { signer: x.signer })).toMatchObject({ state: 'recoverable_error', error: 'invalid_response', result: null });
});

it.each([['2', '1', v2Result], ['1', '2', result]])
('recovers retained v%s terms when the application now selects v%s', async (version, currentVersion, output) => {
  const x = setup({ version, output, losePost: true }), buyer = x.buyer();
  await prepare(buyer);
  expect(await buyer.pay(purchaseId, { signer: x.signer })).toMatchObject({ payment: 'unknown', hasAuthorization: true });
  x.fetchImpl.mockClear();
  expect(await x.create({ ...binding, version: currentVersion }).recover(purchaseId)).toMatchObject({ id: purchaseId, state: 'delivered',
    terms: { version }, result: output });
  expect(x.fetchImpl).toHaveBeenCalledTimes(1);
  expect(x.fetchImpl.mock.calls[0][1].method).toBe('GET');
  expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
});

it.each(['requirement', 'accepted'])('rejects a corrupted retained %s content marker before recovery traffic', async field => {
  const x = setup({ losePost: true }), buyer = x.buyer();
  await prepare(buyer); await buyer.pay(purchaseId, { signer: x.signer });
  const key = JSON.stringify([owner.uid, owner.wallet.toLowerCase(), owner.chainId]);
  const record = await x.store.get(key, purchaseId);
  (field === 'requirement' ? record.requirement : record.payload.accepted).extra.aigoraContentVersion = '1';
  await x.store.put(record); x.fetchImpl.mockClear();
  await expect(buyer.recover(purchaseId)).rejects.toThrow('invalid_saved_authority');
  expect(x.fetchImpl).not.toHaveBeenCalled();
  expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
});

it.each(['0', '3', '2.0'])('continues rejecting unreviewed Extract version %s', version => {
  expect(() => assertReviewedDirectOperation({ service: 'extract', version, path: '/extract' })).toThrow('invalid_binding');
});
