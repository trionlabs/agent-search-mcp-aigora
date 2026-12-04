import { expect, it, vi } from 'vitest';
import { createDirectBuyer } from '../src/directBuyer.js';
import { account, owner, binding, result, challenge, paymentRequired, delivered, encode,
  sellerExample, memoryStorage, serialLocks } from './helpers/direct.fixtures.js';

async function setup() {
  let time = Date.now(), response = () => delivered();
  const store = memoryStorage(), signer = { address: account.address, signTypedData: vi.fn(account.signTypedData) };
  const fetchImpl = vi.fn(async (_url, init) => init.method === 'POST' && !init.headers['payment-signature']
    ? paymentRequired(challenge(binding)) : response());
  const make = () => createDirectBuyer({ bindings: { extract: binding }, getOwner: () => owner,
    storage: store, locks: serialLocks(), fetchImpl, cryptoImpl: globalThis.crypto, now: () => time });
  const buyer = make();
  await buyer.prepare({ purchaseId: 'purchase-1', serviceKey: 'extract', input: { url: result.url } });
  return { buyer, make, store, signer, fetchImpl, setResponse: fn => { response = fn; }, setTime: value => { time = value; },
    key: JSON.stringify([owner.uid, owner.wallet.toLowerCase(), owner.chainId]) };
}

it.each(['none', 'invalid'])('does not promote a seller no-result code to Paid with %s receipt', async kind => {
  const x = await setup();
  x.setResponse(() => Response.json({ code: 'paid_result_unavailable' }, { status: 503,
    headers: kind === 'invalid' ? { 'payment-response': encode({ success: true, network: 'eip155:1', transaction: `0x${'a'.repeat(64)}` }) } : {} }));
  expect(await x.buyer.pay('purchase-1', { signer: x.signer })).toMatchObject({
    state: 'recoverable_error', payment: 'unknown', result: null, error: 'paid_result_unavailable', resultWasReceived: false,
  });
  expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
});

it('does not let seller result unavailability erase a complete validated local delivery', async () => {
  const x = await setup();
  await x.buyer.pay('purchase-1', { signer: x.signer });
  x.setResponse(() => Response.json({ code: 'paid_result_unavailable' }, { status: 503 }));
  expect(await x.make().recover('purchase-1')).toMatchObject({ state: 'delivered', payment: 'canonical', result, resultWasReceived: true });
  expect(x.signer.signTypedData).toHaveBeenCalledTimes(1);
});

it('retains observed delivery after expiry while old records keep unknown history', async () => {
  const x = await setup();
  const first = delivered(); x.setResponse(() => first.clone());
  await x.buyer.pay('purchase-1', { signer: x.signer });
  expect(await x.make().get('purchase-1')).toMatchObject({ resultWasReceived: true });
  x.setTime((Number(first.headers.get('x-aigora-result-expires-at')) + 1) * 1000);
  expect(await x.make().get('purchase-1')).toMatchObject({ state: 'expired', result: null, resultWasReceived: true });
  const old = await x.store.get(x.key, 'purchase-1'); delete old.resultWasReceived; await x.store.put(old);
  expect(await x.make().get('purchase-1')).toMatchObject({ resultWasReceived: null });
});

it('keeps no-result history distinct from payment evidence on finalized expiry', async () => {
  const x = await setup();
  x.setResponse(() => Response.json({ code: 'paid_result_unavailable' }, { status: 503 }));
  await x.buyer.pay('purchase-1', { signer: x.signer });
  const receipt = { ...sellerExample('canonical_200').response.decodedPaymentResponse, payer: account.address };
  x.setResponse(() => Response.json({ code: 'result_expired' }, { status: 410, headers: {
    'payment-response': encode(receipt), 'x-request-id': 'purchase-1', 'x-aigora-payment-confirmation': 'finalized',
  } }));
  expect(await x.buyer.recover('purchase-1')).toMatchObject({ state: 'expired', payment: 'finalized', result: null,
    resultWasReceived: false, resultExpiresAt: null });
});

it('retains a valid seller receipt without upgrading its reported finality', async () => {
  const x = await setup();
  const receipt = { ...sellerExample('canonical_200').response.decodedPaymentResponse, payer: account.address };
  x.setResponse(() => Response.json({ code: 'paid_result_unavailable' }, { status: 503,
    headers: { 'payment-response': encode(receipt) } }));
  expect(await x.buyer.pay('purchase-1', { signer: x.signer })).toMatchObject({ state: 'paid_pending', payment: 'settled',
    confirmation: null, paymentTransactionHash: null });
  expect(await x.store.get(x.key, 'purchase-1')).toMatchObject({ receipt });
});

it('retains a valid payer-matched receipt when a paid 200 fails its delivery checks', async () => {
  const x = await setup();
  const receipt = { ...sellerExample('canonical_200').response.decodedPaymentResponse, payer: account.address };
  x.setResponse(() => {
    const headers = new Headers(delivered().headers); headers.delete('x-aigora-result-expires-at');
    return Response.json(result, { headers });
  });
  expect(await x.buyer.pay('purchase-1', { signer: x.signer })).toMatchObject({ state: 'recoverable_error',
    payment: 'unknown', error: 'invalid_response', result: null });
  expect(await x.store.get(x.key, 'purchase-1')).toMatchObject({ receipt });
});

it.each([[120, 90_000], [45, 45_000]])('waits for a paid POST 90 s at most and never past the terms (maxTimeoutSeconds %i)', async (maxTimeoutSeconds, deadline) => {
  const b = { ...binding, maxTimeoutSeconds };
  const fetchImpl = vi.fn(async (_url, init) => init.method === 'POST' && !init.headers['payment-signature']
    ? paymentRequired(challenge(b)) : delivered());
  const buyer = createDirectBuyer({ bindings: { extract: b }, getOwner: () => owner, storage: memoryStorage(),
    locks: serialLocks(), fetchImpl, cryptoImpl: globalThis.crypto });
  await buyer.prepare({ purchaseId: 'purchase-1', serviceKey: 'extract', input: { url: result.url } });
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  try {
    expect(await buyer.pay('purchase-1', { signer: { address: account.address, signTypedData: account.signTypedData } }))
      .toMatchObject({ state: 'delivered' });
    expect(timeout.mock.calls).toEqual([[deadline]]);
  } finally { timeout.mockRestore(); }
});
