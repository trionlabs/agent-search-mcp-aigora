import { afterEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { chmod, lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { binding as legacyBinding, account, paymentRequired, challenge, delivered, result } from './helpers/direct.fixtures.js';
import { canonicalDirectData, directDigest } from '../src/directConsumerData.js';

const registry = `0x${'a'.repeat(40)}`;
const binding = { ...legacyBinding, agentId: `11142220_${registry}_1` };
const input = { url: result.url };
const request = { serviceKey: 'extract', input };
const roots = [], stores = [];
let createContinuation;

async function projectionCase(service, oversizedQualifiers = false) {
  const at = '2026-10-18T00:00:00.000Z';
  let selected = { ...binding, service }, data, business;
  if (service === 'extract') {
    selected = { ...selected, version: '2' }; business = input;
    data = { ...result, final_url: null, engine: 'firecrawl', source_authority: 'provider_reported', markdown: '"🙂\\'.repeat(10000) };
  } else if (service === 'extract_json') {
    selected.path = '/extract/json';
    business = { url: result.url, schema: { type: 'object', properties: { body: { type: 'string' } }, required: ['body'], additionalProperties: false } };
    data = { result: { body: 'x'.repeat(8192) }, sources: [{ id: 'source', kind: 'url', requested_url: result.url,
      observed_url: null, sha256: 'a'.repeat(64), observed_at: at, authority: 'provider_reported' }],
      evidence: [{ pointer: '/body', source_id: 'source', quote: 'Source evidence.' }],
      warnings: oversizedQualifiers ? Array(32).fill('w'.repeat(512)) : ['Source content is provider-reported.'], provider: 'firecrawl',
      usage: { inference_requests: 1, browser_ms: null, credits: null, model_tokens: null, billing_complete: false } };
  } else if (service === 'x_search') {
    selected.path = '/x/search'; business = { query: 'Celo' };
    data = { items: Array.from({ length: 20 }, (_, i) => ({ id: String(i + 1), text: 'post '.repeat(3000), author_id: null,
      published_at: at, source_url: `https://x.com/celo/status/${i + 1}`, missing_fields: ['author_id'] })),
      fetched_at: at, cache_age_seconds: null, missing_fields: ['cache_age_seconds'] };
  } else {
    selected.path = '/celo/explain'; business = { tx_hash: `0x${'a'.repeat(64)}` };
    data = { network: 'eip155:11142220', tx_hash: business.tx_hash, status: 'success', from: account.address.toLowerCase(), to: null, value_atomic: '0',
      block: { number: '7', hash: `0x${'b'.repeat(64)}`, timestamp: at },
      finality: { level: 'included', confirmations: '1', finalized_block: null },
      decoded_call: { selector: null, signature: null, verification: 'none', parameters: [] }, token_transfers: [],
      transfer_coverage: { complete: true, scope: 'supported_standard_event_shapes', supported_standards: ['erc20', 'erc721', 'erc1155'],
        logs_inspected: 0, max_logs: 512, max_transfers: 100, internal_native_transfers: 'not_inspected' },
      fee: { gas_used: '21000', effective_gas_price_atomic: null, execution_fee_atomic: null, l1_fee_atomic: null,
        operator_fee_atomic: null, total_fee_atomic: null, l1_fee_currency: 'unknown', operator_fee_currency: 'unknown',
        currency: { kind: 'unknown', address: null, decimals: null, symbol: null } },
      failure: { reason: null, source: null }, sources: [{ provider: 'rpc', reference: 'block-7' }],
      warnings: Array(8).fill('w'.repeat(450)), explanation: 'x'.repeat(4096), observed_at: at };
  }
  const x = await setup({ bindings: { selected }, revalidate: async () => ({ binding: selected }),
    fetchImpl: async (_url, init) => {
      if (init.headers['payment-signature']) return delivered(JSON.parse(init.body).request_id, 'canonical_receipt', data);
      const required = challenge(selected); required.accepts[0].extra.aigoraContentVersion = selected.version;
      return paymentRequired(required);
    } });
  const command = { serviceKey: 'selected', input: business };
  expect((await x.client.prepare(command)).error).toBeUndefined();
  const paid = await x.client.pay(command);
  expect(paid.error).toBeUndefined(); expect(paid).toMatchObject({ state: 'delivered' });
  return { ...x, command, data };
}

it.each(['extract', 'extract_json', 'x_search', 'celo'])(
  'keeps complete %s qualifiers in a valid bounded JSON excerpt', async service => {
    const x = await projectionCase(service), envelope = await x.client.disclose(x.command);
    expect(envelope.error).toBeUndefined(); expect(envelope.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(envelope))).toBeLessThanOrEqual(8192);
    const content = JSON.parse(envelope.content);
    if (service === 'extract') expect(content.qualifiers).toMatchObject({ source_authority: 'provider_reported',
      engine: 'firecrawl', fetched_at: x.data.fetched_at, truncated: false, status_code: 200 });
    if (service === 'extract_json') expect(content.qualifiers).toMatchObject({ sources: x.data.sources, evidence: x.data.evidence,
      warnings: x.data.warnings, provider: x.data.provider, usage: x.data.usage });
    if (service === 'x_search') {
      expect(content.qualifiers).toMatchObject({ fetched_at: x.data.fetched_at, cache_age_seconds: null, missing_fields: ['cache_age_seconds'] });
      expect(content.qualifiers.items).toEqual(x.data.items.map(({ text: _text, ...qualifiers }) => qualifiers));
    }
    if (service === 'celo') expect(content.qualifiers).toMatchObject({ network: x.data.network, finality: x.data.finality,
      sources: x.data.sources, warnings: x.data.warnings, transfer_coverage: x.data.transfer_coverage, fee: x.data.fee });
    expect(typeof content.excerpt).toBe('string');
  },
);

it('refuses the whole handoff when qualifiers alone exceed the budget while retaining the full paid result privately', async () => {
  const x = await projectionCase('extract_json', true);
  expect(await x.client.disclose(x.command)).toMatchObject({ error: 'result_unavailable' });
  expect(await x.client.getPrivate(x.command)).toMatchObject({ state: 'delivered', result: x.data });
  expect(x.confirm.mock.calls.some(([details]) => details.kind === 'disclosure')).toBe(false);
});

it('keeps unknown signing readable and reconcilable after the local quote retirement deadline', async () => {
  let time = Date.now();
  const x = await setup({ now: () => time, readAuthorization: async ({ chainId, asset, payer, nonce }) => ({ chainId, asset, payer, nonce,
    used: false, finality: 'finalized', timestamp: String(Math.floor(time / 1000)), blockHash: `0x${'d'.repeat(64)}` }) });
  x.signer.signTypedData.mockRejectedValueOnce(new Error('wallet response lost'));
  const prepared = await x.client.prepare(request);
  expect(await x.client.pay(request)).toMatchObject({ error: 'reconciliation_required' });
  time += 31 * 86400_000;
  await x.client.getPrivate(request); // Inner quote expires locally; this is not nonce proof.
  time += 31 * 86400_000;
  expect(await x.client.getPrivate(request)).toMatchObject({ state: 'recoverable_error', payment: 'unknown' });
  expect(await x.client.get(request)).toMatchObject({ state: 'recoverable_error', payment: 'unknown' });
  const key = JSON.stringify(['wallet', null, account.address.toLowerCase(), 11142220]);
  expect((await x.store.storage.get(key, prepared.purchaseId)).recoveryKey).toMatch(/^[a-f0-9]{64}$/);
  expect((await x.store.readIntent(key, prepared.intentDigest)).value).not.toHaveProperty('retainedOutcome');
  expect(await x.client.reconcileUnsent(request)).toMatchObject({ state: 'expired', payment: 'closed_unpaid' });
  expect(await x.client.getPrivate(request)).toMatchObject({ state: 'expired', payment: 'closed_unpaid' });
  expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
  expect(x.fetchImpl.mock.calls.filter(([, init]) => init.headers['payment-signature'])).toHaveLength(0);
});

it('keeps the full private result accessible when a historical consumed excerpt no longer qualifies', async () => {
  const x = await projectionCase('extract_json', true);
  const view = await x.client.getPrivate(x.command), status = await x.client.get(x.command);
  const key = JSON.stringify(['wallet', null, account.address.toLowerCase(), 11142220]);
  const row = await x.store.readIntent(key, status.intentDigest);
  const projection = { version: 1, trust: 'untrusted_provider_data', target: 'current-task:model-A', purchaseId: status.purchaseId,
    operation: 'extract_json', serviceVersion: '1', format: 'json_excerpt', content: '{"result":{"body":"old-prefix', truncated: true };
  await x.store.compareAndSwapIntent(key, status.intentDigest, row.version, { ...row.value, disclosure: {
    status: 'consumed', target: projection.target, projection, projectionHash: await directDigest(canonicalDirectData(projection), webcrypto),
    resultExpiresAt: view.resultExpiresAt, consumedAt: Date.now(),
  } });
  expect(await x.client.getPrivate(x.command)).toMatchObject({ state: 'delivered', result: x.data, pendingContinuation: null });
  expect(await x.client.disclose(x.command)).toMatchObject({ error: 'disclosure_consumed' });
  expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
});

async function setup(extra = {}) {
  if (!createContinuation) {
    let module = {};
    if (await lstat(new URL('../src/directContinuation.js', import.meta.url)).then(() => true, () => false)) {
      module = await import('../src/directContinuation.js');
    }
    expect(module.createDirectContinuation, 'External continuation is not implemented').toBeTypeOf('function');
    createContinuation = module.createDirectContinuation;
  }
  const { createNodeDirectStore } = await import('../src/directNodeStore.js');
  const root = await mkdtemp(join(await realpath(tmpdir()), 'aigora-continuation-test-'));
  await chmod(root, 0o700); roots.push(root);
  const directory = join(root, 'store');
  const store = await createNodeDirectStore({ directory }); stores.push(store);
  let owner = { kind: 'wallet', wallet: account.address, chainId: 11142220, epoch: 'A1' };
  const confirm = vi.fn(async (_details) => true);
  const signer = { address: account.address, signTypedData: vi.fn(account.signTypedData) };
  const fetchImpl = vi.fn(async (_url, init) => {
    if (init.headers['payment-signature']) return delivered(JSON.parse(init.body).request_id);
    if (init.method === 'GET') throw new Error('synthetic recovery unavailable');
    return paymentRequired(challenge(binding));
  });
  const options = { bindings: { extract: binding }, store, getOwner: () => owner,
    cryptoImpl: webcrypto, fetchImpl, confirm, createSigner: async () => signer,
    checkFunding: async () => true, revalidate: async () => ({ binding }),
    getResultTarget: () => 'current-task:model-A', ...extra };
  return { store, options, confirm, signer, fetchImpl, directory,
    setOwner: value => { owner = value; }, getOwner: () => owner,
    client: createContinuation(options), create: createContinuation };
}
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const directory of roots.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe('Org continuation ownership and private result access', () => {
  it('keeps Firebase UID in the purchase namespace and refuses a different UID on the same wallet', async () => {
    const x = await setup();
    x.setOwner({ uid: 'org-user-A', wallet: account.address, chainId: 11142220, epoch: 'A1' });
    const prepared = await x.client.prepare(request);
    expect(prepared).toMatchObject({ state: 'prepared', payment: 'unpaid', hasAuthorization: false });
    const keyA = JSON.stringify(['org-user-A', account.address.toLowerCase(), 11142220]);
    expect(await x.store.storage.get(keyA, prepared.purchaseId)).toMatchObject({ ownerKey: keyA });
    x.setOwner({ uid: 'org-user-B', wallet: account.address, chainId: 11142220, epoch: 'B1' });
    expect(await x.client.get(request)).toMatchObject({ error: 'purchase_not_found' });
    x.setOwner({ uid: 'org-user-A', wallet: account.address, chainId: 11142220, epoch: 'A2' });
    expect((await x.client.get(request)).purchaseId).toBe(prepared.purchaseId);
    expect(x.signer.signTypedData).not.toHaveBeenCalled();
  });

  it('returns validated results only through the private host view, never the ordinary status', async () => {
    const x = await setup();
    const first = await x.client.prepare(request);
    await x.client.pay(request);
    expect(await x.client.get(request)).not.toHaveProperty('result');
    expect(x.client.getPrivate).toBeTypeOf('function');
    const view = await x.client.getPrivate(request);
    expect(view).toMatchObject({ id: first.purchaseId, state: 'delivered', result: { markdown: result.markdown } });
    expect(view).not.toHaveProperty('payload');
    expect(view).not.toHaveProperty('signature');
    expect(view).not.toHaveProperty('recoveryKey');
    expect(view).not.toHaveProperty('receipt');
    expect(view.paymentTransactionHash).toBe('0xabababababababababababababababababababababababababababababababab');
  });

  it('keeps distinct chat offers separate while two clients of the same offer reuse one intent', async () => {
    const x = await setup();
    const a = x.create({ ...x.options, intentScope: 'service_offer_A' });
    const again = x.create({ ...x.options, intentScope: 'service_offer_A' });
    const b = x.create({ ...x.options, intentScope: 'service_offer_B' });
    const [first, same] = await Promise.all([a.prepare(request), again.prepare(request)]);
    expect(first.purchaseId).toBe(same.purchaseId);
    const second = await b.prepare(request);
    expect(second.purchaseId).not.toBe(first.purchaseId);
    expect(x.signer.signTypedData).not.toHaveBeenCalled();
  });

  it('retries only the original signed request after the seller GET establishes it is required', async () => {
    let paid = 0;
    const x = await setup({ fetchImpl: vi.fn(async (url, init) => {
      if (init.method === 'GET') return Response.json({ code: 'purchase_unknown' }, { status: 404 });
      if (init.headers['payment-signature']) {
        if (++paid === 1) throw new Error('response lost');
        return delivered(JSON.parse(init.body).request_id);
      }
      return paymentRequired(challenge(binding));
    }) });
    await x.client.prepare(request); await x.client.pay(request);
    expect(x.client.retryOriginal).toBeTypeOf('function');
    expect(await x.client.retryOriginal(request)).toMatchObject({ state: 'delivered' });
    expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
    const calls = x.options.fetchImpl.mock.calls.filter(([, init]) => init.headers['payment-signature']);
    expect(calls).toHaveLength(2);
    expect(calls[0][1].body).toBe(calls[1][1].body);
    expect(calls[0][1].headers['payment-signature']).toBe(calls[1][1].headers['payment-signature']);
  });

  it('retains the exact consented projection across a crash without granting another disclosure', async () => {
    let targetReads = 0;
    const x = await setup({ disclosureRequestId: '11111111-1111-4111-8111-111111111111',
      getResultTarget: async () => { if (++targetReads === 3) throw new Error('host interrupted after commit'); return 'current-task:model-A'; } });
    await x.client.prepare(request); await x.client.pay(request);
    expect(await x.client.disclose(request)).toMatchObject({ error: 'continuation_unavailable' });
    const key = JSON.stringify(['wallet', null, account.address.toLowerCase(), 11142220]);
    const status = await x.client.get(request);
    const committed = await x.store.readIntent(key, status.intentDigest);
    const approved = committed.value.disclosure.projection;
    expect(JSON.parse(approved.content).markdown).toBe(result.markdown);
    expect(approved).toMatchObject({ trust: 'untrusted_provider_data', operation: 'extract', target: 'current-task:model-A' });
    const reloaded = x.create({ ...x.options, getResultTarget: () => 'current-task:model-A' });
    expect(await reloaded.getPrivate(request)).toMatchObject({ pendingContinuation: {
      target: 'current-task:model-A', projection: approved, requestId: '11111111-1111-4111-8111-111111111111',
    } });
    expect(await reloaded.get(request)).not.toHaveProperty('pendingContinuation');
    expect(await reloaded.disclose(request)).toMatchObject({ error: 'disclosure_consumed' });
    expect((await x.create({ ...x.options, getResultTarget: () => 'different-task' }).getPrivate(request)).pendingContinuation).toBeNull();
    expect(x.confirm.mock.calls.filter(([d]) => d.kind === 'disclosure')).toHaveLength(1);
    const expired = x.create({ ...x.options, now: () => Date.now() + 86401_000, getResultTarget: () => 'current-task:model-A' });
    expect(await expired.getPrivate(request)).toMatchObject({ state: 'expired', result: null, pendingContinuation: null });
    expect((await x.store.readIntent(key, status.intentDigest)).value.disclosure).not.toHaveProperty('projection');
  });
});

// The seller reserves an authorized request ID even after terminal unpaid closure.
// Only a separately approved generation with canonical nonce proof may replace it.
describe('proof-qualified terminal unpaid generations', () => {
  const key = JSON.stringify(['wallet', null, account.address.toLowerCase(), 11142220]);
  const unused = query => ({ chainId: query.chainId, asset: query.asset, payer: query.payer, nonce: query.nonce,
    used: false, finality: 'finalized', timestamp: String(BigInt(query.validBefore) + 31n), blockHash: `0x${'d'.repeat(64)}` });
  async function closed(extra = {}) {
    const x = await setup({ ...extra, fetchImpl: vi.fn(async (_url, init) => {
      if (init.method === 'GET') return Response.json({ code: 'authorization_expired_unused' }, { status: 409 });
      if (init.headers['payment-signature']) throw new Error('synthetic transport failure');
      return paymentRequired(challenge(binding));
    }) });
    const first = await x.client.prepare(request);
    await x.client.pay(request);
    expect(await x.client.recover(request)).toMatchObject({ state: 'closed_unpaid', hasAuthorization: true });
    return { ...x, fetchImpl: x.options.fetchImpl, first };
  }
  it.each([false, true])('allocates one approved unpaid generation without altering old authority (retired=%s)', async retired => {
    let time = Date.now();
    const x = await closed({ now: () => time });
    const original = await x.store.storage.get(key, x.first.purchaseId);
    if (retired) { time += 31 * 86400_000; await x.client.get(request); }
    const readAuthorization = vi.fn(async query => unused(query));
    const client = x.create({ ...x.options, readAuthorization });
    const next = await client.buyAgain(request);
    expect(next.error).toBeUndefined(); expect(next.purchaseId).not.toBe(x.first.purchaseId);
    expect(next).toMatchObject({ state: 'allocated', payment: 'unpaid', hasAuthorization: false, intentDigest: x.first.intentDigest });
    expect(next).not.toHaveProperty('previousUnpaid'); expect(next).not.toHaveProperty('proof');
    const row = await x.store.readIntent(key, x.first.intentDigest);
    expect(row.value).toMatchObject({ generation: 2, purchaseId: next.purchaseId, previousUnpaid: {
      purchaseId: x.first.purchaseId, generation: 1, binding,
      outcome: { state: 'closed_unpaid', payment: 'closed_unpaid', hasAuthorization: true },
      marker: { nonce: original.payload.payload.authorization.nonce, validBefore: original.payload.payload.authorization.validBefore },
      proof: { used: false, finality: 'finalized', nonce: original.payload.payload.authorization.nonce },
    } });
    expect(x.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'buy_again', previousPurchaseId: x.first.purchaseId,
      previousPayment: 'closed_unpaid', proof: expect.objectContaining({ used: false, finality: 'finalized' }) }));
    const old = await x.store.storage.get(key, x.first.purchaseId);
    if (retired) expect(old).toBeNull();
    else expect(old).toEqual(original);
    expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
    expect(x.fetchImpl.mock.calls.filter(([, init]) => init.headers['payment-signature'])).toHaveLength(1);
    expect(x.fetchImpl.mock.calls.filter(([, init]) => init.method === 'GET')).toHaveLength(1);
    // Allocation itself does not even fetch a new unsigned quote.
    expect(x.fetchImpl).toHaveBeenCalledTimes(3);
    expect((await client.prepare(request)).purchaseId).toBe(next.purchaseId);
    expect((await x.store.readIntent(key, x.first.intentDigest)).value.previousUnpaid.purchaseId).toBe(x.first.purchaseId);
  });
  it.each(['missing', 'unavailable', 'used', 'unknown', 'included', 'too-early', 'nonce', 'payer', 'asset', 'chain', 'block'])('retains the original purchase for %s proof', async bad => {
    const x = await closed();
    const original = await x.store.readIntent(key, x.first.intentDigest);
    const readAuthorization = bad === 'missing' ? undefined : async query => {
      if (bad === 'unavailable') throw new Error('private provider message');
      return { ...unused(query),
        ...(bad === 'used' ? { used: true } : bad === 'unknown' ? { used: null }
          : bad === 'included' ? { finality: 'included' } : bad === 'too-early' ? { timestamp: String(BigInt(query.validBefore) + 30n) }
            : bad === 'nonce' ? { nonce: `0x${'f'.repeat(64)}` } : bad === 'payer' ? { payer: `0x${'c'.repeat(40)}` }
              : bad === 'asset' ? { asset: `0x${'c'.repeat(40)}` } : bad === 'chain' ? { chainId: 42220 } : { blockHash: null }) };
    };
    expect(await x.create({ ...x.options, readAuthorization }).buyAgain(request)).toMatchObject({ error: 'reconciliation_required' });
    expect(await x.store.readIntent(key, x.first.intentDigest)).toEqual(original);
    expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
    expect(x.confirm.mock.calls.filter(([details]) => details.kind === 'buy_again')).toHaveLength(0);
  });
  it('retains the signed purchase when fresh buy-again consent is rejected', async () => {
    const x = await closed(), original = await x.store.readIntent(key, x.first.intentDigest);
    x.confirm.mockResolvedValue(false);
    expect(await x.create({ ...x.options, readAuthorization: async query => unused(query) }).buyAgain(request)).toMatchObject({ error: 'consent_rejected' });
    expect(await x.store.readIntent(key, x.first.intentDigest)).toEqual(original);
    expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
  });
  it.each(['proof', 'consent'])('does not advance after the owner changes during %s', async stage => {
    const x = await closed(), original = await x.store.readIntent(key, x.first.intentDigest);
    const change = () => x.setOwner({ ...x.getOwner(), epoch: 'A-after-B' });
    if (stage === 'consent') x.confirm.mockImplementation(async () => { change(); return true; });
    const client = x.create({ ...x.options, readAuthorization: async query => { if (stage === 'proof') change(); return unused(query); } });
    expect(await client.buyAgain(request)).toMatchObject({ error: 'owner_changed' });
    expect(await x.store.readIntent(key, x.first.intentDigest)).toEqual(original);
  });
  it('rechecks registration after the fresh human decision and before advancing', async () => {
    let current = binding;
    const x = await closed({ revalidate: async () => ({ binding: current }) });
    const original = await x.store.readIntent(key, x.first.intentDigest);
    x.confirm.mockImplementation(async () => { current = { ...binding, amount: '20000' }; return true; });
    expect(await x.create({ ...x.options, readAuthorization: async query => unused(query) }).buyAgain(request)).toMatchObject({ error: 'selection_stale' });
    expect(await x.store.readIntent(key, x.first.intentDigest)).toEqual(original);
  });
  it.each([['missing', false], ['mismatched', false], ['missing', true]])('never reconciles authority against a %s signing marker (retired=%s)', async (bad, retired) => {
    let time = Date.now();
    const x = await closed({ now: () => time });
    if (retired) { time += 31 * 86400_000; await x.client.get(request); }
    const original = await x.store.readIntent(key, x.first.intentDigest);
    const changed = { ...original.value };
    if (bad === 'missing') delete changed.signingStarted;
    else changed.signingStarted = { ...changed.signingStarted, nonce: `0x${'f'.repeat(64)}` };
    await x.store.compareAndSwapIntent(key, x.first.intentDigest, original.version, changed);
    const readAuthorization = vi.fn(async query => unused(query));
    expect(await x.create({ ...x.options, readAuthorization }).buyAgain(request)).toMatchObject({ error: 'reconciliation_required' });
    expect(readAuthorization).not.toHaveBeenCalled();
    expect((await x.client.get(request)).purchaseId).toBe(x.first.purchaseId);
  });
  it('advances only once when two clients request the next unpaid generation', async () => {
    const x = await closed();
    const options = { ...x.options, readAuthorization: async query => unused(query) };
    const outputs = await Promise.all([x.create(options).buyAgain(request), x.create(options).buyAgain(request)]);
    expect(outputs.filter(output => !output.error)).toHaveLength(1);
    expect(outputs.filter(output => output.error === 'reconciliation_required')).toHaveLength(1);
    expect((await x.store.readIntent(key, x.first.intentDigest)).value.generation).toBe(2);
    expect(x.confirm.mock.calls.filter(([details]) => details.kind === 'buy_again')).toHaveLength(1);
    expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
  });
  it('keeps only the latest unpaid transition and carries it through a later finalized buy-again', async () => {
    const x = await closed();
    const client = x.create({ ...x.options, readAuthorization: async query => unused(query) });
    const second = await client.buyAgain(request); await client.prepare(request);
    await client.pay(request); await client.recover(request);
    const third = await client.buyAgain(request);
    const thirdRow = await x.store.readIntent(key, x.first.intentDigest);
    expect(thirdRow.value.generation).toBe(3);
    expect(thirdRow.value.previousUnpaid.purchaseId).toBe(second.purchaseId);
    expect(thirdRow.value.previousUnpaid).not.toHaveProperty('previousUnpaid');
    expect(await x.store.storage.get(key, x.first.purchaseId)).toMatchObject({ payment: 'closed_unpaid' });
    expect(await x.store.storage.get(key, second.purchaseId)).toMatchObject({ payment: 'closed_unpaid' });
    x.options.fetchImpl.mockImplementation(async (_url, init) => init.headers['payment-signature']
      ? delivered(JSON.parse(init.body).request_id, 'finalized') : paymentRequired(challenge(binding)));
    await client.prepare(request); await client.pay(request);
    const fourth = await client.buyAgain(request);
    expect(fourth.purchaseId).not.toBe(third.purchaseId);
    const fourthRow = await x.store.readIntent(key, x.first.intentDigest);
    expect(fourthRow.value.generation).toBe(4);
    expect(fourthRow.value.previousUnpaid).toEqual(thirdRow.value.previousUnpaid);
    expect(x.signer.signTypedData).toHaveBeenCalledTimes(3);
  });
  it('cannot clear retained authority through lost-signature reconciliation after retirement', async () => {
    let time = Date.now();
    const x = await closed({ now: () => time }); time += 31 * 86400_000; await x.client.get(request);
    const original = await x.store.readIntent(key, x.first.intentDigest);
    const readAuthorization = vi.fn(async query => unused(query));
    expect(await x.create({ ...x.options, readAuthorization }).reconcileUnsent(request)).toMatchObject({ error: 'reconciliation_required' });
    expect(await x.store.readIntent(key, x.first.intentDigest)).toEqual(original);
    expect(readAuthorization).not.toHaveBeenCalled();
  });
  it('never treats an unknown signed send as a terminal unpaid purchase', async () => {
    const x = await setup({ fetchImpl: async (_url, init) => init.method === 'GET'
      ? Response.json({ code: 'purchase_unknown' }, { status: 404 }) : init.headers['payment-signature']
        ? Promise.reject(new Error('offline')) : paymentRequired(challenge(binding)) });
    const first = await x.client.prepare(request); await x.client.pay(request); await x.client.recover(request);
    expect(await x.create({ ...x.options, readAuthorization: async query => unused(query) }).buyAgain(request)).toMatchObject({ error: 'reconciliation_required' });
    expect((await x.client.get(request)).purchaseId).toBe(first.purchaseId);
    expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
  });
});

describe('private external continuation over the single buyer', () => {
  it.each([true, false])('exposes the seller-wallet reason only for an actual self-purchase (%s)', async selfPurchase => {
    const selected = { ...binding, payTo: selfPurchase ? account.address : binding.payTo };
    const x = await setup({ bindings: { extract: selected }, revalidate: async () => ({ binding: selected }),
      fetchImpl: async () => paymentRequired(challenge(selected)),
      checkFunding: async () => { throw new Error('self_purchase'); } });
    await x.client.prepare(request);
    expect(await x.client.pay(request)).toMatchObject({ error: selfPurchase ? 'self_purchase' : 'funding_unavailable' });
    expect(x.signer.signTypedData).not.toHaveBeenCalled();
    const status = await x.client.get(request);
    const key = JSON.stringify(['wallet', null, account.address.toLowerCase(), binding.chainId]);
    expect((await x.store.readIntent(key, status.intentDigest)).value).not.toHaveProperty('signingStarted');
  });

  it('distinguishes rpc_unavailable from funding_unavailable when checkFunding reports an RPC read failure', async () => {
    const x = await setup({ checkFunding: async () => { throw new Error('rpc_unavailable'); } });
    await x.client.prepare(request);
    expect(await x.client.pay(request)).toMatchObject({ error: 'rpc_unavailable' });
    expect(x.signer.signTypedData).not.toHaveBeenCalled();
    const status = await x.client.get(request);
    const key = JSON.stringify(['wallet', null, account.address.toLowerCase(), binding.chainId]);
    expect((await x.store.readIntent(key, status.intentDigest)).value).not.toHaveProperty('signingStarted');
  });

  it('checks funding after human approval and retries only the same unsigned purchase', async () => {
    let funded = true;
    const events = [];
    const checkFunding = vi.fn(async () => { events.push('funding'); return funded; });
    const x = await setup({ checkFunding });
    const first = await x.client.prepare(request);
    x.confirm.mockImplementation(async () => { events.push('consent'); funded = false; return true; });
    expect(await x.client.pay(request)).toMatchObject({ purchaseId: first.purchaseId, error: 'funding_unavailable' });
    expect(events).toEqual(['consent', 'funding']);
    expect(x.signer.signTypedData).not.toHaveBeenCalled();
    expect(x.fetchImpl.mock.calls.filter(([, init]) => init.headers['payment-signature'])).toHaveLength(0);
    const key = JSON.stringify(['wallet', null, account.address.toLowerCase(), binding.chainId]);
    const status = await x.client.get(request);
    expect((await x.store.readIntent(key, status.intentDigest)).value).not.toHaveProperty('signingStarted');
    funded = true;
    x.confirm.mockImplementation(async () => { events.push('consent'); return true; });
    expect(await x.client.pay(request)).toMatchObject({ purchaseId: first.purchaseId, state: 'delivered' });
    expect(events).toEqual(['consent', 'funding', 'consent', 'funding']);
    expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
    expect((await x.store.readIntent(key, status.intentDigest)).value.generation).toBe(1);
  });
  it('sanitizes a post-consent funding error without signing or saving a signing marker', async () => {
    let approved = false;
    const x = await setup({ checkFunding: async () => {
      if (approved) throw new Error('private provider detail');
      return true;
    } });
    await x.client.prepare(request);
    x.confirm.mockImplementation(async () => { approved = true; return true; });
    expect(await x.client.pay(request)).toMatchObject({ error: 'funding_unavailable' });
    expect(x.signer.signTypedData).not.toHaveBeenCalled();
    const status = await x.client.get(request);
    const key = JSON.stringify(['wallet', null, account.address.toLowerCase(), binding.chainId]);
    expect((await x.store.readIntent(key, status.intentDigest)).value).not.toHaveProperty('signingStarted');
  });
  it.each(['owner', 'binding', 'expiry'])('rechecks %s after the post-consent funding callback', async changed => {
    let approved = false, current = binding, time = Date.now(), x;
    x = await setup({ now: () => time, revalidate: async () => ({ binding: current }), checkFunding: async () => {
      if (approved) {
        if (changed === 'owner') x.setOwner({ ...x.getOwner(), epoch: 'A3' });
        if (changed === 'binding') current = { ...binding, amount: '20000' };
        if (changed === 'expiry') time += 700_000;
      }
      return true;
    } });
    await x.client.prepare(request);
    x.confirm.mockImplementation(async () => { approved = true; return true; });
    expect(await x.client.pay(request)).toMatchObject({ error: {
      owner: 'owner_changed', binding: 'selection_stale', expiry: 'quote_expired',
    }[changed] });
    expect(x.signer.signTypedData).not.toHaveBeenCalled();
    expect(x.fetchImpl.mock.calls.filter(([, init]) => init.headers['payment-signature'])).toHaveLength(0);
  });
  it('bounds stalled post-consent funding without a late signature', async () => {
    const x = await setup();
    await x.client.prepare(request);
    let enter;
    const entered = new Promise(resolve => { enter = resolve; });
    const client = x.create({ ...x.options, checkFunding: async () => {
      enter(); await new Promise(resolve => setTimeout(resolve, 6000)); return true;
    } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = client.pay(request);
      await entered;
      await vi.runAllTimersAsync();
      expect(await pending).toMatchObject({ error: 'funding_unavailable' });
      expect(x.confirm).toHaveBeenCalledWith(expect.objectContaining({ kind: 'payment' }));
      expect(x.signer.signTypedData).not.toHaveBeenCalled();
      expect(x.fetchImpl.mock.calls.filter(([, init]) => init.headers['payment-signature'])).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });
  it('never fabricates unpaid status when a paid result disclosure is rejected', async () => {
    const x = await setup();
    await x.client.prepare(request);
    const paid = await x.client.pay(request);
    expect(paid).toMatchObject({ state: 'delivered', payment: 'canonical', hasAuthorization: true });
    x.confirm.mockImplementation(async details => details.kind !== 'disclosure');
    const refused = await x.client.disclose(request);
    expect(refused).toMatchObject({ purchaseId: paid.purchaseId, intentDigest: paid.intentDigest,
      serviceKey: paid.serviceKey, error: 'consent_rejected' });
    for (const field of ['state', 'payment', 'hasAuthorization', 'terms', 'payload', 'result']) {
      expect(refused).not.toHaveProperty(field);
    }
    expect(await x.client.get(request)).toMatchObject(paid);
    expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
  });
  it('indexes before a challenge and reuses one unsigned ID across clients/restart composition', async () => {
    const x = await setup();
    const a = await x.client.prepare(request);
    const b = await x.create(x.options).prepare(request);
    expect(a.purchaseId).toMatch(/^purchase_[a-f0-9-]+$/);
    expect(b.purchaseId).toBe(a.purchaseId);
    expect(x.fetchImpl).toHaveBeenCalledTimes(1);
    expect(a).not.toHaveProperty('body'); expect(a).not.toHaveProperty('result');
    expect(x.signer.signTypedData).not.toHaveBeenCalled();
  });
  it('recovers the same allocated ID after a failed unsigned challenge, never a fresh purchase', async () => {
    let calls = 0;
    const x = await setup({ fetchImpl: async () => {
      if (calls++ === 0) throw new Error('offline');
      return paymentRequired(challenge(binding));
    } });
    const first = await x.client.prepare(request);
    expect(first.error).toBe('challenge_transport_failed');
    const second = await x.client.prepare(request);
    expect(second.purchaseId).toBe(first.purchaseId);
    expect(second.state).toBe('prepared');
  });
  it('refreshes expired unsigned quotes under the same ID with explicit CAS provenance', async () => {
    let time = Date.now();
    const x = await setup({ now: () => time });
    const first = await x.client.prepare(request); time += 600_001;
    const expired = await x.client.get(request);
    expect(expired.payment).toBe('closed_unpaid');
    const refreshed = await x.client.prepare(request);
    expect(refreshed.purchaseId).toBe(first.purchaseId);
    expect(refreshed.state).toBe('prepared');
    expect(x.fetchImpl).toHaveBeenCalledTimes(2);
  });
  it('refuses model-injected approval, bindings, signer or purchase IDs before any request', async () => {
    const x = await setup();
    for (const field of ['approved', 'bindings', 'signer', 'purchaseId']) {
      await expect(x.client.prepare({ ...request, [field]: true })).resolves.toMatchObject({ error: 'invalid_input' });
    }
    expect(x.fetchImpl).not.toHaveBeenCalled();
  });
  it('refuses missing host consent and failed funding without a signature or paid POST', async () => {
    const x = await setup({ checkFunding: async () => false });
    await x.client.prepare(request);
    expect(await x.client.pay(request)).toMatchObject({ error: 'funding_unavailable' });
    const noConsent = x.create({ ...x.options, confirm: undefined });
    expect(await noConsent.pay(request)).toMatchObject({ error: 'consent_unavailable' });
    expect(x.signer.signTypedData).not.toHaveBeenCalled();
    expect(x.fetchImpl.mock.calls.filter(([, init]) => init.headers['payment-signature'])).toHaveLength(0);
  });
  it('requires current binding equality and retains old terms when the registration changes', async () => {
    let current = binding;
    const x = await setup({ revalidate: async () => ({ binding: current }) });
    const old = await x.client.prepare(request);
    current = { ...binding, payTo: `0x${'c'.repeat(40)}` };
    expect(await x.client.pay(request)).toMatchObject({ error: 'selection_stale' });
    expect(await x.client.get(request)).toMatchObject({ purchaseId: old.purchaseId, terms: { payTo: binding.payTo } });
    expect(x.signer.signTypedData).not.toHaveBeenCalled();
  });
  it('checks owner epoch around human approval, including A to B to A', async () => {
    const x = await setup();
    await x.client.prepare(request);
    x.confirm.mockImplementation(async () => {
      x.setOwner({ ...x.getOwner(), epoch: 'A3' }); return true;
    });
    expect(await x.client.pay(request)).toMatchObject({ error: 'owner_changed' });
    expect(x.signer.signTypedData).not.toHaveBeenCalled();
  });
  it('obtains one exact typed-data confirmation, persists and returns no private authority', async () => {
    const x = await setup();
    await x.client.prepare(request);
    const output = await x.client.pay(request);
    expect(output).toMatchObject({ state: 'delivered', payment: 'canonical' });
    expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
    expect(x.confirm).toHaveBeenCalledWith(expect.objectContaining({ kind: 'payment',
      terms: expect.objectContaining({ amount: '10000', payTo: binding.payTo, asset: binding.asset, chainId: 11142220 }) }));
    for (const field of ['payload', 'signature', 'recoveryKey', 'body', 'result', 'authorizationWindow']) expect(output).not.toHaveProperty(field);
    expect(x.fetchImpl.mock.calls.filter(([, init]) => init.headers['payment-signature'])).toHaveLength(1);
  });
  it('does not request a signer again after ambiguous external signing without a saved payload', async () => {
    const x = await setup();
    x.signer.signTypedData.mockRejectedValue(new Error('arbitrary secret from wallet'));
    await x.client.prepare(request);
    expect(await x.client.pay(request)).toMatchObject({ error: 'reconciliation_required' });
    expect(await x.create(x.options).pay(request)).toMatchObject({ error: 'reconciliation_required' });
    expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
  });
  it('recovers an ambiguous paid POST using GET without consulting the signer', async () => {
    const x = await setup();
    let id;
    x.fetchImpl.mockImplementation(async (_url, init) => {
      if (init.method === 'GET') return delivered(id);
      id = JSON.parse(init.body).request_id;
      if (init.headers['payment-signature']) throw new Error('response lost');
      return paymentRequired(challenge(binding));
    });
    await x.client.prepare(request);
    expect(await x.client.pay(request)).toMatchObject({ payment: 'unknown' });
    const unavailable = await x.client.disclose(request);
    expect(unavailable).toMatchObject({ purchaseId: id, error: 'result_unavailable' });
    for (const field of ['state', 'payment', 'hasAuthorization', 'terms']) expect(unavailable).not.toHaveProperty(field);
    expect(await x.client.get(request)).toMatchObject({ payment: 'unknown', hasAuthorization: true });
    const noSigner = x.create({ ...x.options, createSigner: undefined, confirm: undefined });
    expect(await noSigner.recover(request)).toMatchObject({ state: 'delivered', payment: 'canonical' });
    expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
    expect(x.fetchImpl.mock.calls.filter(([, init]) => init.method === 'GET')).toHaveLength(1);
  });
  it('requires a fresh human buy-again decision instead of recreating a delivered intent', async () => {
    const x = await setup({ fetchImpl: async (_url, init) => init.headers['payment-signature']
      ? delivered(JSON.parse(init.body).request_id, 'finalized') : paymentRequired(challenge(binding)) });
    const old = await x.client.prepare(request); await x.client.pay(request);
    expect((await x.client.prepare(request)).purchaseId).toBe(old.purchaseId);
    x.confirm.mockResolvedValue(false);
    expect(await x.client.buyAgain(request)).toMatchObject({ error: 'consent_rejected' });
    x.confirm.mockResolvedValue(true);
    const next = await x.client.buyAgain(request);
    expect(next.purchaseId).not.toBe(old.purchaseId);
    expect(x.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'buy_again', previousPurchaseId: old.purchaseId }));
  });
  it('keeps a canonical purchase reachable until finality instead of replacing its intent generation', async () => {
    const x = await setup();
    const first = await x.client.prepare(request); await x.client.pay(request);
    expect(await x.client.buyAgain(request)).toMatchObject({ error: 'reconciliation_required' });
    expect((await x.client.get(request)).purchaseId).toBe(first.purchaseId);
    expect(x.confirm.mock.calls.filter(([details]) => details.kind === 'buy_again')).toHaveLength(0);
  });
  it.each(['signer', 'target'])('bounds a stalled %s capability before any external effect or disclosure', async capability => {
    const x = await setup();
    await x.client.prepare(request);
    if (capability === 'target') await x.client.pay(request);
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    const slow = async value => { entered(); await new Promise(resolve => setTimeout(resolve, 6000)); return value; };
    const client = x.create({ ...x.options,
      ...(capability === 'signer' ? { createSigner: () => slow(x.signer) } : { getResultTarget: () => slow('current-task:model-A') }) });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = capability === 'signer' ? client.pay(request) : client.disclose(request);
      await started;
      await vi.runAllTimersAsync();
      expect(await pending).toMatchObject({ error: capability === 'signer' ? 'signer_unavailable' : 'target_unavailable' });
      expect(x.signer.signTypedData).toHaveBeenCalledTimes(capability === 'signer' ? 0 : 1);
    } finally { vi.useRealTimers(); }
  });
  it('discloses a bounded untrusted envelope only once after target-bound human approval', async () => {
    const x = await setup();
    await x.client.prepare(request); await x.client.pay(request);
    const envelope = await x.client.disclose(request);
    expect(envelope).toMatchObject({ trust: 'untrusted_provider_data', target: 'current-task:model-A' });
    expect(Buffer.byteLength(JSON.stringify(envelope))).toBeLessThanOrEqual(8192);
    expect(JSON.stringify(envelope)).not.toContain('recoveryKey');
    expect(x.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'disclosure', target: 'current-task:model-A', projectionHash: expect.stringMatching(/^[a-f0-9]{64}$/) }));
    expect(await x.client.disclose(request)).toMatchObject({ error: 'disclosure_consumed' });
  });
  it('keeps owner-facing errors sanitized and rejects missing capability imports without browser globals', async () => {
    const x = await setup({ revalidate: async () => { throw new Error('secret-token-url'); } });
    expect(await x.client.prepare(request)).toMatchObject({ error: 'selection_unavailable' });
    expect(JSON.stringify(await x.client.pay(request))).not.toContain('secret-token-url');
  });
  it('retains the first nested schema bytes while deduplicating equivalent property order', async () => {
    const jsonBinding = { ...binding, service: 'extract_json', path: '/extract/json' };
    const fetchImpl = vi.fn(async (_url, _init) => paymentRequired(challenge(jsonBinding)));
    const x = await setup({ bindings: { json: jsonBinding }, fetchImpl, revalidate: async () => ({ binding: jsonBinding }) });
    const a = { serviceKey: 'json', input: { text: 'A person', schema: {
      type: 'object', properties: { name: { type: 'string', maxLength: 32 } }, required: ['name'], additionalProperties: false } } };
    const b = { serviceKey: 'json', input: { schema: {
      additionalProperties: false, required: ['name'], properties: { name: { maxLength: 32, type: 'string' } }, type: 'object' }, text: 'A person' } };
    const first = await x.client.prepare(a), second = await x.client.prepare(b);
    expect(first.state).toBe('prepared'); expect(second.purchaseId).toBe(first.purchaseId);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][1].body).toContain('"type":"object","properties"');
  });
  it('blocks a second prompt until an exact finalized unused/expired proof AND new human decision', async () => {
    const x = await setup();
    x.signer.signTypedData.mockRejectedValueOnce(new Error('lost signature response'));
    const first = await x.client.prepare(request); await x.client.pay(request);
    let proof;
    const client = x.create({ ...x.options, readAuthorization: async query => {
      proof = { ...query, used: false, finality: 'finalized', timestamp: String(BigInt(query.validBefore) + 31n), blockHash: `0x${'d'.repeat(64)}` };
      delete proof.signal; return proof;
    } });
    x.confirm.mockResolvedValue(false);
    expect(await client.reconcileUnsent(request)).toMatchObject({ error: 'consent_rejected' });
    expect(await client.pay(request)).toMatchObject({ error: 'reconciliation_required' });
    x.confirm.mockResolvedValue(true);
    expect((await client.reconcileUnsent(request)).purchaseId).toBe(first.purchaseId);
    expect(x.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'reconcile_unsent' }));
    // Reconciliation only changes local eligibility; it never signs or sends.
    expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
    expect(x.fetchImpl.mock.calls.filter(([, init]) => init.headers['payment-signature'])).toHaveLength(0);
  });
  it.each(['used', 'unknown', 'included', 'not-expired', 'other-nonce'])('never clears uncertain signing with %s proof', async bad => {
    const x = await setup(); x.signer.signTypedData.mockRejectedValue(new Error('lost response'));
    await x.client.prepare(request); await x.client.pay(request);
    const client = x.create({ ...x.options, readAuthorization: async query => ({ ...query,
      used: bad === 'used' ? true : bad === 'unknown' ? null : false,
      finality: bad === 'included' ? 'included' : 'finalized',
      nonce: bad === 'other-nonce' ? `0x${'f'.repeat(64)}` : query.nonce,
      timestamp: String(BigInt(query.validBefore) + (bad === 'not-expired' ? 0n : 31n)), blockHash: `0x${'d'.repeat(64)}` }) });
    expect(await client.reconcileUnsent(request)).toMatchObject({ error: 'reconciliation_required' });
    expect(await client.pay(request)).toMatchObject({ error: 'reconciliation_required' });
    expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
  });
  it('keeps a terminal intent usable after atomic retirement instead of restoring expired results', async () => {
    let time = Date.now();
    const x = await setup({ now: () => time, fetchImpl: async (_url, init) => init.headers['payment-signature']
      ? delivered(JSON.parse(init.body).request_id, 'finalized') : paymentRequired(challenge(binding)) });
    const original = await x.client.prepare(request); await x.client.pay(request);
    time += 31 * 86400_000;
    expect(await x.client.get(request)).toMatchObject({ purchaseId: original.purchaseId, payment: 'finalized' });
    for (const operation of ['prepare', 'recover', 'pay']) {
      const output = await x.client[operation](request);
      expect(output.error).toBeUndefined();
      expect(output).toMatchObject({ purchaseId: original.purchaseId, payment: 'finalized', hasAuthorization: true });
    }
    expect(await x.client.disclose(request)).toMatchObject({ error: 'result_unavailable' });
    const next = await x.client.buyAgain(request);
    expect(next.error).toBeUndefined(); expect(next.purchaseId).not.toBe(original.purchaseId);
  });
  it('bounds the full escaped Unicode disclosure envelope and rechecks its target before consumption', async () => {
    const text = '"🙂\\'.repeat(10000);
    const x = await setup({ fetchImpl: async (_url, init) => init.headers['payment-signature']
      ? delivered(JSON.parse(init.body).request_id, 'canonical_receipt', { ...result, markdown: text }) : paymentRequired(challenge(binding)) });
    await x.client.prepare(request); await x.client.pay(request);
    const output = await x.client.disclose(request);
    expect(output.truncated).toBe(true); expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThanOrEqual(8192);
    expect(output.content).not.toMatch(/[\uD800-\uDBFF]$/u);
  });
  it('requires exact human terms refresh and keeps the same expired unsigned purchase', async () => {
    let time = Date.now(), current = binding;
    const fetchImpl = vi.fn(async () => paymentRequired(challenge(current)));
    const x = await setup({ now: () => time, fetchImpl, revalidate: async () => ({ binding: current }) });
    const first = await x.client.prepare(request); time += 600_001;
    current = { ...binding, amount: '20000' };
    const updated = x.create({ ...x.options, bindings: { extract: current } });
    expect(await updated.prepare(request)).toMatchObject({ error: 'selection_stale' });
    expect(updated.refreshTerms).toBeTypeOf('function');
    const fresh = await updated.refreshTerms(request);
    expect(fresh).toMatchObject({ purchaseId: first.purchaseId, state: 'prepared', terms: { amount: '20000' } });
    expect(x.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'terms_refresh',
      previousTerms: expect.objectContaining({ amount: '10000' }), terms: expect.objectContaining({ amount: '20000' }) }));
    expect(x.signer.signTypedData).not.toHaveBeenCalled();
  });
  it('does not open an expired typed-data wallet request after a slow human decision', async () => {
    let time = Date.now();
    const x = await setup({ now: () => time }); await x.client.prepare(request);
    x.confirm.mockImplementation(async () => { time += 700_000; return true; });
    expect(await x.client.pay(request)).toMatchObject({ error: 'quote_expired' });
    expect(x.signer.signTypedData).not.toHaveBeenCalled();
  });
  it('includes canonical agent identity in the pre-ID intent namespace', async () => {
    const x = await setup(); const a = await x.client.prepare(request);
    const nextBinding = { ...binding, agentId: `11142220_${registry}_2` };
    const other = x.create({ ...x.options, bindings: { extract: nextBinding }, revalidate: async () => ({ binding: nextBinding }) });
    const b = await other.prepare(request);
    expect(b.purchaseId).not.toBe(a.purchaseId);
  });
  it('adopts an already committed quote after a crash before the intent phase update', async () => {
    const x = await setup(), first = await x.client.prepare(request);
    const key = JSON.stringify(['wallet', null, account.address.toLowerCase(), 11142220]);
    const stored = await x.store.readIntent(key, first.intentDigest);
    await x.store.compareAndSwapIntent(key, first.intentDigest, stored.version, { ...stored.value, phase: 'allocated' });
    expect((await x.client.get(request)).purchaseId).toBe(first.purchaseId);
    expect((await x.store.readIntent(key, first.intentDigest)).value.phase).toBe('prepared');
  });
  it('rechecks owner continuity after the durable marker commit and before opening the wallet', async () => {
    const x = await setup(); await x.client.prepare(request);
    const delayed = { ...x.store, compareAndSwapIntent: async (...args) => {
      const revision = await x.store.compareAndSwapIntent(...args);
      if (args[3].signingStarted) x.setOwner({ ...x.getOwner(), epoch: 'A-after-storage' });
      return revision;
    } };
    expect(await x.create({ ...x.options, store: delayed }).pay(request)).toMatchObject({ error: 'owner_changed' });
    expect(x.signer.signTypedData).not.toHaveBeenCalled();
  });
  it('never discloses a result that expires during the human review window', async () => {
    let time = Date.now(); const x = await setup({ now: () => time });
    await x.client.prepare(request); await x.client.pay(request);
    x.confirm.mockImplementation(async details => { if (details.kind === 'disclosure') time += 2 * 86400_000; return true; });
    expect(await x.client.disclose(request)).toMatchObject({ error: 'result_unavailable' });
  });
  it.each([
    ['expiry', 'result_unavailable'],
    ['target', 'target_unavailable'],
  ])('never returns an envelope after %s changes while the committed consume response is pending', async (change, expected) => {
    let time = Date.now(), target = 'current-task:model-A';
    const x = await setup({ now: () => time, getResultTarget: () => target });
    const prepared = await x.client.prepare(request); await x.client.pay(request);
    let release = () => {}, committed = () => {};
    const held = new Promise(resolve => { release = () => resolve(undefined); });
    const consumed = new Promise(resolve => { committed = () => resolve(undefined); });
    const delayed = { ...x.store, compareAndSwapIntent: async (...args) => {
      const revision = await x.store.compareAndSwapIntent(...args);
      if (args[3].disclosure) { committed(); await held; }
      return revision;
    } };
    const client = x.create({ ...x.options, store: delayed });
    const pending = client.disclose(request);
    try {
      await consumed;
      const key = JSON.stringify(['wallet', null, account.address.toLowerCase(), 11142220]);
      expect((await x.store.readIntent(key, prepared.intentDigest)).value.disclosure).toMatchObject({
        status: 'consumed', target: 'current-task:model-A',
      });
      if (change === 'expiry') time += 2 * 86400_000;
      else target = 'current-task:model-B';
    } finally { release(); }
    const output = await pending;
    expect(output).toMatchObject({ error: expected });
    expect(output).not.toHaveProperty('content');
    expect(await client.disclose(request)).toMatchObject({ error: 'disclosure_consumed' });
  });
  it('refuses disclose when options.purchaseId does not match the current intent without consuming its disclosure (#166 #2)', async () => {
    const x = await setup();
    const prepared = await x.client.prepare(request);
    const paid = await x.client.pay(request);
    expect(paid).toMatchObject({ purchaseId: prepared.purchaseId, state: 'delivered' });

    const wrong = await x.client.disclose(request, { purchaseId: 'purchase_stale_other' });
    expect(wrong).toMatchObject({ error: 'result_unavailable' });
    expect(wrong).not.toHaveProperty('content');
    const empty = await x.client.disclose(request, { purchaseId: '' });
    expect(empty).toMatchObject({ error: 'result_unavailable' });
    expect(empty).not.toHaveProperty('content');

    const deliveredEnvelope = await x.client.disclose(request, { purchaseId: paid.purchaseId });
    expect(deliveredEnvelope.error).toBeUndefined();
    expect(deliveredEnvelope.trust).toBe('untrusted_provider_data');
    expect(await x.client.disclose(request, { purchaseId: paid.purchaseId })).toMatchObject({ error: 'disclosure_consumed' });
  });
  it('clears signingStarted and propagates explicit preSignRefused errors without stranding in reconciliation_required, while ambiguous errors still require reconciliation', async () => {
    const x = await setup();
    await x.client.prepare(request);
    // 1. Definitive pre-sign refusal clears signingStarted and returns exact code.
    x.signer.signTypedData.mockRejectedValueOnce(Object.assign(new Error('wallet_frozen'), { code: 'wallet_frozen', preSignRefused: true }));
    expect(await x.client.pay(request)).toMatchObject({ error: 'wallet_frozen' });
    // Retry succeeds cleanly because signingStarted was cleared!
    expect(await x.client.pay(request)).toMatchObject({ state: 'delivered', payment: 'canonical' });

    // 2. Ambiguous signer error (no preSignRefused) still permanently strands in reconciliation_required.
    const y = await setup();
    await y.client.prepare(request);
    y.signer.signTypedData.mockRejectedValueOnce(new Error('signer_unavailable'));
    expect(await y.client.pay(request)).toMatchObject({ error: 'reconciliation_required' });
    expect(await y.client.get(request)).toMatchObject({ error: 'reconciliation_required' });
  });
  it('retryOriginal honors AbortSignal and never dispatches a paid POST once aborted before or during verification GET', async () => {
    let postCalls = 0;
    let getCalls = 0;
    const ac = new AbortController();
    const x = await setup({
      fetchImpl: async (url, init) => {
        if (init?.method === 'GET') {
          getCalls += 1;
          ac.abort();
          return Response.json({ code: 'purchase_unknown' }, { status: 404 });
        }
        if (init?.headers && new Headers(init.headers).has('payment-signature')) {
          postCalls += 1;
          throw new Error('network dropped');
        }
        return paymentRequired(challenge({ ...binding }));
      },
    });
    await x.client.prepare(request);
    await x.client.pay(request);
    expect(postCalls).toBe(1);

    // Aborting during retryOriginal's verification GET must prevent dispatching a second paid POST.
    await x.client.retryOriginal(request, { signal: ac.signal });
    expect(getCalls).toBe(1);
    expect(postCalls).toBe(1);

    // Pre-aborted signal performs neither GET nor paid POST.
    await x.client.retryOriginal(request, { signal: ac.signal });
    expect(getCalls).toBe(1);
    expect(postCalls).toBe(1);
  });
  it('runs beforeConsumeDisclosure strictly before consuming disclosure and allows oversized-qualifier metadata fallback only when host persistence succeeds', async () => {
    const x = await projectionCase('extract_json', true);
    const key = JSON.stringify(['wallet', null, account.address.toLowerCase(), 11142220]);
    const status = await x.client.get(x.command);

    // 1. When allowOversizedFallback is enabled WITHOUT successful host persistence, disclose fails closed without consuming!
    const failPersist = vi.fn(async () => false);
    const clientFail = x.create({ ...x.options, allowOversizedFallback: true, beforeConsumeDisclosure: failPersist });
    expect(await clientFail.disclose(x.command)).toMatchObject({ error: 'result_unavailable' });
    expect(failPersist).toHaveBeenCalledTimes(1);
    expect((await x.store.readIntent(key, status.intentDigest)).value.disclosure).toBeUndefined();

    // 2. When host persistence succeeds, beforeConsumeDisclosure runs strictly BEFORE disclosure is written as consumed!
    let disclosureDuringPersist = 'unset';
    let persistedPayload = null;
    const okPersist = vi.fn(async ({ view }) => {
      disclosureDuringPersist = (await x.store.readIntent(key, status.intentDigest)).value.disclosure;
      persistedPayload = view.result;
      return true;
    });
    const clientOk = x.create({ ...x.options, allowOversizedFallback: true, beforeConsumeDisclosure: okPersist });
    const disclosed = await clientOk.disclose(x.command);
    expect(disclosureDuringPersist).toBeUndefined();
    expect(persistedPayload).toEqual(x.data);
    expect(disclosed).toMatchObject({
      trust: 'untrusted_provider_data',
      purchaseId: status.purchaseId,
      truncated: true,
      qualifiersOmitted: true,
    });
    expect(Buffer.byteLength(JSON.stringify(disclosed), 'utf8')).toBeLessThanOrEqual(8192);
    expect((await x.store.readIntent(key, status.intentDigest)).value.disclosure?.status).toBe('consumed');
    expect(await clientOk.disclose(x.command)).toMatchObject({ error: 'disclosure_consumed' });
    expect(okPersist).toHaveBeenCalledTimes(1);
  });

  it('keeps truncated ordinary disclosures retryable when beforeConsumeDisclosure fails transiently', async () => {
    const x = await projectionCase('extract', false);
    const key = JSON.stringify(['wallet', null, account.address.toLowerCase(), 11142220]);
    const status = await x.client.get(x.command);

    let attempts = 0;
    const flakyPersist = vi.fn(async () => {
      attempts += 1;
      return attempts >= 2;
    });
    const client = x.create({ ...x.options, beforeConsumeDisclosure: flakyPersist });
    expect(await client.disclose(x.command)).toMatchObject({ error: 'result_unavailable' });
    expect((await x.store.readIntent(key, status.intentDigest)).value.disclosure).toBeUndefined();

    const second = await client.disclose(x.command);
    expect(second.truncated).toBe(true);
    expect((await x.store.readIntent(key, status.intentDigest)).value.disclosure?.status).toBe('consumed');
    expect(flakyPersist).toHaveBeenCalledTimes(2);
  });
});
